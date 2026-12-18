'use strict';

const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const config = require('../config');

// Ensure core persistent directories exist
[
  path.dirname(config.DB_PATH),
  config.STORAGE_BASE,
  config.UNIVERSAL_SCANNER_DIR,
  config.KEYS_DIR,
  config.BACKUPS_DIR,
  path.join(config.STORAGE_BASE, 'templates'),
  path.join(config.STORAGE_BASE, 'tariffs'),
  path.join(config.STORAGE_BASE, 'patients'),
  path.join(config.STORAGE_BASE, 'tenants')
].forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

const dbExistedBeforeBoot = fs.existsSync(config.DB_PATH) && fs.statSync(config.DB_PATH).size > 0;

// Open SQLite database
const db = new DatabaseSync(config.DB_PATH);

// Performance, locking & integrity PRAGMAs
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA cache_size = 10000');
db.exec('PRAGMA temp_store = MEMORY');

function createWalSafeBackup(reason = 'startup') {
  if (!fs.existsSync(config.DB_PATH) || fs.statSync(config.DB_PATH).size === 0) {
    return null;
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(config.BACKUPS_DIR, `hospital_tpa_${reason}_${timestamp}.db`);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const escapedPath = backupFile.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedPath}'`);

    const backups = fs.readdirSync(config.BACKUPS_DIR)
      .filter(f => f.startsWith('hospital_tpa_') && f.endsWith('.db'))
      .sort();
    if (backups.length > 7) {
      for (const old of backups.slice(0, backups.length - 7)) {
        fs.unlinkSync(path.join(config.BACKUPS_DIR, old));
      }
    }
    return backupFile;
  } catch (e) {
    console.warn('[DB Backup] Non-fatal WAL-safe backup warning:', e.message);
    return null;
  }
}

if (dbExistedBeforeBoot) {
  createWalSafeBackup('startup');
}

function tableExists(tableName) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(tableName);
  return Boolean(row);
}

function getColumnNames(tableName) {
  if (!tableExists(tableName)) return [];
  return db.prepare(`PRAGMA table_info("${tableName}")`).all().map(c => c.name);
}

function ensureColumn(tableName, colName, colDef) {
  const cols = getColumnNames(tableName);
  if (cols.length > 0 && !cols.includes(colName)) {
    db.exec(`ALTER TABLE "${tableName}" ADD COLUMN ${colName} ${colDef}`);
    return true;
  }
  return false;
}

/**
 * Transactional upgrade from legacy v1 single-tenant schema to Multi-Hospital SaaS (v2).
 * Runs idempotently before schema.sql executes multi-tenant index creation.
 */
function upgradeLegacySingleTenantIfNeeded() {
  if (!tableExists('patients')) return;
  const patientCols = getColumnNames('patients');
  if (patientCols.includes('hospital_id')) return;

  console.log('[DB Migration] Upgrading legacy single-tenant schema to Multi-Hospital SaaS v2...');
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    let defaultHospital = tableExists('hospitals')
      ? db.prepare('SELECT hospital_id, name FROM hospitals LIMIT 1').get()
      : null;

    if (!defaultHospital) {
      const legacyId = uuidv4();
      db.prepare(`
        INSERT INTO hospitals (hospital_id, name, location, is_active)
        VALUES (?, 'Migrated Legacy Hospital', '', 1)
      `).run(legacyId);
      defaultHospital = { hospital_id: legacyId, name: 'Migrated Legacy Hospital' };
    }
    const hid = defaultHospital.hospital_id;

    ensureColumn('hospitals', 'created_at', 'DATETIME');
    ensureColumn('hospitals', 'updated_at', 'DATETIME');
    db.exec("UPDATE hospitals SET created_at = COALESCE(created_at, CURRENT_TIMESTAMP), updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)");

    ensureColumn('users', 'hospital_id', 'TEXT');
    ensureColumn('users', 'must_change_password', 'INTEGER DEFAULT 0');
    db.prepare("UPDATE users SET hospital_id = ? WHERE hospital_id IS NULL AND role != 'SUPER_ADMIN'").run(hid);

    const tenantBackfillTables = [
      'doctors', 'patients', 'admissions', 'claims', 'clinical_details',
      'injury_details', 'expected_costs', 'chronic_illness', 'preauthorizations',
      'documents', 'discharges', 'settlements', 'payments', 'reconsiderations',
      'audit_logs', 'tariff_documents', 'email_configurations',
      'portal_network_config', 'portal_submission_logs',
      'ai_consent_logs', 'ai_tasks', 'ai_extractions', 'insurance_communications',
      'registered_seats', 'payment_transactions'
    ];
    for (const tbl of tenantBackfillTables) {
      if (tableExists(tbl)) {
        ensureColumn(tbl, 'hospital_id', 'TEXT');
        db.prepare(`UPDATE "${tbl}" SET hospital_id = ? WHERE hospital_id IS NULL`).run(hid);
      }
    }

    // Optional-tenant catalog tables (NULL = global master catalog)
    for (const tbl of ['insurers', 'form_templates', 'portal_master', 'app_announcements']) {
      if (tableExists(tbl)) {
        ensureColumn(tbl, 'hospital_id', 'TEXT');
      }
    }

    // Rebuild legacy patients & admissions tables to drop old global UNIQUE constraints cleanly
    if (tableExists('patients')) {
      db.exec('DROP INDEX IF EXISTS idx_admission_ipd');
    }

    // Rebuild system_settings to support per-hospital + global scoped keys
    if (tableExists('system_settings') && !getColumnNames('system_settings').includes('setting_id')) {
      db.exec(`
        CREATE TABLE system_settings_v2 (
          setting_id TEXT PRIMARY KEY,
          hospital_id TEXT,
          setting_key TEXT NOT NULL,
          setting_value TEXT,
          setting_type TEXT,
          updated_by TEXT,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);
      const oldRows = db.prepare('SELECT * FROM system_settings').all();
      const insSetting = db.prepare(`
        INSERT INTO system_settings_v2 (setting_id, hospital_id, setting_key, setting_value, setting_type, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of oldRows) {
        const scope = r.setting_key === 'storage_base_path' ? null : hid;
        insSetting.run(uuidv4(), scope, r.setting_key, r.setting_value, r.setting_type || 'core', r.updated_by || null, r.updated_at || null);
      }
      db.exec('DROP TABLE system_settings');
      db.exec('ALTER TABLE system_settings_v2 RENAME TO system_settings');
    }

    if (tableExists('system_config') && !getColumnNames('system_config').includes('config_id')) {
      db.exec(`
        CREATE TABLE system_config_v2 (
          config_id TEXT PRIMARY KEY,
          hospital_id TEXT,
          key TEXT NOT NULL,
          value TEXT,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);
      const oldCfg = db.prepare('SELECT * FROM system_config').all();
      const insCfg = db.prepare('INSERT INTO system_config_v2 (config_id, hospital_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?)');
      for (const r of oldCfg) {
        insCfg.run(uuidv4(), hid, r.key, r.value, r.updated_at || null);
      }
      db.exec('DROP TABLE system_config');
      db.exec('ALTER TABLE system_config_v2 RENAME TO system_config');
    }

    // Migrate singleton commercial_license row into hospital_licenses
    if (tableExists('commercial_license') && !tableExists('hospital_licenses')) {
      db.exec(`
        CREATE TABLE hospital_licenses (
          hospital_id TEXT PRIMARY KEY,
          license_key TEXT,
          hospital_name TEXT,
          owner_name TEXT,
          phone TEXT,
          email TEXT,
          address TEXT,
          eula_accepted INTEGER DEFAULT 0,
          eula_accepted_at DATETIME,
          otp_verified INTEGER DEFAULT 0,
          hwid TEXT,
          plan_tier TEXT DEFAULT 'UNACTIVATED',
          max_seats INTEGER DEFAULT 2,
          trial_started_at DATETIME,
          expires_at DATETIME,
          status TEXT DEFAULT 'UNACTIVATED',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);
      const oldLic = db.prepare('SELECT * FROM commercial_license WHERE id = 1').get();
      if (oldLic) {
        db.prepare(`
          INSERT OR REPLACE INTO hospital_licenses (
            hospital_id, license_key, hospital_name, owner_name, phone, email, address,
            eula_accepted, eula_accepted_at, otp_verified, hwid, plan_tier, max_seats,
            trial_started_at, expires_at, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          hid, oldLic.license_key, oldLic.hospital_name || defaultHospital.name, oldLic.owner_name,
          oldLic.phone, oldLic.email, oldLic.address, oldLic.eula_accepted || 0, oldLic.eula_accepted_at,
          oldLic.otp_verified || 0, oldLic.hwid, oldLic.plan_tier || 'UNACTIVATED', oldLic.max_seats || 2,
          oldLic.trial_started_at, oldLic.expires_at, oldLic.status || 'UNACTIVATED',
          oldLic.created_at, oldLic.updated_at
        );
      }
    }

    db.exec('COMMIT');
    console.log('[DB Migration] Multi-Hospital SaaS v2 migration complete.');
  } catch (err) {
    db.exec('ROLLBACK');
    console.error('[DB Migration] Failed:', err.message);
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

upgradeLegacySingleTenantIfNeeded();

// Initialize base & commercial schemas
const schemaPath = path.join(__dirname, 'schema.sql');
if (fs.existsSync(schemaPath)) {
  db.exec(fs.readFileSync(schemaPath, 'utf8'));
}

const commercialSchemaPath = path.join(__dirname, 'commercial_schema.sql');
if (fs.existsSync(commercialSchemaPath)) {
  db.exec(fs.readFileSync(commercialSchemaPath, 'utf8'));
}

// Ensure extra columns exist even on intermediate schemas
try {
  ensureColumn('users', 'hospital_id', 'TEXT');
  ensureColumn('users', 'must_change_password', 'INTEGER DEFAULT 0');
  ensureColumn('otp_verifications', 'hospital_id', 'TEXT');
  ensureColumn('otp_verifications', 'purpose', "TEXT DEFAULT 'ONBOARDING'");
  ensureColumn('schema_migrations', 'description', 'TEXT');

  const mig = db.prepare('SELECT MAX(version) as v FROM schema_migrations').get();
  const currentVersion = mig && mig.v ? Number(mig.v) : 0;
  if (currentVersion < 1) {
    db.prepare("INSERT OR IGNORE INTO schema_migrations (version, description) VALUES (1, 'Initial commercial schema')").run();
  }
  if (currentVersion < 2) {
    db.prepare("INSERT OR IGNORE INTO schema_migrations (version, description) VALUES (2, 'Multi-Hospital SaaS tenant isolation & security hardening')").run();
  }
} catch (e) {
  console.warn('[DB Migration] Metadata check warning:', e.message);
}

function wrapParams(params) {
  return params.map(p => (p === undefined ? null : p));
}

function normalizeDate(str) {
  if (!str) return null;
  const s = String(str).trim();
  if (!s || s === 'NA' || s === 'null' || s === '-') return null;
  const isoMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
  }
  const ddmmyyyyMatch = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (ddmmyyyyMatch) {
    return `${ddmmyyyyMatch[3]}-${ddmmyyyyMatch[2].padStart(2, '0')}-${ddmmyyyyMatch[1].padStart(2, '0')}`;
  }
  return s;
}

module.exports = {
  normalizeDate,
  createWalSafeBackup,

  get(sql, ...params) {
    const stmt = db.prepare(sql);
    return stmt.get(...wrapParams(params));
  },

  all(sql, ...params) {
    const stmt = db.prepare(sql);
    return stmt.all(...wrapParams(params));
  },

  run(sql, ...params) {
    const stmt = db.prepare(sql);
    return stmt.run(...wrapParams(params));
  },

  transaction(fn) {
    db.exec('BEGIN');
    let result;
    try {
      result = fn();
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return result;
  },

  db,

  close() {
    db.close();
  }
};
