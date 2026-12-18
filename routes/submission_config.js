'use strict';

const express = require('express');
const router = express.Router();
const db = require('../database/db');
const { requireAdmin, requireAuth, requireTenantContext } = require('../middleware/auth');
const { v4: uuidv4 } = require('uuid');

router.use(requireAuth, requireTenantContext);

// --- Email Configurations (per hospital) ---
router.get('/email', (req, res) => {
  const configs = db.all('SELECT * FROM email_configurations WHERE hospital_id = ?', req.tenantId);
  res.json({ success: true, data: configs });
});

router.post('/email', requireAdmin, (req, res) => {
  const { insurer_id, recipient_email, cc_email, bcc_email, subject_template, body_template, remarks } = req.body;
  const config_id = uuidv4();
  db.run(
    'INSERT INTO email_configurations (config_id, hospital_id, insurer_id, recipient_email, cc_email, bcc_email, subject_template, body_template, remarks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    config_id, req.tenantId, insurer_id, recipient_email, cc_email, bcc_email, subject_template, body_template, remarks
  );
  res.json({ success: true, data: { config_id } });
});

router.put('/email/:id', requireAdmin, (req, res) => {
  const { recipient_email, cc_email, bcc_email, subject_template, body_template, is_active, remarks } = req.body;
  const resUp = db.run(
    'UPDATE email_configurations SET recipient_email = ?, cc_email = ?, bcc_email = ?, subject_template = ?, body_template = ?, is_active = ?, remarks = ?, updated_at = CURRENT_TIMESTAMP WHERE config_id = ? AND hospital_id = ?',
    recipient_email, cc_email, bcc_email, subject_template, body_template, is_active, remarks, req.params.id, req.tenantId
  );
  if (resUp.changes === 0) return res.status(404).json({ success: false, error: 'Configuration not found' });
  res.json({ success: true });
});

router.delete('/email/:id', requireAdmin, (req, res) => {
  const resDel = db.run('DELETE FROM email_configurations WHERE config_id = ? AND hospital_id = ?', req.params.id, req.tenantId);
  if (resDel.changes === 0) return res.status(404).json({ success: false, error: 'Configuration not found' });
  res.json({ success: true });
});

// --- Portal Master (shared catalog + hospital-specific portals) ---
router.get('/portal', (req, res) => {
  const portals = db.all('SELECT * FROM portal_master WHERE hospital_id IS NULL OR hospital_id = ?', req.tenantId);
  res.json({ success: true, data: portals });
});

router.get('/portal/insurer/:insurer_id', (req, res) => {
  const portal = db.get(
    'SELECT * FROM portal_master WHERE insurer_id = ? AND is_active = 1 AND (hospital_id = ? OR hospital_id IS NULL) ORDER BY (hospital_id IS NOT NULL) DESC LIMIT 1',
    req.params.insurer_id, req.tenantId
  );
  res.json({ success: true, data: portal || null });
});

router.post('/portal', requireAdmin, (req, res) => {
  const { insurer_id, portal_name, portal_url, login_url, browser_type, portal_type, remarks } = req.body;
  const portal_id = uuidv4();
  db.run(
    'INSERT INTO portal_master (portal_id, hospital_id, insurer_id, portal_name, portal_url, login_url, browser_type, portal_type, remarks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    portal_id, req.tenantId, insurer_id, portal_name, portal_url, login_url, browser_type, portal_type, remarks
  );
  res.json({ success: true, data: { portal_id } });
});

router.put('/portal/:id', requireAdmin, (req, res) => {
  const { portal_name, portal_url, login_url, browser_type, portal_type, is_active, remarks } = req.body;
  const resUp = db.run(
    'UPDATE portal_master SET portal_name = ?, portal_url = ?, login_url = ?, browser_type = ?, portal_type = ?, is_active = ?, remarks = ?, updated_at = CURRENT_TIMESTAMP WHERE portal_id = ? AND hospital_id = ?',
    portal_name, portal_url, login_url, browser_type, portal_type, is_active, remarks, req.params.id, req.tenantId
  );
  if (resUp.changes === 0) return res.status(403).json({ success: false, error: 'Portal not found or cannot edit global master portal' });
  res.json({ success: true });
});

router.delete('/portal/:id', requireAdmin, (req, res) => {
  const resDel = db.run('DELETE FROM portal_master WHERE portal_id = ? AND hospital_id = ?', req.params.id, req.tenantId);
  if (resDel.changes === 0) return res.status(403).json({ success: false, error: 'Portal not found or cannot delete global master portal' });
  res.json({ success: true });
});

// --- Portal Network / IP Config (per hospital) ---
router.get('/network', (req, res) => {
  const networks = db.all('SELECT * FROM portal_network_config WHERE hospital_id = ?', req.tenantId);
  res.json({ success: true, data: networks });
});

router.post('/network', requireAdmin, (req, res) => {
  const { portal_id, location_name, ip_address, port, protocol, remarks } = req.body;
  const network_id = uuidv4();
  db.run(
    'INSERT INTO portal_network_config (network_id, hospital_id, portal_id, location_name, ip_address, port, protocol, remarks) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    network_id, req.tenantId, portal_id, location_name, ip_address, port, protocol, remarks
  );
  res.json({ success: true, data: { network_id } });
});

router.put('/network/:id', requireAdmin, (req, res) => {
  const { location_name, ip_address, port, protocol, is_active, remarks } = req.body;
  const resUp = db.run(
    'UPDATE portal_network_config SET location_name = ?, ip_address = ?, port = ?, protocol = ?, is_active = ?, remarks = ? WHERE network_id = ? AND hospital_id = ?',
    location_name, ip_address, port, protocol, is_active, remarks, req.params.id, req.tenantId
  );
  if (resUp.changes === 0) return res.status(404).json({ success: false, error: 'Network configuration not found' });
  res.json({ success: true });
});

router.delete('/network/:id', requireAdmin, (req, res) => {
  db.run('DELETE FROM portal_network_config WHERE network_id = ? AND hospital_id = ?', req.params.id, req.tenantId);
  res.json({ success: true });
});

// --- Submission Logs (Communication History per hospital) ---
router.get('/logs', (req, res) => {
  const logs = db.all('SELECT * FROM insurance_communications WHERE hospital_id = ? ORDER BY created_at DESC', req.tenantId);
  res.json({ success: true, data: logs });
});

router.get('/logs/admission/:id', (req, res) => {
  const admission = db.get(
    'SELECT p.uhid, a.ipd_number FROM admissions a JOIN patients p ON a.patient_id = p.patient_id WHERE a.admission_id = ? AND a.hospital_id = ?',
    req.params.id, req.tenantId
  );
  if (!admission) return res.status(404).json({ success: false, error: 'Admission not found' });
  const logs = db.all(
    'SELECT * FROM insurance_communications WHERE hospital_id = ? AND ipd_number = ? ORDER BY created_at DESC',
    req.tenantId, admission.ipd_number
  );
  res.json({ success: true, data: logs });
});

router.post('/logs', (req, res) => {
  const { patient_id, uhid, ipd_number, insurer_id, submission_mode, communication_type, document_ids } = req.body;
  const result = db.run(
    'INSERT INTO insurance_communications (hospital_id, patient_id, uhid, ipd_number, insurer_id, submission_mode, communication_type, document_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    req.tenantId, patient_id, uhid, ipd_number, insurer_id, submission_mode, communication_type, document_ids
  );
  res.json({ success: true, data: { id: result.lastInsertRowid } });
});

module.exports = router;
