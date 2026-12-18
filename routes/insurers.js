'use strict';

const express = require('express');
const router = express.Router();
const db = require('../database/db');
const { requireAuth, requireTenantContext } = require('../middleware/auth');

router.use(requireAuth, requireTenantContext);

// GET /api/insurers — List shared master + hospital-custom insurers with per-hospital empanelment overrides
router.get('/', (req, res) => {
  const insurers = db.all(
    `SELECT i.insurer_id, i.hospital_id, i.name, i.type,
            COALESCE(NULLIF(ihe.empanelment_id, ''), i.empanelment_id) as empanelment_id,
            COALESCE(NULLIF(ihe.portal_url, ''), i.portal_url) as portal_url,
            COALESCE(NULLIF(ihe.portal_email, ''), i.portal_email) as portal_email,
            COALESCE(NULLIF(ihe.submission_notes, ''), i.submission_notes) as submission_notes
     FROM insurers i
     LEFT JOIN insurer_hospital_empanelments ihe
       ON ihe.insurer_id = i.insurer_id AND ihe.hospital_id = ?
     WHERE i.is_active = 1
       AND (i.hospital_id IS NULL OR i.hospital_id = ?)
       AND COALESCE(ihe.is_active, 1) = 1
     ORDER BY i.name ASC`,
    req.tenantId,
    req.tenantId
  );
  res.json({ success: true, data: insurers });
});

// GET /api/insurers/:id — Get single insurer accessible to current hospital
router.get('/:id', (req, res) => {
  const insurer = db.get(
    `SELECT i.*,
            COALESCE(NULLIF(ihe.empanelment_id, ''), i.empanelment_id) as empanelment_id,
            COALESCE(NULLIF(ihe.portal_url, ''), i.portal_url) as portal_url,
            COALESCE(NULLIF(ihe.portal_email, ''), i.portal_email) as portal_email,
            COALESCE(NULLIF(ihe.submission_notes, ''), i.submission_notes),
            COALESCE(ihe.custom_fields, i.custom_fields) as custom_fields
     FROM insurers i
     LEFT JOIN insurer_hospital_empanelments ihe
       ON ihe.insurer_id = i.insurer_id AND ihe.hospital_id = ?
     WHERE i.insurer_id = ? AND (i.hospital_id IS NULL OR i.hospital_id = ?)`,
    req.tenantId,
    req.params.id,
    req.tenantId
  );
  if (!insurer) return res.status(404).json({ success: false, error: 'Insurer not found' });
  res.json({ success: true, data: insurer });
});

module.exports = router;
