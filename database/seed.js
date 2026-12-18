'use strict';

const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const db = require('./db');
const config = require('../config');

const seed = async () => {
  // 1. Optional Platform SUPER_ADMIN user (configured via environment variables)
  const superUser = (process.env.SUPER_ADMIN_USERNAME || '').trim();
  const superPass = (process.env.SUPER_ADMIN_PASSWORD || '').trim();
  if (superUser && superPass) {
    const existingSuper = db.get('SELECT user_id FROM users WHERE username = ?', superUser);
    if (!existingSuper) {
      const hash = await bcrypt.hash(superPass, 12);
      db.run(
        "INSERT INTO users (user_id, hospital_id, username, password_hash, role, full_name, is_active) VALUES (?, NULL, ?, ?, 'SUPER_ADMIN', 'Platform Super Admin', 1)",
        uuidv4(), superUser, hash
      );
      console.log(`[Seed] Platform Super Admin initialized (${superUser}).`);
    }
  }

  // 2. Copy bundled PDF templates into STORAGE_BASE/templates if missing
  const seedTemplatesDir = path.join(__dirname, '..', 'seed_data', 'templates');
  const destTemplatesDir = path.join(config.STORAGE_BASE, 'templates');
  if (fs.existsSync(seedTemplatesDir)) {
    if (!fs.existsSync(destTemplatesDir)) {
      fs.mkdirSync(destTemplatesDir, { recursive: true });
    }
    for (const file of fs.readdirSync(seedTemplatesDir)) {
      const destFile = path.join(destTemplatesDir, file);
      if (!fs.existsSync(destFile)) {
        fs.copyFileSync(path.join(seedTemplatesDir, file), destFile);
      }
    }
  }

  // 3. Load Shared Master Catalog (Insurers, Pre-Auth Templates, Mappings & Registry)
  const catalogPath = path.join(__dirname, '..', 'seed_data', 'seed_catalog.json');
  if (fs.existsSync(catalogPath)) {
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));

    const insurersCount = db.get('SELECT COUNT(*) as count FROM insurers WHERE hospital_id IS NULL').count;
    if (insurersCount === 0 && Array.isArray(catalog.insurers)) {
      const stmtIns = db.db.prepare(`
        INSERT OR IGNORE INTO insurers (
          insurer_id, hospital_id, name, type, empanelment_id, is_active,
          custom_fields, portal_url, portal_email, submission_notes
        ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      db.transaction(() => {
        for (const ins of catalog.insurers) {
          stmtIns.run(
            ins.insurer_id,
            ins.name,
            ins.type,
            ins.empanelment_id || '',
            ins.is_active != null ? ins.is_active : 1,
            ins.custom_fields || null,
            ins.portal_url || null,
            ins.portal_email || null,
            ins.submission_notes || null
          );
        }
      });
      console.log(`[Seed] Loaded ${catalog.insurers.length} global master insurers.`);
    }

    const tplCount = db.get('SELECT COUNT(*) as count FROM form_templates WHERE hospital_id IS NULL').count;
    if (tplCount === 0 && Array.isArray(catalog.form_templates)) {
      const stmtTpl = db.db.prepare(`
        INSERT OR IGNORE INTO form_templates (
          template_id, hospital_id, insurer_id, template_name, version,
          original_pdf_path, is_active, is_fillable, mapping_status
        ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)
      `);
      const stmtMap = db.db.prepare(`
        INSERT OR IGNORE INTO form_mappings (
          mapping_id, template_id, master_field_name, page_number,
          x_percent, y_percent, width_percent, height_percent,
          font_size, font_weight, alignment, field_type
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const stmtReg = db.db.prepare(`
        INSERT OR IGNORE INTO preauth_master_registry (
          form_id, company_name, tpa_name, pdf_filename,
          mapping_source, mapping_status, field_count, version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      db.transaction(() => {
        const insertedTemplates = new Set();
        for (const t of catalog.form_templates) {
          const basename = path.basename(String(t.original_pdf_path || '').replace(/\\/g, '/'));
          const resolvedPdf = path.join(destTemplatesDir, basename);
          const seedFallbackPdf = path.join(seedTemplatesDir, basename);
          if (!fs.existsSync(resolvedPdf) && !fs.existsSync(seedFallbackPdf)) {
            console.warn(`[Seed] Skipping template ${t.template_name}: PDF missing (${basename})`);
            continue;
          }
          stmtTpl.run(
            t.template_id,
            t.insurer_id || null,
            t.template_name,
            t.version || '1.0',
            t.original_pdf_path,
            t.is_active != null ? t.is_active : 1,
            t.is_fillable || 0,
            t.mapping_status || 'MAPPED'
          );
          insertedTemplates.add(t.template_id);
        }
        if (Array.isArray(catalog.form_mappings)) {
          for (const m of catalog.form_mappings) {
            if (!insertedTemplates.has(m.template_id)) continue;
            stmtMap.run(
              m.mapping_id,
              m.template_id,
              m.master_field_name,
              m.page_number || 1,
              m.x_percent || 0,
              m.y_percent || 0,
              m.width_percent || 0,
              m.height_percent || 0,
              m.font_size || 12,
              m.font_weight || 'bold',
              m.alignment || 'left',
              m.field_type || 'text'
            );
          }
        }
        if (Array.isArray(catalog.preauth_master_registry)) {
          for (const r of catalog.preauth_master_registry) {
            if (!insertedTemplates.has(r.form_id)) continue;
            stmtReg.run(
              r.form_id,
              r.company_name,
              r.tpa_name || '',
              r.pdf_filename,
              r.mapping_source || 'seed_catalog',
              r.mapping_status || 'LOCKED',
              r.field_count || 0,
              r.version || '1.0'
            );
          }
        }
      });
      console.log(`[Seed] Loaded ${catalog.form_templates.length} master pre-auth templates & ${catalog.form_mappings?.length || 0} mappings.`);
    }
  }

  // 4. Global Platform Settings (scoped with hospital_id = NULL)
  const upsertGlobalSetting = (key, value, type = 'core') => {
    const existing = db.get(
      'SELECT setting_id FROM system_settings WHERE hospital_id IS NULL AND setting_key = ?',
      key
    );
    if (existing) {
      db.run(
        'UPDATE system_settings SET setting_value = ?, setting_type = ?, updated_at = CURRENT_TIMESTAMP WHERE setting_id = ?',
        value, type, existing.setting_id
      );
    } else {
      db.run(
        'INSERT INTO system_settings (setting_id, hospital_id, setting_key, setting_value, setting_type) VALUES (?, NULL, ?, ?, ?)',
        uuidv4(), key, value, type
      );
    }
  };

  upsertGlobalSetting('storage_base_path', config.STORAGE_BASE, 'core');
  if (!db.get("SELECT setting_id FROM system_settings WHERE hospital_id IS NULL AND setting_key = 'session_timeout_minutes'")) {
    upsertGlobalSetting('session_timeout_minutes', String(Math.round(config.SESSION_TIMEOUT / 60000)), 'core');
  }
  if (!db.get("SELECT setting_id FROM system_settings WHERE hospital_id IS NULL AND setting_key = 'max_file_size_mb'")) {
    upsertGlobalSetting('max_file_size_mb', String(Math.round(config.MAX_FILE_SIZE / (1024 * 1024))), 'core');
  }
  if (!db.get("SELECT setting_id FROM system_settings WHERE hospital_id IS NULL AND setting_key = 'app_name'")) {
    upsertGlobalSetting('app_name', 'TPA Mitra SaaS', 'core');
  }

  // 5. Optional Demo Tenant Seeding (STRICTLY opt-in via SEED_DEMO_TENANT=true)
  if (config.SEED_DEMO_TENANT) {
    const anyHospital = db.get('SELECT hospital_id FROM hospitals LIMIT 1');
    if (!anyHospital) {
      const demoHospitalId = uuidv4();
      db.run(
        `INSERT INTO hospitals (hospital_id, name, location, phone, rohini_id, hospital_code, address, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
        demoHospitalId,
        'Demo Multi-Specialty Hospital',
        'New Delhi',
        '9800000000',
        'ROHINI-DEMO-001',
        'HOSP-DEMO',
        'Demo Medical Campus, India'
      );

      db.run(
        `INSERT INTO hospital_licenses (hospital_id, hospital_name, plan_tier, max_seats, status)
         VALUES (?, 'Demo Multi-Specialty Hospital', 'UNACTIVATED', ?, 'UNACTIVATED')`,
        demoHospitalId,
        config.DEFAULT_TRIAL_SEATS
      );

      const demoPass = (process.env.DEMO_ADMIN_PASSWORD || 'Admin@1234').trim();
      const hash = await bcrypt.hash(demoPass, 12);
      db.run(
        `INSERT INTO users (user_id, hospital_id, username, password_hash, role, full_name, must_change_password, is_active)
         VALUES (?, ?, 'admin', ?, 'ADMIN', 'Demo Hospital Admin', 1, 1)`,
        uuidv4(), demoHospitalId, hash
      );

      const demoDoctors = [
        { name: 'Dr. Rajesh Sharma', qualification: 'MS (General Surgery)', state_code: 'DL', registration_number: 'DMC-2012-4412', contact: '9811223344' },
        { name: 'Dr. Priya Patel', qualification: 'MD (General Medicine)', state_code: 'MH', registration_number: 'MMC-2015-8831', contact: '9822334455' },
        { name: 'Dr. Sunita Rao', qualification: 'MD, DGO (Obstetrics & Gynaecology)', state_code: 'KA', registration_number: 'KMC-2014-6652', contact: '9844556677' }
      ];
      const stmtDoc = db.db.prepare(
        'INSERT INTO doctors (doctor_id, hospital_id, name, qualification, state_code, registration_number, contact, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)'
      );
      db.transaction(() => {
        for (const doc of demoDoctors) {
          stmtDoc.run(uuidv4(), demoHospitalId, doc.name, doc.qualification, doc.state_code, doc.registration_number, doc.contact);
        }
      });
      console.log('[Seed] Demo tenant initialized (SEED_DEMO_TENANT=true).');
    }
  }

  // 6. Auto-purge any expired/invalid SANDBOX_TEST licenses on boot
  const commercialService = require('../services/commercialService');
  commercialService.purgeInvalidSandboxOnBoot();
};

module.exports = seed();
