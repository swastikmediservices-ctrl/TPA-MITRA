'use strict';

const express = require('express');
const router = express.Router();
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const db = require('../database/db');
const { requireAuth, requireTenantContext, ensureAdmissionOwned } = require('../middleware/auth');
const { auditMiddleware } = require('../middleware/audit');
const fileStorage = require('../services/fileStorage');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const crypto = require('crypto');

const upload = multer({
  dest: path.join(require('os').tmpdir(), 'hptpa_uploads'),
  limits: { fileSize: config.MAX_FILE_SIZE }
});

router.use(requireAuth, requireTenantContext, auditMiddleware);

router.get('/:admissionId', (req, res) => {
  const adm = ensureAdmissionOwned(req.params.admissionId, req.tenantId);
  if (!adm) return res.status(404).json({ success: false, error: 'Admission not found' });

  const docs = db.all(
    'SELECT * FROM documents WHERE admission_id = ? AND hospital_id = ? AND is_deleted = 0 ORDER BY upload_date DESC',
    req.params.admissionId, req.tenantId
  );
  res.json({ success: true, data: docs });
});

router.post('/:admissionId', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, error: 'No file uploaded' });

  try {
    const admission = db.get(
      'SELECT a.*, p.uhid FROM admissions a JOIN patients p ON a.patient_id = p.patient_id WHERE a.admission_id = ? AND a.hospital_id = ?',
      req.params.admissionId, req.tenantId
    );
    if (!admission) {
      await fs.promises.unlink(req.file.path).catch(() => {});
      return res.status(404).json({ success: false, error: 'Admission not found' });
    }

    if (!fileStorage.validateFileType(req.file.mimetype, req.file.originalname)) {
      await fs.promises.unlink(req.file.path).catch(() => {});
      return res.status(400).json({ success: false, error: 'Invalid file type' });
    }

    const category = req.body.category || 'Other';
    const storedFilename = fileStorage.sanitizeFilename(req.file.originalname);

    await fileStorage.ensurePatientFoldersAsync(admission.uhid, admission.ipd_number, admission.ipd_year, req.tenantId);
    const destPath = fileStorage.getFilePath(admission.uhid, admission.ipd_number, admission.ipd_year, category, storedFilename, req.tenantId);

    const destDir = path.dirname(destPath);
    await fs.promises.mkdir(destDir, { recursive: true }).catch(() => {});

    const hash = crypto.createHash('sha256');
    const readStream = fs.createReadStream(req.file.path);
    const checksum = await new Promise((resolve, reject) => {
      readStream.on('data', chunk => hash.update(chunk));
      readStream.on('end', () => resolve(hash.digest('hex')));
      readStream.on('error', reject);
    });

    await fs.promises.copyFile(req.file.path, destPath);
    await fs.promises.unlink(req.file.path).catch(() => {});

    const docId = uuidv4();
    db.run(`
      INSERT INTO documents (document_id, hospital_id, admission_id, category, original_filename, stored_filename, file_path, file_size, mime_type, uploaded_by, checksum)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, docId, req.tenantId, admission.admission_id, category, req.file.originalname, storedFilename, destPath, req.file.size, req.file.mimetype, req.session.userId, checksum);

    req.audit('CREATE', 'Document', docId, 'Uploaded document');
    res.json({ success: true, data: { documentId: docId } });
  } catch (err) {
    console.error('[Upload Error]', err);
    try { if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path); } catch (_) {}
    res.status(500).json({ success: false, error: 'Upload failed: ' + err.message });
  }
});

router.delete('/:documentId', (req, res) => {
  if (req.session.role !== 'ADMIN' && req.session.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ success: false, error: 'Admin only' });
  }
  const existing = db.get('SELECT document_id FROM documents WHERE document_id = ? AND hospital_id = ?', req.params.documentId, req.tenantId);
  if (!existing) return res.status(404).json({ success: false, error: 'Document not found' });

  db.run(
    'UPDATE documents SET is_deleted = 1, deleted_by = ?, deleted_at = CURRENT_TIMESTAMP WHERE document_id = ? AND hospital_id = ?',
    req.session.userId, req.params.documentId, req.tenantId
  );
  req.audit('DELETE', 'Document', req.params.documentId, 'Deleted document');
  res.json({ success: true });
});

router.get('/:documentId/download', (req, res) => {
  const doc = db.get(
    'SELECT * FROM documents WHERE document_id = ? AND hospital_id = ? AND is_deleted = 0',
    req.params.documentId, req.tenantId
  );
  if (!doc || !fs.existsSync(doc.file_path)) return res.status(404).json({ success: false, error: 'File not found' });
  res.download(doc.file_path, doc.original_filename);
});

router.get('/:documentId/preview', async (req, res) => {
  const doc = db.get(
    'SELECT * FROM documents WHERE document_id = ? AND hospital_id = ? AND is_deleted = 0',
    req.params.documentId, req.tenantId
  );
  if (!doc || !fs.existsSync(doc.file_path)) return res.status(404).json({ success: false, error: 'File not found' });

  if (req.query.print === '1' && (doc.mime_type === 'application/pdf' || doc.file_path.toLowerCase().endsWith('.pdf'))) {
    try {
      const { PDFDocument, PDFName } = require('pdf-lib');
      const existingPdfBytes = fs.readFileSync(doc.file_path);
      const pdfDoc = await PDFDocument.load(existingPdfBytes, { ignoreEncryption: true });
      const actionDict = pdfDoc.context.obj({
        S: 'JavaScript',
        JS: 'print({bUI: true, bSilent: false, bShrinkToFit: true});'
      });
      pdfDoc.catalog.set(PDFName.of('OpenAction'), actionDict);
      const pdfBytes = await pdfDoc.save({ useObjectStreams: false });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="' + path.basename(doc.file_path) + '"');
      return res.send(Buffer.from(pdfBytes));
    } catch (e) {
      console.error('Error injecting print OpenAction in document preview:', e);
    }
  }

  res.sendFile(path.resolve(doc.file_path));
});

function getPatientFolder(admission, hospitalId) {
  const latestDoc = db.get(
    'SELECT file_path FROM documents WHERE admission_id = ? AND hospital_id = ? AND is_deleted = 0 ORDER BY upload_date DESC LIMIT 1',
    admission.admission_id, hospitalId
  );
  if (latestDoc && latestDoc.file_path && fs.existsSync(latestDoc.file_path)) {
    const dir = path.dirname(latestDoc.file_path);
    const parent = path.dirname(dir);
    const categoryFolders = ['admission', 'preauthorization', 'clinical', 'investigation', 'discharge', 'settlement', 'payment', 'reconsideration', 'other'];
    if (categoryFolders.includes(path.basename(dir).toLowerCase())) {
      return parent;
    }
    return dir;
  }

  const stdPath = fileStorage.getPatientPath(admission.uhid || admission.patient_id, admission.ipd_number, admission.ipd_year, hospitalId);
  if (fs.existsSync(stdPath)) return stdPath;

  fileStorage.ensurePatientFolders(admission.uhid || admission.patient_id, admission.ipd_number, admission.ipd_year, hospitalId);
  return stdPath;
}

router.post('/open-folder/:admissionId', (req, res) => {
  const admission = db.get(
    'SELECT a.*, p.uhid, p.first_name, p.last_name FROM admissions a JOIN patients p ON a.patient_id = p.patient_id WHERE a.admission_id = ? AND a.hospital_id = ?',
    req.params.admissionId, req.tenantId
  );
  if (!admission) return res.status(404).json({ success: false, error: 'Not found' });

  const targetFolder = getPatientFolder(admission, req.tenantId);
  fileStorage.openFolderInExplorer(targetFolder);
  res.json({ success: true, data: { folderPath: targetFolder } });
});

router.post('/copy-paths/:admissionId', (req, res) => {
  const adm = ensureAdmissionOwned(req.params.admissionId, req.tenantId);
  if (!adm) return res.status(404).json({ success: false, error: 'Admission not found' });

  const { documentIds } = req.body;
  if (!documentIds || !Array.isArray(documentIds) || documentIds.length === 0) {
    return res.status(400).json({ success: false, error: 'documentIds array required' });
  }

  const docs = db.all(
    `SELECT file_path FROM documents WHERE hospital_id = ? AND admission_id = ? AND document_id IN (${documentIds.map(() => '?').join(',')})`,
    req.tenantId, req.params.admissionId, ...documentIds
  );
  res.json({ success: true, data: docs.map(d => d.file_path) });
});

router.post('/prepare-email/:admissionId', (req, res) => {
  const admission = db.get(
    'SELECT a.*, p.first_name, p.last_name, p.uhid FROM admissions a JOIN patients p ON a.patient_id = p.patient_id WHERE a.admission_id = ? AND a.hospital_id = ?',
    req.params.admissionId, req.tenantId
  );
  if (!admission) return res.status(404).json({ success: false, error: 'Admission not found' });

  const { documentIds } = req.body || {};
  const ids = Array.isArray(documentIds) ? documentIds : [];
  const docs = ids.length > 0
    ? db.all(
        `SELECT document_id, original_filename, file_path, category, file_size FROM documents WHERE hospital_id = ? AND admission_id = ? AND document_id IN (${ids.map(() => '?').join(',')})`,
        req.tenantId, req.params.admissionId, ...ids
      )
    : [];

  const targetFolder = getPatientFolder(admission, req.tenantId);

  res.json({
    success: true,
    data: {
      subject: `Documents for IPD: ${admission.ipd_number} - ${admission.first_name} ${admission.last_name || ''}`,
      body: `Please find attached the documents for UHID: ${admission.uhid}, IPD: ${admission.ipd_number}`,
      folderPath: targetFolder,
      attachments: docs
    }
  });
});

module.exports = router;
