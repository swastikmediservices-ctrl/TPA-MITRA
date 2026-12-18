'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const config = require('../config');

const PRIVATE_KEY_PATH = path.join(config.KEYS_DIR, 'private.pem');
const PUBLIC_KEY_PATH = path.join(config.KEYS_DIR, 'public.pem');

const ALLOWED_TIERS = new Set(['TRIAL', 'STANDARD', 'PRO', 'ENTERPRISE', 'SANDBOX_TEST']);

function ensureKeyPair() {
  if (!fs.existsSync(config.KEYS_DIR)) {
    fs.mkdirSync(config.KEYS_DIR, { recursive: true });
  }

  if (process.env.JWT_PRIVATE_KEY && process.env.JWT_PUBLIC_KEY) {
    return;
  }

  if (!fs.existsSync(PRIVATE_KEY_PATH) || !fs.existsSync(PUBLIC_KEY_PATH)) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    fs.writeFileSync(PRIVATE_KEY_PATH, privateKey, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(PUBLIC_KEY_PATH, publicKey, 'utf8');
    console.log('[Licensing] Generated RS256 licensing keypair inside', config.KEYS_DIR);
  }
}

function getPrivateKey() {
  if (process.env.JWT_PRIVATE_KEY) {
    return process.env.JWT_PRIVATE_KEY.replace(/\\n/g, '\n');
  }
  ensureKeyPair();
  return fs.readFileSync(PRIVATE_KEY_PATH, 'utf8');
}

function getPublicKey() {
  if (process.env.JWT_PUBLIC_KEY) {
    return process.env.JWT_PUBLIC_KEY.replace(/\\n/g, '\n');
  }
  ensureKeyPair();
  return fs.readFileSync(PUBLIC_KEY_PATH, 'utf8');
}

/**
 * Generates an RS256 signed JWT license key for TPA Mitra SaaS.
 */
function generateLicenseToken({
  hospitalId = null,
  hospitalName,
  hwid = 'ANY',
  tier = 'PRO',
  maxSeats = 5,
  validityDays = 365,
  validityHours = null,
  boundHost = null,
  testId = null
}) {
  const normalizedTier = String(tier || 'PRO').toUpperCase();
  if (!ALLOWED_TIERS.has(normalizedTier)) {
    throw new Error(`Invalid license tier: ${tier}`);
  }
  const cleanHospitalName = String(hospitalName || '').trim();
  if (!cleanHospitalName) {
    throw new Error('hospitalName is required to generate a license token');
  }
  const seats = Number(maxSeats);
  if (!Number.isInteger(seats) || seats < 1 || seats > 500) {
    throw new Error('maxSeats must be an integer between 1 and 500');
  }

  let expSeconds;
  if (validityHours && Number(validityHours) > 0) {
    expSeconds = Math.round(Math.min(Number(validityHours), 720) * 3600);
  } else {
    const days = Number(validityDays);
    if (!Number.isFinite(days) || days < 1 || days > 3650) {
      throw new Error('validityDays must be between 1 and 3650');
    }
    expSeconds = Math.round(days * 86400);
  }

  const privateKey = getPrivateKey();
  const payload = {
    hospitalId: hospitalId || null,
    hospitalName: cleanHospitalName,
    hwid: hwid || 'ANY',
    tier: normalizedTier,
    maxSeats: seats,
    issuedAt: new Date().toISOString()
  };

  if (normalizedTier === 'SANDBOX_TEST') {
    payload.sandbox = true;
    payload.boundHost = boundHost || 'localhost';
    payload.testId = testId || `TEST-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  }

  return jwt.sign(payload, privateKey, {
    algorithm: 'RS256',
    issuer: 'TPAMitraLicensing',
    subject: 'license_auth',
    expiresIn: expSeconds
  });
}

module.exports = {
  ALLOWED_TIERS,
  ensureKeyPair,
  getPrivateKey,
  getPublicKey,
  generateLicenseToken
};
