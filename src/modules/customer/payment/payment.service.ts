import { randomBytes } from 'node:crypto';

import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import { CustomerPayment } from '@/modules/customer/payment/payment.model';

import responseCodes from '@/shared/utils/responseCode/responseCode';
import { UpsertPaymentTimelineInput } from '@/modules/customer/payment/payment.interface';
import { Customer } from '@/modules/customer/customer.model';
import { Company } from '@/modules/company/company.model';
import { sendEmailWithActiveTemplate } from '@/modules/communication/email/email.helper';
import { TemplateName } from '@/shared/constants';
import { getObjectId } from '@/shared/utils/commonHelper';
import {
  calculateOverallStatus,
  calculateStageStatus,
  PaymentStatus,
} from './payment.helper';
import { sendWhatsappMessage } from '@/shared/communicationAlerts/sendMetaMsg';
import { TriggerPoint } from '@/shared/constants/enum.constant';

/**
 * Short, human-friendly receipt code used to link the split entries of a
 * single bulk payment. e.g. "RCP-A4F2BC". 6 hex chars from 3 random bytes
 * gives ~16M values which is plenty within a single customer's history.
 */
const generateReceiptCode = (): string =>
  `RCP-${randomBytes(3).toString('hex').toUpperCase()}`;

const { CustomerResponseCodes } = responseCodes;

const roundToTwoDecimals = (value: number | null | undefined): number =>
  Math.round((Number(value) || 0) * 100) / 100;

/**
 * Whole-rupee rounding. Used by the totalAmount-change redistribution
 * path in upsertPaymentTimeline so EMIs come out as clean whole-rupee
 * amounts (operators flagged 9,999.8 type values as confusing). The
 * last unpaid stage absorbs any rounding diff so the redistributed
 * sum still equals (newTotalAmount - alreadyPaid).
 */
const roundToWholeRupee = (value: number | null | undefined): number =>
  Math.round(Number(value) || 0);

export const sendPaymentDueReminder = async ({
  customerId,
  companyId,
  stageId,
}: {
  customerId: string;
  companyId: string;
  stageId: string;
}) => {
  const customer = await Customer.findOne({
    _id: getObjectId(customerId as any),
    company: getObjectId(companyId as any),
  })
    .select('name email company phone unitBookingOrHold')
    .populate({
      path: 'unitBookingOrHold',
      select: 'action bookingAmount createdAt',
      populate: [
        {
          path: 'project',
          select: 'projectName',
        },
        {
          path: 'unit',
          select: 'unitNumber',
        },
        {
          path: 'soldBy',
          select: 'firstName lastName phone',
        },
      ],
    })
    .lean();

  if (!customer?.email)
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Customer email not found',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );

  const payment = await CustomerPayment.findOne({
    customerId: getObjectId(customerId as any),
    company: getObjectId(companyId as any),
  })
    .select('timeline')
    .lean();

  const stage = (payment as any)?.timeline?.find(
    (s: any) => String(s?._id) === String(stageId),
  );

  if (!stage)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment stage not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  const company = await Company.findById(getObjectId(companyId as any))
    .select('name')
    .lean();

  const dueDate = stage?.dueDate
    ? new Date(stage.dueDate).toLocaleDateString('en-IN')
    : '—';

  const dueAmount =
    typeof stage?.dueAmount === 'number' ? String(stage.dueAmount) : '0';

  await sendEmailWithActiveTemplate({
    to: customer.email,
    companyId,
    scenario: TemplateName.PaymentDueReminder,
    templateParams: {
      customerName: customer.name || 'Customer',
      paymentStage: stage.label || 'Payment',
      dueDate,
      dueAmount,
      companyName: (company as any)?.name || 'Makanify',
    },
  });
  const soldBy = [
    (customer as any)?.unitBookingOrHold?.soldBy?.firstName,
    (customer as any)?.unitBookingOrHold?.soldBy?.lastName,
  ]
    .filter(Boolean)
    .join(' ');

  let whatsappVariables = [
    customer.name,
    dueAmount,
    (customer as any)?.unitBookingOrHold?.unit?.unitNumber || 'Unknown unit',
    (customer as any)?.unitBookingOrHold?.project?.projectName ||
      'Unknown project',
    soldBy,
    (customer as any).phone?.dialCode + (customer as any).phone?.number,
    (company as any)?.name,
  ];

  await sendWhatsappMessage({
    companyId: companyId,
    triggerPoint: TriggerPoint['WhenBuilderRequestPayment'],
    toNumber: String(customer.phone),
    variables: whatsappVariables,
    isNamedParams: false,
  });

  return { success: true };
};

export const upsertPaymentTimeline = async (
  input: UpsertPaymentTimelineInput,
) => {
  try {
    const { customerId, company, timeline, userId, totalAmount, paidAmount } =
      input;

    const query = { customerId, company };
    const existingPayment = await CustomerPayment.findOne(query);

    // Calculate totals
    // const totalAmount = timeline.reduce(
    //   (sum, stage) => sum + stage.dueAmount,
    //   0,
    // );

    // Process timeline stages
    const processedTimeline = timeline.map((stage) => {
      let paid = typeof paidAmount === 'number' ? paidAmount : 0;
      let lastPaidAt: Date | undefined = stage.lastPaidAt;
      let method = stage.method;
      let bankAccountId: any = (stage as any).bankAccountId;
      let payments: any[] | undefined = (stage as any).payments;

      if (existingPayment) {
        const existingStage = existingPayment.timeline.find(
          (ts) => ts.label === stage.label,
        );
        if (existingStage)
          if (typeof stage.paid !== 'number')
            // Preserve `paid` only when caller didn't send an explicit paid value.
            // We intentionally DO NOT carry forward historical payment entries when editing schedule,
            // to avoid double-counting old recorded payments after a schedule edit.
            paid = existingStage.paid;
      }

      // allow overwriting paid even if it's 0
      if (typeof stage.paid === 'number') paid = stage.paid;

      // Schedule editor does not send `payments[]` history. When a schedule is edited,
      // we intentionally clear historical payment entries so subsequent "Record Payment"
      // doesn't bring back old amounts.
      if (existingPayment && !Array.isArray((stage as any).payments))
        payments = [];

      const rawDueDate = stage.dueDate as Date | string | undefined | null;
      const dueDateForStatus =
        rawDueDate == null
          ? new Date()
          : rawDueDate instanceof Date
            ? rawDueDate
            : new Date(rawDueDate);

      // Phase: GST-aware milestones. Carry through optional kind +
      // breakdown if the builder set them. Stages from lump-mode
      // callers (legacy / broker) won't have these and we don't
      // synthesise them — the schema defaults (`kind: 'installment'`
      // and a zeroed-out breakdown) keep existing reads stable.
      const stageAny = stage as any;
      const kind = stageAny?.kind;
      const breakdown = stageAny?.breakdown;

      return {
        label: stage.label,
        dueDate: stage.dueDate,
        dueAmount: stage.dueAmount,
        paid,
        ...(lastPaidAt ? { lastPaidAt } : {}),
        ...(bankAccountId
          ? { bankAccountId: getObjectId(bankAccountId as any) }
          : {}),
        ...(Array.isArray(payments) ? { payments } : {}),
        ...(method ? { method } : {}),
        ...(kind ? { kind } : {}),
        ...(breakdown ? { breakdown } : {}),
        status: calculateStageStatus(
          paid,
          stage.dueAmount,
          dueDateForStatus,
        ) as PaymentStatus,
      };
    });

    const paidAmountStage = roundToTwoDecimals(
      processedTimeline.reduce(
        (sum, stage) => sum + stage.paid,
        0,
      )
    );

    /* ------------------ VALIDATION START (only this block added) ------------------ */
    // Broker flow can model stages as "remaining balance" (e.g. next stage due = total - alreadyPaid).
    // In that model, sum(dueAmount) can exceed totalAmount. So validate against the max dueAmount.
    const maxDueFromTimeline = processedTimeline.reduce(
      (mx, s) => Math.max(mx, Number(s?.dueAmount || 0)),
      0,
    );

    // total to validate against: prefer input.totalAmount, else existing doc's totalAmount,
    // else derive from max dueAmount (works for both installment-style and remaining-balance style)
    const currentTotalAmount =
      typeof totalAmount === 'number' ? totalAmount : undefined;
    const effectiveTotalAmount =
      currentTotalAmount ?? existingPayment?.totalAmount ?? maxDueFromTimeline;
    const isEditingTotalAmount =
      currentTotalAmount !== undefined &&
      existingPayment &&
      currentTotalAmount !== existingPayment.totalAmount;

    // 1) Largest stage dueAmount must not exceed totalAmount
    // Skip this check when the caller is explicitly editing the total amount,
    // because unpaid stages will be redistributed below.
    if (!isEditingTotalAmount && maxDueFromTimeline > effectiveTotalAmount)
      throw new ApiError(
        defaultStatus.BAD_REQUEST,
        'Stage dueAmount exceeds totalAmount',
        true,
        '',
        CustomerResponseCodes.COMPANY_ERROR,
      );

    // 2) Non-negative paid / remaining; dueAmount is **remaining** balance per stage (not gross line total)
    for (const st of processedTimeline) {
      const p = Number(st.paid ?? 0);
      const rem = Number(st.dueAmount ?? 0);
      if (p < 0 || rem < 0)
        throw new ApiError(
          defaultStatus.BAD_REQUEST,
          `Invalid paid or remaining amount for stage: ${st.label}`,
          true,
          '',
          CustomerResponseCodes.COMPANY_ERROR,
        );
    }

    // 3) total paid across all stages must not exceed totalAmount
    if (paidAmountStage > effectiveTotalAmount)
      throw new ApiError(
        defaultStatus.BAD_REQUEST,
        'Total paid amount cannot exceed totalAmount',
        true,
        '',
        CustomerResponseCodes.COMPANY_ERROR,
      );
    /* ------------------ VALIDATION END ------------------ */

    // Handle totalAmount update and adjust payment stages proportionally
    if (isEditingTotalAmount) {
      // Validate: totalAmount >= total paid
      if (currentTotalAmount < paidAmountStage) {
        throw new ApiError(
          defaultStatus.BAD_REQUEST,
          `Total amount (${currentTotalAmount}) cannot be less than already paid amount (${paidAmountStage})`,
          true,
          '',
          CustomerResponseCodes.COMPANY_ERROR,
        );
      }

      // Whole-rupee redistribution (operators flagged 9,999.8 type
      // values as confusing). For 5 EMIs and total 49,999: first four
      // get 10,000 each, last absorbs the diff (9,999) — matches the
      // live builder's last-installment-absorbs-rounding pattern.
      const remainingToAllocate = roundToWholeRupee(
        currentTotalAmount - paidAmountStage,
      );
      const unpaidStages = processedTimeline.filter(
        (s) => s.status !== PaymentStatus.PAID,
      );

      // If all stages are paid and new total > paid, add a new "Balance" stage
      if (unpaidStages.length === 0 && remainingToAllocate > 0) {
        processedTimeline.push({
          label: 'Balance',
          dueDate: undefined,
          dueAmount: remainingToAllocate,
          paid: 0,
          status: PaymentStatus.PENDING as PaymentStatus,
        });
      } else if (unpaidStages.length > 0) {
        // Redistribute remaining amount proportionally across unpaid
        // stages — whole-rupee per stage, last one absorbs the diff.
        const originalUnpaidTotal = unpaidStages.reduce(
          (sum, s) => sum + Number(s.dueAmount ?? 0),
          0,
        );

        let allocated = 0;
        unpaidStages.forEach((stage, index) => {
          const proportion =
            originalUnpaidTotal > 0
              ? stage.dueAmount / originalUnpaidTotal
              : 1 / unpaidStages.length;
          const isLastStage = index === unpaidStages.length - 1;
          const nextAmount = isLastStage
            ? remainingToAllocate - allocated
            : roundToWholeRupee(remainingToAllocate * proportion);
          stage.dueAmount = Math.max(0, nextAmount);
          allocated = allocated + stage.dueAmount;
        });
      }
    }

    const finalOverallStatus = calculateOverallStatus(processedTimeline);

    let isNew = false;

    if (existingPayment) {
      (existingPayment as UpsertPaymentTimelineInput).timeline =
        processedTimeline;
      existingPayment.paidAmount = paidAmount || paidAmountStage;
      existingPayment.overallStatus = finalOverallStatus as PaymentStatus;
      existingPayment.updatedBy = userId;

      // Always update totalAmount when explicitly provided, or when not set
      if (currentTotalAmount !== undefined) {
        existingPayment.totalAmount = currentTotalAmount;
      } else if (
        typeof existingPayment.totalAmount !== 'number' ||
        existingPayment.totalAmount <= 0
      ) {
        existingPayment.totalAmount = effectiveTotalAmount;
      }

      await existingPayment.save();
    } else {
      const newPayment = new CustomerPayment({
        company,
        customerId,

        totalAmount: effectiveTotalAmount,
        paidAmount: paidAmount || paidAmountStage,
        overallStatus: finalOverallStatus,
        timeline: processedTimeline,
        createdBy: userId,
        updatedBy: userId,
      });

      await newPayment.save();
      isNew = true;
    }

    return {
      success: true,
      isNew,
      message: isNew
        ? 'Payment timeline created successfully'
        : 'Payment timeline updated successfully',
    };
  } catch (error) {
    console.error('Error in upsertPaymentTimeline:', error);
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      defaultStatus.INTERNAL_SERVER_ERROR,
      'Failed to upsert payment timeline',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }
};

export const addPaymentEntryToStage = async ({
  customerId,
  companyId,
  stageId,
  amount,
  receivedAt,
  bankAccountId,
  method,
  note,
  reference,
  userId,
}: {
  customerId: string;
  companyId: string;
  stageId: string;
  amount: number;
  receivedAt?: Date;
  bankAccountId?: string;
  method?: string;
  note?: string;
  reference?: string;
  userId?: any;
}) => {
  const paymentDoc = await CustomerPayment.findOne({
    customerId: getObjectId(customerId as any),
    company: getObjectId(companyId as any),
  }).populate([
    {
      path: 'company',
      select: 'name',
    },
    {
      path: 'customerId',
      select: 'name email phone unitBookingOrHold',
      populate: {
        path: 'unitBookingOrHold',
        select: 'action bookingAmount createdAt',
        populate: [
          {
            path: 'project',
            select: 'projectName',
          },
          {
            path: 'unit',
            select: 'unitNumber',
          },
          {
            path: 'soldBy',
            select: 'firstName lastName phone',
          },
        ],
      },
    },
  ]);

  if (!paymentDoc)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment timeline not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  const stage: any = paymentDoc.timeline.id(stageId);
  if (!stage)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment stage not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  const entry = {
    amount,
    receivedAt: receivedAt || new Date(),
    ...(bankAccountId
      ? { bankAccountId: getObjectId(bankAccountId as any) }
      : {}),
    method,
    note,
    ...(reference && reference.trim() !== ''
      ? { reference: reference.trim() }
      : {}),
    ...(userId ? { createdBy: userId } : {}),
  };

  stage.payments = Array.isArray(stage.payments) ? stage.payments : [];
  stage.payments.push(entry);


  if (stage.dueAmount !== undefined)
    stage.dueAmount = roundToTwoDecimals(Math.max(stage.dueAmount - amount, 0));

  const stagePaid = roundToTwoDecimals(
    (stage.payments || []).reduce(
      (sum: number, p: any) => sum + Number(p?.amount || 0),
      0,
    )
  );
  stage.paid = stagePaid;

  const last = (stage.payments || []).reduce((latest: any, p: any) => {
    const d = p?.receivedAt ? new Date(p.receivedAt).getTime() : 0;
    const l = latest?.receivedAt ? new Date(latest.receivedAt).getTime() : 0;
    return d >= l ? p : latest;
  }, null);

  if (last?.receivedAt) stage.lastPaidAt = last.receivedAt;
  if (last?.method) stage.method = last.method;

  stage.status = calculateStageStatus(
    stage.paid,
    stage.dueAmount,
    stage.dueDate,
  ) as PaymentStatus;

  paymentDoc.paidAmount = roundToTwoDecimals(
    ((paymentDoc.timeline || []) as any[]).reduce(
      (sum: number, s: any) => sum + Number(s?.paid || 0),
      0,
    )
  );
  paymentDoc.overallStatus = calculateOverallStatus(paymentDoc.timeline) as any;
  if (userId) paymentDoc.updatedBy = userId;

  await paymentDoc.save();

  const customer = paymentDoc?.customerId as any;
  const booking = customer?.unitBookingOrHold as any;
  const company = paymentDoc?.company as any;

  const whatsappVariables = [
    customer?.name ?? 'Customer',
    amount,
    booking?.unit?.unitNumber ?? 'Unknown unit',
    booking?.project?.projectName ?? 'Unknown project',
    company?.name ?? 'Company',
  ];

  await sendWhatsappMessage({
    companyId,
    triggerPoint: TriggerPoint.WhenPaymentReceived,
    toNumber: String(customer?.phone ?? ''),
    variables: whatsappVariables,
    isNamedParams: false,
  });

  return {
    success: true,
    message: 'Payment entry added successfully',
  };
};

/**
 * Distribute a single bulk amount across the customer's unpaid payment
 * milestones in FIFO (array) order. Used by the "Record Payment" CTA so the
 * operator can record one cheque/transfer of, say, ₹1,500 against a schedule
 * of ₹1,000 + ₹1,000 milestones without making two separate entries.
 *
 * Rules (per product spec):
 *  - FIFO = canonical timeline array order (the order shown in the table).
 *  - Reject overpayment: if `amount` > total remaining due across all stages
 *    we throw 400 — the operator must shrink the amount or grow the schedule
 *    first. We do NOT silently store a credit balance.
 *  - One save, one WhatsApp notification (combined total), one shared
 *    receipt reference stamped on every split entry — so the splits stay
 *    linkable in the audit trail.
 */
export const distributePaymentAcrossStages = async ({
  customerId,
  companyId,
  amount,
  receivedAt,
  bankAccountId,
  method,
  note,
  reference,
  userId,
}: {
  customerId: string;
  companyId: string;
  amount: number;
  receivedAt?: Date;
  bankAccountId?: string;
  method?: string;
  note?: string;
  reference?: string;
  userId?: any;
}) => {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Amount must be greater than 0',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  const paymentDoc = await CustomerPayment.findOne({
    customerId: getObjectId(customerId as any),
    company: getObjectId(companyId as any),
  }).populate([
    {
      path: 'company',
      select: 'name',
    },
    {
      path: 'customerId',
      select: 'name email phone unitBookingOrHold',
      populate: {
        path: 'unitBookingOrHold',
        select: 'action bookingAmount createdAt',
        populate: [
          { path: 'project', select: 'projectName' },
          { path: 'unit', select: 'unitNumber' },
          { path: 'soldBy', select: 'firstName lastName phone' },
        ],
      },
    },
  ]);

  if (!paymentDoc)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment timeline not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  const stages = (paymentDoc.timeline || []) as any[];
  if (!stages.length)
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'No payment milestones configured for this customer',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );

  // Compute total remaining due across the schedule. Reject overpayment
  // *before* mutating any stage.
  const totalRemaining = roundToTwoDecimals(
    stages.reduce((sum, s) => sum + Math.max(Number(s?.dueAmount ?? 0), 0), 0),
  );

  const incoming = roundToTwoDecimals(amount);

  if (totalRemaining <= 0) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'All milestones are fully paid. Edit the payment schedule before recording more.',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  if (incoming > totalRemaining) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      `Amount exceeds total remaining due of ${totalRemaining}. Reduce the amount or adjust the schedule first.`,
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  // Either honour the operator-supplied reference (UTR / cheque #) or fall
  // back to a generated short receipt code so every bulk record is trackable.
  const sharedReference =
    reference && reference.trim() !== ''
      ? reference.trim()
      : generateReceiptCode();

  const receivedAtFinal = receivedAt || new Date();
  const bankObjectId = bankAccountId
    ? getObjectId(bankAccountId as any)
    : undefined;

  const splits: { stageId: string; label: string; amount: number }[] = [];
  let remaining = incoming;

  for (const stage of stages) {
    if (remaining <= 0) break;

    const stageDue = Math.max(Number(stage?.dueAmount ?? 0), 0);
    if (stageDue <= 0) continue;

    const allocated = roundToTwoDecimals(Math.min(remaining, stageDue));
    if (allocated <= 0) continue;

    const entry: Record<string, unknown> = {
      amount: allocated,
      receivedAt: receivedAtFinal,
      ...(bankObjectId ? { bankAccountId: bankObjectId } : {}),
      method,
      note,
      reference: sharedReference,
      ...(userId ? { createdBy: userId } : {}),
    };

    stage.payments = Array.isArray(stage.payments) ? stage.payments : [];
    stage.payments.push(entry);

    stage.dueAmount = roundToTwoDecimals(Math.max(stageDue - allocated, 0));
    stage.paid = roundToTwoDecimals(
      stage.payments.reduce(
        (sum: number, p: any) => sum + Number(p?.amount || 0),
        0,
      ),
    );

    const last = stage.payments.reduce((latest: any, p: any) => {
      const d = p?.receivedAt ? new Date(p.receivedAt).getTime() : 0;
      const l = latest?.receivedAt ? new Date(latest.receivedAt).getTime() : 0;
      return d >= l ? p : latest;
    }, null);

    if (last?.receivedAt) stage.lastPaidAt = last.receivedAt;
    if (last?.method) stage.method = last.method;

    stage.status = calculateStageStatus(
      stage.paid,
      stage.dueAmount,
      stage.dueDate,
    ) as PaymentStatus;

    splits.push({
      stageId: String(stage._id),
      label: String(stage.label || ''),
      amount: allocated,
    });

    remaining = roundToTwoDecimals(remaining - allocated);
  }

  if (splits.length === 0) {
    // Defensive: shouldn't reach here because totalRemaining>0 and we
    // validated overpayment above, but bail loudly if it ever does.
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Could not allocate the payment to any milestone',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  paymentDoc.paidAmount = roundToTwoDecimals(
    stages.reduce((sum, s) => sum + Number(s?.paid || 0), 0),
  );
  paymentDoc.overallStatus = calculateOverallStatus(stages) as any;
  if (userId) paymentDoc.updatedBy = userId;

  await paymentDoc.save();

  // Single combined WhatsApp notification — one message per bulk record, not
  // one per split (which would spam the customer).
  const customer = paymentDoc?.customerId as any;
  const booking = customer?.unitBookingOrHold as any;
  const company = paymentDoc?.company as any;

  const whatsappVariables = [
    customer?.name ?? 'Customer',
    incoming,
    booking?.unit?.unitNumber ?? 'Unknown unit',
    booking?.project?.projectName ?? 'Unknown project',
    company?.name ?? 'Company',
  ];

  await sendWhatsappMessage({
    companyId,
    triggerPoint: TriggerPoint.WhenPaymentReceived,
    toNumber: String(customer?.phone ?? ''),
    variables: whatsappVariables,
    isNamedParams: false,
  });

  return {
    success: true,
    message: 'Payment recorded successfully',
    reference: sharedReference,
    totalAllocated: incoming,
    splits,
  };
};

const recalculateStageFromPaymentEntries = (stage: any) => {
  stage.payments = Array.isArray(stage.payments) ? stage.payments : [];
  const stagePaid = roundToTwoDecimals(
    stage.payments.reduce(
      (sum: number, p: any) => sum + Number(p?.amount || 0),
      0,
    )
  );
  stage.paid = stagePaid;

  const last = (stage.payments || []).reduce((latest: any, p: any) => {
    const d = p?.receivedAt ? new Date(p.receivedAt).getTime() : 0;
    const l = latest?.receivedAt ? new Date(latest.receivedAt).getTime() : 0;
    return d >= l ? p : latest;
  }, null);

  if (last?.receivedAt) stage.lastPaidAt = last.receivedAt;
  else stage.lastPaidAt = undefined;

  if (last?.method) stage.method = last.method;

  const dueDate = stage.dueDate ? new Date(stage.dueDate) : new Date();
  stage.status = calculateStageStatus(
    stage.paid,
    Number(stage.dueAmount ?? 0),
    dueDate,
  ) as PaymentStatus;
};

const recalculatePaymentDocumentTotals = (paymentDoc: any, userId?: any) => {
  paymentDoc.paidAmount = roundToTwoDecimals(
    ((paymentDoc.timeline || []) as any[]).reduce(
      (sum: number, s: any) => sum + Number(s?.paid || 0),
      0,
    )
  );
  paymentDoc.overallStatus = calculateOverallStatus(paymentDoc.timeline) as any;
  if (userId) paymentDoc.updatedBy = userId;
};

export const updatePaymentEntry = async ({
  customerId,
  companyId,
  stageId,
  entryId,
  updates,
  userId,
}: {
  customerId: string;
  companyId: string;
  stageId: string;
  entryId: string;
  updates: {
    amount?: number;
    receivedAt?: Date;
    bankAccountId?: string | null;
    method?: string;
    note?: string;
    reference?: string;
  };
  userId?: any;
}) => {
  const paymentDoc = await CustomerPayment.findOne({
    customerId: getObjectId(customerId as any),
    company: getObjectId(companyId as any),
  });

  if (!paymentDoc)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment timeline not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  const stage: any = paymentDoc.timeline.id(stageId);
  if (!stage)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment stage not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  const entry: any = stage.payments?.id?.(entryId);
  if (!entry)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment entry not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  const oldAmount = Number(entry.amount || 0);
  const currentDue = Number(stage.dueAmount ?? 0);
  const currentPaid = Number(stage.paid ?? 0);
  /** Original installment for this stage (remaining + recorded) */
  const installmentCeiling = roundToTwoDecimals(currentDue + currentPaid);

  if (updates.amount !== undefined) {
    const newAmount = Number(updates.amount);
    if (!Number.isFinite(newAmount) || newAmount < 0)
      throw new ApiError(
        defaultStatus.BAD_REQUEST,
        'Invalid amount',
        true,
        '',
        CustomerResponseCodes.COMPANY_ERROR,
      );

    const newTotalPaidForStage = roundToTwoDecimals(currentPaid - oldAmount + newAmount);
    if (newTotalPaidForStage > installmentCeiling)
      throw new ApiError(
        defaultStatus.BAD_REQUEST,
        'Updated amounts would exceed the amount due for this stage',
        true,
        '',
        CustomerResponseCodes.COMPANY_ERROR,
      );

    if (stage.dueAmount !== undefined)
      stage.dueAmount = roundToTwoDecimals(Math.max(currentDue + oldAmount - newAmount, 0));
    entry.amount = newAmount;
  }

  if (updates.receivedAt !== undefined)
    entry.receivedAt = updates.receivedAt;

  if (updates.bankAccountId !== undefined) {
    if (updates.bankAccountId === null || updates.bankAccountId === '')
      entry.bankAccountId = undefined;
    else entry.bankAccountId = getObjectId(updates.bankAccountId as any);
  }

  if (updates.method !== undefined) entry.method = updates.method;

  if (updates.note !== undefined) entry.note = updates.note;

  if (updates.reference !== undefined)
    entry.reference =
      typeof updates.reference === 'string' ? updates.reference.trim() : '';

  recalculateStageFromPaymentEntries(stage);
  recalculatePaymentDocumentTotals(paymentDoc, userId);

  await paymentDoc.save();

  return {
    success: true,
    message: 'Payment entry updated successfully',
  };
};

export const deletePaymentEntry = async ({
  customerId,
  companyId,
  stageId,
  entryId,
  userId,
}: {
  customerId: string;
  companyId: string;
  stageId: string;
  entryId: string;
  userId?: any;
}) => {
  const paymentDoc = await CustomerPayment.findOne({
    customerId: getObjectId(customerId as any),
    company: getObjectId(companyId as any),
  });

  if (!paymentDoc)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment timeline not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  const stage: any = paymentDoc.timeline.id(stageId);
  if (!stage)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment stage not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  const entry: any = stage.payments?.id?.(entryId);
  if (!entry)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment entry not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  const removedAmount = Number(entry.amount || 0);
  const currentDue = Number(stage.dueAmount ?? 0);

  if (stage.dueAmount !== undefined)
    stage.dueAmount = roundToTwoDecimals(currentDue + removedAmount);

  entry.deleteOne();

  recalculateStageFromPaymentEntries(stage);
  recalculatePaymentDocumentTotals(paymentDoc, userId);

  await paymentDoc.save();

  return {
    success: true,
    message: 'Payment entry deleted successfully',
  };
};

/**
 * Update every entry that belongs to the same bulk transaction (matched by
 * `reference`). Used by Payment History to edit a bulk row as one unit.
 *
 * Two modes:
 *  1. Metadata-only edit (no `amount` in updates) — patches receivedAt /
 *     bankAccountId / method / note in place on every matching entry.
 *  2. Amount edit (`amount` provided and differs from current total) —
 *     refunds the existing splits to their stages, re-validates against
 *     total remaining due across the timeline, and re-runs FIFO distribution
 *     under the *same* reference. The set of stages this transaction is
 *     applied to may change as a result (extra milestones picked up if the
 *     amount went up; trailing milestones freed if it went down). No
 *     WhatsApp on edit — original "payment received" was already sent.
 */
export const updatePaymentEntriesByReference = async ({
  customerId,
  companyId,
  reference,
  updates,
  userId,
}: {
  customerId: string;
  companyId: string;
  reference: string;
  updates: {
    amount?: number;
    receivedAt?: Date;
    bankAccountId?: string | null;
    method?: string;
    note?: string;
  };
  userId?: any;
}) => {
  if (!reference || !reference.trim()) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Reference is required',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  const paymentDoc = await CustomerPayment.findOne({
    customerId: getObjectId(customerId as any),
    company: getObjectId(companyId as any),
  });

  if (!paymentDoc)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment timeline not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  // Find existing splits for this reference and capture their per-stage
  // amounts up-front. We need this for both branches: metadata-only updates
  // run over them in place, amount changes refund them first.
  const existingSplits: { stage: any; entry: any }[] = [];
  for (const stage of paymentDoc.timeline as any[]) {
    const entries = Array.isArray(stage?.payments) ? stage.payments : [];
    for (const entry of entries) {
      if (entry?.reference === reference) existingSplits.push({ stage, entry });
    }
  }

  if (existingSplits.length === 0)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'No payment entries found for this reference',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  // Pull the current shared metadata off the first split so we can preserve
  // values the caller didn't pass explicitly.
  const lead = existingSplits[0].entry;
  const existingTotal = roundToTwoDecimals(
    existingSplits.reduce(
      (sum, s) => sum + Number(s.entry?.amount || 0),
      0,
    ),
  );

  const amountProvided = updates.amount !== undefined;
  const newAmount = amountProvided
    ? roundToTwoDecimals(Number(updates.amount))
    : existingTotal;

  if (amountProvided) {
    if (!Number.isFinite(newAmount) || newAmount <= 0)
      throw new ApiError(
        defaultStatus.BAD_REQUEST,
        'Amount must be greater than 0',
        true,
        '',
        CustomerResponseCodes.COMPANY_ERROR,
      );
  }

  // Resolve the metadata that will be stamped on every (new or existing)
  // split — caller-supplied wins, otherwise carry over the existing values.
  const finalReceivedAt =
    updates.receivedAt !== undefined
      ? updates.receivedAt
      : lead?.receivedAt
        ? new Date(lead.receivedAt)
        : new Date();

  let finalBankAccountId: string | undefined;
  if (updates.bankAccountId !== undefined) {
    finalBankAccountId =
      updates.bankAccountId === null || updates.bankAccountId === ''
        ? undefined
        : (updates.bankAccountId as string);
  } else {
    finalBankAccountId = lead?.bankAccountId
      ? lead.bankAccountId.toString?.() ?? String(lead.bankAccountId)
      : undefined;
  }

  const finalMethod =
    updates.method !== undefined ? updates.method : lead?.method;
  const finalNote =
    updates.note !== undefined ? updates.note : lead?.note;

  const isAmountChange = amountProvided && newAmount !== existingTotal;

  if (!isAmountChange) {
    // ── Metadata-only update — patch every existing split in place.
    let touched = 0;
    for (const { stage, entry } of existingSplits) {
      if (updates.receivedAt !== undefined)
        entry.receivedAt = updates.receivedAt;
      if (updates.bankAccountId !== undefined) {
        if (updates.bankAccountId === null || updates.bankAccountId === '')
          entry.bankAccountId = undefined;
        else entry.bankAccountId = getObjectId(updates.bankAccountId as any);
      }
      if (updates.method !== undefined) entry.method = updates.method;
      if (updates.note !== undefined) entry.note = updates.note;
      touched += 1;
      // Stage totals don't change for metadata-only edits, but lastPaidAt /
      // method displays may, so recompute defensively.
      recalculateStageFromPaymentEntries(stage);
    }

    recalculatePaymentDocumentTotals(paymentDoc, userId);
    await paymentDoc.save();

    return {
      success: true,
      message: 'Payment entries updated successfully',
      updatedCount: touched,
      reference,
      totalAllocated: existingTotal,
    };
  }

  // ── Amount change — refund + re-distribute under same reference.

  // 1. Refund: bump dueAmount on every affected stage by its split's amount,
  //    then remove the existing split entries.
  for (const { stage, entry } of existingSplits) {
    const refund = Number(entry?.amount || 0);
    if (stage?.dueAmount !== undefined)
      stage.dueAmount = roundToTwoDecimals(Number(stage.dueAmount) + refund);
    entry.deleteOne();
  }
  // Recompute statuses on the freshly refunded stages so the FIFO walk sees
  // up-to-date dueAmount values.
  for (const stage of paymentDoc.timeline as any[]) {
    recalculateStageFromPaymentEntries(stage);
  }

  // 2. Validate the new amount against total remaining due (now restored).
  const stagesArr = (paymentDoc.timeline || []) as any[];
  const totalRemaining = roundToTwoDecimals(
    stagesArr.reduce(
      (sum, s) => sum + Math.max(Number(s?.dueAmount ?? 0), 0),
      0,
    ),
  );
  if (totalRemaining <= 0) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'All milestones are fully paid by other payments. Adjust the schedule before changing this transaction.',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }
  if (newAmount > totalRemaining) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      `Amount exceeds total remaining due of ${totalRemaining}. Reduce the amount or adjust the schedule first.`,
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  // 3. Re-run FIFO with the new amount.
  const bankObjectId = finalBankAccountId
    ? getObjectId(finalBankAccountId as any)
    : undefined;

  let remaining = newAmount;
  let allocatedCount = 0;
  for (const stage of stagesArr) {
    if (remaining <= 0) break;
    const stageDue = Math.max(Number(stage?.dueAmount ?? 0), 0);
    if (stageDue <= 0) continue;
    const allocated = roundToTwoDecimals(Math.min(remaining, stageDue));
    if (allocated <= 0) continue;

    const newEntry: Record<string, unknown> = {
      amount: allocated,
      receivedAt: finalReceivedAt,
      ...(bankObjectId ? { bankAccountId: bankObjectId } : {}),
      method: finalMethod,
      note: finalNote,
      reference,
      ...(userId ? { createdBy: userId } : {}),
    };

    stage.payments = Array.isArray(stage.payments) ? stage.payments : [];
    stage.payments.push(newEntry);
    stage.dueAmount = roundToTwoDecimals(Math.max(stageDue - allocated, 0));
    recalculateStageFromPaymentEntries(stage);

    allocatedCount += 1;
    remaining = roundToTwoDecimals(remaining - allocated);
  }

  if (allocatedCount === 0) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Could not re-allocate the payment to any milestone',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  recalculatePaymentDocumentTotals(paymentDoc, userId);
  await paymentDoc.save();

  return {
    success: true,
    message: 'Payment entries updated successfully',
    updatedCount: allocatedCount,
    reference,
    totalAllocated: newAmount,
  };
};

/**
 * Delete every entry that belongs to the same bulk transaction (matched by
 * `reference`). Restores `dueAmount` on each affected stage and recomputes
 * stage statuses + document totals atomically.
 */
export const deletePaymentEntriesByReference = async ({
  customerId,
  companyId,
  reference,
  userId,
}: {
  customerId: string;
  companyId: string;
  reference: string;
  userId?: any;
}) => {
  if (!reference || !reference.trim()) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Reference is required',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  const paymentDoc = await CustomerPayment.findOne({
    customerId: getObjectId(customerId as any),
    company: getObjectId(companyId as any),
  });

  if (!paymentDoc)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment timeline not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  let removed = 0;
  for (const stage of paymentDoc.timeline as any[]) {
    const entries = Array.isArray(stage?.payments) ? stage.payments : [];
    const matches = entries.filter(
      (e: any) => e?.reference === reference,
    );
    if (matches.length === 0) continue;

    const restored = matches.reduce(
      (sum: number, e: any) => sum + Number(e?.amount || 0),
      0,
    );
    const currentDue = Number(stage.dueAmount ?? 0);
    if (stage.dueAmount !== undefined)
      stage.dueAmount = roundToTwoDecimals(currentDue + restored);

    for (const m of matches) m.deleteOne();
    removed += matches.length;

    recalculateStageFromPaymentEntries(stage);
  }

  if (removed === 0)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'No payment entries found for this reference',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  recalculatePaymentDocumentTotals(paymentDoc, userId);
  await paymentDoc.save();

  return {
    success: true,
    message: 'Payment entries deleted successfully',
    deletedCount: removed,
  };
};

export const getPaymentTimelines = async (
  input: UpsertPaymentTimelineInput,
) => {
  try {
    const { customerId, company } = input;
    // Populate the per-entry author so the Payment History view can render
    // "Added by <Team Member>" without a second round-trip per entry.
    const payment = await CustomerPayment.findOne({ customerId, company })
      .populate({
        path: 'timeline.payments.createdBy',
        select: 'firstName lastName',
      });
    if (!payment)
      return {
        totalAmount: 0,
        paidAmount: 0,
        overallStatus: PaymentStatus.PENDING,
        timeline: [],
      };

    const { totalAmount, paidAmount, overallStatus, timeline } = payment || {};

    const safeTimeline = (timeline || []).map((stage: any) => {
      const payments = Array.isArray(stage?.payments) ? stage.payments : [];
      if (payments.length === 0 && Number(stage?.paid || 0) > 0)
        return {
          ...(stage.toObject?.() ?? stage),
          payments: [
            {
              amount: Number(stage.paid || 0),
              receivedAt: stage.lastPaidAt,
              method: stage.method,
              bankAccountId: stage.bankAccountId,
            },
          ],
        };

      return stage;
    });

    return {
      totalAmount,
      paidAmount,
      overallStatus,
      timeline: safeTimeline,
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      defaultStatus.INTERNAL_SERVER_ERROR,
      'Failed to get payment timelines',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }
};
