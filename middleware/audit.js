'use strict';

const { v4: uuidv4 } = require('uuid');
const db = require('../database/db');

function createAuditLog(
  userId,
  actionType,
  entityType,
  entityId,
  description,
  previousValue = null,
  newValue = null,
  req = null,
  hospitalIdOverride = null
) {
  try {
    const hospitalId = hospitalIdOverride || (req && (req.tenantId || (req.session && req.session.hospitalId))) || null;
    db.run(
      `INSERT INTO audit_logs (
        log_id, hospital_id, user_id, action_type, entity_type, entity_id,
        description, previous_value, new_value, ip_address, user_agent
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      uuidv4(),
      hospitalId,
      userId || null,
      actionType,
      entityType,
      entityId || null,
      description,
      previousValue ? JSON.stringify(previousValue) : null,
      newValue ? JSON.stringify(newValue) : null,
      req ? req.ip : null,
      req ? req.get('User-Agent') : null
    );
  } catch (err) {
    console.error('[Audit Log Error]', err.message);
  }
}

function auditMiddleware(req, res, next) {
  req.audit = (actionType, entityType, entityId, description, previousValue = null, newValue = null) => {
    const userId = (req.session && req.session.userId) || null;
    createAuditLog(userId, actionType, entityType, entityId, description, previousValue, newValue, req);
  };
  next();
}

module.exports = {
  createAuditLog,
  logAudit: createAuditLog,
  auditMiddleware
};
