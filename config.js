'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STORAGE_BASE = process.env.STORAGE_BASE || path.join(DATA_DIR, 'storage');
const KEYS_DIR = process.env.KEYS_DIR || path.join(DATA_DIR, 'keys');
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const STRICT_PRODUCTION = process.env.STRICT_PRODUCTION === 'true';

function parseBoundedInt(raw, fallback, min, max) {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || Number.isNaN(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function resolveSessionSecret() {
  const envSecret = (process.env.SESSION_SECRET || '').trim();
  if (envSecret.length >= 16) return envSecret;

  if (STRICT_PRODUCTION) {
    throw new Error('FATAL: SESSION_SECRET env var (>= 16 chars) is required when STRICT_PRODUCTION=true');
  }

  fs.mkdirSync(KEYS_DIR, { recursive: true });
  const keyFile = path.join(KEYS_DIR, 'session_secret.key');
  if (fs.existsSync(keyFile)) {
    const saved = fs.readFileSync(keyFile, 'utf8').trim();
    if (saved.length >= 32) return saved;
  }
  const generated = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(keyFile, generated, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

function resolveDeveloperCredentials() {
  const envPass = (process.env.DEVELOPER_PASSWORD || '').trim();
  const envPin = (process.env.DEVELOPER_PIN || '').trim();

  if (envPass) {
    return { password: envPass, pin: envPin, enabled: true };
  }

  // Never expose hardcoded default credentials when running in production without explicit opt-in
  if (IS_PRODUCTION || STRICT_PRODUCTION) {
    return { password: '', pin: '', enabled: false };
  }

  // Local non-production mode: generate & persist an instance-specific credential in KEYS_DIR
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  const devCredFile = path.join(KEYS_DIR, 'dev_console.json');
  if (fs.existsSync(devCredFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(devCredFile, 'utf8'));
      if (parsed && parsed.password) {
        return { password: parsed.password, pin: parsed.pin || '', enabled: true };
      }
    } catch (_) {}
  }
  const creds = {
    password: crypto.randomBytes(12).toString('base64url'),
    pin: String(crypto.randomInt(100000, 999999))
  };
  fs.writeFileSync(devCredFile, JSON.stringify(creds, null, 2), { encoding: 'utf8', mode: 0o600 });
  return { ...creds, enabled: true };
}

function resolveAllowedOrigins(publicUrl) {
  const list = [];
  if (process.env.ALLOWED_ORIGINS) {
    for (const item of process.env.ALLOWED_ORIGINS.split(',')) {
      const trimmed = item.trim();
      if (trimmed) list.push(trimmed.replace(/\/+$/, ''));
    }
  }
  if (publicUrl) {
    try {
      const u = new URL(publicUrl);
      if (!list.includes(u.origin)) list.push(u.origin);
    } catch (_) {}
  }
  return list;
}

const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
const devCreds = resolveDeveloperCredentials();

module.exports = {
  IS_PRODUCTION,
  STRICT_PRODUCTION,
  PORT: parseBoundedInt(process.env.PORT, 3000, 1, 65535),
  DATA_DIR,
  DB_PATH: process.env.DB_PATH || path.join(DATA_DIR, 'db', 'hospital_tpa.db'),
  STORAGE_BASE,
  UNIVERSAL_SCANNER_DIR: process.env.UNIVERSAL_SCANNER_DIR || path.join(STORAGE_BASE, 'universal_scanner'),
  KEYS_DIR,
  BACKUPS_DIR: process.env.BACKUPS_DIR || path.join(DATA_DIR, 'backups'),
  SESSION_SECRET: resolveSessionSecret(),
  SESSION_TIMEOUT: parseBoundedInt(process.env.SESSION_TIMEOUT, 1800000, 60000, 86400000),
  MAX_FILE_SIZE: parseBoundedInt(process.env.MAX_FILE_SIZE, 26214400, 1048576, 104857600),
  ALLOWED_EXTENSIONS: ['pdf', 'jpg', 'jpeg', 'png'],
  ALLOWED_MIMETYPES: ['application/pdf', 'image/jpeg', 'image/png'],
  ALLOWED_ORIGINS: resolveAllowedOrigins(PUBLIC_URL),

  // Commercial, SaaS & Developer Console Configuration
  DEVELOPER_ENABLED: devCreds.enabled,
  DEVELOPER_PASSWORD: devCreds.password,
  DEVELOPER_PIN: devCreds.pin,
  OTP_TEST_MODE: process.env.OTP_TEST_MODE === 'true',
  ALLOW_SANDBOX_TEST: process.env.ALLOW_SANDBOX_TEST === 'true',
  SEED_DEMO_TENANT: process.env.SEED_DEMO_TENANT === 'true',
  SANDBOX_TTL_HOURS: parseBoundedInt(process.env.SANDBOX_TTL_HOURS, 24, 1, 168),
  TRIAL_DAYS: parseBoundedInt(process.env.TRIAL_DAYS, 30, 1, 365),
  DEFAULT_TRIAL_SEATS: parseBoundedInt(process.env.DEFAULT_TRIAL_SEATS, 2, 1, 100),
  PUBLIC_URL,
  GOOGLE_SHEETS_WEBHOOK_URL: (process.env.GOOGLE_SHEETS_WEBHOOK_URL || '').trim(),
  PHONEPE_SALT_KEY: (process.env.PHONEPE_SALT_KEY || '').trim(),
  PHONEPE_SALT_INDEX: (process.env.PHONEPE_SALT_INDEX || '1').trim(),
  REQUIRE_LICENSE_ACTIVATION: process.env.REQUIRE_LICENSE_ACTIVATION !== 'false'
};
