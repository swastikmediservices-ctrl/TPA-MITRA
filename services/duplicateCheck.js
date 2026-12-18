'use strict';

const db = require('../database/db');

const checkDuplicates = (data, hospitalId) => {
  const duplicates = [];
  if (!hospitalId) return duplicates;

  // 1. Exact UHID Match within same hospital
  if (data.uhid) {
    const uhidMatch = db.all('SELECT * FROM patients WHERE hospital_id = ? AND uhid = ?', hospitalId, data.uhid);
    if (uhidMatch.length > 0) duplicates.push({ type: 'UHID', data: uhidMatch });
  }

  // 2. IPD + Year match within same hospital
  if (data.ipd_number && data.ipd_year) {
    const ipdMatch = db.all(
      'SELECT * FROM admissions WHERE hospital_id = ? AND ipd_number = ? AND ipd_year = ?',
      hospitalId, data.ipd_number, data.ipd_year
    );
    if (ipdMatch.length > 0) duplicates.push({ type: 'IPD', data: ipdMatch });
  }

  // 3. Insured Card ID Match within same hospital
  if (data.insured_card_id) {
    const cardMatch = db.all(
      'SELECT * FROM patients WHERE hospital_id = ? AND insured_card_id = ?',
      hospitalId, data.insured_card_id
    );
    if (cardMatch.length > 0) duplicates.push({ type: 'CARD', data: cardMatch });
  }

  // 4. Policy + Name + DOB Match within same hospital
  if (data.policy_number && data.first_name && data.dob) {
    const policyMatch = db.all(
      'SELECT * FROM patients WHERE hospital_id = ? AND policy_number = ? AND first_name = ? AND dob = ?',
      hospitalId, data.policy_number, data.first_name, data.dob
    );
    if (policyMatch.length > 0) duplicates.push({ type: 'POLICY', data: policyMatch });
  }

  return duplicates;
};

module.exports = { checkDuplicates };
