'use strict';

const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const db = require('../database/db');
const { requireAuth, requireTenantContext, requireAdmin } = require('../middleware/auth');

router.use(requireAuth, requireTenantContext);

const ALLOWED_TENANT_SETTING_KEYS = new Set([
  'gemini_api_key',
  'app_name',
  'default_language',
  'hospital_banner_text',
  'auto_preauth_template',
  'email_signature'
]);

router.get('/', (req, res) => {
  try {
    const rows = db.all(
      'SELECT setting_key, setting_value FROM system_settings WHERE hospital_id = ?',
      req.tenantId
    );
    const data = {};
    for (const s of rows) {
      // Mask sensitive API key for non-admin operators
      if (s.setting_key === 'gemini_api_key' && req.session.role !== 'ADMIN' && req.session.role !== 'SUPER_ADMIN') {
        data[s.setting_key] = s.setting_value ? 'Configured' : '';
      } else {
        data[s.setting_key] = s.setting_value;
      }
    }
    res.json({ success: true, data });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/', requireAdmin, (req, res) => {
  try {
    const { key, value } = req.body || {};
    if (!key || !ALLOWED_TENANT_SETTING_KEYS.has(String(key))) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or restricted setting key for hospital tenant'
      });
    }

    const existing = db.get(
      'SELECT setting_id FROM system_settings WHERE hospital_id = ? AND setting_key = ?',
      req.tenantId,
      key
    );

    if (existing) {
      db.run(
        'UPDATE system_settings SET setting_value = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE setting_id = ?',
        value != null ? String(value) : '', req.session.userId, existing.setting_id
      );
    } else {
      db.run(
        "INSERT INTO system_settings (setting_id, hospital_id, setting_key, setting_value, setting_type, updated_by) VALUES (?, ?, ?, ?, 'TEXT', ?)",
        uuidv4(), req.tenantId, key, value != null ? String(value) : '', req.session.userId
      );
    }
    res.json({ success: true, message: 'Saved successfully' });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

module.exports = router;
