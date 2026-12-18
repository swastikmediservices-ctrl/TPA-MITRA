'use strict';

const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const db = require('../database/db');
const { requireSessionOnly } = require('../middleware/auth');
const { loginLimiter } = require('../middleware/rateLimit');
const { auditMiddleware } = require('../middleware/audit');
const { resolveLandingContext } = require('../services/landingResolver');
const commercialService = require('../services/commercialService');
const config = require('../config');

router.use(auditMiddleware);

router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { username, password, deviceId, deviceFingerprint, deviceLabel } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ success: false, error: 'Username and password required' });
    }

    const user = db.get('SELECT * FROM users WHERE username = ?', String(username).trim());
    if (!user) {
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      return res.status(423).json({
        success: false,
        error: 'Account locked due to too many failed attempts. Try again in 15 minutes.'
      });
    }

    if (user.is_active === 0) {
      return res.status(401).json({ success: false, error: 'Account deactivated' });
    }

    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      const attempts = (user.failed_attempts || 0) + 1;
      const lockedUntil = attempts >= 5
        ? new Date(Date.now() + 15 * 60 * 1000).toISOString()
        : null;
      db.run(
        'UPDATE users SET failed_attempts = ?, locked_until = ? WHERE user_id = ?',
        attempts, lockedUntil, user.user_id
      );
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    let hospitalName = 'Platform Administration';
    const isSuperAdmin = user.role === 'SUPER_ADMIN';

    if (!isSuperAdmin) {
      if (!user.hospital_id) {
        return res.status(403).json({ success: false, error: 'User is not assigned to any hospital tenant.' });
      }
      const hosp = db.get('SELECT hospital_id, name, is_active FROM hospitals WHERE hospital_id = ?', user.hospital_id);
      if (!hosp || !hosp.is_active) {
        return res.status(403).json({ success: false, error: 'Hospital account is suspended or inactive.' });
      }
      hospitalName = hosp.name;

      const currentHost = commercialService.extractRequestHost(req);
      if (config.REQUIRE_LICENSE_ACTIVATION) {
        const licStatus = commercialService.getCommercialStatus(currentHost, user.hospital_id);
        if (!licStatus.rawActivated) {
          return res.status(402).json({
            success: false,
            code: 'LICENSE_REQUIRED',
            hospitalId: user.hospital_id,
            hospitalName: hosp.name,
            status: licStatus.status,
            error: `License for "${hosp.name}" is ${licStatus.status}. Please activate or renew via Onboarding.`
          });
        }

        const seatCheck = commercialService.checkAndRegisterSeat({
          hospitalId: user.hospital_id,
          deviceFingerprint: deviceFingerprint || deviceId,
          deviceLabel: deviceLabel || `Workstation (${user.username})`,
          ipAddress: req.ip,
          userAgent: req.headers['user-agent']
        });
        if (!seatCheck.allowed) {
          return res.status(403).json({
            success: false,
            code: seatCheck.reason || 'SEATS_EXCEEDED',
            error: seatCheck.message
          });
        }
      }
    }

    db.run(
      'UPDATE users SET last_login = CURRENT_TIMESTAMP, failed_attempts = 0, locked_until = NULL WHERE user_id = ?',
      user.user_id
    );

    req.session.userId = user.user_id;
    req.session.hospitalId = user.hospital_id || null;
    req.session.hospitalName = hospitalName;
    req.session.username = user.username;
    req.session.role = user.role;
    req.session.fullName = user.full_name;
    req.tenantId = user.hospital_id || null;

    req.audit('LOGIN', 'User', user.user_id, `User ${user.username} logged in (${hospitalName})`);

    const landing = !isSuperAdmin
      ? resolveLandingContext(req, {
          hospitalId: user.hospital_id,
          username: user.username,
          email: user.email || (user.username.includes('@') ? user.username : null)
        })
      : { destination: 'developer.html', insurer_id: null, method: 'SUPER_ADMIN', conflict: false };

    res.json({
      success: true,
      data: {
        user_id: user.user_id,
        hospital_id: user.hospital_id || null,
        hospital_name: hospitalName,
        username: user.username,
        role: user.role,
        full_name: user.full_name,
        must_change_password: Boolean(user.must_change_password),
        destination: landing.destination,
        resolved_insurer_id: landing.insurer_id,
        resolution_method: landing.method,
        conflict: landing.conflict,
        conflict_reason: landing.conflict_reason
      }
    });
  } catch (error) {
    console.error('[Auth Login Error]', error);
    res.status(500).json({ success: false, error: 'Server error' });
  }
});

router.post('/logout', requireSessionOnly, (req, res) => {
  req.audit('LOGOUT', 'User', req.session.userId, 'User logged out');
  req.session.destroy(err => {
    if (err) return res.status(500).json({ success: false, error: 'Could not log out' });
    res.json({ success: true });
  });
});

router.post('/change-password', requireSessionOnly, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword || String(newPassword).length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Current password and a new password (min 6 chars) are required'
      });
    }
    const user = db.get('SELECT * FROM users WHERE user_id = ?', req.session.userId);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    const valid = await bcrypt.compare(currentPassword, user.password_hash);
    if (!valid) {
      return res.status(401).json({ success: false, error: 'Current password is incorrect' });
    }
    const nextHash = await bcrypt.hash(String(newPassword), 12);
    db.run(
      'UPDATE users SET password_hash = ?, must_change_password = 0 WHERE user_id = ?',
      nextHash, user.user_id
    );
    req.audit('UPDATE', 'User', user.user_id, 'User changed own password');
    res.json({ success: true, message: 'Password updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to update password' });
  }
});

router.get('/me', requireSessionOnly, (req, res) => {
  const user = db.get('SELECT * FROM users WHERE user_id = ?', req.session.userId);
  const hosp = user && user.hospital_id
    ? db.get('SELECT name FROM hospitals WHERE hospital_id = ?', user.hospital_id)
    : null;
  const landing = user && user.hospital_id
    ? resolveLandingContext(req, {
        hospitalId: user.hospital_id,
        username: req.session.username,
        email: (user && user.email) || (req.session.username && req.session.username.includes('@') ? req.session.username : null)
      })
    : { destination: 'developer.html', insurer_id: null, method: 'SUPER_ADMIN', conflict: false };

  res.json({
    success: true,
    data: {
      user_id: req.session.userId,
      hospital_id: (user && user.hospital_id) || null,
      hospital_name: hosp ? hosp.name : (req.session.hospitalName || 'Platform Administration'),
      username: req.session.username,
      role: req.session.role,
      full_name: req.session.fullName,
      must_change_password: Boolean(user && user.must_change_password),
      destination: landing.destination,
      resolved_insurer_id: landing.insurer_id,
      resolution_method: landing.method,
      conflict: landing.conflict,
      conflict_reason: landing.conflict_reason
    }
  });
});

module.exports = router;
