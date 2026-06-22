/**
 * When the project's default GST charge (isDefault: true, name: "GST")
 * changes, ripple the new rate forward to every customer's PENDING
 * payment-timeline stages. Stages that already have any payment
 * recorded against them (paid > 0) are locked at their original rate
 * per product decision Q1 — only zero-payment stages get re-stamped.
 *
 * Used by the projectCharge service's update path. Kept in a separate
 * file so the import graph stays one-way: projectCharge → customer
 * payment (not the reverse).
 */
import { Types } from 'mongoose';

import { CustomerPayment } from '@/modules/customer/payment/payment.model';
import { Customer } from '@/modules/customer/customer.model';
import { UnitBookingOrHold } from '@/modules/activity/unitBookingOrHold/unitBookingOrHold.model';

const roundToTwoDecimals = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Whole-rupee rounding. Matches the rounding convention the timeline
 * builder uses (operators flagged decimals in milestone tables as
 * confusing). All recalculated GST + dueAmount values land on a
 * whole rupee.
 */
const roundToWholeRupee = (n: number): number => Math.round(Number(n) || 0);

/**
 * Re-stamp the GST portion of every pending stage on every customer
 * tied to the given project. Returns a small summary the caller can
 * log to operators.
 *
 *   - `customersTouched` — distinct customers that had at least one
 *     stage recalculated.
 *   - `stagesRecalculated` — total number of installment stages whose
 *     `breakdown.gstAmount` / `dueAmount` / `breakdown.gstRatePct`
 *     changed.
 *   - `customersLocked` — customers we considered but skipped (every
 *     installment stage was already paid or partially paid, so the
 *     rate is locked).
 *
 * Implementation notes:
 *   - Only stages with `kind: 'installment'` are touched. Other-charges
 *     stages have no GST line by design.
 *   - Only stages with `paid === 0` are touched. This matches the rule
 *     "lock the term once any rupee is collected."
 *   - `breakdown.baseAmount` is preserved — only GST is recomputed.
 *   - `dueAmount` is recomputed as base + new GST (the stage's full
 *     gross). `paid` stays 0, so balance equals dueAmount.
 *   - `totalAmount` on the CustomerPayment doc is recomputed as the
 *     sum of all stage dueAmounts + paid amounts so the grand total
 *     reflects the new rate.
 */
export const recalcGstForProjectPendingStages = async (params: {
  projectId: string | Types.ObjectId;
  newGstRatePct: number;
}): Promise<{
  customersTouched: number;
  stagesRecalculated: number;
  customersLocked: number;
}> => {
  const projectId =
    typeof params.projectId === 'string'
      ? new Types.ObjectId(params.projectId)
      : params.projectId;
  const newRate = Math.max(0, Number(params.newGstRatePct) || 0);

  // Find every customer whose unitBookingOrHold points at this project
  // (builder flow). Broker customers don't carry GST timelines, so we
  // safely skip them — their UnitBookingOrHold ties to a property,
  // not a project field on the booking doc directly.
  const ubohRows = await UnitBookingOrHold.find(
    { project: projectId },
    { _id: 1 },
  ).lean();
  if (ubohRows.length === 0) {
    return { customersTouched: 0, stagesRecalculated: 0, customersLocked: 0 };
  }

  const customerRows = await Customer.find(
    { unitBookingOrHold: { $in: ubohRows.map((r) => r._id) } },
    { _id: 1 },
  ).lean();
  if (customerRows.length === 0) {
    return { customersTouched: 0, stagesRecalculated: 0, customersLocked: 0 };
  }

  const customerIds = customerRows.map((c) => c._id);
  const paymentDocs = await CustomerPayment.find({
    customerId: { $in: customerIds },
  });

  let customersTouched = 0;
  let stagesRecalculated = 0;
  let customersLocked = 0;

  for (const doc of paymentDocs) {
    let touchedThisDoc = false;

    for (const stage of doc.timeline as any[]) {
      // Only installment stages have GST. Skip Other Charges and any
      // legacy lump stages whose breakdown is zeroed (no base to apply
      // a rate against).
      if (stage?.kind !== 'installment') continue;
      const base = Number(stage?.breakdown?.baseAmount ?? 0);
      if (base <= 0) continue;
      // Locked once any payment is received.
      if (Number(stage?.paid ?? 0) > 0) continue;

      // Whole-rupee rounding — same convention the timeline builder
      // uses. Base stays as-is (already whole for stages created
      // under the new flow; may be 2-decimal for legacy-migrated
      // stages — still gets a clean whole-rupee GST + total).
      const newGst = roundToWholeRupee((base * newRate) / 100);
      const newTotal = roundToWholeRupee(base + newGst);

      const prevGst = Number(stage?.breakdown?.gstAmount ?? 0);
      const prevTotal = Number(stage?.dueAmount ?? 0);
      // No-op when the rate hasn't actually changed for this stage.
      if (
        roundToWholeRupee(prevGst) === newGst &&
        roundToWholeRupee(prevTotal) === newTotal &&
        Number(stage?.breakdown?.gstRatePct ?? 0) === newRate
      ) {
        continue;
      }

      stage.breakdown.gstAmount = newGst;
      stage.breakdown.gstRatePct = newRate;
      stage.dueAmount = newTotal;
      stagesRecalculated += 1;
      touchedThisDoc = true;
    }

    if (touchedThisDoc) {
      // Recompute the doc-level totalAmount. It's defined as the sum
      // of all stage dueAmounts + paid amounts (the grand total the
      // customer is on the hook for). paidAmount stays as-is because
      // we never touched any paid stage. Whole-rupee.
      const newTotalAmount = (doc.timeline as any[]).reduce(
        (sum, s) => sum + Number(s?.dueAmount ?? 0) + Number(s?.paid ?? 0),
        0,
      );
      (doc as any).totalAmount = roundToWholeRupee(newTotalAmount);
      await doc.save();
      customersTouched += 1;
    } else {
      customersLocked += 1;
    }
  }

  return { customersTouched, stagesRecalculated, customersLocked };
};
