'use strict';

const { GoogleGenerativeAI } = require('@google/generative-ai');
const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const db = require('../database/db');
const { v4: uuidv4 } = require('uuid');
const aiHelper = require('../services/aiHelper');
const fileStorage = require('../services/fileStorage');
const { requireAuth, requireTenantContext, ensureAdmissionOwned } = require('../middleware/auth');
const { auditMiddleware } = require('../middleware/audit');

router.use(requireAuth, requireTenantContext, auditMiddleware);

function getTenantGeminiKey(hospitalId) {
  const setting = db.get(
    "SELECT setting_value FROM system_settings WHERE hospital_id = ? AND setting_key = 'gemini_api_key'",
    hospitalId
  );
  return (setting && setting.setting_value && setting.setting_value.trim()) || process.env.GEMINI_API_KEY || null;
}

function getAiStatusForUser(hospitalId, userId) {
  const configRow = db.get(
    "SELECT value FROM system_config WHERE hospital_id = ? AND key = 'AI_MODE_ENABLED'",
    hospitalId
  );
  const globalEnabled = configRow ? configRow.value === 'true' : false;

  const consentRow = db.get(
    'SELECT consent_status FROM ai_consent_logs WHERE hospital_id = ? AND user_id = ? ORDER BY timestamp DESC LIMIT 1',
    hospitalId, userId
  );
  const userConsented = consentRow ? consentRow.consent_status === 'GRANTED' : false;

  return { globalEnabled, userConsented, isActive: globalEnabled && userConsented };
}

function requireAiEnabled(req, res, next) {
  const status = getAiStatusForUser(req.tenantId, req.session.userId);
  if (!status.globalEnabled) {
    return res.status(403).json({ success: false, message: 'AI Mode is disabled for your hospital.' });
  }
  if (!status.userConsented) {
    return res.status(403).json({ success: false, message: 'AI Consent not granted.' });
  }
  next();
}

router.get('/status', (req, res) => {
  try {
    const status = getAiStatusForUser(req.tenantId, req.session.userId);
    res.json({ success: true, ...status });
  } catch (_) {
    res.status(500).json({ success: false, message: 'Database error' });
  }
});

router.post('/consent', (req, res) => {
  try {
    const ipAddress = req.ip || (req.connection && req.connection.remoteAddress) || '';
    db.transaction(() => {
      db.run(
        "INSERT INTO ai_consent_logs (hospital_id, user_id, consent_status, ip_address) VALUES (?, ?, 'GRANTED', ?)",
        req.tenantId, req.session.userId, ipAddress
      );
      const existing = db.get(
        "SELECT config_id FROM system_config WHERE hospital_id = ? AND key = 'AI_MODE_ENABLED'",
        req.tenantId
      );
      if (existing) {
        db.run("UPDATE system_config SET value = 'true', updated_at = CURRENT_TIMESTAMP WHERE config_id = ?", existing.config_id);
      } else {
        db.run(
          "INSERT INTO system_config (config_id, hospital_id, key, value) VALUES (?, ?, 'AI_MODE_ENABLED', 'true')",
          uuidv4(), req.tenantId
        );
      }
    });
    req.audit && req.audit('UPDATE', 'AI_CONFIG', null, 'User granted AI consent and enabled AI Mode');
    res.json({ success: true, message: 'AI Mode enabled successfully' });
  } catch (_) {
    res.status(500).json({ success: false, message: 'Failed to record consent' });
  }
});

router.post('/disable', (req, res) => {
  try {
    const ipAddress = req.ip || (req.connection && req.connection.remoteAddress) || '';
    db.transaction(() => {
      db.run(
        "INSERT INTO ai_consent_logs (hospital_id, user_id, consent_status, ip_address) VALUES (?, ?, 'REVOKED', ?)",
        req.tenantId, req.session.userId, ipAddress
      );
      const existing = db.get(
        "SELECT config_id FROM system_config WHERE hospital_id = ? AND key = 'AI_MODE_ENABLED'",
        req.tenantId
      );
      if (existing) {
        db.run("UPDATE system_config SET value = 'false', updated_at = CURRENT_TIMESTAMP WHERE config_id = ?", existing.config_id);
      } else {
        db.run(
          "INSERT INTO system_config (config_id, hospital_id, key, value) VALUES (?, ?, 'AI_MODE_ENABLED', 'false')",
          uuidv4(), req.tenantId
        );
      }
    });
    req.audit && req.audit('UPDATE', 'AI_CONFIG', null, 'User disabled AI Mode');
    res.json({ success: true, message: 'AI Mode disabled' });
  } catch (_) {
    res.status(500).json({ success: false, message: 'Failed to disable AI Mode' });
  }
});

// AI DOCUMENT STUDIO GENERATION
router.post('/task/generate', requireAiEnabled, async (req, res) => {
  try {
    const { admission_id, task_type, document_ids } = req.body;

    const adm = db.get(`
      SELECT a.*, p.first_name, p.last_name, p.gender, p.age_years, p.uhid,
             i.name as insurer_name, d.name as doctor_name,
             cl.diagnosis, cl.treatment_line, dis.discharge_date
      FROM admissions a
      JOIN patients p ON a.patient_id = p.patient_id
      JOIN insurers i ON a.insurer_id = i.insurer_id
      JOIN doctors d ON a.doctor_id = d.doctor_id
      LEFT JOIN clinical_details cl ON a.admission_id = cl.admission_id
      LEFT JOIN discharges dis ON a.admission_id = dis.admission_id
      WHERE a.admission_id = ? AND a.hospital_id = ?`,
      admission_id, req.tenantId
    );
    if (!adm) return res.status(404).json({ success: false, message: 'Admission not found' });

    const apiKey = getTenantGeminiKey(req.tenantId);
    if (!apiKey) {
      return res.json({ success: false, message: 'Hospital Admin has not configured the AI API Key.' });
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const fileParts = [];
    const docNames = [];

    if (Array.isArray(document_ids) && document_ids.length > 0) {
      const placeholders = document_ids.map(() => '?').join(',');
      const docs = db.all(
        `SELECT file_path, original_filename FROM documents WHERE hospital_id = ? AND admission_id = ? AND document_id IN (${placeholders})`,
        req.tenantId, admission_id, ...document_ids
      );

      for (const doc of docs) {
        if (fs.existsSync(doc.file_path)) {
          const ext = path.extname(doc.file_path).toLowerCase();
          let mimeType = null;
          if (ext === '.pdf') mimeType = 'application/pdf';
          else if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
          else if (ext === '.png') mimeType = 'image/png';

          if (mimeType) {
            docNames.push(doc.original_filename);
            fileParts.push({
              inlineData: {
                data: fs.readFileSync(doc.file_path).toString('base64'),
                mimeType
              }
            });
          } else if (ext === '.doc' || ext === '.docx' || ext === '.txt') {
            try {
              const textContent = fs.readFileSync(doc.file_path, 'utf8');
              docNames.push(doc.original_filename);
              fileParts.push(`\n[Attached Document: ${doc.original_filename}]\n${textContent.substring(0, 10000)}\n`);
            } catch (_) {}
          }
        }
      }
    }

    if (fileParts.length === 0 && Array.isArray(document_ids) && document_ids.length > 0) {
      return res.json({ success: false, message: 'Could not read any supported image or PDF from the selected files.' });
    }

    const prompt = `You are an expert medical AI assisting an Indian Hospital TPA Desk.
The user wants you to generate a "${task_type}".
Patient Context:
Name: ${adm.first_name} ${adm.last_name}
Age/Gender: ${adm.age_years} / ${adm.gender}
IPD: ${adm.ipd_number}
UHID: ${adm.uhid}
Insurer: ${adm.insurer_name}
Doctor: Dr. ${adm.doctor_name}
Admission Date: ${adm.admission_date}
Discharge Date: ${adm.discharge_date || 'Pending'}
Diagnosis: ${adm.diagnosis || 'Pending'}
Treatment Line: ${adm.treatment_line || 'Pending'}

Please study the attached documents (${docNames.join(', ')}) and draft the ${task_type}.
Output the response in clean, professional HTML format (without markdown code blocks). Use headings (<h3>), paragraphs (<p>), bold (<strong>), and lists (<ul><li>) where appropriate to make it look like a formal medical document or official response. Do not use <html> or <body> tags, just the inner HTML.`;

    const result = await aiHelper.generateContentWithFallback(genAI, [prompt, ...fileParts], 'gemini-3.5-flash-lite');
    let draftHtml = result.response.text();
    draftHtml = draftHtml.replace(/```html/g, '').replace(/```/g, '').trim();

    res.json({ success: true, draftHtml });
  } catch (err) {
    console.error('[AI Generate Error]', err);
    res.status(500).json({ success: false, message: 'AI generation failed: ' + err.message });
  }
});

router.post('/task/save', requireAiEnabled, (req, res) => {
  try {
    const { admission_id, task_type, htmlContent } = req.body;

    const admission = db.get(
      'SELECT a.*, p.uhid FROM admissions a JOIN patients p ON a.patient_id = p.patient_id WHERE a.admission_id = ? AND a.hospital_id = ?',
      admission_id, req.tenantId
    );
    if (!admission) return res.status(404).json({ success: false, message: 'Admission not found' });

    const docId = uuidv4();
    const safeTask = String(task_type || 'Draft').replace(/[^a-zA-Z0-9 _-]/g, '').trim() || 'Draft';
    const fileName = `${safeTask} - AI Draft.doc`;
    const wordContent = `<html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'><head><meta charset='utf-8'><title>AI Draft</title></head><body>${htmlContent || ''}</body></html>`;

    const patientBase = fileStorage.getPatientPath(admission.uhid, admission.ipd_number, admission.ipd_year, req.tenantId);
    const categoryDir = path.join(patientBase, safeTask.replace(/ /g, ''));
    if (!fs.existsSync(categoryDir)) {
      fs.mkdirSync(categoryDir, { recursive: true });
    }

    const filePath = path.join(categoryDir, fileName);
    fs.writeFileSync(filePath, wordContent, 'utf8');

    db.run(`
      INSERT INTO documents (
        document_id, hospital_id, admission_id, category, original_filename, stored_filename,
        file_path, file_size, mime_type, uploaded_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, docId, req.tenantId, admission_id, safeTask, fileName, fileName, filePath, Buffer.byteLength(wordContent), 'application/msword', req.session.userId);

    const taskId = uuidv4();
    db.run(`
      INSERT INTO ai_tasks (
        task_id, hospital_id, patient_id, admission_id, document_id, task_type, status, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, 'COMPLETED', ?)
    `, taskId, req.tenantId, admission.patient_id, admission_id, docId, safeTask, req.session.userId);

    req.audit && req.audit('CREATE', 'AI_DOCUMENT', docId, `Saved AI Draft for ${safeTask}`);
    res.json({ success: true, message: 'Saved successfully' });
  } catch (err) {
    console.error('[AI Save Error]', err);
    res.status(500).json({ success: false, message: 'Failed to save document' });
  }
});

require('./ai_scanner')(router, db);

// Patient Data Reconciliation Engine (tenant-scoped)
router.post('/task/reconcile', requireAiEnabled, async (req, res) => {
  try {
    const { admission_id, document_ids } = req.body;
    const admOwned = ensureAdmissionOwned(admission_id, req.tenantId);
    if (!admOwned) return res.status(404).json({ success: false, message: 'Admission not found' });

    const existingAdm = db.get(`
      SELECT a.ipd_number, (p.first_name || ' ' || p.last_name) as patient_name, i.name as insurer_name, p.insured_card_id as member_id
      FROM admissions a
      JOIN patients p ON a.patient_id = p.patient_id
      JOIN insurers i ON a.insurer_id = i.insurer_id
      WHERE a.admission_id = ? AND a.hospital_id = ?`,
      admission_id, req.tenantId
    );
    if (!existingAdm) return res.status(404).json({ success: false, message: 'Admission not found' });

    const apiKey = getTenantGeminiKey(req.tenantId);
    if (!apiKey) {
      return res.json({ success: false, message: 'Hospital Admin has not configured the AI API Key.' });
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({ model: 'gemini-3.5-flash-lite' });

    const fileParts = [];
    if (Array.isArray(document_ids) && document_ids.length > 0) {
      const placeholders = document_ids.map(() => '?').join(',');
      const docs = db.all(
        `SELECT file_path, original_filename FROM documents WHERE hospital_id = ? AND admission_id = ? AND document_id IN (${placeholders})`,
        req.tenantId, admission_id, ...document_ids
      );

      for (const doc of docs) {
        if (fs.existsSync(doc.file_path)) {
          const ext = path.extname(doc.file_path).toLowerCase();
          let mimeType = 'application/pdf';
          if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
          else if (ext === '.png') mimeType = 'image/png';

          fileParts.push({
            inlineData: {
              data: fs.readFileSync(doc.file_path).toString('base64'),
              mimeType
            }
          });
        }
      }
    }

    if (fileParts.length === 0) {
      return res.json({ success: false, message: 'No valid documents found for reconciliation' });
    }

    const prompt = `You are an AI for a hospital TPA desk. Perform Identity Reconciliation.
The existing admission record in the system has:
Patient Name: ${existingAdm.patient_name}
Insurer: ${existingAdm.insurer_name}
Member ID: ${existingAdm.member_id}

Compare this with the attached documents. Output a JSON object exactly like this:
{
  "PatientName": { "value": "Found Name", "source": "Document Name", "page": 1, "match": true/false },
  "Insurer": { "value": "Found Insurer", "source": "Document Name", "page": 1, "match": true/false },
  "MemberID": { "value": "Found ID", "source": "Document Name", "page": 1, "match": true/false }
}
Output ONLY raw JSON. No markdown.`;

    const result = await aiHelper.generateContentWithRetry(model, [prompt, ...fileParts]);
    let text = result.response.text()
      .replace(/```json/g, '')
      .replace(/```/g, '')
      .trim();
    const extracted = JSON.parse(text);

    let isConflict = false;
    Object.keys(extracted).forEach(k => {
      if (extracted[k].match === false) {
        isConflict = true;
        extracted[k].value += ' (Mismatch)';
      }
    });

    res.json({
      success: true,
      matchStatus: isConflict ? 'CONFLICT' : 'MATCHED',
      message: isConflict ? 'Conflicts found. Operator verification required.' : 'Details matched.',
      extracted
    });
  } catch (e) {
    console.error('[AI Reconcile Error]', e);
    res.json({ success: false, message: 'AI processing failed: ' + e.message });
  }
});

module.exports = router;
