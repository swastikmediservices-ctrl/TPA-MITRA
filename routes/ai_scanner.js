'use strict';

const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { exec } = require('child_process');
const multer = require('multer');
const aiHelper = require('../services/aiHelper');
const fileStorage = require('../services/fileStorage');
const config = require('../config');

function resolveSafeTenantFolder(universalDir, rawFolderName) {
  if (!rawFolderName || typeof rawFolderName !== 'string') return null;
  const safeFolder = path.basename(rawFolderName.trim());
  if (!safeFolder || safeFolder === '.' || safeFolder === '..') return null;
  const targetDir = path.resolve(universalDir, safeFolder);
  if (!fileStorage.safePathInside(universalDir, targetDir) || targetDir === path.resolve(universalDir)) {
    return null;
  }
  return { safeFolder, targetDir };
}

module.exports = function (router, db) {
  const storage = multer.diskStorage({
    destination: function (req, file, cb) {
      const universalDir = fileStorage.getUniversalScannerDir(req.tenantId);
      const rawFolder = req.body.folderName || req.query.folderName;
      const resolved = resolveSafeTenantFolder(universalDir, rawFolder);
      if (!resolved) return cb(new Error('Valid folder name is required'), null);

      if (!fs.existsSync(resolved.targetDir)) {
        fs.mkdirSync(resolved.targetDir, { recursive: true });
      }
      cb(null, resolved.targetDir);
    },
    filename: function (req, file, cb) {
      cb(null, path.basename(file.originalname || 'scan.pdf'));
    }
  });

  const upload = multer({
    storage,
    limits: { fileSize: config.MAX_FILE_SIZE }
  });

  router.get('/scanner/check-folder', (req, res) => {
    try {
      const universalDir = fileStorage.getUniversalScannerDir(req.tenantId);
      const resolved = resolveSafeTenantFolder(universalDir, req.query.name);
      if (!resolved) return res.json({ exists: false });
      res.json({ exists: fs.existsSync(resolved.targetDir) });
    } catch (e) {
      res.status(500).json({ success: false, message: e.message });
    }
  });

  router.post('/scanner/launch', (req, res) => {
    try {
      if (process.platform === 'win32') {
        exec('start wiaacmgr || start microsoft.windows.scan:', () => {});
        return res.json({ success: true, message: 'Scanner launch initiated' });
      }
      res.json({
        success: false,
        message: 'Direct hardware scanner launch is available on Windows desktop. On Cloud/Web, please use Upload PC or Mobile QR upload.'
      });
    } catch (e) {
      res.status(500).json({ success: false, message: e.message });
    }
  });

  router.post('/scanner/save', (req, res) => {
    try {
      const { folderName, fileName } = req.body || {};
      const universalDir = fileStorage.getUniversalScannerDir(req.tenantId);
      const resolved = resolveSafeTenantFolder(universalDir, folderName);
      if (!resolved) return res.status(400).json({ success: false, message: 'Valid folder name required' });

      if (!fs.existsSync(resolved.targetDir)) {
        fs.mkdirSync(resolved.targetDir, { recursive: true });
      }
      const finalFileName = fileName ? path.basename(fileName) : `Scanned_Doc_${Date.now()}.pdf`;
      fs.writeFileSync(path.join(resolved.targetDir, finalFileName), 'Scanned PDF Content');
      res.json({ success: true, folderName: resolved.safeFolder, fileName: finalFileName });
    } catch (e) {
      res.status(500).json({ success: false, message: e.message });
    }
  });

  router.post('/scanner/upload', (req, res) => {
    upload.any()(req, res, (err) => {
      if (err) {
        return res.status(400).json({ success: false, message: err.message || 'File upload error' });
      }
      const uploadedFiles = req.files || (req.file ? [req.file] : []);
      if (uploadedFiles.length === 0) {
        return res.status(400).json({ success: false, message: 'No files uploaded' });
      }
      res.json({
        success: true,
        message: `${uploadedFiles.length} file(s) uploaded successfully`,
        fileName: uploadedFiles[0].originalname,
        files: uploadedFiles.map(f => f.originalname)
      });
    });
  });

  router.post('/scanner/create-folder', (req, res) => {
    try {
      const universalDir = fileStorage.getUniversalScannerDir(req.tenantId);
      const resolved = resolveSafeTenantFolder(universalDir, req.body && req.body.folderName);
      if (!resolved) return res.status(400).json({ success: false, message: 'Valid folder name required' });

      if (!fs.existsSync(resolved.targetDir)) {
        fs.mkdirSync(resolved.targetDir, { recursive: true });
      }
      res.json({ success: true, folderName: resolved.safeFolder });
    } catch (e) {
      res.status(500).json({ success: false, message: e.message });
    }
  });

  router.get('/scanner/folders', (req, res) => {
    try {
      const universalDir = fileStorage.getUniversalScannerDir(req.tenantId);
      if (!fs.existsSync(universalDir)) return res.json({ success: true, folders: [] });
      const folders = fs.readdirSync(universalDir, { withFileTypes: true })
        .filter(dirent => dirent.isDirectory())
        .map(dirent => dirent.name);
      res.json({ success: true, folders });
    } catch (e) {
      res.status(500).json({ success: false, message: e.message });
    }
  });

  router.get('/scanner/folders/:folderName/files', (req, res) => {
    try {
      const universalDir = fileStorage.getUniversalScannerDir(req.tenantId);
      const resolved = resolveSafeTenantFolder(universalDir, req.params.folderName);
      if (!resolved || !fs.existsSync(resolved.targetDir)) {
        return res.json({ success: true, files: [] });
      }
      const files = fs.readdirSync(resolved.targetDir, { withFileTypes: true })
        .filter(dirent => dirent.isFile())
        .map(dirent => ({ name: dirent.name, path: path.join(resolved.safeFolder, dirent.name) }));
      res.json({ success: true, files });
    } catch (e) {
      res.status(500).json({ success: false, message: e.message });
    }
  });

  router.post('/scanner/explorer/delete', (req, res) => {
    try {
      const universalDir = fileStorage.getUniversalScannerDir(req.tenantId);
      const { type, path: targetPath } = req.body || {};
      if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim() || targetPath.trim() === '.' || targetPath.trim() === '/') {
        return res.status(400).json({ success: false, message: 'Valid path is required' });
      }
      const safePath = path.normalize(targetPath.trim()).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.resolve(universalDir, safePath);

      if (!fileStorage.safePathInside(universalDir, fullPath) || fullPath === path.resolve(universalDir)) {
        return res.status(403).json({ success: false, message: 'Forbidden: Invalid delete target' });
      }

      if (fs.existsSync(fullPath)) {
        if (type === 'folder') {
          fs.rmSync(fullPath, { recursive: true, force: true });
        } else {
          fs.unlinkSync(fullPath);
        }
        return res.json({ success: true, message: `${type === 'folder' ? 'Folder' : 'File'} deleted successfully` });
      }
      res.json({ success: true, message: 'Item already deleted or not found' });
    } catch (e) {
      console.error('Delete error in /scanner/explorer/delete:', e);
      res.status(500).json({ success: false, message: e.message });
    }
  });

  router.delete('/scanner/folders/:folderName', (req, res) => {
    try {
      const universalDir = fileStorage.getUniversalScannerDir(req.tenantId);
      const resolved = resolveSafeTenantFolder(universalDir, req.params.folderName);
      if (!resolved) return res.status(400).json({ success: false, message: 'Valid folder name is required' });

      if (fs.existsSync(resolved.targetDir)) {
        fs.rmSync(resolved.targetDir, { recursive: true, force: true });
      }
      res.json({ success: true, message: 'Folder deleted successfully' });
    } catch (e) {
      res.status(500).json({ success: false, message: e.message });
    }
  });

  router.post('/scanner/transfer', (req, res) => {
    try {
      const { admission_id, folderName } = req.body || {};
      if (!admission_id || !folderName) {
        return res.status(400).json({ success: false, message: 'Missing parameters' });
      }

      const admission = db.get(
        'SELECT a.*, p.uhid FROM admissions a JOIN patients p ON a.patient_id = p.patient_id WHERE a.admission_id = ? AND a.hospital_id = ?',
        admission_id, req.tenantId
      );
      if (!admission) {
        return res.status(404).json({ success: false, message: 'Admission not found for your hospital' });
      }

      const universalDir = fileStorage.getUniversalScannerDir(req.tenantId);
      const resolved = resolveSafeTenantFolder(universalDir, folderName);
      if (!resolved || !fs.existsSync(resolved.targetDir)) {
        return res.status(404).json({ success: false, message: 'Source scanner folder not found' });
      }

      fileStorage.ensurePatientFolders(admission.uhid, admission.ipd_number, admission.ipd_year, req.tenantId);
      const targetDir = path.join(
        fileStorage.getPatientPath(admission.uhid, admission.ipd_number, admission.ipd_year, req.tenantId),
        'Admission'
      );

      const files = fs.readdirSync(resolved.targetDir);
      for (const file of files) {
        const srcFile = path.join(resolved.targetDir, file);
        const destFile = path.join(targetDir, file);
        if (fs.statSync(srcFile).isFile()) {
          fs.copyFileSync(srcFile, destFile);
          const docId = uuidv4();
          db.run(`
            INSERT INTO documents (
              document_id, hospital_id, admission_id, category, original_filename, stored_filename,
              file_path, file_size, mime_type, uploaded_by
            ) VALUES (?, ?, ?, 'Admission', ?, ?, ?, ?, 'application/pdf', ?)
          `, docId, req.tenantId, admission_id, file, file, destFile, fs.statSync(destFile).size, req.session.userId);
        }
      }
      res.json({ success: true, message: 'Files transferred successfully' });
    } catch (e) {
      res.status(500).json({ success: false, message: e.message });
    }
  });

  router.post('/scanner/autofill', async (req, res) => {
    let apiKey = null;
    try {
      const { folderName, fileNames, targetInsurer } = req.body || {};
      const setting = db.get(
        "SELECT setting_value FROM system_settings WHERE hospital_id = ? AND setting_key = 'gemini_api_key'",
        req.tenantId
      );
      apiKey = (setting && setting.setting_value && setting.setting_value.trim()) || process.env.GEMINI_API_KEY || null;

      if (!apiKey) {
        return res.json({
          success: true,
          data: getFallbackData(),
          realAi: false,
          message: 'Hospital Admin has not configured the AI API Key. Using sample preview data.'
        });
      }

      const universalDir = fileStorage.getUniversalScannerDir(req.tenantId);
      const resolved = resolveSafeTenantFolder(universalDir, folderName);
      if (!resolved || !fs.existsSync(resolved.targetDir)) {
        return res.status(404).json({ success: false, message: 'Scanner folder not found' });
      }

      const genAI = new GoogleGenerativeAI(apiKey);
      const model = genAI.getGenerativeModel({ model: 'gemini-3.5-flash-lite' });

      const fileParts = [];
      for (const f of (fileNames || [])) {
        const safeName = path.basename(String(f));
        const filePath = path.join(resolved.targetDir, safeName);
        if (fs.existsSync(filePath)) {
          const ext = path.extname(safeName).toLowerCase();
          let mimeType = 'application/pdf';
          if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
          else if (ext === '.png') mimeType = 'image/png';
          else if (ext === '.webp') mimeType = 'image/webp';

          fileParts.push({
            inlineData: {
              data: fs.readFileSync(filePath).toString('base64'),
              mimeType
            }
          });
        }
      }

      if (fileParts.length === 0) {
        return res.status(400).json({ success: false, message: 'Could not read any of the selected files' });
      }

      const prompt = `You are a medical data extraction AI for an Indian Hospital TPA Desk.
Target Insurance Company/TPA: ${targetInsurer || 'Any'}
Study the attached documents and extract the relevant information into a precise JSON object matching exactly these keys (these correspond to HTML input IDs):
- patFirstName (string)
- patLastName (string)
- patGender (Male/Female/Other)
- patDob (string, ONLY YYYY-MM-DD format, if available)
- patAgeYears (number)
- patContact (10 digits string)
- patAttendantName (string)
- patAttendantContact (10 digits string)
- patAddress (string)
- patUhid (string, if available)
- patIpdNumber (string, if available)
- patInsuredId (string, member ID)
- patPolicyNo (string, Policy/Corporate name)
- clinIllness (string, Presenting complaints / Illness)
- clinDiagnosis (string, Provisional/Final Diagnosis. If multiple, separate by commas)
- clinDuration (number, duration of ailment in days)

DO NOT EXTRACT EXPENSES OR COSTS (No Room, Invest, Meds, etc.). Just leave them out or null.
If you cannot find a value, use null or an empty string. Output ONLY raw JSON, no markdown formatting blocks.`;

      const result = await aiHelper.generateContentWithRetry(model, [prompt, ...fileParts]);
      let text = result.response.text()
        .replace(/```json/g, '')
        .replace(/```/g, '')
        .trim();

      try {
        const extractedData = JSON.parse(text);
        res.json({ success: true, data: extractedData, realAi: true });
      } catch (_) {
        res.status(500).json({ success: false, message: 'AI returned invalid data format' });
      }
    } catch (e) {
      if (apiKey) {
        res.status(500).json({ success: false, message: e.message });
      } else {
        res.json({
          success: true,
          data: getFallbackData(),
          realAi: false,
          message: 'API failed: ' + e.message + '. Using sample data.'
        });
      }
    }
  });

  function getFallbackData() {
    return {
      patFirstName: 'Rahul',
      patLastName: 'Sharma',
      patGender: 'Male',
      patDob: '1985-06-15',
      patAgeYears: 41,
      patContact: '9876543210',
      patAttendantName: 'Priya Sharma',
      patAttendantContact: '9876543211',
      patAddress: '123, MG Road, Mumbai',
      patUhid: 'UHID-12345',
      patIpdNumber: 'IPD-67890',
      patInsuredId: 'INS-111222',
      patPolicyNo: 'POL-333444',
      clinIllness: 'Fever and Cough',
      clinDiagnosis: 'Viral Infection',
      clinTreatmentLine: 'Conservative Management'
    };
  }
};
