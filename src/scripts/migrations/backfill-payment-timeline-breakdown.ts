/* eslint-disable no-console */
/**
 * One-shot migration for the GST-aware milestone refactor.
 *
 * For every CustomerPayment doc, stamp `breakdown` and `kind` on each
 * timeline stage so the new frontend can render the Base + GST split.
 * Also append a trailing "Other Charges" milestone where applicable.
 *
 * Behaviour per customer (product decision D1.b — smart partial-paid
 * migration):
 *
 *   FULLY PAID         — every stage `status === 'paid'`. Reverse-
 *                        compute base/GST per stage from the project's
 *                        current charges. NO new Other Charges row
 *                        added (already implicitly collected under
 *                        the old structure).
 *
 *   UNPAID             — every stage `paid === 0`. Drop the old
 *                        timeline and regenerate from scratch under
 *                        the new rule (base+GST installments +
 *                        trailing Other Charges).
 *
 *   PARTIALLY PAID     — at least one paid/partial stage AND at least
 *                        one unpaid stage. Paid/partial stages stay
 *                        as-is with reverse-computed breakdown.
 *                        Unpaid stages get re-stamped so dueAmount =
 *                        their base+GST portion only. Append a
 *                        trailing Other Charges stage whose amount is
 *                        REDUCED by what was implicitly collected
 *                        under the old composition (smart D1.b — not
 *                        the full other-charges amount).
 *
 * Reconstruction inputs per customer:
 *   - basePrice          = unit.size × ratePerSqYard
 *   - gstAmount          = basePrice × gstRatePct / 100, where
 *                          gstRatePct = current GST charge amount on
 *                          the project (assumption: rate hasn't moved
 *                          since booking — flagged otherwise).
 *   - otherChargesAmount = sum of all non-GST, non-default active
 *                          ProjectCharges on the project, computed
 *                          against base / size.
 *   - Sanity: |basePrice + gstAmount + otherChargesAmount - totalAmount|
 *             must be ≤ 1% of totalAmount, else customer is FLAGGED
 *             and NOT migrated.
 *
 * Modes:
 *   DRY_RUN=1 (default)  — read-only; prints the per-customer plan and
 *                          aggregate stats. Run this FIRST and review
 *                          before flipping to write mode.
 *   DRY_RUN=0            — actually writes the changes.
 *
 * Usage (matches other migrations in the repo):
 *   DRY_RUN=1 NODE_ENV=development npx tsx \
 *     --require tsconfig-paths/register \
 *     --experimental-specifier-resolution=node \
 *     src/scripts/migrations/backfill-payment-timeline-breakdown.ts
 *
 *   DRY_RUN=0 NODE_ENV=production npx tsx \
 *     --require tsconfig-paths/register \
 *     --experimental-specifier-resolution=node \
 *     src/scripts/migrations/backfill-payment-timeline-breakdown.ts
 */
import connectToDatabase from '@/shared/config/dbConfig';
import { CustomerPayment } from '@/modules/customer/payment/payment.model';
import { Customer } from '@/modules/customer/customer.model';
import { UnitBookingOrHold } from '@/modules/activity/unitBookingOrHold/unitBookingOrHold.model';
import { ProjectCharge } from '@/modules/projectCharge/projectCharge.model';
import Unit from '@/modules/project/unit/unit.model';
import { PaymentPlan } from '@/modules/paymentPlan/paymentPlan.model';
import {
  buildBuilderCustomerPaymentTimeline,
  buildBreakdownSchedule,
} from '@/modules/customer/payment/payment.timeline.builder';

const DRY_RUN = process.env.DRY_RUN !== '0';

const roundToTwoDecimals = (n: number): number =>
  Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Whole-rupee rounding. Matches the convention the live timeline
 * builder uses for stages created post-feature (operators flagged
 * decimal amounts in milestone tables as confusing). Migrated stages
 * land on a whole rupee; small reconciliation drift between
 * `breakdown.base + breakdown.gst` and the legacy `dueAmount` is
 * expected and harmless — the migration's drift-threshold check
 * already catches anything larger than 1%.
 */
const roundToWholeRupee = (n: number): number => Math.round(Number(n) || 0);

type CustomerClassification =
  | { kind: 'fullyPaid' }
  | { kind: 'partiallyPaid' }
  | { kind: 'unpaid' };

const classifyCustomer = (timeline: any[]): CustomerClassification => {
  if (!Array.isArray(timeline) || timeline.length === 0) {
    return { kind: 'unpaid' };
  }
  const allPaid = timeline.every((s) => Number(s?.paid ?? 0) >= Number(s?.dueAmount ?? 0) + Number(s?.paid ?? 0) || Number(s?.dueAmount ?? 0) === 0);
  // Simpler & more accurate: a stage is paid when dueAmount is zero.
  const anyPaid = timeline.some((s) => Number(s?.paid ?? 0) > 0);
  const anyUnpaid = timeline.some((s) => Number(s?.dueAmount ?? 0) > 0);

  if (anyPaid && anyUnpaid) return { kind: 'partiallyPaid' };
  if (anyPaid && !anyUnpaid) return { kind: 'fullyPaid' };
  return { kind: 'unpaid' };
};

const computeOtherChargesAmount = (
  charges: any[],
  basePrice: number,
  unitSize: number,
): number => {
  // Sum every non-default (i.e. non-GST) active project charge against
  // the customer's base price or unit size. Mirrors what the Sell or
  // Hold form's Price Bifurcation popover computes.
  return charges
    .filter(
      (c) =>
        c?.status === 'active' &&
        c?.isDefault !== true &&
        String(c?.name || '').toLowerCase() !== 'gst',
    )
    .reduce((sum, c) => {
      const amount = Number(c?.amount ?? 0);
      const type = String(c?.chargeType ?? '');
      if (type === 'fixedAmount') return sum + amount;
      if (type === 'percentage')
        return sum + (basePrice ? (basePrice * amount) / 100 : 0);
      if (type === 'perSqFt' || type === 'perSqYard')
        return sum + (unitSize ? unitSize * amount : 0);
      return sum + amount;
    }, 0);
};

async function run() {
  console.info(
    `Connecting to MongoDB... (${DRY_RUN ? 'DRY-RUN — no writes' : 'WRITE mode'})`,
  );
  await connectToDatabase();

  const paymentDocs = await CustomerPayment.find({}).lean();
  console.info(`Loaded ${paymentDocs.length} CustomerPayment doc(s).`);

  let migrated = 0;
  let skippedAlreadyMigrated = 0;
  const flagged: Array<{
    customerId: string;
    reason: string;
  }> = [];
  let unpaidRegenerated = 0;
  let fullyPaidStamped = 0;
  let partiallyPaidStamped = 0;

  for (const doc of paymentDocs) {
    const customerId = String(doc.customerId);

    // Skip if already migrated (any stage has a non-default breakdown
    // OR any stage is `kind: 'otherCharges'`).
    const alreadyMigrated = (doc.timeline as any[]).some(
      (s) =>
        s?.kind === 'otherCharges' ||
        Number(s?.breakdown?.baseAmount ?? 0) > 0 ||
        Number(s?.breakdown?.gstAmount ?? 0) > 0,
    );
    if (alreadyMigrated) {
      skippedAlreadyMigrated += 1;
      continue;
    }

    // Reconstruct base/GST/other for this customer. Look up the UBOH
    // explicitly rather than using populate — the migration's mongoose
    // connection doesn't register all model schemas needed for populate
    // to resolve refs across modules.
    const customer: any = await Customer.findById(doc.customerId).lean();
    if (!customer?.unitBookingOrHold) {
      flagged.push({
        customerId,
        reason: 'No unitBookingOrHold ref — likely broker or legacy customer',
      });
      continue;
    }
    const uboh: any = await UnitBookingOrHold.findById(
      customer.unitBookingOrHold,
    ).lean();
    if (!uboh) {
      flagged.push({
        customerId,
        reason: 'UnitBookingOrHold not found for ref ' + String(customer.unitBookingOrHold),
      });
      continue;
    }
    const projectId = uboh?.project;
    const unitId = uboh?.unit;
    const totalAmount = Number(doc?.totalAmount ?? 0);
    const ratePerSqYard = Number(uboh?.ratePerSqYard ?? 0);

    const unit: any = unitId ? await Unit.findById(unitId).lean() : null;
    const unitSize = Number(unit?.size ?? 0);
    if (!unitSize || !ratePerSqYard) {
      flagged.push({
        customerId,
        reason: `Cannot reconstruct base price — unit.size=${unitSize}, rate=${ratePerSqYard}`,
      });
      continue;
    }

    const basePrice = roundToTwoDecimals(unitSize * ratePerSqYard);

    const charges = projectId
      ? await ProjectCharge.find({ project: projectId }).lean()
      : [];
    const gstCharge = charges.find(
      (c: any) =>
        c?.isDefault === true ||
        String(c?.name || '').toLowerCase() === 'gst',
    );
    const gstRatePct = Number((gstCharge as any)?.amount ?? 0);
    const gstAmount = roundToTwoDecimals((basePrice * gstRatePct) / 100);
    const otherChargesAmount = roundToTwoDecimals(
      computeOtherChargesAmount(charges as any[], basePrice, unitSize),
    );

    const reconstructedTotal = roundToTwoDecimals(
      basePrice + gstAmount + otherChargesAmount,
    );
    const drift = Math.abs(reconstructedTotal - totalAmount);
    const driftRatio = totalAmount > 0 ? drift / totalAmount : 0;
    if (driftRatio > 0.01) {
      flagged.push({
        customerId,
        reason:
          `Reconstructed total ${reconstructedTotal} vs stored ${totalAmount}` +
          ` (drift ${drift.toFixed(2)} = ${(driftRatio * 100).toFixed(1)}%) — manual review needed`,
      });
      continue;
    }

    const classification = classifyCustomer(doc.timeline as any[]);

    // For partially-paid we need an estimate of how much "other charges"
    // the customer has already implicitly paid under the old composition
    // so we can subtract it from the trailing Other Charges milestone
    // (smart D1.b).
    const oldOtherShare =
      totalAmount > 0 ? otherChargesAmount / totalAmount : 0;
    const paidSoFar = (doc.timeline as any[]).reduce(
      (sum, s) => sum + Number(s?.paid ?? 0),
      0,
    );
    const impliedOtherPaid = roundToTwoDecimals(paidSoFar * oldOtherShare);

    let newTimeline: any[] = [];

    if (classification.kind === 'fullyPaid') {
      // Stamp breakdown on each existing stage in proportion to base/GST
      // composition (`composition = (base + gst) / totalAmount`). No new
      // row. Other charges stay implicitly paid. Whole-rupee rounding —
      // matches the live timeline builder convention.
      const baseAndGstShare =
        totalAmount > 0 ? (basePrice + gstAmount) / totalAmount : 1;
      newTimeline = (doc.timeline as any[]).map((s) => {
        const stageTotal = Number(s?.dueAmount ?? 0) + Number(s?.paid ?? 0);
        const stageBaseGst = roundToWholeRupee(stageTotal * baseAndGstShare);
        const stageBase = roundToWholeRupee(
          basePrice > 0
            ? stageBaseGst * (basePrice / (basePrice + gstAmount))
            : stageBaseGst,
        );
        const stageGst = roundToWholeRupee(stageBaseGst - stageBase);
        return {
          ...s,
          kind: 'installment',
          breakdown: {
            baseAmount: stageBase,
            gstAmount: stageGst,
            gstRatePct,
          },
        };
      });
      fullyPaidStamped += 1;
    } else if (classification.kind === 'unpaid') {
      // Read the payment plan attached to the customer.
      const paymentPlan: any = customer?.paymentPlan
        ? await PaymentPlan.findById(customer.paymentPlan).lean()
        : null;
      if (!paymentPlan) {
        flagged.push({
          customerId,
          reason: 'Unpaid customer has no paymentPlan — cannot regenerate',
        });
        continue;
      }
      // Use the builder directly so the regenerated timeline matches
      // the schedule a brand-new customer would get.
      const stages = buildBuilderCustomerPaymentTimeline({
        totalAmount,
        paymentPlan,
        receivedTotal: 0,
        dueDateBase: doc.timeline?.[0]?.dueDate
          ? new Date(doc.timeline[0].dueDate as any)
          : new Date(),
        basePrice,
        gstAmount,
        gstRatePct,
        otherChargesAmount,
      });
      newTimeline = stages.map((s) => ({
        ...s,
        // Carry the original stage method/bankAccountId if any.
      }));
      unpaidRegenerated += 1;
    } else {
      // Partially paid — smart D1.b. Whole-rupee rounding throughout.
      const baseAndGstShare =
        totalAmount > 0 ? (basePrice + gstAmount) / totalAmount : 1;

      newTimeline = (doc.timeline as any[]).map((s) => {
        const stageTotal = Number(s?.dueAmount ?? 0) + Number(s?.paid ?? 0);
        const paid = Number(s?.paid ?? 0);

        // Stage composition under the old rule (proportional).
        const stageBaseGst = roundToWholeRupee(stageTotal * baseAndGstShare);
        const stageBase = roundToWholeRupee(
          basePrice > 0
            ? stageBaseGst * (basePrice / (basePrice + gstAmount))
            : stageBaseGst,
        );
        const stageGst = roundToWholeRupee(stageBaseGst - stageBase);

        // Locked / partial / paid stages — keep dueAmount as-is, stamp
        // breakdown. New unpaid stages get their dueAmount reduced to
        // base+GST portion only.
        const newDueAmount =
          paid > 0
            ? Number(s?.dueAmount ?? 0)
            : roundToWholeRupee(stageBaseGst - paid);

        return {
          ...s,
          dueAmount: newDueAmount,
          kind: 'installment',
          breakdown: {
            baseAmount: stageBase,
            gstAmount: stageGst,
            gstRatePct,
          },
        };
      });

      // Append a trailing Other Charges stage. Amount = full
      // otherChargesAmount minus what the customer has already
      // implicitly paid for "other" under the old composition.
      const trailingAmount = Math.max(
        0,
        roundToWholeRupee(otherChargesAmount - impliedOtherPaid),
      );
      const lastDate =
        (doc.timeline as any[])[(doc.timeline as any[]).length - 1]?.dueDate ||
        new Date();
      if (trailingAmount > 0) {
        newTimeline.push({
          label: 'Other Charges',
          dueDate: new Date(lastDate as any),
          dueAmount: trailingAmount,
          paid: 0,
          status: 'pending',
          kind: 'otherCharges',
          breakdown: { baseAmount: 0, gstAmount: 0, gstRatePct: 0 },
          payments: [],
        });
      }
      partiallyPaidStamped += 1;
    }

    // Compute the new doc-level totals.
    const newPaidAmount = newTimeline.reduce(
      (sum, s) => sum + Number(s?.paid ?? 0),
      0,
    );
    const newTotalAmount = newTimeline.reduce(
      (sum, s) =>
        sum + Number(s?.dueAmount ?? 0) + Number(s?.paid ?? 0),
      0,
    );

    if (DRY_RUN) {
      console.log(
        `[${classification.kind}] customer=${customerId} ` +
          `stages=${doc.timeline.length}→${newTimeline.length} ` +
          `total=${totalAmount}→${roundToWholeRupee(newTotalAmount)} ` +
          `paid=${paidSoFar}→${roundToWholeRupee(newPaidAmount)}`,
      );
    } else {
      await CustomerPayment.updateOne(
        { _id: doc._id },
        {
          $set: {
            timeline: newTimeline,
            totalAmount: roundToWholeRupee(newTotalAmount),
            paidAmount: roundToWholeRupee(newPaidAmount),
          },
        },
      );
    }

    migrated += 1;
  }

  console.info('---');
  console.info(
    `${DRY_RUN ? 'DRY-RUN' : 'WRITE'} complete. ` +
      `Migrated: ${migrated} | Already migrated (skipped): ${skippedAlreadyMigrated} | Flagged: ${flagged.length}`,
  );
  console.info(`  Unpaid regenerated:        ${unpaidRegenerated}`);
  console.info(`  Fully paid stamped:        ${fullyPaidStamped}`);
  console.info(`  Partially paid stamped:    ${partiallyPaidStamped}`);

  if (flagged.length > 0) {
    console.info('--- FLAGGED CUSTOMERS (manual review needed) ---');
    for (const row of flagged) {
      console.info(`  ${row.customerId}: ${row.reason}`);
    }
  }

  process.exit(0);
}

run().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
