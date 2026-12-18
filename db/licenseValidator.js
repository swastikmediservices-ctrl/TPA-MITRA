'use strict';

const fs = require('fs');
const jwt = require('jsonwebtoken');
const { DatabaseSync } = require('node:sqlite');
const { getPublicKey, ALLOWED_TIERS } = require('../backend/licenseServer');
const config = require('../config');

function normalizeHostValue(host) {
  if (!host || typeof host !== 'string') return '';
  return host.trim().toLowerCase();
}

/**
 * Validates an RS256 signed license token offline and performs:
 * - Strict type & structural claim checks (iss, sub, exp, tier, maxSeats, hospitalId)
 * - SANDBOX_TEST environment and host lock checks
 * - Optional HWID validation (for standalone desktop / bound nodes)
 * - Anti-clock tampering check against schema_migrations timestamp
 */
function validateOfflineLicense(token, dbPath = config.DB_PATH, enforceHwid = true, currentHost = null, expectedHospitalId = null) {
  if (!token || typeof token !== 'string' || !token.trim()) {
    return { valid: false, reason: 'NO_TOKEN' };
  }

  let decoded;
  try {
    const pubKey = getPublicKey();
    decoded = jwt.verify(token.trim(), pubKey, {
      algorithms: ['RS256'],
      issuer: 'TPAMitraLicensing',
      subject: 'license_auth',
      clockTolerance: 300
    });
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return { valid: false, reason: 'LICENSE_EXPIRED' };
    }
    if (err.name === 'NotBeforeError') {
      return { valid: false, reason: 'LICENSE_NOT_YET_VALID' };
    }
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  // Structural claim validation
  if (!decoded || typeof decoded !== 'object' || typeof decoded.exp !== 'number') {
    return { valid: false, reason: 'INVALID_CLAIMS' };
  }
  if (!decoded.tier || !ALLOWED_TIERS.has(decoded.tier)) {
    return { valid: false, reason: 'INVALID_TIER' };
  }
  if (!Number.isInteger(decoded.maxSeats) || decoded.maxSeats < 1 || decoded.maxSeats > 500) {
    return { valid: false, reason: 'INVALID_SEAT_COUNT' };
  }
  if (!decoded.hospitalName || typeof decoded.hospitalName !== 'string') {
    return { valid: false, reason: 'INVALID_HOSPITAL_NAME' };
  }

  // Cross-hospital replay check (SaaS isolation)
  if (expectedHospitalId && decoded.hospitalId && decoded.hospitalId !== expectedHospitalId) {
    return { valid: false, reason: 'HOSPITAL_MISMATCH' };
  }

  // Enforce SANDBOX_TEST safety rules
  if (decoded.tier === 'SANDBOX_TEST' || decoded.sandbox === true) {
    if (!config.ALLOW_SANDBOX_TEST) {
      return { valid: false, reason: 'SANDBOX_DISABLED_IN_PRODUCTION' };
    }
    const expectedHost = normalizeHostValue(decoded.boundHost);
    const actualHost = normalizeHostValue(currentHost);
    if (!expectedHost || !actualHost || expectedHost !== actualHost) {
      return { valid: false, reason: 'SANDBOX_HOST_MISMATCH' };
    }
  }

  // Hardware binding verification (skipped when token is cloud/portable hwid='ANY' or enforceHwid=false)
  if (enforceHwid && decoded.hwid && decoded.hwid !== 'ANY') {
    const commercialService = require('../services/commercialService');
    const localHwid = commercialService.getInstanceHWID();
    if (decoded.hwid !== localHwid) {
      return { valid: false, reason: 'HWID_MISMATCH', expectedHwid: localHwid };
    }
  }

  // Anti-Clock Tampering Check (fail-safe: always close DB connection)
  if (dbPath && fs.existsSync(dbPath)) {
    let checkDb = null;
    try {
      checkDb = new DatabaseSync(dbPath, { readOnly: true });
      const migration = checkDb.prepare('SELECT MAX(migrated_at) as last_time FROM schema_migrations').get();
      if (migration && migration.last_time) {
        const lastKnownTime = new Date(migration.last_time + 'Z').getTime();
        if (Number.isFinite(lastKnownTime) && Date.now() < lastKnownTime - 86400000) {
          return { valid: false, reason: 'SYSTEM_CLOCK_TAMPERED' };
        }
      }
    } catch (_) {
      // Non-fatal if DB hasn't written schema_migrations yet
    } finally {
      if (checkDb) {
        try { checkDb.close(); } catch (_) {}
      }
    }
  }

  return {
    valid: true,
    hospitalId: decoded.hospitalId || null,
    hospitalName: decoded.hospitalName,
    tier: decoded.tier,
    maxSeats: decoded.maxSeats,
    expiresAt: new Date(decoded.exp * 1000).toISOString(),
    hwid: decoded.hwid || 'ANY',
    sandbox: Boolean(decoded.sandbox),
    boundHost: decoded.boundHost || null,
    testId: decoded.testId || null
  };
}

module.exports = {
  validateOfflineLicense
};
