'use strict';

const express = require('express');
const router = express.Router();
const db = require('../database/db');
const { requireAuth, requireTenantContext } = require('../middleware/auth');
const { getAllPendingCounts } = require('../services/pendingCounter');
const excel = require('exceljs');

router.use(requireAuth, requireTenantContext);

function fetchByInsurerData(hospitalId, dateFrom, dateTo) {
  const normFrom = dateFrom ? db.normalizeDate(dateFrom) : null;
  const normTo = dateTo ? db.normalizeDate(dateTo) : null;
  const where = ['a.hospital_id = ?'];
  const params = [hospitalId];
  if (normFrom) { where.push('a.admission_date >= ?'); params.push(normFrom); }
  if (normTo) { where.push('a.admission_date <= ?'); params.push(normTo); }

  const paySubWhere = ['adm.insurer_id = i.insurer_id', 'adm.hospital_id = ?'];
  const paySubParams = [hospitalId];
  if (normFrom) { paySubWhere.push('adm.admission_date >= ?'); paySubParams.push(normFrom); }
  if (normTo) { paySubWhere.push('adm.admission_date <= ?'); paySubParams.push(normTo); }

  const data = db.all(`
    SELECT
      i.insurer_id,
      i.name as insurer_name,
      i.type as insurer_type,
      COUNT(a.admission_id) as total_cases,
      COALESCE(SUM(COALESCE(d.final_bill_amount, ec.total_cost, 0)), 0) as total_bill,
      COALESCE(SUM(s.approved_amount), 0) as approved_amount,
      COALESCE((
        SELECT SUM(p.received_amount)
        FROM payments p
        JOIN admissions adm ON p.admission_id = adm.admission_id AND adm.hospital_id = p.hospital_id
        WHERE ${paySubWhere.join(' AND ')}
      ), 0) as received_amount
    FROM insurers i
    JOIN admissions a ON i.insurer_id = a.insurer_id AND ${where.join(' AND ')}
    LEFT JOIN discharges d ON a.admission_id = d.admission_id AND d.hospital_id = a.hospital_id
    LEFT JOIN expected_costs ec ON a.admission_id = ec.admission_id AND ec.hospital_id = a.hospital_id
    LEFT JOIN settlements s ON a.admission_id = s.admission_id AND s.hospital_id = a.hospital_id
    WHERE i.is_active = 1
    GROUP BY i.insurer_id
    HAVING total_cases > 0
    ORDER BY total_cases DESC, total_bill DESC
  `, ...paySubParams, ...params);

  return data.map(r => ({
    ...r,
    outstanding_amount: Math.max(0, (r.approved_amount || r.total_bill) - r.received_amount)
  }));
}

function fetchByDoctorData(hospitalId, dateFrom, dateTo) {
  const normFrom = dateFrom ? db.normalizeDate(dateFrom) : null;
  const normTo = dateTo ? db.normalizeDate(dateTo) : null;
  const where = ['a.hospital_id = d.hospital_id'];
  const params = [];
  if (normFrom) { where.push('a.admission_date >= ?'); params.push(normFrom); }
  if (normTo) { where.push('a.admission_date <= ?'); params.push(normTo); }

  return db.all(`
    SELECT
      d.doctor_id,
      d.name as doctor_name,
      d.qualification,
      COUNT(a.admission_id) as total_cases,
      COALESCE(SUM(COALESCE(d2.final_bill_amount, ec.total_cost, 0)), 0) as total_bill
    FROM doctors d
    LEFT JOIN admissions a ON d.doctor_id = a.doctor_id AND ${where.join(' AND ')}
    LEFT JOIN discharges d2 ON a.admission_id = d2.admission_id AND d2.hospital_id = a.hospital_id
    LEFT JOIN expected_costs ec ON a.admission_id = ec.admission_id AND ec.hospital_id = a.hospital_id
    WHERE d.hospital_id = ? AND d.is_active = 1
    GROUP BY d.doctor_id
    HAVING total_cases > 0
    ORDER BY total_cases DESC
  `, ...params, hospitalId);
}

// 1. Pending counters
router.get('/pending-counters', (req, res) => {
  const counts = getAllPendingCounts(req.tenantId);
  res.json({ success: true, data: counts });
});

// 2. Summary stats for Dashboard
router.get('/summary', (req, res) => {
  const todayAdmissions = db.get(
    "SELECT COUNT(*) as count FROM admissions WHERE hospital_id = ? AND admission_date = date('now', 'localtime')",
    req.tenantId
  ).count || 0;

  const activePatients = db.get(
    "SELECT COUNT(*) as count FROM admissions WHERE hospital_id = ? AND current_status NOT IN ('CLOSED', 'DISCHARGED')",
    req.tenantId
  ).count || 0;

  const finSummary = db.get(`
    SELECT
      COALESCE(SUM(COALESCE(d.final_bill_amount, ec.total_cost, 0)), 0) as total_bill,
      COALESCE(SUM(s.approved_amount), 0) as total_approved,
      COALESCE((SELECT SUM(received_amount) FROM payments WHERE hospital_id = ?), 0) as total_received
    FROM admissions a
    LEFT JOIN discharges d ON a.admission_id = d.admission_id AND d.hospital_id = a.hospital_id
    LEFT JOIN expected_costs ec ON a.admission_id = ec.admission_id AND ec.hospital_id = a.hospital_id
    LEFT JOIN settlements s ON a.admission_id = s.admission_id AND s.hospital_id = a.hospital_id
    WHERE a.hospital_id = ?
  `, req.tenantId, req.tenantId);

  const pending = getAllPendingCounts(req.tenantId);

  const recentAdmissions = db.all(`
    SELECT a.admission_id, a.ipd_number, a.admission_date, a.current_status,
           p.first_name, p.last_name, p.uhid,
           i.name as insurer_name
    FROM admissions a
    JOIN patients p ON a.patient_id = p.patient_id AND p.hospital_id = a.hospital_id
    JOIN insurers i ON a.insurer_id = i.insurer_id
    WHERE a.hospital_id = ?
    ORDER BY a.admission_date DESC, a.status_updated_at DESC
    LIMIT 6
  `, req.tenantId);

  res.json({
    success: true,
    data: {
      todayAdmissions,
      activePatients,
      totalBill: finSummary ? finSummary.total_bill : 0,
      totalApproved: finSummary ? finSummary.total_approved : 0,
      totalReceived: finSummary ? finSummary.total_received : 0,
      recentAdmissions,
      ...pending
    }
  });
});

// 3. By Insurer Report
router.get('/by-insurer', (req, res) => {
  const { date_from, date_to } = req.query;
  const formatted = fetchByInsurerData(req.tenantId, date_from, date_to);
  res.json({ success: true, data: formatted });
});

// 4. By Doctor Report
router.get('/by-doctor', (req, res) => {
  const { date_from, date_to } = req.query;
  const data = fetchByDoctorData(req.tenantId, date_from, date_to);
  res.json({ success: true, data });
});

// 4b. Drill-down: Patients by Doctor or Insurer for Selected Period (tenant-isolated)
router.get('/patients', (req, res) => {
  const { doctor_id, insurer_id, date_from, date_to } = req.query;
  if (!doctor_id && !insurer_id) {
    return res.status(400).json({ success: false, error: 'doctor_id or insurer_id is required' });
  }

  const where = ['a.hospital_id = ?'];
  const params = [req.tenantId];

  const normFrom = date_from ? db.normalizeDate(date_from) : null;
  const normTo = date_to ? db.normalizeDate(date_to) : null;
  if (doctor_id) { where.push('a.doctor_id = ?'); params.push(doctor_id); }
  if (insurer_id) { where.push('a.insurer_id = ?'); params.push(insurer_id); }
  if (normFrom) { where.push('a.admission_date >= ?'); params.push(normFrom); }
  if (normTo) { where.push('a.admission_date <= ?'); params.push(normTo); }

  const rows = db.all(`
    SELECT
      a.admission_id,
      a.ipd_number,
      a.ipd_year,
      a.admission_date,
      a.current_status,
      p.patient_id,
      p.uhid,
      TRIM(p.first_name || COALESCE(' ' || NULLIF(TRIM(p.middle_name), ''), '') || COALESCE(' ' || NULLIF(TRIM(p.last_name), ''), '')) as patient_name,
      p.contact,
      d.name as doctor_name,
      i.name as insurer_name,
      COALESCE(c.claim_number, '-') as claim_number,
      dis.discharge_date,
      COALESCE(dis.final_bill_amount, ec.total_cost, 0) as bill_amount,
      COALESCE(s.approved_amount, 0) as approved_amount,
      COALESCE((
        SELECT SUM(pay.received_amount)
        FROM payments pay
        WHERE pay.admission_id = a.admission_id AND pay.hospital_id = a.hospital_id
      ), 0) as received_amount
    FROM admissions a
    JOIN patients p ON a.patient_id = p.patient_id AND p.hospital_id = a.hospital_id
    JOIN doctors d ON a.doctor_id = d.doctor_id
    JOIN insurers i ON a.insurer_id = i.insurer_id
    LEFT JOIN claims c ON a.admission_id = c.admission_id AND c.hospital_id = a.hospital_id
    LEFT JOIN discharges dis ON a.admission_id = dis.admission_id AND dis.hospital_id = a.hospital_id
    LEFT JOIN expected_costs ec ON a.admission_id = ec.admission_id AND ec.hospital_id = a.hospital_id
    LEFT JOIN settlements s ON a.admission_id = s.admission_id AND s.hospital_id = a.hospital_id
    WHERE ${where.join(' AND ')}
    ORDER BY a.admission_date DESC, a.status_updated_at DESC
  `, ...params);

  const formatted = rows.map(r => ({
    ...r,
    outstanding_amount: Math.max(0, (r.approved_amount || r.bill_amount) - r.received_amount)
  }));

  const totals = formatted.reduce((acc, r) => {
    acc.totalCases += 1;
    acc.totalBill += Number(r.bill_amount) || 0;
    acc.totalApproved += Number(r.approved_amount) || 0;
    acc.totalReceived += Number(r.received_amount) || 0;
    acc.totalOutstanding += Number(r.outstanding_amount) || 0;
    return acc;
  }, { totalCases: 0, totalBill: 0, totalApproved: 0, totalReceived: 0, totalOutstanding: 0 });

  res.json({ success: true, data: formatted, totals });
});

// 5. Financial Summary Report
router.get('/financial', (req, res) => {
  const { date_from, date_to } = req.query;
  const normFrom = date_from ? db.normalizeDate(date_from) : null;
  const normTo = date_to ? db.normalizeDate(date_to) : null;
  const where = ['a.hospital_id = ?'];
  const params = [req.tenantId];

  if (normFrom) { where.push('a.admission_date >= ?'); params.push(normFrom); }
  if (normTo) { where.push('a.admission_date <= ?'); params.push(normTo); }

  const summary = db.get(`
    SELECT
      COUNT(a.admission_id) as total_admissions,
      COALESCE(SUM(COALESCE(d.final_bill_amount, ec.total_cost, 0)), 0) as total_bill,
      COALESCE(SUM(s.approved_amount), 0) as total_approved,
      COALESCE((SELECT SUM(p.received_amount) FROM payments p WHERE p.hospital_id = ?), 0) as total_received,
      COALESCE((SELECT SUM(p.tds) FROM payments p WHERE p.hospital_id = ?), 0) as total_tds,
      COALESCE((SELECT SUM(p.deduction) FROM payments p WHERE p.hospital_id = ?), 0) as total_deduction
    FROM admissions a
    LEFT JOIN discharges d ON a.admission_id = d.admission_id AND d.hospital_id = a.hospital_id
    LEFT JOIN expected_costs ec ON a.admission_id = ec.admission_id AND ec.hospital_id = a.hospital_id
    LEFT JOIN settlements s ON a.admission_id = s.admission_id AND s.hospital_id = a.hospital_id
    WHERE ${where.join(' AND ')}
  `, req.tenantId, req.tenantId, req.tenantId, ...params);

  const outstanding = Math.max(0, (summary.total_approved || summary.total_bill) - summary.total_received - summary.total_deduction);

  res.json({
    success: true,
    data: {
      ...summary,
      outstanding
    }
  });
});

// 6. Export Reports (XLSX)
router.get('/export', async (req, res) => {
  try {
    const type = req.query.type || 'financial';
    const workbook = new excel.Workbook();
    const worksheet = workbook.addWorksheet('Report');

    if (type === 'by-insurer') {
      const data = fetchByInsurerData(req.tenantId, req.query.date_from, req.query.date_to);
      worksheet.columns = [
        { header: 'Insurer / TPA Name', key: 'insurer_name', width: 30 },
        { header: 'Type', key: 'insurer_type', width: 15 },
        { header: 'Total Cases', key: 'total_cases', width: 15 },
        { header: 'Total Billed (₹)', key: 'total_bill', width: 20 },
        { header: 'Approved Amount (₹)', key: 'approved_amount', width: 20 },
        { header: 'Received Amount (₹)', key: 'received_amount', width: 20 },
        { header: 'Outstanding (₹)', key: 'outstanding_amount', width: 20 }
      ];
      worksheet.addRows(data);
    } else if (type === 'by-doctor') {
      const data = fetchByDoctorData(req.tenantId, req.query.date_from, req.query.date_to);
      worksheet.columns = [
        { header: 'Doctor Name', key: 'doctor_name', width: 30 },
        { header: 'Qualification', key: 'qualification', width: 25 },
        { header: 'Total Cases', key: 'total_cases', width: 15 },
        { header: 'Total Billed (₹)', key: 'total_bill', width: 20 }
      ];
      worksheet.addRows(data);
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="report_${type}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    console.error('Report export error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;
