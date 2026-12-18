'use strict';

const express = require('express');
const router = express.Router();
const QRCode = require('qrcode');
const config = require('../config');
const commercialService = require('../services/commercialService');
const { getPublicKey } = require('../backend/licenseServer');

router.get('/status', (req, res) => {
  try {
    const currentHost = commercialService.extractRequestHost(req);
    const hospitalId = (req.session && req.session.hospitalId) || req.query.hospitalId || null;
    const status = commercialService.getCommercialStatus(currentHost, hospitalId);
    res.json({ success: true, data: status });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/plans', (req, res) => {
  res.json({ success: true, data: commercialService.PLAN_PRICING });
});

router.get('/public-key', (req, res) => {
  try {
    res.type('text/plain').send(getPublicKey());
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/send-otp', (req, res) => {
  try {
    const { phone, email, purpose } = req.body || {};
    const hospitalId = (req.session && req.session.hospitalId) || null;
    const result = commercialService.sendOtp(phone, email, purpose || 'ONBOARDING', hospitalId);
    res.json({
      ...result,
      otpPreview: result.testOtp
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.post('/activate-trial', async (req, res) => {
  try {
    const body = req.body || {};
    const hospitalId = (req.session && req.session.hospitalId) || body.hospitalId || null;
    const status = await commercialService.activateTrial({
      ...body,
      otpCode: body.otpCode || body.otp,
      hospitalId
    });
    res.json({
      success: true,
      message: `${config.TRIAL_DAYS}-day Hospital Trial activated successfully!`,
      data: status
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.post('/activate-key', async (req, res) => {
  try {
    const body = req.body || {};
    const currentHost = commercialService.extractRequestHost(req);
    const hospitalId = (req.session && req.session.hospitalId) || body.hospitalId || null;
    const status = await commercialService.activateLicenseKey({
      ...body,
      hospitalId,
      currentHost
    });
    res.json({
      success: true,
      message: `License activated (${status.planTier} Plan).`,
      data: status
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// BUG-019 FIX: Host-Locked SANDBOX_TEST strictly gated behind ALLOW_SANDBOX_TEST === true
router.post('/sandbox-activate', async (req, res) => {
  if (!config.ALLOW_SANDBOX_TEST) {
    return res.status(403).json({
      success: false,
      message: 'Staging Sandbox Testing IDs are disabled in production environments.'
    });
  }
  try {
    const currentHost = commercialService.extractRequestHost(req);
    const { hospitalName, eulaAccepted, adminUsername, adminPassword } = req.body || {};
    const result = await commercialService.activateSandboxTest({
      currentHost,
      hospitalName,
      eulaAccepted: eulaAccepted !== false,
      adminUsername,
      adminPassword
    });

    // Establish authenticated session for sandbox tester automatically
    req.session.userId = result.userId;
    req.session.hospitalId = result.hospitalId;
    req.session.hospitalName = result.hospitalName;
    req.session.username = result.credentials.username;
    req.session.role = 'ADMIN';
    req.session.fullName = `Sandbox Tester (${result.testId})`;

    res.json({
      success: true,
      message: `Host-locked Sandbox Testing ID activated for ${result.boundHost} (${result.ttlHours}h TTL).`,
      testId: result.testId,
      boundHost: result.boundHost,
      ttlHours: result.ttlHours,
      userId: result.userId,
      hospitalId: result.hospitalId,
      username: result.credentials.username,
      tempPassword: result.credentials.password,
      data: result
    });
  } catch (err) {
    res.status(403).json({ success: false, message: err.message });
  }
});

router.post('/register-seat', (req, res) => {
  try {
    const { deviceFingerprint, deviceId, deviceLabel } = req.body || {};
    const hospitalId = (req.session && req.session.hospitalId) || null;
    if (!hospitalId) {
      return res.json({ success: true, allowed: true, message: 'No active hospital session to bind seat' });
    }
    const result = commercialService.checkAndRegisterSeat({
      hospitalId,
      deviceFingerprint: deviceFingerprint || deviceId,
      deviceLabel,
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    });
    if (!result.allowed) {
      return res.status(403).json({ success: false, ...result });
    }
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/create-payment', async (req, res) => {
  try {
    const { hospitalName, phone, email, planKey, planTier, hospitalId: bodyHospitalId } = req.body || {};
    const hospitalId = (req.session && req.session.hospitalId) || bodyHospitalId || null;
    if (!hospitalId) {
      return res.status(400).json({
        success: false,
        message: 'Please log in or complete hospital trial registration before purchasing a paid subscription.'
      });
    }
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const order = commercialService.createPaymentOrder({
      hospitalId,
      hospitalName,
      phone,
      email,
      planKey: planKey || planTier || 'PRO_YEARLY',
      baseUrl
    });

    const upiUri = `upi://pay?pa=tpamitra@ybl&pn=TPA%20Mitra&tr=${order.transactionId}&am=${order.amountInr}&cu=INR`;
    const qrDataUrl = await QRCode.toDataURL(upiUri, { width: 220, margin: 1 });

    const enriched = {
      ...order,
      qrDataUrl,
      plan: {
        tier: order.planTier,
        amountInr: order.amountInr,
        maxSeats: order.maxSeats,
        validityDays: order.validityDays
      }
    };

    res.json({
      success: true,
      ...enriched,
      data: enriched
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// BUG-019 FIX: Payment simulation endpoint strictly disabled when ALLOW_SANDBOX_TEST=false
router.post('/simulate-payment-success', (req, res) => {
  if (!config.ALLOW_SANDBOX_TEST) {
    return res.status(403).json({
      success: false,
      message: 'Payment simulation endpoint is disabled in production.'
    });
  }
  try {
    const { response, xVerify } = req.body || {};
    const result = commercialService.processPhonePeCallback({ base64Response: response, xVerify });
    if (!result.success) {
      return res.status(result.statusCode || 400).json({ success: false, error: result.error });
    }
    res.json({
      success: true,
      message: 'Payment verified and subscription license issued automatically!',
      licenseKey: result.licenseKey,
      hospitalId: result.hospitalId,
      status: commercialService.getCommercialStatus(commercialService.extractRequestHost(req), result.hospitalId)
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
