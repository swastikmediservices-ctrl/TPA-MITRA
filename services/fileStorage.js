'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');
const { spawn } = require('child_process');
const db = require('../database/db');

function safeHospitalSegment(hospitalId) {
  if (!hospitalId) return '_shared';
  const clean = String(hospitalId).replace(/[^a-zA-Z0-9_-]/g, '');
  return clean || '_shared';
}

function safePathInside(baseDir, targetPath) {
  if (!baseDir || !targetPath) return false;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + path.sep);
}

const getStorageBase = () => {
  try {
    const setting = db.get("SELECT setting_value FROM system_settings WHERE hospital_id IS NULL AND setting_key = 'storage_base_path'");
    if (setting && setting.setting_value && !(process.platform !== 'win32' && /^[a-zA-Z]:\\/.test(setting.setting_value))) {
      return setting.setting_value;
    }
  } catch (_) {}
  return config.STORAGE_BASE;
};

const getTenantBaseDir = (hospitalId) => {
  const base = getStorageBase();
  if (!hospitalId) return base;
  const dir = path.join(base, 'tenants', safeHospitalSegment(hospitalId));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
};

const getUniversalScannerDir = (hospitalId = null) => {
  const dir = hospitalId
    ? path.join(getTenantBaseDir(hospitalId), 'universal_scanner')
    : (config.UNIVERSAL_SCANNER_DIR || path.join(getStorageBase(), 'universal_scanner'));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
};

const getTenantTariffsDir = (hospitalId = null) => {
  const dir = hospitalId
    ? path.join(getTenantBaseDir(hospitalId), 'tariffs')
    : path.join(getStorageBase(), 'tariffs');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
};

const resolveTemplatePath = (tplPath) => {
  if (!tplPath) return null;
  if (fs.existsSync(tplPath)) return tplPath;
  const basename = path.basename(String(tplPath).replace(/\\/g, '/'));
  const inStorage = path.join(getStorageBase(), 'templates', basename);
  if (fs.existsSync(inStorage)) return inStorage;
  const inSeed = path.join(__dirname, '..', 'seed_data', 'templates', basename);
  if (fs.existsSync(inSeed)) return inSeed;
  return tplPath;
};

const getPatientPath = (uhid, ipdNumber, year, hospitalId = null) => {
  let patName = 'Unknown';
  if (uhid) {
    const pat = hospitalId
      ? db.get('SELECT first_name, last_name FROM patients WHERE (uhid = ? OR patient_id = ?) AND hospital_id = ?', uhid, uhid, hospitalId)
      : db.get('SELECT first_name, last_name FROM patients WHERE uhid = ? OR patient_id = ?', uhid, uhid);
    if (pat) {
      patName = ((pat.first_name || '') + ' ' + (pat.last_name || '')).trim();
    }
  }
  const safeIpd = String(ipdNumber || 'IPD').replace(/[^a-zA-Z0-9_-]/g, '_');
  const folderName = `${safeIpd} - ${patName}`.replace(/[^a-zA-Z0-9 _-]/g, '').trim() || safeIpd;
  const patientsRoot = hospitalId
    ? path.join(getTenantBaseDir(hospitalId), 'patients')
    : path.join(getStorageBase(), 'patients');
  return path.join(patientsRoot, folderName);
};

const PATIENT_SUBFOLDERS = [
  'Admission', 'PreAuthorization', 'Clinical', 'Investigation',
  'Discharge', 'Settlement', 'Payment', 'Reconsideration', 'Other'
];

const ensurePatientFolders = (uhid, ipdNumber, year, hospitalId = null) => {
  const basePath = getPatientPath(uhid, ipdNumber, year, hospitalId);
  for (const folder of PATIENT_SUBFOLDERS) {
    const dir = path.join(basePath, folder);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  return basePath;
};

const ensurePatientFoldersAsync = async (uhid, ipdNumber, year, hospitalId = null) => {
  const basePath = getPatientPath(uhid, ipdNumber, year, hospitalId);
  for (const folder of PATIENT_SUBFOLDERS) {
    const dir = path.join(basePath, folder);
    await fs.promises.mkdir(dir, { recursive: true }).catch(() => {});
  }
  return basePath;
};

const getFilePath = (uhid, ipdNumber, year, category, filename, hospitalId = null) => {
  const safeCat = String(category || 'Other').replace(/[^a-zA-Z0-9_-]/g, '');
  const safeName = path.basename(String(filename || 'file.bin'));
  return path.join(getPatientPath(uhid, ipdNumber, year, hospitalId), safeCat, safeName);
};

const sanitizeFilename = (original) => {
  const ext = path.extname(original);
  const basename = path.basename(original, ext).replace(/[^a-zA-Z0-9_\-]/g, '_');
  return basename + '_' + Date.now() + ext;
};

const validateFileType = (mimetype, originalname) => {
  const ext = path.extname(originalname).toLowerCase().slice(1);
  const isValidExt = config.ALLOWED_EXTENSIONS.includes(ext);
  const isValidMime = config.ALLOWED_MIMETYPES.includes(mimetype);
  return isValidExt && isValidMime;
};

const getRelativePath = (fullPath) => {
  return path.relative(getStorageBase(), fullPath);
};

const openFolderInExplorer = (targetPath) => {
  if (process.platform === 'win32') {
    try {
      if (fs.existsSync(targetPath)) {
        const stat = fs.statSync(targetPath);
        if (stat.isFile()) {
          spawn('explorer.exe', [`/select,${targetPath}`], { detached: true });
          return;
        }
      } else {
        fs.mkdirSync(targetPath, { recursive: true });
      }
      spawn('explorer.exe', [targetPath], { detached: true });
    } catch (_) {
      spawn('explorer.exe', [targetPath], { detached: true });
    }
  }
};

module.exports = {
  safeHospitalSegment,
  safePathInside,
  getStorageBase,
  getTenantBaseDir,
  getUniversalScannerDir,
  getTenantTariffsDir,
  resolveTemplatePath,
  getPatientPath,
  ensurePatientFolders,
  ensurePatientFoldersAsync,
  getFilePath,
  sanitizeFilename,
  validateFileType,
  getRelativePath,
  openFolderInExplorer
};
