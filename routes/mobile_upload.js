'use strict';

const express = require('express');
const router = express.Router();
const os = require('os');
const { v4: uuidv4 } = require('uuid');
const QRCode = require('qrcode');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const fileStorage = require('../services/fileStorage');
const config = require('../config');
const { requireAuth, requireTenantContext } = require('../middleware/auth');

const activeSessions = {};

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const session = activeSessions[req.params.sessionId];
    if (!session) {
      return cb(new Error('Invalid or expired upload session'), null);
    }
    const safeFolder = String(session.folderName || 'Mobile_Scan')
      .replace(/[^a-zA-Z0-9 _.-]/g, '')
      .trim() || 'Mobile_Scan';
    const universalDir = fileStorage.getUniversalScannerDir(session.hospitalId);
    const targetDir = path.join(universalDir, safeFolder);
    if (!fileStorage.safePathInside(universalDir, targetDir)) {
      return cb(new Error('Invalid destination folder path'), null);
    }
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    cb(null, targetDir);
  },
  filename: function (req, file, cb) {
    cb(null, fileStorage.sanitizeFilename(file.originalname || 'scan.jpg'));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: config.MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    if (fileStorage.validateFileType(file.mimetype, file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Allowed: PDF, JPG, PNG'));
    }
  }
});

router.post('/session/create', requireAuth, requireTenantContext, async (req, res) => {
  const { folderName } = req.body || {};
  const cleanFolder = String(folderName || '').replace(/[^a-zA-Z0-9 _.-]/g, '').trim();
  if (!cleanFolder) {
    return res.status(400).json({ success: false, message: 'Folder name is required' });
  }

  const sessionId = uuidv4();
  activeSessions[sessionId] = {
    status: 'waiting',
    hospitalId: req.tenantId,
    folderName: cleanFolder,
    timestamp: Date.now()
  };

  let baseUrl = config.PUBLIC_URL ? config.PUBLIC_URL.replace(/\/+$/, '') : '';
  if (!baseUrl) {
    const reqHost = req.get('host') || '';
    const isLocalHost = !reqHost || reqHost.startsWith('localhost') || reqHost.startsWith('127.0.0.1');
    if (!isLocalHost) {
      baseUrl = `${req.protocol}://${reqHost}`;
    } else {
      const interfaces = os.networkInterfaces();
      let localIp = 'localhost';
      for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
          if (iface.family === 'IPv4' && !iface.internal) {
            localIp = iface.address;
            if (localIp.startsWith('192.168.') || localIp.startsWith('10.') || localIp.startsWith('172.')) {
              break;
            }
          }
        }
      }
      baseUrl = `http://${localIp}:${config.PORT}`;
    }
  }

  const url = `${baseUrl}/mobile-upload.html?session=${sessionId}&folder=${encodeURIComponent(cleanFolder)}`;

  try {
    const qrBase64 = await QRCode.toDataURL(url, { width: 300, margin: 2 });
    res.json({ success: true, sessionId, qrBase64, url });
  } catch (err) {
    res.status(500).json({ success: false, message: 'QR Generation failed' });
  }
});

router.get('/session/:sessionId/status', requireAuth, requireTenantContext, (req, res) => {
  const { sessionId } = req.params;
  const session = activeSessions[sessionId];
  if (!session || session.hospitalId !== req.tenantId) {
    return res.status(404).json({ success: false, message: 'Session not found or expired' });
  }
  res.json({ success: true, status: session.status, folderName: session.folderName });
});

// Dedicated upload endpoint for mobile phone QR upload (authenticates via secret UUID sessionId)
router.post('/session/:sessionId/upload', (req, res) => {
  const { sessionId } = req.params;
  const session = activeSessions[sessionId];
  if (!session) {
    return res.status(401).json({ success: false, message: 'Invalid or expired session' });
  }

  upload.single('file')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ success: false, message: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file received' });
    }
    session.status = 'completed';
    res.json({ success: true, message: 'File uploaded successfully', fileName: req.file.originalname });
  });
});

const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [id, session] of Object.entries(activeSessions)) {
    if (now - session.timestamp > 30 * 60 * 1000) {
      delete activeSessions[id];
    }
  }
}, 5 * 60 * 1000);
if (typeof cleanupInterval.unref === 'function') cleanupInterval.unref();

module.exports = router;
