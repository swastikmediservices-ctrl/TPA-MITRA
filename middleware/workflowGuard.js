'use strict';

/**
 * Multi-Tenant Workflow Guard & Status Computation Engine
 * Single source of truth for Admission -> PreAuth -> Discharge -> Settlement -> Payment transitions.
 */

const computeWorkflowFlags = (db, admissionId, hospitalId = null) => {
  const adm = hospitalId
    ? db.get('SELECT * FROM admissions WHERE admission_id = ? AND hospital_id = ?', admissionId, hospitalId)
    : db.get('SELECT * FROM admissions WHERE admission_id = ?', admissionId);
  if (!adm) return null;

  const tenantId = adm.hospital_id;
  const preauth = db.get('SELECT * FROM preauthorizations WHERE admission_id = ? AND hospital_id = ? AND is_current = 1', admissionId, tenantId);
  const discharge = db.get('SELECT * FROM discharges WHERE admission_id = ? AND hospital_id = ?', admissionId, tenantId);
  const settlement = db.get('SELECT * FROM settlements WHERE admission_id = ? AND hospital_id = ?', admissionId, tenantId);
  const payment = db.get('SELECT * FROM payments WHERE admission_id = ? AND hospital_id = ? ORDER BY processed_at DESC LIMIT 1', admissionId, tenantId);
  const pendingRecons = db.all("SELECT * FROM reconsiderations WHERE admission_id = ? AND hospital_id = ? AND resolution_status = 'PENDING'", admissionId, tenantId);
  const reconReopen = db.get('SELECT * FROM reconsiderations WHERE admission_id = ? AND hospital_id = ? ORDER BY created_date DESC LIMIT 1', admissionId, tenantId);

  const preauthGenerated = Boolean(preauth);
  const isDischarged = Boolean(
    discharge && ['COMPLETED', 'PROCESSED'].includes(discharge.status) &&
    (!reconReopen || reconReopen.reopen_discharge !== 1)
  );
  const isSettled = Boolean(
    settlement && ['COMPLETED', 'SUBMITTED'].includes(settlement.settlement_status) &&
    (!reconReopen || reconReopen.reopen_settlement !== 1)
  );
  const isPaid = Boolean(
    payment && ['COMPLETED', 'PAYMENT_RECEIVED'].includes(payment.payment_status) &&
    (!reconReopen || reconReopen.reopen_payment !== 1)
  );

  const isClaimClosed = adm.current_status === 'CLOSED';
  const hasPendingRecon = pendingRecons.length > 0;

  return {
    admission: adm,
    preauth,
    discharge,
    settlement,
    payment,
    pendingRecons,
    flags: {
      preauthGenerated,
      dischargeCompleted: isDischarged,
      settlementCompleted: isSettled,
      paymentCompleted: isPaid,
      claimClosed: isClaimClosed,
      hasPendingRecon,
      reopenDischarge: Boolean(reconReopen && reconReopen.reopen_discharge === 1),
      reopenSettlement: Boolean(reconReopen && reconReopen.reopen_settlement === 1),
      reopenPayment: Boolean(reconReopen && reconReopen.reopen_payment === 1),
      canPrintPreauth: true,
      canDischarge: !isDischarged && !isClaimClosed,
      canSettle: isDischarged && !isSettled && !isClaimClosed,
      canPay: isSettled && !isPaid && !isClaimClosed,
      canReconsider: isDischarged || isSettled || isPaid,
      dischargePending: !isDischarged,
      settlementPending: isDischarged && !isSettled,
      paymentPending: isSettled && !isPaid
    }
  };
};

function normalizeRequiredStep(requiredStep) {
  if (requiredStep === 3 || requiredStep === 'DISCHARGE') return 'DISCHARGE';
  if (requiredStep === 4 || requiredStep === 'SETTLEMENT') return 'SETTLEMENT';
  if (requiredStep === 5 || requiredStep === 'PAYMENT') return 'PAYMENT';
  return requiredStep;
}

const checkWorkflowStep = (db, admissionId, requiredStep, hospitalId = null) => {
  const step = normalizeRequiredStep(requiredStep);
  const wf = computeWorkflowFlags(db, admissionId, hospitalId);
  if (!wf) {
    return { allowed: false, message: 'Admission record not found' };
  }

  const { flags } = wf;

  if (flags.claimClosed && step !== 'RECONSIDER') {
    return {
      allowed: false,
      message: 'This claim has been formally CLOSED. Log a Reconsideration first to reopen any phase.',
      flags
    };
  }

  if (step === 'DISCHARGE') {
    if (flags.dischargeCompleted) {
      return {
        allowed: false,
        pendingStep: 3,
        pendingStepName: 'Discharge',
        message: 'Discharge has already been completed. Log a Reconsideration to modify discharge details.',
        flags
      };
    }
    return { allowed: true, wf };
  }

  if (step === 'SETTLEMENT') {
    if (!flags.dischargeCompleted && !flags.reopenSettlement) {
      return {
        allowed: false,
        pendingStep: 3,
        pendingStepName: 'Discharge',
        message: 'Cannot proceed to Settlement. Patient discharge must be completed first.',
        flags
      };
    }
    if (flags.settlementCompleted) {
      return {
        allowed: false,
        pendingStep: 4,
        pendingStepName: 'Settlement',
        message: 'Settlement already recorded. Log a Reconsideration to amend settlement amounts.',
        flags
      };
    }
    return { allowed: true, wf };
  }

  if (step === 'PAYMENT') {
    if (!flags.settlementCompleted && !flags.reopenPayment) {
      return {
        allowed: false,
        pendingStep: 4,
        pendingStepName: 'Settlement',
        message: 'Cannot record Payment. Insurer Settlement / Approval must be completed first.',
        flags
      };
    }
    if (flags.paymentCompleted) {
      return {
        allowed: false,
        pendingStep: 5,
        pendingStepName: 'Payment',
        message: 'Payment has already been finalized for this claim.',
        flags
      };
    }
    return { allowed: true, wf };
  }

  return { allowed: true, wf };
};

const getWorkflowStatus = (db, admissionId, hospitalId = null) => {
  const wf = computeWorkflowFlags(db, admissionId, hospitalId);
  if (!wf) return null;

  const { flags, admission, preauth, discharge, settlement, payment } = wf;

  return {
    currentStatus: admission.current_status,
    flags,
    steps: {
      admission: { completed: true, date: admission.admission_date },
      preauth: {
        completed: flags.preauthGenerated,
        version: preauth ? preauth.version_number : 0,
        generatedAt: preauth ? preauth.generated_at : null,
        pdfPath: preauth ? preauth.pdf_path : null
      },
      discharge: {
        completed: flags.dischargeCompleted,
        pending: flags.dischargePending,
        billNumber: discharge ? discharge.bill_number : null,
        finalAmount: discharge ? discharge.final_bill_amount : null,
        date: discharge ? discharge.discharge_date : null
      },
      settlement: {
        completed: flags.settlementCompleted,
        pending: flags.settlementPending,
        approvedAmount: settlement ? settlement.approved_amount : null,
        uploadDate: settlement ? settlement.paper_upload_date : null
      },
      payment: {
        completed: flags.paymentCompleted,
        pending: flags.paymentPending,
        receivedAmount: payment ? payment.received_amount : null,
        utrNumber: payment ? payment.utr_number : null,
        paymentDate: payment ? payment.payment_date : null
      },
      reconsideration: {
        pendingCount: wf.pendingRecons.length,
        hasReopenFlags: flags.reopenDischarge || flags.reopenSettlement || flags.reopenPayment
      }
    }
  };
};

module.exports = { computeWorkflowFlags, checkWorkflowStep, getWorkflowStatus };
