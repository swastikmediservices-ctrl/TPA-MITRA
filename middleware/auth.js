'use strict';

const db = require('../database/db');
const commercialService = require('../services/commercialService');

function resolveTenantId(req) {
  if (!req || !req.session) return null;
  if (req.session.role === 'SUPER_ADMIN') {
    return (req.headers && req.headers['x-hospital-id']) || (req.query && req.query.hospitalId) || req.session.hospitalId || null;
  }
  return req.session.hospitalId || null;
}

function requireSessionOnly(req, res, next) {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ success: false, error: 'Authentication required' });
  }
  const user = db.get(
    'SELECT user_id, hospital_id, role, full_name, is_active, must_change_password FROM users WHERE user_id = ?',
    req.session.userId
  );
  if (!user || !user.is_active) {
    req.session.destroy(() => {});
    return res.status(401).json({ success: false, error: 'Account is inactive or unavailable' });
  }
  req.session.hospitalId = user.hospital_id || null;
  req.session.role = user.role;
  req.tenantId = resolveTenantId(req);
  req.currentUser = user;
  next();
}

function requireAuth(req, res, next) {
  requireSessionOnly(req, res, () => {
    const user = req.currentUser;
    if (user.role !== 'SUPER_ADMIN') {
      if (!user.hospital_id) {
        return res.status(403).json({ success: false, error: 'User is not assigned to any hospital tenant' });
      }
      const hosp = db.get('SELECT is_active FROM hospitals WHERE hospital_id = ?', user.hospital_id);
      if (!hosp || !hosp.is_active) {
        return res.status(403).json({ success: false, error: 'Hospital account is suspended or inactive' });
      }
      const guard = commercialService.checkSubscriptionGuard(
        user.hospital_id,
        commercialService.extractRequestHost(req)
      );
      if (!guard.allowed) {
        return res.status(402).json({
          success: false,
          code: 'SUBSCRIPTION_REQUIRED',
          error: `Hospital license is ${guard.reason}. Please activate or renew your subscription.`,
          status: guard.status
        });
      }
    }
    next();
  });
}

function requireTenantContext(req, res, next) {
  if (!req.tenantId) {
    return res.status(403).json({ success: false, error: 'Valid hospital tenant context is required for this operation' });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session || (req.session.role !== 'ADMIN' && req.session.role !== 'SUPER_ADMIN')) {
    return res.status(403).json({ success: false, error: 'Admin access required' });
  }
  next();
}

function requireSuperAdmin(req, res, next) {
  if (!req.session || req.session.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ success: false, error: 'Platform Super Admin access required' });
  }
  next();
}

/**
 * Shared ownership helper to avoid duplicating cross-tenant admission verification across routes.
 */
function ensureAdmissionOwned(admissionId, hospitalId) {
  if (!admissionId || !hospitalId) return null;
  return db.get(
    'SELECT * FROM admissions WHERE admission_id = ? AND hospital_id = ?',
    admissionId,
    hospitalId
  );
}

module.exports = {
  resolveTenantId,
  requireSessionOnly,
  requireAuth,
  requireTenantContext,
  requireAdmin,
  requireSuperAdmin,
  ensureAdmissionOwned
};
