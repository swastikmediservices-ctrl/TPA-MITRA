'use strict';

const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const db = require('../database/db');
const config = require('../config');
const commercialService = require('../services/commercialService');
const { generateLicenseToken } = require('../backend/licenseServer');

function safeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function requireDeveloper(req, res, next) {
  if (!config.DEVELOPER_ENABLED) {
    return res.status(503).json({
      success: false,
      error: 'Developer console is disabled until DEVELOPER_PASSWORD is configured.'
    });
  }
  const isSuper = req.session && req.session.role === 'SUPER_ADMIN';
  if (!req.session || (!req.session.isDeveloper && !isSuper)) {
    return res.status(401).json({ success: false, error: 'Developer authentication required' });
  }
  next();
}

router.post('/login', (req, res) => {
  if (!config.DEVELOPER_ENABLED) {
    return res.status(503).json({
      success: false,
      message: 'Developer console disabled in production until DEVELOPER_PASSWORD env var is set.'
    });
  }
  const { password, pin } = req.body || {};
  if (!safeCompare(String(password || ''), config.DEVELOPER_PASSWORD)) {
    return res.status(401).json({ success: false, message: 'Invalid Developer Password' });
  }
  if (config.DEVELOPER_PIN && !safeCompare(String(pin || ''), config.DEVELOPER_PIN)) {
    return res.status(401).json({ success: false, message: 'Invalid 2FA Security PIN' });
  }
  req.session.isDeveloper = true;
  res.json({ success: true, message: 'Developer access granted' });
});

router.post('/logout', (req, res) => {
  if (req.session) req.session.isDeveloper = false;
  res.json({ success: true });
});

router.get('/me', (req, res) => {
  const isSuper = req.session && req.session.role === 'SUPER_ADMIN';
  res.json({
    success: true,
    enabled: config.DEVELOPER_ENABLED,
    isDeveloper: Boolean(req.session && (req.session.isDeveloper || isSuper))
  });
});

router.get('/overview', requireDeveloper, (req, res) => {
  const requestedHospitalId = req.query.hospitalId || null;
  const currentHost = commercialService.extractRequestHost(req);
  const hospitals = db.all(`
    SELECT h.*, hl.plan_tier, hl.max_seats, hl.expires_at, hl.status as license_status,
           hl.owner_name, hl.email as license_email, hl.phone as license_phone,
           (SELECT COUNT(*) FROM admissions a WHERE a.hospital_id = h.hospital_id) as admissions_count,
           (SELECT COUNT(*) FROM users u WHERE u.hospital_id = h.hospital_id AND u.is_active = 1) as users_count,
           (SELECT COUNT(*) FROM registered_seats rs WHERE rs.hospital_id = h.hospital_id AND rs.status = 'ACTIVE') as active_seats
    FROM hospitals h
    LEFT JOIN hospital_licenses hl ON hl.hospital_id = h.hospital_id
    ORDER BY h.created_at DESC
  `);

  const targetId = requestedHospitalId || (hospitals[0] && hospitals[0].hospital_id) || null;
  const license = commercialService.getCommercialStatus(currentHost, targetId);
  const seats = requestedHospitalId
    ? db.all('SELECT * FROM registered_seats WHERE hospital_id = ? ORDER BY first_seen DESC', requestedHospitalId)
    : db.all(`
        SELECT rs.*, h.name as hospital_name
        FROM registered_seats rs
        LEFT JOIN hospitals h ON h.hospital_id = rs.hospital_id
        ORDER BY rs.first_seen DESC LIMIT 100
      `);
  const transactions = requestedHospitalId
    ? db.all('SELECT * FROM payment_transactions WHERE hospital_id = ? ORDER BY created_at DESC LIMIT 50', requestedHospitalId)
    : db.all('SELECT * FROM payment_transactions ORDER BY created_at DESC LIMIT 50');
  const announcements = db.all('SELECT * FROM app_announcements ORDER BY created_at DESC LIMIT 10');

  res.json({
    success: true,
    data: { hospitals, license, seats, transactions, announcements }
  });
});

router.post('/issue-license', requireDeveloper, async (req, res) => {
  try {
    const {
      hospitalId = null,
      hospitalName,
      hwid,
      tier = 'PRO',
      maxSeats = 5,
      validityDays = 365,
      applyImmediately = true,
      adminUsername,
      adminPassword
    } = req.body || {};

    const cleanName = (hospitalName && hospitalName.trim()) || 'Authorized Hospital';
    const targetHwid = (hwid && hwid.trim()) || 'ANY';

    let resolvedHospitalId = hospitalId || null;
    if (applyImmediately && !resolvedHospitalId && !adminUsername) {
      const firstHosp = db.get('SELECT hospital_id FROM hospitals ORDER BY created_at ASC LIMIT 1');
      if (firstHosp) resolvedHospitalId = firstHosp.hospital_id;
    }

    const token = generateLicenseToken({
      hospitalId: resolvedHospitalId,
      hospitalName: cleanName,
      hwid: targetHwid,
      tier,
      maxSeats: Number(maxSeats) || 5,
      validityDays: Number(validityDays) || 365
    });

    let status = null;
    let createdUsername = null;
    if (applyImmediately) {
      const resAct = await commercialService.activateLicenseKey({
        hospitalId: resolvedHospitalId,
        licenseKey: token,
        eulaAccepted: true,
        adminUsername,
        adminPassword,
        currentHost: commercialService.extractRequestHost(req)
      });
      status = resAct;
      createdUsername = resAct.createdUsername || null;
    }

    res.json({
      success: true,
      licenseKey: token,
      applied: Boolean(applyImmediately),
      createdUsername,
      status
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.post('/hospitals/:hospitalId/toggle-active', requireDeveloper, (req, res) => {
  const { hospitalId } = req.params;
  const hosp = db.get('SELECT is_active FROM hospitals WHERE hospital_id = ?', hospitalId);
  if (!hosp) return res.status(404).json({ success: false, message: 'Hospital not found' });
  const nextState = hosp.is_active ? 0 : 1;
  db.run('UPDATE hospitals SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE hospital_id = ?', nextState, hospitalId);
  res.json({ success: true, isActive: Boolean(nextState) });
});

router.post('/seats/:seatId/revoke', requireDeveloper, (req, res) => {
  db.run("UPDATE registered_seats SET status = 'REVOKED' WHERE seat_id = ?", req.params.seatId);
  res.json({ success: true, message: 'Device seat revoked' });
});

router.post('/seats/:seatId/restore', requireDeveloper, (req, res) => {
  db.run("UPDATE registered_seats SET status = 'ACTIVE' WHERE seat_id = ?", req.params.seatId);
  res.json({ success: true, message: 'Device seat restored' });
});

router.post('/announcement', requireDeveloper, (req, res) => {
  const { version = '2.0.0', title, message, severity = 'update', hospitalId = null } = req.body || {};
  if (!title || !message) {
    return res.status(400).json({ success: false, message: 'Title and message are required' });
  }
  const id = uuidv4();
  db.run('UPDATE app_announcements SET is_active = 0');
  db.run(
    'INSERT INTO app_announcements (announcement_id, hospital_id, version, title, message, severity, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)',
    id, hospitalId, version, title, message, severity
  );
  res.json({ success: true, announcementId: id });
});

router.post('/announcement/clear', requireDeveloper, (req, res) => {
  db.run('UPDATE app_announcements SET is_active = 0');
  res.json({ success: true });
});

module.exports = router;
