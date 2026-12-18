'use strict';

const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const db = require('../database/db');
const { requireAuth, requireAdmin, requireTenantContext } = require('../middleware/auth');
const { auditMiddleware } = require('../middleware/audit');

router.use(requireAuth, requireAdmin, requireTenantContext, auditMiddleware);

// Hospital Profile (strictly scoped to authenticated hospital tenant)
router.get('/hospital', (req, res) => {
  const hospital = db.get('SELECT * FROM hospitals WHERE hospital_id = ?', req.tenantId);
  res.json({ success: true, data: hospital });
});

router.put('/hospital', (req, res) => {
  const { name, location, phone, fax, rohini_id, hospital_code, address, other_identifiers } = req.body;
  const existing = db.get('SELECT * FROM hospitals WHERE hospital_id = ?', req.tenantId);
  if (!existing) return res.status(404).json({ success: false, error: 'Hospital record not found' });

  db.run(`
    UPDATE hospitals
    SET name = ?, location = ?, phone = ?, fax = ?, rohini_id = ?, hospital_code = ?, address = ?, other_identifiers = ?, updated_at = CURRENT_TIMESTAMP
    WHERE hospital_id = ?
  `, name, location, phone, fax, rohini_id, hospital_code, address, other_identifiers, req.tenantId);
  req.audit('UPDATE', 'Hospital', req.tenantId, 'Updated hospital settings');
  res.json({ success: true });
});

// Doctors (strictly tenant-isolated)
router.get('/doctors', (req, res) => {
  const q = req.query.q || '';
  const doctors = db.all(
    'SELECT * FROM doctors WHERE hospital_id = ? AND name LIKE ? ORDER BY name',
    req.tenantId, `%${q}%`
  );
  res.json({ success: true, data: doctors });
});

router.post('/doctors', (req, res) => {
  const { name, qualification, contact, state, state_code, registration_number, other_info } = req.body;
  const id = uuidv4();
  db.run(`
    INSERT INTO doctors (doctor_id, hospital_id, name, qualification, contact, state, state_code, registration_number, other_info)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, id, req.tenantId, name, qualification, contact, state, state_code, registration_number, other_info);
  req.audit('CREATE', 'Doctor', id, 'Created new doctor');
  res.json({ success: true, data: { id } });
});

router.put('/doctors/:id', (req, res) => {
  const { name, qualification, contact, state, state_code, registration_number, other_info, is_active } = req.body;
  const up = db.run(`
    UPDATE doctors SET name = ?, qualification = ?, contact = ?, state = ?, state_code = ?, registration_number = ?, other_info = ?, is_active = ?
    WHERE doctor_id = ? AND hospital_id = ?
  `, name, qualification, contact, state, state_code, registration_number, other_info, is_active, req.params.id, req.tenantId);
  if (up.changes === 0) return res.status(404).json({ success: false, error: 'Doctor not found' });
  req.audit('UPDATE', 'Doctor', req.params.id, 'Updated doctor');
  res.json({ success: true });
});

router.delete('/doctors/:id', (req, res) => {
  const del = db.run('UPDATE doctors SET is_active = 0 WHERE doctor_id = ? AND hospital_id = ?', req.params.id, req.tenantId);
  if (del.changes === 0) return res.status(404).json({ success: false, error: 'Doctor not found' });
  req.audit('DELETE', 'Doctor', req.params.id, 'Soft deleted doctor');
  res.json({ success: true });
});

router.get('/doctors/search', (req, res) => {
  const q = req.query.q || '';
  const doctors = db.all(
    'SELECT doctor_id, name, registration_number FROM doctors WHERE hospital_id = ? AND name LIKE ? AND is_active = 1 LIMIT 50',
    req.tenantId, `%${q}%`
  );
  res.json({ success: true, data: doctors });
});

// Insurers (Global Master Catalog + Per-Hospital Empanelment Overrides + Custom Insurers)
router.get('/insurers', (req, res) => {
  const insurers = db.all(`
    SELECT i.insurer_id, i.hospital_id, i.name, i.type,
           COALESCE(NULLIF(ihe.empanelment_id, ''), i.empanelment_id) as empanelment_id,
           COALESCE(ihe.is_active, i.is_active) as is_active,
           COALESCE(ihe.custom_fields, i.custom_fields) as custom_fields,
           i.created_at, i.created_by,
           COALESCE(NULLIF(ihe.portal_url, ''), i.portal_url) as portal_url,
           COALESCE(NULLIF(ihe.portal_email, ''), i.portal_email) as portal_email,
           COALESCE(NULLIF(ihe.submission_notes, ''), i.submission_notes) as submission_notes,
           CASE WHEN i.hospital_id IS NULL THEN 1 ELSE 0 END as is_global
    FROM insurers i
    LEFT JOIN insurer_hospital_empanelments ihe
      ON ihe.insurer_id = i.insurer_id AND ihe.hospital_id = ?
    WHERE i.hospital_id IS NULL OR i.hospital_id = ?
    ORDER BY i.name
  `, req.tenantId, req.tenantId);
  res.json({ success: true, data: insurers });
});

function normalizeInsurerType(type) {
  if (!type) return 'INSURANCE';
  const upper = String(type).toUpperCase();
  if (upper.includes('TPA')) return 'TPA';
  if (upper.includes('GOVT') || upper.includes('SCHEME') || upper.includes('PMJAY')) return 'GOVT';
  if (upper.includes('INSUR') || upper.includes('PRIVATE') || upper.includes('PUBLIC')) return 'INSURANCE';
  if (['TPA', 'INSURANCE', 'GOVT', 'OTHER'].includes(upper)) return upper;
  return 'OTHER';
}

router.post('/insurers', (req, res) => {
  const { name, type, empanelment_id, custom_fields, portal_url, portal_email, submission_notes } = req.body;
  const id = uuidv4();
  const normalizedType = normalizeInsurerType(type);

  db.run(`
    INSERT INTO insurers (
      insurer_id, hospital_id, name, type, empanelment_id, custom_fields,
      portal_url, portal_email, submission_notes, created_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, id, req.tenantId, name, normalizedType, empanelment_id || '', custom_fields || null,
     portal_url || null, portal_email || null, submission_notes || null, req.session.userId);

  // Clone generic Part-C template strictly for this hospital's custom insurer
  if (name && name.trim()) {
    const genericTpl = db.get("SELECT * FROM form_templates WHERE template_id = 'a7891234-bcde-4567-8901-abcdef123456'");
    const fileStorage = require('../services/fileStorage');
    const resolvedPdf = genericTpl ? fileStorage.resolveTemplatePath(genericTpl.original_pdf_path) : null;
    if (genericTpl && resolvedPdf && fs.existsSync(resolvedPdf)) {
      const newTplId = uuidv4();
      const tplName = `${name.trim()} Pre-Auth Form`;
      db.run(`
        INSERT INTO form_templates (
          template_id, hospital_id, insurer_id, template_name, version,
          original_pdf_path, is_active, is_fillable, upload_date, uploaded_by, mapping_status
        ) VALUES (?, ?, ?, ?, '1.0', ?, 1, 0, datetime('now'), ?, 'MAPPED')
      `, newTplId, req.tenantId, id, tplName, genericTpl.original_pdf_path, req.session.userId || null);

      const genericMappings = db.all('SELECT * FROM form_mappings WHERE template_id = ?', genericTpl.template_id);
      const stmtMap = db.db.prepare(`
        INSERT INTO form_mappings (
          mapping_id, template_id, master_field_name, page_number,
          x_percent, y_percent, width_percent, height_percent,
          font_size, font_weight, alignment, field_type
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      db.transaction(() => {
        for (const m of genericMappings) {
          stmtMap.run(
            uuidv4(), newTplId, m.master_field_name, m.page_number,
            m.x_percent, m.y_percent, m.width_percent, m.height_percent,
            m.font_size, m.font_weight, m.alignment, m.field_type || 'text'
          );
        }
      });
    }
  }

  req.audit('CREATE', 'Insurer', id, `Created custom hospital insurer "${name}"`);
  res.json({ success: true, data: { id } });
});

router.put('/insurers/:id', (req, res) => {
  const { name, type, empanelment_id, custom_fields, is_active, portal_url, portal_email, submission_notes } = req.body;
  const insurer = db.get('SELECT * FROM insurers WHERE insurer_id = ?', req.params.id);
  if (!insurer) return res.status(404).json({ success: false, error: 'Insurance Company not found' });

  // Global Master Insurer -> Store per-hospital Empanelment & Portal overrides safely
  if (insurer.hospital_id === null) {
    db.run(`
      INSERT INTO insurer_hospital_empanelments (
        empanelment_pk, hospital_id, insurer_id, empanelment_id, portal_url, portal_email,
        submission_notes, custom_fields, is_active, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(hospital_id, insurer_id) DO UPDATE SET
        empanelment_id = excluded.empanelment_id,
        portal_url = excluded.portal_url,
        portal_email = excluded.portal_email,
        submission_notes = excluded.submission_notes,
        custom_fields = excluded.custom_fields,
        is_active = excluded.is_active,
        updated_at = CURRENT_TIMESTAMP
    `, uuidv4(), req.tenantId, req.params.id,
       empanelment_id != null ? empanelment_id : null,
       portal_url || null, portal_email || null, submission_notes || null,
       custom_fields || null, is_active != null ? is_active : 1);

    req.audit('UPDATE', 'InsurerEmpanelment', req.params.id, `Updated hospital empanelment settings for ${insurer.name}`);
    return res.json({ success: true });
  }

  if (insurer.hospital_id !== req.tenantId) {
    return res.status(403).json({ success: false, error: 'Forbidden: Insurer belongs to another hospital' });
  }

  const normalizedType = normalizeInsurerType(type);
  db.run(`
    UPDATE insurers SET name = ?, type = ?, empanelment_id = ?, custom_fields = ?, is_active = ?,
      portal_url = ?, portal_email = ?, submission_notes = ?
    WHERE insurer_id = ? AND hospital_id = ?
  `, name, normalizedType, empanelment_id, custom_fields, is_active != null ? is_active : 1,
     portal_url || null, portal_email || null, submission_notes || null, req.params.id, req.tenantId);

  req.audit('UPDATE', 'Insurer', req.params.id, 'Updated hospital custom insurer');
  res.json({ success: true });
});

router.delete('/insurers/:id', (req, res) => {
  const insurer = db.get('SELECT * FROM insurers WHERE insurer_id = ?', req.params.id);
  if (!insurer) return res.status(404).json({ success: false, error: 'Insurance Company not found' });

  // For Global Master insurers: only toggle active status in hospital empanelment table
  if (insurer.hospital_id === null) {
    db.run(`
      INSERT INTO insurer_hospital_empanelments (empanelment_pk, hospital_id, insurer_id, is_active, updated_at)
      VALUES (?, ?, ?, 0, CURRENT_TIMESTAMP)
      ON CONFLICT(hospital_id, insurer_id) DO UPDATE SET is_active = 0, updated_at = CURRENT_TIMESTAMP
    `, uuidv4(), req.tenantId, req.params.id);
    req.audit('DELETE', 'InsurerEmpanelment', req.params.id, `Deactivated global insurer "${insurer.name}" for hospital`);
    return res.json({ success: true, message: `Insurance Company "${insurer.name}" deactivated for your hospital.` });
  }

  if (insurer.hospital_id !== req.tenantId) {
    return res.status(403).json({ success: false, error: 'Forbidden: Insurer belongs to another hospital' });
  }

  const admCount = db.get('SELECT COUNT(*) as count FROM admissions WHERE insurer_id = ? AND hospital_id = ?', req.params.id, req.tenantId)?.count || 0;
  const tariffCount = db.get('SELECT COUNT(*) as count FROM tariff_documents WHERE insurer_id = ? AND hospital_id = ?', req.params.id, req.tenantId)?.count || 0;
  const templateCount = db.get('SELECT COUNT(*) as count FROM form_templates WHERE insurer_id = ? AND hospital_id = ?', req.params.id, req.tenantId)?.count || 0;

  if (admCount + tariffCount + templateCount > 0) {
    db.run('UPDATE insurers SET is_active = 0 WHERE insurer_id = ? AND hospital_id = ?', req.params.id, req.tenantId);
    req.audit('DELETE', 'Insurer', req.params.id, `Deactivated insurer ${insurer.name}`);
    return res.json({
      success: true,
      message: `Insurance Company "${insurer.name}" has existing linked records and has been safely deactivated.`
    });
  }

  db.run('DELETE FROM insurers WHERE insurer_id = ? AND hospital_id = ?', req.params.id, req.tenantId);
  req.audit('DELETE', 'Insurer', req.params.id, `Deleted insurer ${insurer.name}`);
  res.json({ success: true, message: `Insurance Company "${insurer.name}" deleted successfully.` });
});

router.get('/insurers/search', (req, res) => {
  const q = req.query.q || '';
  const insurers = db.all(
    `SELECT insurer_id, name, type FROM insurers
     WHERE (hospital_id IS NULL OR hospital_id = ?) AND name LIKE ? AND is_active = 1
     LIMIT 50`,
    req.tenantId, `%${q}%`
  );
  res.json({ success: true, data: insurers });
});

// Operators / Staff (strictly scoped to current hospital, cannot manage SUPER_ADMIN)
router.get('/operators', (req, res) => {
  const operators = db.all(
    "SELECT user_id, username, role, full_name, operator_code, must_change_password, is_active, created_at, last_login, failed_attempts, locked_until FROM users WHERE hospital_id = ? AND role != 'SUPER_ADMIN'",
    req.tenantId
  );
  res.json({ success: true, data: operators });
});

router.post('/operators', async (req, res) => {
  try {
    const { username, password, role, full_name, operator_code } = req.body;
    if (!username || !password || String(password).length < 6) {
      return res.status(400).json({ success: false, error: 'Username and password (min 6 chars) are required' });
    }
    const assignedRole = role === 'ADMIN' ? 'ADMIN' : 'OPERATOR';
    const existing = db.get('SELECT username FROM users WHERE username = ?', String(username).trim());
    if (existing) return res.status(400).json({ success: false, error: 'Username already exists' });

    const hash = await bcrypt.hash(password, 12);
    const id = uuidv4();
    db.run(`
      INSERT INTO users (user_id, hospital_id, username, password_hash, role, full_name, operator_code)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, id, req.tenantId, String(username).trim(), hash, assignedRole, full_name, operator_code);
    req.audit('CREATE', 'User', id, `Created new ${assignedRole} (${username})`);
    res.json({ success: true, data: { id } });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.put('/operators/:id', (req, res) => {
  const { full_name, operator_code, is_active, role } = req.body;
  const assignedRole = role === 'ADMIN' ? 'ADMIN' : 'OPERATOR';
  const up = db.run(`
    UPDATE users SET full_name = ?, operator_code = ?, is_active = ?, role = ?
    WHERE user_id = ? AND hospital_id = ? AND role != 'SUPER_ADMIN'
  `, full_name, operator_code, is_active, assignedRole, req.params.id, req.tenantId);
  if (up.changes === 0) return res.status(404).json({ success: false, error: 'User not found in your hospital' });
  req.audit('UPDATE', 'User', req.params.id, 'Updated operator details');
  res.json({ success: true });
});

router.put('/operators/:id/reset-password', async (req, res) => {
  try {
    const { newPassword } = req.body;
    if (!newPassword || String(newPassword).length < 6) {
      return res.status(400).json({ success: false, error: 'New password must be at least 6 characters' });
    }
    const hash = await bcrypt.hash(newPassword, 12);
    const up = db.run(
      "UPDATE users SET password_hash = ?, failed_attempts = 0, locked_until = NULL, must_change_password = 1 WHERE user_id = ? AND hospital_id = ? AND role != 'SUPER_ADMIN'",
      hash, req.params.id, req.tenantId
    );
    if (up.changes === 0) return res.status(404).json({ success: false, error: 'User not found in your hospital' });
    req.audit('UPDATE', 'User', req.params.id, 'Admin reset user password');
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.delete('/operators/:id', (req, res) => {
  if (req.params.id === req.session.userId) {
    return res.status(400).json({ success: false, error: 'Cannot deactivate your own active admin account' });
  }
  const del = db.run(
    "UPDATE users SET is_active = 0 WHERE user_id = ? AND hospital_id = ? AND role != 'SUPER_ADMIN'",
    req.params.id, req.tenantId
  );
  if (del.changes === 0) return res.status(404).json({ success: false, error: 'User not found in your hospital' });
  req.audit('DELETE', 'User', req.params.id, 'Deactivated user');
  res.json({ success: true });
});

// Audit Logs (strictly scoped to current hospital)
router.get('/audit', (req, res) => {
  const { user_id, action_type, date_from, date_to } = req.query;
  const where = ['l.hospital_id = ?'];
  const params = [req.tenantId];

  if (user_id) { where.push('l.user_id = ?'); params.push(user_id); }
  if (action_type) { where.push('l.action_type = ?'); params.push(action_type); }
  if (date_from) { where.push('l.created_at >= ?'); params.push(date_from); }
  if (date_to) { where.push('l.created_at <= ?'); params.push(date_to + ' 23:59:59'); }

  const whereClause = where.join(' AND ');
  const countRow = db.get(`SELECT COUNT(*) as total FROM audit_logs l WHERE ${whereClause}`, ...params);
  const totalRecords = countRow ? countRow.total : 0;

  let limit = parseInt(req.query.limit, 10);
  if (isNaN(limit) || limit <= 0) limit = 25;
  let page = parseInt(req.query.page, 10);
  if (isNaN(page) || page < 1) page = 1;
  const totalPages = Math.ceil(totalRecords / limit) || 1;
  if (page > totalPages) page = totalPages;
  const offset = (page - 1) * limit;

  const logs = db.all(`
    SELECT l.*, u.username, u.full_name
    FROM audit_logs l
    LEFT JOIN users u ON l.user_id = u.user_id
    WHERE ${whereClause}
    ORDER BY l.created_at DESC
    LIMIT ? OFFSET ?
  `, ...params, limit, offset);

  res.json({
    success: true,
    data: logs,
    pagination: {
      total: totalRecords,
      page,
      limit,
      totalPages,
      showingStart: totalRecords === 0 ? 0 : offset + 1,
      showingEnd: Math.min(offset + limit, totalRecords)
    }
  });
});

router.get('/audit/export', async (req, res) => {
  try {
    const excel = require('exceljs');
    const logs = db.all(`
      SELECT l.created_at as "Date/Time", COALESCE(u.username, 'System') as "User",
             l.action_type as "Action", l.entity_type as "Entity",
             l.entity_id as "Entity ID", l.description as "Description",
             l.ip_address as "IP Address"
      FROM audit_logs l
      LEFT JOIN users u ON l.user_id = u.user_id
      WHERE l.hospital_id = ?
      ORDER BY l.created_at DESC
      LIMIT 5000
    `, req.tenantId);

    const workbook = new excel.Workbook();
    const worksheet = workbook.addWorksheet('Audit Logs');
    if (logs.length > 0) {
      worksheet.columns = Object.keys(logs[0]).map(k => ({ header: k, key: k, width: 22 }));
      worksheet.addRows(logs);
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="audit_logs.xlsx"');
    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Tenant-safe Data Backup (Hospital Admins get JSON export of their hospital ONLY; SUPER_ADMIN gets WAL-safe SQLite snapshot)
router.get('/backup', (req, res) => {
  if (req.session.role === 'SUPER_ADMIN') {
    const backupFile = db.createWalSafeBackup('admin_download');
    if (!backupFile || !fs.existsSync(backupFile)) {
      return res.status(500).json({ success: false, error: 'Failed to create WAL-safe database snapshot' });
    }
    const filename = `tpa_mitra_platform_backup_${new Date().toISOString().replace(/[:.]/g, '-')}.db`;
    return res.download(backupFile, filename);
  }

  // Hospital Admin -> isolated JSON tenant export (never exposes raw multi-tenant DB file!)
  const exportData = {
    exportedAt: new Date().toISOString(),
    hospital: db.get('SELECT * FROM hospitals WHERE hospital_id = ?', req.tenantId),
    doctors: db.all('SELECT * FROM doctors WHERE hospital_id = ?', req.tenantId),
    patients: db.all('SELECT * FROM patients WHERE hospital_id = ?', req.tenantId),
    admissions: db.all('SELECT * FROM admissions WHERE hospital_id = ?', req.tenantId),
    claims: db.all('SELECT * FROM claims WHERE hospital_id = ?', req.tenantId),
    discharges: db.all('SELECT * FROM discharges WHERE hospital_id = ?', req.tenantId),
    settlements: db.all('SELECT * FROM settlements WHERE hospital_id = ?', req.tenantId),
    payments: db.all('SELECT * FROM payments WHERE hospital_id = ?', req.tenantId),
    reconsiderations: db.all('SELECT * FROM reconsiderations WHERE hospital_id = ?', req.tenantId)
  };
  const filename = `hospital_backup_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(JSON.stringify(exportData, null, 2));
});

module.exports = router;
