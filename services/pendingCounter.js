'use strict';

const db = require('../database/db');

const getAllPendingCounts = (hospitalId) => {
  if (!hospitalId) {
    return { discharge: 0, settlement: 0, payment: 0, reconsideration: 0, total: 0 };
  }
  const discharge = db.get(
    "SELECT COUNT(*) as count FROM admissions WHERE hospital_id = ? AND current_status IN ('DISCHARGE_PENDING', 'ADMISSION_ACTIVE', 'PREAUTH_GENERATED', 'ADMITTED')",
    hospitalId
  ).count;
  const settlement = db.get(
    "SELECT COUNT(*) as count FROM admissions WHERE hospital_id = ? AND current_status IN ('SETTLEMENT_PENDING', 'SETTLEMENT_SUBMITTED')",
    hospitalId
  ).count;
  const payment = db.get(
    "SELECT COUNT(*) as count FROM admissions WHERE hospital_id = ? AND current_status IN ('PAYMENT_PENDING', 'PARTIAL_PAYMENT')",
    hospitalId
  ).count;
  const reconsideration = db.get(
    `SELECT COUNT(DISTINCT a.admission_id) as count
     FROM admissions a
     LEFT JOIN reconsiderations r ON a.admission_id = r.admission_id AND r.hospital_id = a.hospital_id
     WHERE a.hospital_id = ? AND (r.resolution_status = 'PENDING' OR a.current_status = 'RECONSIDERATION_PENDING')`,
    hospitalId
  ).count;

  return {
    discharge,
    settlement,
    payment,
    reconsideration,
    total: discharge + settlement + payment + reconsideration
  };
};

module.exports = { getAllPendingCounts };
