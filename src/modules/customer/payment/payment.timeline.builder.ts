import { Types } from 'mongoose';
import { PaymentType } from '@/shared/constants/enum.constant';
import { getObjectId } from '@/shared/utils/commonHelper';
import { calculateStageStatus, PaymentStatus } from '@/modules/customer/payment/payment.helper';

type PaymentPlanLike = {
  downPayment?: number;
  downPaymentType?: string;
  installmentMonth?: number;
};

/** Round amount to max 2 decimal places */
const roundToTwoDecimals = (amount: number): number => {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
};

/**
 * Round to a whole rupee. Used by the GST-aware breakdown flow so the
 * customer's milestone table never shows decimals (operators flagged
 * 6.82 / 1.23 type values as confusing). Rounding diff is absorbed
 * into the LAST installment in `buildBreakdownSchedule`, so the totals
 * still reconcile exactly to (basePrice + gstAmount).
 */
const roundToWholeRupee = (amount: number): number => {
  return Math.round(Number(amount) || 0);
};

/**
 * Scheduled booking / down payment for the plan (matches BookOrHoldUnitForm).
 */
export const computeScheduledBookingFromPlan = (
  totalAmount: number,
  paymentPlan: PaymentPlanLike,
): number => {
  const t = roundToTwoDecimals(Number(totalAmount) || 0);
  const down = Number(paymentPlan?.downPayment ?? 0);
  const typ = String(paymentPlan?.downPaymentType ?? 'percentage').toLowerCase();
  if (typ === PaymentType.PERCENTAGE || typ === 'percentage') {
    return roundToTwoDecimals((t * down) / 100);
  }
  return roundToTwoDecimals(down);
};

/**
 * Split (total - scheduled booking) across N installments; last row matches
 * legacy customer.service formula so totals reconcile with totalAmount.
 */
export const buildEmiScheduledAmounts = (
  totalAmount: number,
  scheduledBooking: number,
  installmentMonth: number,
): number[] => {
  const n = Math.max(0, Math.floor(Number(installmentMonth) || 0));
  if (n === 0) return [];

  const ta = Number(totalAmount) || 0;
  const sb = Number(scheduledBooking) || 0;
  const remainingAfterBooking = Math.max(0, ta - sb);
  const installmentAmount = n > 0 ? remainingAfterBooking / n : 0;

  const amounts: number[] = [];
  for (let i = 1; i <= n; i++) {
    if (i === n) {
      const finalInstallmentAmount = ta - sb - installmentAmount * (i - 1);
      amounts.push(roundToTwoDecimals(finalInstallmentAmount));
    } else {
      amounts.push(roundToTwoDecimals(installmentAmount));
    }
  }

  return amounts;
};

export type InitialTimelineStage = {
  label: string;
  dueDate?: Date;
  dueAmount: number;
  paid: number;
  status: PaymentStatus;
  bankAccountId?: string | Types.ObjectId;
  /** Ledger lines so `addPaymentEntry` sum matches `paid` and UI history has `_id` for edit/delete */
  payments?: Array<{
    amount: number;
    receivedAt: Date;
    bankAccountId?: Types.ObjectId;
  }>;
  // Phase: GST-aware milestones. Optional so legacy lump-mode callers
  // (no basePrice supplied) keep their existing shape. When set, the
  // breakdown describes the COMPOSITION of dueAmount + the original
  // paid portion combined (not the proportional split of remaining
  // dues) — i.e. baseAmount + gstAmount === (dueAmount + paid) at
  // stage creation. The recalc hook only touches stages whose
  // paid === 0.
  kind?: 'installment' | 'otherCharges';
  breakdown?: {
    baseAmount: number;
    gstAmount: number;
    gstRatePct: number;
  };
};

/**
 * Apply received cash to booking milestone first, then EMIs in order.
 * `dueAmount` on each stage is **remaining** balance for that line.
 */
export const buildInitialTimelineWaterfall = (input: {
  scheduledBooking: number;
  emiAmounts: number[];
  receivedTotal: number;
  dueDateBase: Date;
  bankAccountId?: string | Types.ObjectId;
}): InitialTimelineStage[] => {
  const {
    scheduledBooking,
    emiAmounts,
    receivedTotal,
    dueDateBase,
    bankAccountId,
  } = input;

  const sb = Math.max(0, roundToTwoDecimals(Number(scheduledBooking) || 0));
  let cash = Math.max(0, roundToTwoDecimals(Number(receivedTotal) || 0));

  const bPaid = roundToTwoDecimals(Math.min(cash, sb));
  const bRem = Math.max(0, roundToTwoDecimals(sb - bPaid));
  cash = roundToTwoDecimals(cash - bPaid);

  const bookingDueDate = new Date(dueDateBase);
  const bookingPayments =
    bPaid > 0
      ? [
          {
            amount: bPaid,
            receivedAt: bookingDueDate,
            ...(bankAccountId
              ? { bankAccountId: getObjectId(bankAccountId as any) }
              : {}),
          },
        ]
      : undefined;

  const timeline: InitialTimelineStage[] = [
    {
      label: 'Booking Amount',
      dueDate: bookingDueDate,
      dueAmount: bRem,
      paid: bPaid,
      status: calculateStageStatus(
        bPaid,
        bRem,
        bookingDueDate,
      ) as PaymentStatus,
      ...(bankAccountId ? { bankAccountId } : {}),
      ...(bookingPayments ? { payments: bookingPayments } : {}),
    },
  ];

  for (let i = 0; i < emiAmounts.length; i++) {
    const s = Math.max(0, roundToTwoDecimals(Number(emiAmounts[i]) || 0));
    const p = roundToTwoDecimals(Math.min(cash, s));
    const rem = Math.max(0, roundToTwoDecimals(s - p));
    cash = roundToTwoDecimals(cash - p);

    const dueDate = new Date(
      dueDateBase.getFullYear(),
      dueDateBase.getMonth() + i + 1,
      1,
    );

    const instPayments =
      p > 0 ? [{ amount: p, receivedAt: new Date(dueDate) }] : undefined;

    timeline.push({
      label: `Installment ${i + 1}`,
      dueDate,
      dueAmount: rem,
      paid: p,
      status: calculateStageStatus(p, rem, dueDate) as PaymentStatus,
      ...(instPayments ? { payments: instPayments } : {}),
    });
  }

  return timeline;
};

/**
 * Split base+GST across the booking + N installments and emit a trailing
 * "Other Charges" stage. Returns one breakdown row per stage in order:
 * `[booking, ...installments, otherCharges?]`. The last installment
 * absorbs rounding so the totals reconcile exactly.
 *
 * The downPayment % from the plan applies to (base + GST) only — NOT to
 * other charges. Other charges are billed as a single trailing milestone
 * (product decision A1) due on the last installment's date (B2).
 */
type StageBreakdown = {
  baseAmount: number;
  gstAmount: number;
  gstRatePct: number;
  kind: 'installment' | 'otherCharges';
};

export const buildBreakdownSchedule = (params: {
  basePrice: number;
  gstAmount: number;
  gstRatePct: number;
  otherChargesAmount: number;
  paymentPlan: PaymentPlanLike;
}): StageBreakdown[] => {
  // Round inputs to whole rupees up-front so every downstream stage
  // total comes out clean (operators don't want decimals showing in
  // milestone tables — see commit message).
  const base = Math.max(0, roundToWholeRupee(Number(params.basePrice) || 0));
  const gst = Math.max(0, roundToWholeRupee(Number(params.gstAmount) || 0));
  const gstRate = Math.max(0, Number(params.gstRatePct) || 0);

  const baseAndGst = base + gst;

  // Down payment percentage applies to (base + GST). Compute the ratio
  // first so we can split base and gst portions consistently.
  const down = Number(params.paymentPlan?.downPayment ?? 0);
  const typ = String(
    params.paymentPlan?.downPaymentType ?? 'percentage',
  ).toLowerCase();
  const downAmount =
    typ === PaymentType.PERCENTAGE || typ === 'percentage'
      ? roundToWholeRupee((baseAndGst * down) / 100)
      : roundToWholeRupee(down);
  const downRatio = baseAndGst > 0 ? downAmount / baseAndGst : 0;

  const bookingBase = roundToWholeRupee(base * downRatio);
  const bookingGst = roundToWholeRupee(gst * downRatio);

  const n = Math.max(
    0,
    Math.floor(Number(params.paymentPlan?.installmentMonth) || 0),
  );

  const installments: StageBreakdown[] = [];
  if (n > 0) {
    const remainingBase = base - bookingBase;
    const remainingGst = gst - bookingGst;
    const perInstBase = remainingBase / n;
    const perInstGst = remainingGst / n;

    let runningBase = 0;
    let runningGst = 0;
    for (let i = 1; i <= n; i++) {
      let b: number;
      let g: number;
      if (i === n) {
        // Last installment soaks up the whole-rupee rounding diff so
        // booking + all installments reconcile exactly to (base + gst).
        b = remainingBase - runningBase;
        g = remainingGst - runningGst;
      } else {
        b = roundToWholeRupee(perInstBase);
        g = roundToWholeRupee(perInstGst);
        runningBase += b;
        runningGst += g;
      }
      installments.push({
        baseAmount: b,
        gstAmount: g,
        gstRatePct: gstRate,
        kind: 'installment',
      });
    }
  }

  const out: StageBreakdown[] = [
    {
      baseAmount: bookingBase,
      gstAmount: bookingGst,
      gstRatePct: gstRate,
      kind: 'installment',
    },
    ...installments,
  ];

  const other = Math.max(
    0,
    roundToWholeRupee(Number(params.otherChargesAmount) || 0),
  );
  if (other > 0) {
    // Other Charges is its own bucket — it does NOT participate in
    // the installment rounding fix-up above. Rounded to a whole rupee
    // independently so the row never shows decimals either.
    out.push({
      baseAmount: 0,
      gstAmount: 0,
      gstRatePct: 0,
      kind: 'otherCharges',
    });
  }

  return out;
};

/**
 * Convenience: plan + totals + received → full timeline for createCustomer.
 *
 * Two modes:
 *   1. **Breakdown mode** — caller passes basePrice/gstAmount/gstRatePct/
 *      otherChargesAmount. Each installment carries its base+GST split
 *      and a trailing "Other Charges" stage gets appended (due date =
 *      last installment date, per product decision B2). Cash from
 *      `receivedTotal` waterfalls Booking → EMIs → Other Charges in
 *      order (FIFO by date, same as legacy).
 *   2. **Lump mode** — basePrice not supplied. Treats `totalAmount` as
 *      a single unsplit number and emits the legacy timeline shape.
 *      Used by any call site that hasn't been migrated yet; the broker
 *      flow also lands here.
 */
export const buildBuilderCustomerPaymentTimeline = (params: {
  totalAmount: number;
  paymentPlan: PaymentPlanLike;
  receivedTotal: number;
  dueDateBase?: Date;
  bankAccountId?: string | Types.ObjectId;
  // Phase: GST-aware milestones. Set together; if any is missing
  // we fall back to lump mode for backward compat.
  basePrice?: number;
  gstAmount?: number;
  gstRatePct?: number;
  otherChargesAmount?: number;
}): InitialTimelineStage[] => {
  const {
    totalAmount,
    paymentPlan,
    receivedTotal,
    dueDateBase,
    bankAccountId,
    basePrice,
    gstAmount,
    gstRatePct,
    otherChargesAmount,
  } = params;

  const breakdownProvided =
    typeof basePrice === 'number' &&
    typeof gstAmount === 'number' &&
    typeof gstRatePct === 'number';

  if (!breakdownProvided) {
    // Lump mode — keep the legacy shape so callers that haven't been
    // updated yet (e.g. older bookings without a price split) get the
    // same timeline they always got.
    const ta = roundToTwoDecimals(Number(totalAmount) || 0);
    const scheduledBooking = computeScheduledBookingFromPlan(ta, paymentPlan);
    const n = Math.max(
      0,
      Math.floor(Number(paymentPlan?.installmentMonth) || 0),
    );
    const emiAmounts = buildEmiScheduledAmounts(ta, scheduledBooking, n);

    return buildInitialTimelineWaterfall({
      scheduledBooking,
      emiAmounts,
      receivedTotal: roundToTwoDecimals(receivedTotal),
      dueDateBase: dueDateBase ? new Date(dueDateBase) : new Date(),
      bankAccountId,
    });
  }

  const breakdowns = buildBreakdownSchedule({
    basePrice: basePrice as number,
    gstAmount: gstAmount as number,
    gstRatePct: gstRatePct as number,
    otherChargesAmount: otherChargesAmount ?? 0,
    paymentPlan,
  });

  const base = dueDateBase ? new Date(dueDateBase) : new Date();
  // Round the received cash to a whole rupee too — keeps the
  // waterfall arithmetic clean (Math.min / subtraction stays integer
  // when both operands are integer). Operators flagged decimal
  // amounts in milestone tables; this prevents them from sneaking in
  // via the booking-amount entry.
  let cash = Math.max(0, roundToWholeRupee(Number(receivedTotal) || 0));

  const stages: InitialTimelineStage[] = [];
  // Last installment date — needed for the trailing Other Charges row.
  const installmentCount = Math.max(
    0,
    Math.floor(Number(paymentPlan?.installmentMonth) || 0),
  );
  const lastInstallmentDate = new Date(
    base.getFullYear(),
    base.getMonth() + installmentCount,
    1,
  );

  for (let idx = 0; idx < breakdowns.length; idx++) {
    const b = breakdowns[idx];
    const total = b.baseAmount + b.gstAmount;

    let dueDate: Date;
    let label: string;
    let dueAmount: number;
    if (b.kind === 'otherCharges') {
      // Trailing "Other Charges" milestone — due date matches the last
      // installment so the customer doesn't get an extra surprise date.
      dueDate = lastInstallmentDate;
      label = 'Other Charges';
      dueAmount = roundToWholeRupee(Number(otherChargesAmount) || 0);
    } else if (idx === 0) {
      dueDate = base;
      label = 'Booking Amount';
      dueAmount = total;
    } else {
      // idx = 1..N maps to installment 1..N. Same monthly offset rule
      // as the legacy waterfall (`base.month + idx`).
      dueDate = new Date(base.getFullYear(), base.getMonth() + idx, 1);
      label = `Installment ${idx}`;
      dueAmount = total;
    }

    // Whole-rupee subtraction here — `cash`, `dueAmount`, and the
    // resulting `stagePaid` / `stageRem` all stay integer.
    const stagePaid = Math.min(cash, dueAmount);
    const stageRem = Math.max(0, dueAmount - stagePaid);
    cash = cash - stagePaid;

    const payments =
      stagePaid > 0
        ? [
            {
              amount: stagePaid,
              receivedAt: new Date(dueDate),
              ...(idx === 0 && bankAccountId
                ? { bankAccountId: getObjectId(bankAccountId as any) }
                : {}),
            },
          ]
        : undefined;

    stages.push({
      label,
      dueDate,
      dueAmount: stageRem,
      paid: stagePaid,
      status: calculateStageStatus(
        stagePaid,
        stageRem,
        dueDate,
      ) as PaymentStatus,
      ...(idx === 0 && bankAccountId ? { bankAccountId } : {}),
      ...(payments ? { payments } : {}),
      kind: b.kind,
      breakdown: {
        baseAmount: b.baseAmount,
        gstAmount: b.gstAmount,
        gstRatePct: b.gstRatePct,
      },
    });
  }

  return stages;
};
