'use strict';

const crypto = require('crypto');
const os = require('os');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const db = require('../database/db');
const config = require('../config');
const { generateLicenseToken } = require('../backend/licenseServer');
const { validateOfflineLicense } = require('../db/licenseValidator');

const PLAN_PRICING = {
  STANDARD_MONTHLY: { tier: 'STANDARD', maxSeats: 3, validityDays: 30, amountInr: 1499 },
  STANDARD_YEARLY: { tier: 'STANDARD', maxSeats: 3, validityDays: 365, amountInr: 11999 },
  PRO_YEARLY: { tier: 'PRO', maxSeats: 10, validityDays: 365, amountInr: 19999 },
  ENTERPRISE_YEARLY: { tier: 'ENTERPRISE', maxSeats: 50, validityDays: 365, amountInr: 49999 }
};

function getInstanceHWID() {
  const host = os.hostname() || 'unknown-host';
  const platform = os.platform();
  const arch = os.arch();
  const cpus = os.cpus();
  const cpuModel = (cpus && cpus[0] && cpus[0].model) || 'generic-cpu';
  const nics = os.networkInterfaces();
  const macs = Object.values(nics)
    .flat()
    .filter(n => n && !n.internal && n.mac && n.mac !== '00:00:00:00:00:00')
    .map(n => n.mac)
    .sort()
    .join(',');

  const raw = `${host}|${platform}|${arch}|${cpuModel}|${macs}|${config.DATA_DIR}`;
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16).toUpperCase();
  return `TPAM-${hash.slice(0, 4)}-${hash.slice(4, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}`;
}

function extractRequestHost(req) {
  if (!req) return null;
  const fwdHost = req.headers && req.headers['x-forwarded-host'];
  const rawHost = fwdHost ? String(fwdHost).split(',')[0].trim() : req.get && req.get('host');
  return rawHost ? String(rawHost).trim().toLowerCase() : null;
}

function getAnnouncement() {
  try {
    return db.get(
      'SELECT * FROM app_announcements WHERE is_active = 1 AND hospital_id IS NULL ORDER BY created_at DESC LIMIT 1'
    ) || null;
  } catch (_) {
    return null;
  }
}

function computeLicenseState(licenseRow, currentHost = null) {
  const hwid = getInstanceHWID();
  const now = new Date();
  let isActivated = false;
  let effectiveStatus = 'UNACTIVATED';
  let daysRemaining = 0;
  let hoursRemaining = 0;
  let validationDetails = null;

  if (licenseRow && licenseRow.status !== 'UNACTIVATED') {
    if (licenseRow.license_key) {
      const check = validateOfflineLicense(
        licenseRow.license_key,
        config.DB_PATH,
        true,
        currentHost,
        licenseRow.hospital_id
      );
      validationDetails = check;
      if (check.valid) {
        isActivated = true;
        effectiveStatus = licenseRow.plan_tier === 'SANDBOX_TEST' ? 'SANDBOX_TEST' : 'ACTIVE';
      } else {
        effectiveStatus = check.reason;
        isActivated = false;
      }
    } else if (licenseRow.expires_at) {
      const exp = new Date(licenseRow.expires_at);
      if (exp > now) {
        isActivated = true;
        effectiveStatus = licenseRow.plan_tier === 'TRIAL' ? 'TRIAL' : 'ACTIVE';
      } else {
        effectiveStatus = 'EXPIRED';
      }
    }
  }

  if (licenseRow && licenseRow.expires_at) {
    const msLeft = new Date(licenseRow.expires_at).getTime() - now.getTime();
    daysRemaining = Math.max(0, Math.ceil(msLeft / 86400000));
    hoursRemaining = Math.max(0, Math.ceil(msLeft / 3600000));
  }

  const seatsCount = licenseRow && licenseRow.hospital_id
    ? (db.get("SELECT COUNT(*) as cnt FROM registered_seats WHERE hospital_id = ? AND status = 'ACTIVE'", licenseRow.hospital_id)?.cnt || 0)
    : 0;

  return {
    hospitalId: licenseRow ? licenseRow.hospital_id : null,
    activated: isActivated || !config.REQUIRE_LICENSE_ACTIVATION,
    isActivated: isActivated || !config.REQUIRE_LICENSE_ACTIVATION,
    rawActivated: isActivated,
    requireActivation: config.REQUIRE_LICENSE_ACTIVATION,
    status: effectiveStatus,
    planTier: licenseRow ? licenseRow.plan_tier : 'UNACTIVATED',
    maxSeats: licenseRow ? licenseRow.max_seats : config.DEFAULT_TRIAL_SEATS,
    activeSeats: seatsCount,
    hospitalName: licenseRow ? licenseRow.hospital_name : null,
    ownerName: licenseRow ? licenseRow.owner_name : null,
    phone: licenseRow ? licenseRow.phone : null,
    email: licenseRow ? licenseRow.email : null,
    address: licenseRow ? licenseRow.address : null,
    eulaAccepted: Boolean(licenseRow && licenseRow.eula_accepted),
    expiresAt: licenseRow ? licenseRow.expires_at : null,
    daysRemaining,
    hoursRemaining,
    hwid,
    currentHost,
    isSandbox: Boolean(
      (licenseRow && licenseRow.plan_tier === 'SANDBOX_TEST') ||
      (validationDetails && validationDetails.sandbox)
    ),
    sandboxTestId: validationDetails ? validationDetails.testId : null,
    boundHost: validationDetails ? validationDetails.boundHost : null,
    allowSandboxTest: config.ALLOW_SANDBOX_TEST,
    otpTestMode: config.OTP_TEST_MODE,
    announcement: getAnnouncement(),
    validationDetails
  };
}

function getCommercialStatus(currentHost = null, hospitalId = null) {
  const hospitalCount = db.get('SELECT COUNT(*) as cnt FROM hospitals WHERE is_active = 1')?.cnt || 0;

  let licenseRow = null;
  if (hospitalId) {
    licenseRow = db.get('SELECT * FROM hospital_licenses WHERE hospital_id = ?', hospitalId);
  } else if (hospitalCount === 1) {
    // Convenience fallback for single-hospital Desktop / single-tenant upgraded instance
    licenseRow = db.get('SELECT * FROM hospital_licenses ORDER BY created_at ASC LIMIT 1');
  }

  const state = computeLicenseState(licenseRow, currentHost);
  state.saasMode = true;
  state.registeredHospitalsCount = hospitalCount;
  return state;
}

function sendOtp(phone, email, purpose = 'ONBOARDING', hospitalId = null) {
  if (!phone || !/^\d{10,15}$/.test(String(phone).replace(/\D/g, ''))) {
    throw new Error('Please enter a valid 10-digit mobile number.');
  }
  const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);
  const otpCode = String(crypto.randomInt(100000, 1000000));
  const id = uuidv4();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  db.transaction(() => {
    db.run('UPDATE otp_verifications SET verified = -1 WHERE phone = ? AND verified = 0', cleanPhone);
    db.run(
      'INSERT INTO otp_verifications (id, hospital_id, purpose, phone, email, otp_code, expires_at, verified) VALUES (?, ?, ?, ?, ?, ?, ?, 0)',
      id, hospitalId, purpose, cleanPhone, email || '', otpCode, expiresAt
    );
  });

  if (config.OTP_TEST_MODE) {
    console.log(`[OTP Service - TEST MODE] Generated OTP for ***${cleanPhone.slice(-4)}: ${otpCode}`);
  } else {
    console.log(`[OTP Service] Verification OTP queued for mobile ending ***${cleanPhone.slice(-4)}`);
  }

  // Optional Webhook relay (Google Sheets / WhatsApp / SMS gateway)
  if (config.GOOGLE_SHEETS_WEBHOOK_URL) {
    fetch(config.GOOGLE_SHEETS_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'OTP_SENT', phone: cleanPhone, otp: otpCode, purpose, timestamp: new Date().toISOString() })
    }).catch(() => {});
  }

  return {
    success: true,
    message: config.OTP_TEST_MODE
      ? 'Test OTP generated (displayed on screen in OTP_TEST_MODE).'
      : `Verification OTP sent to +91-${cleanPhone}.`,
    testOtp: config.OTP_TEST_MODE ? otpCode : undefined
  };
}

function verifyOtpCode(phone, otpCode) {
  const cleanPhone = String(phone || '').replace(/\D/g, '').slice(-10);
  const code = String(otpCode || '').trim();
  if (!cleanPhone || !code) return false;

  const row = db.get(
    'SELECT * FROM otp_verifications WHERE phone = ? AND otp_code = ? AND verified = 0 ORDER BY created_at DESC LIMIT 1',
    cleanPhone,
    code
  );
  if (!row) return false;
  if (new Date(row.expires_at) < new Date()) return false;

  const updateRes = db.run('UPDATE otp_verifications SET verified = 1 WHERE id = ? AND verified = 0', row.id);
  return Number(updateRes.changes) === 1;
}

function checkAndRegisterSeat({ hospitalId, deviceFingerprint, deviceLabel, ipAddress, userAgent }) {
  if (!hospitalId) {
    return { allowed: true };
  }

  const lic = db.get('SELECT max_seats, status, expires_at FROM hospital_licenses WHERE hospital_id = ?', hospitalId);
  const maxSeats = (lic && lic.max_seats) || config.DEFAULT_TRIAL_SEATS;
  const fp = deviceFingerprint || crypto.createHash('sha256').update(`${ipAddress || ''}|${userAgent || ''}`).digest('hex').slice(0, 24);

  const existing = db.get(
    'SELECT * FROM registered_seats WHERE hospital_id = ? AND device_fingerprint = ?',
    hospitalId, fp
  );
  if (existing) {
    if (existing.status === 'REVOKED') {
      return { allowed: false, reason: 'SEAT_REVOKED', message: 'This device seat was revoked by the administrator.' };
    }
    db.run(
      'UPDATE registered_seats SET last_seen = CURRENT_TIMESTAMP, ip_address = ?, user_agent = ? WHERE seat_id = ?',
      ipAddress || '', userAgent || '', existing.seat_id
    );
    return { allowed: true, seatId: existing.seat_id };
  }

  const activeCount = db.get(
    "SELECT COUNT(*) as cnt FROM registered_seats WHERE hospital_id = ? AND status = 'ACTIVE'",
    hospitalId
  )?.cnt || 0;

  if (activeCount >= maxSeats) {
    return {
      allowed: false,
      reason: 'SEAT_LIMIT_REACHED',
      message: `Maximum licensed workstation seats (${activeCount}/${maxSeats}) reached for your hospital. Upgrade your plan or revoke an unused device.`
    };
  }

  const seatId = uuidv4();
  db.run(
    `INSERT INTO registered_seats (seat_id, hospital_id, device_fingerprint, device_label, ip_address, user_agent, status)
     VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE')`,
    seatId, hospitalId, fp, deviceLabel || 'Workstation', ipAddress || '', userAgent || ''
  );
  return { allowed: true, seatId };
}

function sendRegistrationLeadWebhook(payload) {
  if (!config.GOOGLE_SHEETS_WEBHOOK_URL) return;
  fetch(config.GOOGLE_SHEETS_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }).catch(err => console.warn('[Lead Webhook] Delivery failed:', err.message));
}

async function createOrResolveTenantForOnboarding({
  hospitalId,
  hospitalName,
  ownerName,
  phone,
  email,
  address,
  rohiniId,
  hospitalCode,
  adminUsername,
  adminPassword
}) {
  // Case 1: Activating an already-existing hospital (explicit hospitalId or single unactivated Desktop node)
  let resolvedExistingId = hospitalId;
  if (!resolvedExistingId && (!adminUsername || !String(adminUsername).trim())) {
    const allHosp = db.all('SELECT h.hospital_id, hl.status FROM hospitals h LEFT JOIN hospital_licenses hl ON hl.hospital_id = h.hospital_id');
    if (allHosp.length === 1 && (!allHosp[0].status || allHosp[0].status === 'UNACTIVATED')) {
      resolvedExistingId = allHosp[0].hospital_id;
    }
  }

  if (resolvedExistingId) {
    const existingHosp = db.get('SELECT hospital_id FROM hospitals WHERE hospital_id = ?', resolvedExistingId);
    if (!existingHosp) {
      throw new Error('Specified hospital record not found.');
    }
    db.run(
      `UPDATE hospitals SET name = COALESCE(?, name), phone = COALESCE(?, phone), address = COALESCE(?, address),
       rohini_id = COALESCE(?, rohini_id), hospital_code = COALESCE(?, hospital_code), updated_at = CURRENT_TIMESTAMP
       WHERE hospital_id = ?`,
      hospitalName || null, phone || null, address || null, rohiniId || null, hospitalCode || null, resolvedExistingId
    );
    return { hospitalId: resolvedExistingId, adminCreated: false, username: null, adminUserId: null };
  }

  // Case 2: Brand-new hospital SaaS self-registration (MUST create dedicated Hospital ADMIN user)
  const cleanUsername = String(adminUsername || '').trim();
  const rawPassword = String(adminPassword || '');
  if (!cleanUsername || !/^[a-zA-Z0-9_.-]{3,40}$/.test(cleanUsername)) {
    throw new Error('Admin Username is required (3-40 alphanumeric/dot/underscore characters).');
  }
  if (rawPassword.length < 6) {
    throw new Error('Admin Password must be at least 6 characters long.');
  }
  const taken = db.get('SELECT user_id FROM users WHERE username = ?', cleanUsername);
  if (taken) {
    throw new Error(`Username "${cleanUsername}" is already in use. Please choose another Admin Username.`);
  }

  const newHospitalId = uuidv4();
  const newAdminUserId = uuidv4();
  const passwordHash = await bcrypt.hash(rawPassword, 12);

  db.transaction(() => {
    db.run(
      `INSERT INTO hospitals (hospital_id, name, location, phone, rohini_id, hospital_code, address, is_active)
       VALUES (?, ?, '', ?, ?, ?, ?, 1)`,
      newHospitalId, hospitalName.trim(), phone || '', rohiniId || '', hospitalCode || `HOSP-${Date.now().toString().slice(-4)}`, address || ''
    );
    db.run(
      `INSERT INTO users (user_id, hospital_id, username, password_hash, role, full_name, must_change_password, is_active)
       VALUES (?, ?, ?, ?, 'ADMIN', ?, 0, 1)`,
      newAdminUserId, newHospitalId, cleanUsername, passwordHash, (ownerName || `${hospitalName.trim()} Admin`).trim()
    );
  });

  return { hospitalId: newHospitalId, adminCreated: true, username: cleanUsername, adminUserId: newAdminUserId };
}

async function activateTrial({
  hospitalId = null,
  hospitalName,
  ownerName,
  phone,
  email,
  address,
  rohiniId,
  hospitalCode,
  otpCode,
  eulaAccepted,
  adminUsername,
  adminPassword
}) {
  if (!eulaAccepted) {
    throw new Error('You must accept the End-User License Agreement (EULA) to proceed.');
  }
  if (!hospitalName || !ownerName || !phone) {
    throw new Error('Hospital Name, Authorized Person Name, and Mobile Number are required.');
  }

  const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);
  if (!verifyOtpCode(cleanPhone, otpCode)) {
    throw new Error('Invalid or expired OTP verification code. Please request a fresh OTP.');
  }

  const tenant = await createOrResolveTenantForOnboarding({
    hospitalId,
    hospitalName,
    ownerName,
    phone: cleanPhone,
    email,
    address,
    rohiniId,
    hospitalCode,
    adminUsername,
    adminPassword
  });

  const hwid = getInstanceHWID();
  const trialDays = config.TRIAL_DAYS;
  const maxSeats = config.DEFAULT_TRIAL_SEATS;
  const nowIso = new Date().toISOString();
  const expiresAtIso = new Date(Date.now() + trialDays * 86400 * 1000).toISOString();

  const trialJwt = generateLicenseToken({
    hospitalId: tenant.hospitalId,
    hospitalName: hospitalName.trim(),
    hwid: 'ANY',
    tier: 'TRIAL',
    maxSeats,
    validityDays: trialDays
  });

  db.run(
    `INSERT INTO hospital_licenses (
      hospital_id, license_key, hospital_name, owner_name, phone, email, address,
      eula_accepted, eula_accepted_at, otp_verified, hwid, plan_tier, max_seats,
      trial_started_at, expires_at, status, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, 1, ?, 'TRIAL', ?, ?, ?, 'TRIAL', CURRENT_TIMESTAMP)
    ON CONFLICT(hospital_id) DO UPDATE SET
      license_key = excluded.license_key,
      hospital_name = excluded.hospital_name,
      owner_name = excluded.owner_name,
      phone = excluded.phone,
      email = excluded.email,
      address = excluded.address,
      eula_accepted = 1,
      eula_accepted_at = CURRENT_TIMESTAMP,
      otp_verified = 1,
      hwid = excluded.hwid,
      plan_tier = 'TRIAL',
      max_seats = excluded.max_seats,
      trial_started_at = excluded.trial_started_at,
      expires_at = excluded.expires_at,
      status = 'TRIAL',
      updated_at = CURRENT_TIMESTAMP`,
    tenant.hospitalId, trialJwt, hospitalName.trim(), ownerName.trim(), cleanPhone, email || '', address || '',
    hwid, maxSeats, nowIso, expiresAtIso
  );

  sendRegistrationLeadWebhook({
    event: 'NEW_HOSPITAL_TRIAL',
    hospitalId: tenant.hospitalId,
    hospitalName: hospitalName.trim(),
    ownerName: ownerName.trim(),
    phone: cleanPhone,
    email: email || '',
    hwid,
    trialDays,
    expiresAt: expiresAtIso
  });

  return {
    ...getCommercialStatus(null, tenant.hospitalId),
    createdUsername: tenant.username
  };
}

async function activateLicenseKey({
  hospitalId = null,
  licenseKey,
  ownerName = '',
  phone = '',
  email = '',
  address = '',
  rohiniId = '',
  eulaAccepted = true,
  adminUsername = '',
  adminPassword = '',
  currentHost = null
}) {
  if (!eulaAccepted) {
    throw new Error('You must accept the End-User License Agreement (EULA).');
  }

  const check = validateOfflineLicense(licenseKey, config.DB_PATH, true, currentHost, hospitalId);
  if (!check.valid) {
    throw new Error(`License validation failed: ${check.reason}`);
  }

  const targetHospitalId = hospitalId || check.hospitalId || null;
  const tenant = await createOrResolveTenantForOnboarding({
    hospitalId: targetHospitalId && db.get('SELECT hospital_id FROM hospitals WHERE hospital_id = ?', targetHospitalId)
      ? targetHospitalId
      : null,
    hospitalName: check.hospitalName,
    ownerName: ownerName || 'Hospital Administrator',
    phone,
    email,
    address,
    rohiniId,
    adminUsername,
    adminPassword
  });

  const resolvedHospitalId = tenant.hospitalId;

  db.run(
    `INSERT INTO hospital_licenses (
      hospital_id, license_key, hospital_name, owner_name, phone, email, address,
      eula_accepted, eula_accepted_at, otp_verified, hwid, plan_tier, max_seats,
      expires_at, status, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, 1, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(hospital_id) DO UPDATE SET
      license_key = excluded.license_key,
      hospital_name = excluded.hospital_name,
      owner_name = COALESCE(NULLIF(excluded.owner_name, ''), hospital_licenses.owner_name),
      phone = COALESCE(NULLIF(excluded.phone, ''), hospital_licenses.phone),
      email = COALESCE(NULLIF(excluded.email, ''), hospital_licenses.email),
      address = COALESCE(NULLIF(excluded.address, ''), hospital_licenses.address),
      eula_accepted = 1,
      eula_accepted_at = COALESCE(hospital_licenses.eula_accepted_at, CURRENT_TIMESTAMP),
      hwid = excluded.hwid,
      plan_tier = excluded.plan_tier,
      max_seats = excluded.max_seats,
      expires_at = excluded.expires_at,
      status = excluded.status,
      updated_at = CURRENT_TIMESTAMP`,
    resolvedHospitalId,
    licenseKey.trim(),
    check.hospitalName,
    ownerName || '',
    phone || '',
    email || '',
    address || '',
    check.hwid || getInstanceHWID(),
    check.tier,
    check.maxSeats,
    check.expiresAt,
    check.tier === 'SANDBOX_TEST' ? 'SANDBOX_TEST' : 'ACTIVE'
  );

  return {
    ...getCommercialStatus(currentHost, resolvedHospitalId),
    createdUsername: tenant.username
  };
}

function purgeInvalidSandboxOnBoot() {
  try {
    const sandboxes = db.all("SELECT hospital_id, license_key, expires_at FROM hospital_licenses WHERE plan_tier = 'SANDBOX_TEST' OR status = 'SANDBOX_TEST'");
    for (const row of sandboxes) {
      const check = validateOfflineLicense(row.license_key, config.DB_PATH, false, null, row.hospital_id);
      const expired = row.expires_at && new Date(row.expires_at) <= new Date();
      if (!config.ALLOW_SANDBOX_TEST || (expired && !check.valid)) {
        db.run(
          "UPDATE hospital_licenses SET license_key = NULL, plan_tier = 'UNACTIVATED', status = 'UNACTIVATED', updated_at = CURRENT_TIMESTAMP WHERE hospital_id = ?",
          row.hospital_id
        );
      }
    }
  } catch (err) {
    console.warn('[Sandbox Cleanup] Non-fatal warning:', err.message);
  }
}

async function activateSandboxTest({ currentHost, hospitalName = '', eulaAccepted = true, adminUsername = '', adminPassword = '' }) {
  if (!config.ALLOW_SANDBOX_TEST) {
    throw new Error('Staging Sandbox Testing IDs are disabled in production (ALLOW_SANDBOX_TEST=false).');
  }
  if (!eulaAccepted) {
    throw new Error('You must accept the End-User License Agreement (EULA).');
  }
  if (!currentHost) {
    throw new Error('Unable to bind Sandbox Testing ID: Host header is missing.');
  }

  const normalizedHost = String(currentHost).trim().toLowerCase();
  const shortId = crypto.randomBytes(3).toString('hex').toUpperCase();
  const testId = `SANDBOX-${shortId}`;
  const cleanName = (hospitalName && hospitalName.trim()) || `Staging Sandbox Hospital (${shortId})`;
  const sandboxUser = (adminUsername && adminUsername.trim()) || `sandbox_${shortId.toLowerCase()}`;
  const sandboxPass = (adminPassword && adminPassword.length >= 6) ? adminPassword : crypto.randomBytes(9).toString('base64url');
  const ttlHours = config.SANDBOX_TTL_HOURS;
  const maxSeats = 10;

  const tenant = await createOrResolveTenantForOnboarding({
    hospitalId: null,
    hospitalName: cleanName,
    ownerName: 'Staging Tester',
    phone: '9999999999',
    email: 'sandbox@localhost.test',
    address: `Bound Host: ${normalizedHost}`,
    adminUsername: sandboxUser,
    adminPassword: sandboxPass
  });

  const sandboxJwt = generateLicenseToken({
    hospitalId: tenant.hospitalId,
    hospitalName: cleanName,
    hwid: 'ANY',
    tier: 'SANDBOX_TEST',
    maxSeats,
    validityHours: ttlHours,
    boundHost: normalizedHost,
    testId
  });

  const expiresAtIso = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();

  db.run(
    `INSERT INTO hospital_licenses (
      hospital_id, license_key, hospital_name, owner_name, phone, email, address,
      eula_accepted, eula_accepted_at, otp_verified, hwid, plan_tier, max_seats,
      trial_started_at, expires_at, status, updated_at
    ) VALUES (?, ?, ?, 'Staging Tester', '9999999999', '', ?, 1, CURRENT_TIMESTAMP, 1, 'ANY', 'SANDBOX_TEST', ?, CURRENT_TIMESTAMP, ?, 'SANDBOX_TEST', CURRENT_TIMESTAMP)`,
    tenant.hospitalId, sandboxJwt, cleanName, `Host-Locked to ${normalizedHost}`, maxSeats, expiresAtIso
  );

  return {
    success: true,
    hospitalId: tenant.hospitalId,
    hospitalName: cleanName,
    userId: tenant.adminUserId,
    testId,
    boundHost: normalizedHost,
    ttlHours,
    expiresAt: expiresAtIso,
    credentials: {
      username: sandboxUser,
      password: sandboxPass
    },
    status: getCommercialStatus(normalizedHost, tenant.hospitalId)
  };
}

function resolvePlanKey(planKeyOrTier) {
  const key = String(planKeyOrTier || 'PRO_YEARLY').toUpperCase();
  if (PLAN_PRICING[key]) return key;
  if (key === 'STANDARD') return 'STANDARD_YEARLY';
  if (key === 'PRO') return 'PRO_YEARLY';
  if (key === 'ENTERPRISE') return 'ENTERPRISE_YEARLY';
  return 'PRO_YEARLY';
}

function createPaymentOrder({ hospitalId, hospitalName, phone, email, planKey = 'PRO_YEARLY', planTier, baseUrl }) {
  if (!hospitalId) {
    throw new Error('hospitalId is required to initiate subscription payment.');
  }
  const hospital = db.get('SELECT hospital_id, name, phone FROM hospitals WHERE hospital_id = ?', hospitalId);
  if (!hospital) {
    throw new Error('Target hospital account not found.');
  }

  const saltKey = config.PHONEPE_SALT_KEY || (config.ALLOW_SANDBOX_TEST ? 'sandbox-local-only-salt-key' : '');
  if (!saltKey) {
    throw new Error('PhonePe payment gateway secret (PHONEPE_SALT_KEY) is not configured on this server.');
  }

  const normalizedKey = resolvePlanKey(planKey || planTier);
  const selectedPlan = PLAN_PRICING[normalizedKey];
  const txId = `TPAM-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const hwid = getInstanceHWID();

  db.run(
    `INSERT INTO payment_transactions (
      transaction_id, hospital_id, hospital_name, phone, email, hwid,
      plan_tier, max_seats, validity_days, amount_inr, status, gateway
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'PHONEPE')`,
    txId,
    hospitalId,
    hospitalName || hospital.name,
    phone || hospital.phone || '',
    email || '',
    hwid,
    selectedPlan.tier,
    selectedPlan.maxSeats,
    selectedPlan.validityDays,
    selectedPlan.amountInr
  );

  const response = {
    transactionId: txId,
    hospitalId,
    planKey: Object.keys(PLAN_PRICING).find(k => PLAN_PRICING[k] === selectedPlan),
    planTier: selectedPlan.tier,
    maxSeats: selectedPlan.maxSeats,
    validityDays: selectedPlan.validityDays,
    amountInr: selectedPlan.amountInr,
    webhookUrl: `${baseUrl || config.PUBLIC_URL || ''}/api/webhooks/phonepe/webhook`
  };

  // Strict production guard: NEVER emit mock signed webhook payloads when ALLOW_SANDBOX_TEST is false
  if (config.ALLOW_SANDBOX_TEST) {
    const mockCallbackPayload = {
      success: true,
      code: 'PAYMENT_SUCCESS',
      message: 'Your payment is successful.',
      data: {
        merchantId: 'TPAMITRA_MERCHANT',
        merchantTransactionId: txId,
        transactionId: `PP_${txId}`,
        amount: Math.round(selectedPlan.amountInr * 100),
        state: 'COMPLETED'
      }
    };
    const base64Response = Buffer.from(JSON.stringify(mockCallbackPayload)).toString('base64');
    const sha256Hex = crypto.createHash('sha256').update(base64Response + saltKey).digest('hex');
    response.testCallbackPayload = {
      response: base64Response,
      xVerify: `${sha256Hex}###${config.PHONEPE_SALT_INDEX}`
    };
  }

  return response;
}

function constantTimeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function processPhonePeCallback({ base64Response, xVerify }) {
  if (!base64Response || !xVerify) {
    return { success: false, statusCode: 400, error: 'Missing response or X-VERIFY header' };
  }

  const saltKey = config.PHONEPE_SALT_KEY || (config.ALLOW_SANDBOX_TEST ? 'sandbox-local-only-salt-key' : '');
  if (!saltKey) {
    return { success: false, statusCode: 503, error: 'Payment webhook secret is not configured' };
  }

  const expectedHash = crypto.createHash('sha256').update(base64Response + saltKey).digest('hex');
  const receivedHash = String(xVerify).split('###')[0];

  if (!constantTimeHexEqual(expectedHash, receivedHash)) {
    return { success: false, statusCode: 401, error: 'Invalid X-VERIFY signature' };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(base64Response, 'base64').toString('utf8'));
  } catch (_) {
    return { success: false, statusCode: 400, error: 'Invalid base64 payload' };
  }

  const txId = payload?.data?.merchantTransactionId;
  if (!txId) {
    return { success: false, statusCode: 400, error: 'Missing merchantTransactionId' };
  }

  const txRecord = db.get('SELECT * FROM payment_transactions WHERE transaction_id = ?', txId);
  if (!txRecord) {
    return { success: false, statusCode: 404, error: 'Transaction record not found' };
  }

  if (txRecord.status === 'SUCCESS') {
    return {
      success: true,
      statusCode: 200,
      idempotent: true,
      hospitalId: txRecord.hospital_id,
      licenseKey: txRecord.issued_token
    };
  }

  if (payload.code !== 'PAYMENT_SUCCESS') {
    db.run(
      "UPDATE payment_transactions SET status = 'FAILED', gateway_ref = ?, updated_at = CURRENT_TIMESTAMP WHERE transaction_id = ?",
      payload?.data?.transactionId || '', txId
    );
    return { success: false, statusCode: 200, error: 'Payment did not succeed' };
  }

  // BUG-020 FIX: Strict amount verification in paise before issuing any license!
  const expectedPaise = Math.round(Number(txRecord.amount_inr) * 100);
  const receivedPaise = Number(payload?.data?.amount);
  if (!Number.isFinite(receivedPaise) || receivedPaise !== expectedPaise) {
    db.run(
      "UPDATE payment_transactions SET status = 'AMOUNT_MISMATCH', gateway_ref = ?, updated_at = CURRENT_TIMESTAMP WHERE transaction_id = ?",
      payload?.data?.transactionId || '', txId
    );
    return {
      success: false,
      statusCode: 400,
      error: `Payment amount mismatch: expected ${expectedPaise} paise, received ${receivedPaise}`
    };
  }

  const token = generateLicenseToken({
    hospitalId: txRecord.hospital_id,
    hospitalName: txRecord.hospital_name || 'Authorized Hospital',
    hwid: 'ANY',
    tier: txRecord.plan_tier || 'PRO',
    maxSeats: txRecord.max_seats || 5,
    validityDays: txRecord.validity_days || 365
  });

  const expiresAtIso = new Date(Date.now() + (txRecord.validity_days || 365) * 86400 * 1000).toISOString();

  db.transaction(() => {
    db.run(
      "UPDATE payment_transactions SET status = 'SUCCESS', gateway_ref = ?, issued_token = ?, updated_at = CURRENT_TIMESTAMP WHERE transaction_id = ?",
      payload?.data?.transactionId || '', token, txId
    );
    db.run(
      `UPDATE hospital_licenses
       SET license_key = ?, plan_tier = ?, max_seats = ?, expires_at = ?, status = 'ACTIVE', updated_at = CURRENT_TIMESTAMP
       WHERE hospital_id = ?`,
      token, txRecord.plan_tier, txRecord.max_seats, expiresAtIso, txRecord.hospital_id
    );
  });

  return {
    success: true,
    statusCode: 200,
    hospitalId: txRecord.hospital_id,
    licenseKey: token
  };
}

function checkSubscriptionGuard(hospitalId, currentHost = null) {
  if (!config.REQUIRE_LICENSE_ACTIVATION) {
    return { allowed: true };
  }
  const status = getCommercialStatus(currentHost, hospitalId);
  if (status.rawActivated) {
    return { allowed: true, status };
  }
  return {
    allowed: false,
    status,
    reason: status.status || 'UNACTIVATED'
  };
}

module.exports = {
  PLAN_PRICING,
  getInstanceHWID,
  extractRequestHost,
  getCommercialStatus,
  sendOtp,
  verifyOtpCode,
  checkAndRegisterSeat,
  activateTrial,
  activateLicenseKey,
  activateSandboxTest,
  purgeInvalidSandboxOnBoot,
  createPaymentOrder,
  processPhonePeCallback,
  checkSubscriptionGuard
};
