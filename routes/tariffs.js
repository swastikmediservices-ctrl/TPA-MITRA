'use strict';

const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const ExcelJS = require('exceljs');
const db = require('../database/db');
const config = require('../config');
const fileStorage = require('../services/fileStorage');
const { requireAuth, requireAdmin, requireTenantContext } = require('../middleware/auth');
const { auditMiddleware } = require('../middleware/audit');

router.use(requireAuth, requireTenantContext, auditMiddleware);

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = fileStorage.getTenantTariffsDir(req.tenantId);
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeName = `tariff_${Date.now()}_${uuidv4().substring(0, 8)}${ext}`;
    cb(null, safeName);
  }
});

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  if (['.pdf', '.xlsx', '.xls'].includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file format. Only PDF (.pdf) and Excel (.xlsx, .xls) files are supported for tariffs.'));
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: config.MAX_FILE_SIZE || 26214400 }
});

// 1. GET /api/tariffs — List tariffs for current hospital
router.get('/', requireAdmin, (req, res) => {
  const insurerId = req.query.insurer_id;
  const q = req.query.q ? req.query.q.trim().toLowerCase() : '';

  let sql = `
    SELECT t.tariff_id, t.insurer_id, t.title, t.file_name, t.original_name,
           t.file_type, t.file_size, t.is_active, t.upload_date, t.uploaded_by,
           i.name as insurer_name, i.type as insurer_type,
           u.full_name as uploaded_by_name, u.username as uploaded_by_username
    FROM tariff_documents t
    JOIN insurers i ON t.insurer_id = i.insurer_id
    LEFT JOIN users u ON t.uploaded_by = u.user_id
    WHERE t.hospital_id = ?
  `;
  const params = [req.tenantId];

  if (insurerId) {
    sql += ' AND t.insurer_id = ?';
    params.push(insurerId);
  }
  sql += ' ORDER BY i.name ASC, t.upload_date DESC';

  const rows = db.all(sql, ...params);
  const filtered = q
    ? rows.filter(r =>
        (r.title && r.title.toLowerCase().includes(q)) ||
        r.original_name.toLowerCase().includes(q) ||
        r.insurer_name.toLowerCase().includes(q)
      )
    : rows;

  res.json({ success: true, data: filtered });
});

// 2. GET /api/tariffs/insurer/:insurerId — Active tariffs for an insurer in current hospital
router.get('/insurer/:insurerId', (req, res) => {
  const insurer = db.get(
    'SELECT insurer_id, name, type FROM insurers WHERE insurer_id = ? AND (hospital_id IS NULL OR hospital_id = ?)',
    req.params.insurerId, req.tenantId
  );
  if (!insurer) {
    return res.status(404).json({ success: false, error: 'Insurance Company not found' });
  }

  const tariffs = db.all(`
    SELECT tariff_id, insurer_id, title, original_name, file_type, file_size, upload_date
    FROM tariff_documents
    WHERE hospital_id = ? AND insurer_id = ? AND is_active = 1
    ORDER BY upload_date DESC
  `, req.tenantId, req.params.insurerId);

  res.json({ success: true, data: { insurer, tariffs } });
});

// 3. POST /api/tariffs/upload — Upload a new tariff file (Admin only)
router.post('/upload', requireAdmin, (req, res) => {
  upload.single('tariffFile')(req, res, (err) => {
    if (err) return res.status(400).json({ success: false, error: err.message });
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Please select a PDF or Excel tariff file to upload.' });
    }

    const { insurer_id, title } = req.body;
    if (!insurer_id || String(insurer_id).trim() === '') {
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(400).json({ success: false, error: 'Insurance Company selection is mandatory.' });
    }

    const insurer = db.get(
      'SELECT insurer_id, name FROM insurers WHERE insurer_id = ? AND (hospital_id IS NULL OR hospital_id = ?)',
      insurer_id, req.tenantId
    );
    if (!insurer) {
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(404).json({ success: false, error: 'Selected Insurance Company does not exist.' });
    }

    const ext = path.extname(req.file.originalname).toLowerCase();
    const fileType = ext === '.pdf' ? 'PDF' : 'EXCEL';
    const tariffId = uuidv4();
    const docTitle = (title && title.trim()) ? title.trim() : path.basename(req.file.originalname, ext);

    try {
      db.run(`
        INSERT INTO tariff_documents (
          tariff_id, hospital_id, insurer_id, title, file_name, original_name,
          file_type, file_size, file_path, is_active, uploaded_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      `, tariffId, req.tenantId, insurer_id, docTitle, req.file.filename, req.file.originalname,
         fileType, req.file.size, req.file.path, req.session.userId);

      req.audit('CREATE', 'Tariff', tariffId, `Uploaded ${fileType} tariff "${docTitle}" for ${insurer.name}`);

      res.status(201).json({
        success: true,
        message: 'Tariff document uploaded and mapped successfully.',
        data: { tariffId, title: docTitle, fileType, originalName: req.file.originalname, insurerName: insurer.name }
      });
    } catch (dbErr) {
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      console.error('[Tariff Upload Error]', dbErr);
      res.status(500).json({ success: false, error: 'Failed to record tariff document in database.' });
    }
  });
});

// 4. GET /api/tariffs/view/:tariffId
router.get('/view/:tariffId', (req, res) => {
  const doc = db.get('SELECT * FROM tariff_documents WHERE tariff_id = ? AND hospital_id = ?', req.params.tariffId, req.tenantId);
  if (!doc) return res.status(404).send('Tariff document not found');

  if (req.session.role !== 'ADMIN' && req.session.role !== 'SUPER_ADMIN' && !doc.is_active) {
    return res.status(403).send('This tariff document is currently inactive.');
  }
  if (!fs.existsSync(doc.file_path)) {
    return res.status(404).send('Tariff physical file is missing from storage.');
  }

  if (doc.file_type === 'PDF') {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(doc.original_name)}"`);
    fs.createReadStream(doc.file_path).pipe(res);
  } else {
    res.download(doc.file_path, doc.original_name);
  }
});

// 5. GET /api/tariffs/download/:tariffId
router.get('/download/:tariffId', (req, res) => {
  const doc = db.get('SELECT * FROM tariff_documents WHERE tariff_id = ? AND hospital_id = ?', req.params.tariffId, req.tenantId);
  if (!doc) return res.status(404).json({ success: false, error: 'Tariff document not found' });

  if (req.session.role !== 'ADMIN' && req.session.role !== 'SUPER_ADMIN' && !doc.is_active) {
    return res.status(403).json({ success: false, error: 'This tariff document is currently inactive.' });
  }
  if (!fs.existsSync(doc.file_path)) {
    return res.status(404).json({ success: false, error: 'Tariff physical file is missing from storage.' });
  }
  res.download(doc.file_path, doc.original_name);
});

// 6. GET /api/tariffs/preview-excel/:tariffId
router.get('/preview-excel/:tariffId', async (req, res) => {
  try {
    const doc = db.get('SELECT * FROM tariff_documents WHERE tariff_id = ? AND hospital_id = ?', req.params.tariffId, req.tenantId);
    if (!doc) return res.status(404).json({ success: false, error: 'Tariff document not found' });
    if (doc.file_type !== 'EXCEL') return res.status(400).json({ success: false, error: 'Not an Excel document' });
    if (!fs.existsSync(doc.file_path)) {
      return res.status(404).json({ success: false, error: 'Tariff physical file is missing from storage.' });
    }

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(doc.file_path);

    const sheets = [];
    workbook.eachSheet((worksheet) => {
      const rows = [];
      let rowCount = 0;
      worksheet.eachRow({ includeEmpty: false }, (row) => {
        if (rowCount < 250) {
          const values = [];
          row.eachCell({ includeEmpty: true }, (cell) => {
            let val = cell.value;
            if (val && typeof val === 'object' && val.text) val = val.text;
            if (val && typeof val === 'object' && val.result) val = val.result;
            values.push(val != null ? String(val) : '');
          });
          rows.push(values);
          rowCount++;
        }
      });
      sheets.push({ sheetName: worksheet.name, totalRows: worksheet.rowCount, previewRows: rows });
    });

    res.json({ success: true, data: { docTitle: doc.title, originalName: doc.original_name, sheets } });
  } catch (err) {
    console.error('[Excel Preview Error]', err);
    res.status(500).json({ success: false, error: 'Failed to parse Excel workbook: ' + err.message });
  }
});

// 7. PATCH /api/tariffs/:tariffId/toggle
router.patch('/:tariffId/toggle', requireAdmin, (req, res) => {
  const doc = db.get('SELECT * FROM tariff_documents WHERE tariff_id = ? AND hospital_id = ?', req.params.tariffId, req.tenantId);
  if (!doc) return res.status(404).json({ success: false, error: 'Tariff document not found' });

  const newStatus = doc.is_active ? 0 : 1;
  db.run('UPDATE tariff_documents SET is_active = ? WHERE tariff_id = ? AND hospital_id = ?', newStatus, req.params.tariffId, req.tenantId);
  req.audit('UPDATE', 'Tariff', doc.tariff_id, `Changed status of tariff "${doc.title}" to ${newStatus ? 'ACTIVE' : 'INACTIVE'}`);

  res.json({ success: true, message: `Tariff marked as ${newStatus ? 'Active' : 'Inactive'}.`, data: { is_active: newStatus } });
});

// 8. DELETE /api/tariffs/:tariffId
router.delete('/:tariffId', requireAdmin, (req, res) => {
  const doc = db.get('SELECT * FROM tariff_documents WHERE tariff_id = ? AND hospital_id = ?', req.params.tariffId, req.tenantId);
  if (!doc) return res.status(404).json({ success: false, error: 'Tariff document not found' });

  db.run('DELETE FROM tariff_documents WHERE tariff_id = ? AND hospital_id = ?', req.params.tariffId, req.tenantId);
  if (fs.existsSync(doc.file_path)) {
    try { fs.unlinkSync(doc.file_path); } catch (_) {}
  }

  req.audit('DELETE', 'Tariff', doc.tariff_id, `Deleted tariff "${doc.title}" (${doc.original_name})`);
  res.json({ success: true, message: 'Tariff document deleted successfully.' });
});

module.exports = router;
