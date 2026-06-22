/* eslint-disable no-console */
/**
 * One-shot pass that rounds every CustomerPayment timeline's numeric
 * display fields to whole rupees:
 *
 *   - stage.dueAmount               → whole rupee
 *   - stage.breakdown.baseAmount    → whole rupee
 *   - stage.breakdown.gstAmount     → whole rupee
 *   - doc.totalAmount               → re-summed from new values, whole rupee
 *
 * Intentionally leaves alone:
 *   - stage.paid               (must match real payment entries)
 *   - doc.paidAmount           (derived from real entries)
 *   - stage.payments[].amount  (real receipts — never round)
 *
 * Why this exists: the original GST-aware milestone migration used
 * 2-decimal rounding (6.82 / 1.23). The live builder now uses
 * whole-rupee rounding. This pass brings already-migrated customers
 * in line so the milestone table never shows decimals.
 *
 * Idempotent — re-running it is a no-op once values are whole.
 *
 * Usage (matches other migrations in the repo):
 *   DRY_RUN=1 NODE_ENV=development npx tsx \
 *     --require tsconfig-paths/register \
 *     --experimental-specifier-resolution=node \
 *     src/scripts/migrations/round-payment-timeline-to-whole-rupees.ts
 *
 *   DRY_RUN=0 NODE_ENV=production npx tsx \
 *     --require tsconfig-paths/register \
 *     --experimental-specifier-resolution=node \
 *     src/scripts/migrations/round-payment-timeline-to-whole-rupees.ts
 */
import connectToDatabase from '@/shared/config/dbConfig';
import { CustomerPayment } from '@/modules/customer/payment/payment.model';

const DRY_RUN = process.env.DRY_RUN !== '0';

const roundToWholeRupee = (n: number): number => Math.round(Number(n) || 0);

const isCloseToWhole = (n: number): boolean => Math.abs(n - Math.round(n)) < 0.001;

async function run() {
  console.info(
    `Connecting to MongoDB... (${DRY_RUN ? 'DRY-RUN — no writes' : 'WRITE mode'})`,
  );
  await connectToDatabase();

  const docs = await CustomerPayment.find({});
  console.info(`Loaded ${docs.length} CustomerPayment doc(s).`);

  let docsTouched = 0;
  let docsAlreadyClean = 0;
  let stagesTouched = 0;

  for (const doc of docs) {
    // Capture target total BEFORE any mutation so we can anchor the
    // rounded values back to round(original total). Without this,
    // independent per-stage rounding inflates the sum (5 × 9,999.8 all
    // round UP to 10,000 → 50,000 instead of 49,999).
    const originalTotalAmount = Number((doc as any).totalAmount ?? 0);
    const targetTotalAmount = roundToWholeRupee(originalTotalAmount);

    let touchedThisDoc = false;

    for (const stage of doc.timeline as any[]) {
      // Round dueAmount
      const oldDue = Number(stage?.dueAmount ?? 0);
      const newDue = roundToWholeRupee(oldDue);

      // Round breakdown if present
      const oldBase = Number(stage?.breakdown?.baseAmount ?? 0);
      const newBase = roundToWholeRupee(oldBase);
      const oldGst = Number(stage?.breakdown?.gstAmount ?? 0);
      const newGst = roundToWholeRupee(oldGst);

      const dueChanged = !isCloseToWhole(oldDue) || oldDue !== newDue;
      const baseChanged = !isCloseToWhole(oldBase) || oldBase !== newBase;
      const gstChanged = !isCloseToWhole(oldGst) || oldGst !== newGst;

      if (dueChanged) stage.dueAmount = newDue;
      if (baseChanged && stage.breakdown) stage.breakdown.baseAmount = newBase;
      if (gstChanged && stage.breakdown) stage.breakdown.gstAmount = newGst;

      if (dueChanged || baseChanged || gstChanged) {
        stagesTouched += 1;
        touchedThisDoc = true;
      }
    }

    // Reconcile: absorb the cumulative rounding diff into the LAST
    // installment (not Other Charges) so sum(dueAmount + paid) ===
    // round(original totalAmount). Mirrors how the live builder
    // handles the diff in buildBreakdownSchedule.
    //
    // `stage.paid` can carry decimals from real bank receipts (e.g.
    // 100,000.50). We round the TARGET sum-of-dues to a whole rupee
    // so the diff we end up absorbing is always integer — otherwise
    // the absorption re-introduces a fractional dueAmount and the
    // script ping-pongs by 1 rupee on every re-run.
    const sumPaid = (doc.timeline as any[]).reduce(
      (s, st) => s + Number(st?.paid ?? 0),
      0,
    );
    const sumDuesAfterRound = (doc.timeline as any[]).reduce(
      (s, st) => s + Number(st?.dueAmount ?? 0),
      0,
    );
    const targetSumDues = roundToWholeRupee(targetTotalAmount - sumPaid);
    const diff = targetSumDues - sumDuesAfterRound;

    if (diff !== 0) {
      // Find the last installment-kind stage (skip trailing Other
      // Charges). Adjust its dueAmount to absorb the whole diff.
      let absorbIdx = (doc.timeline as any[]).length - 1;
      while (
        absorbIdx >= 0 &&
        (doc.timeline as any[])[absorbIdx]?.kind === 'otherCharges'
      ) {
        absorbIdx -= 1;
      }
      if (absorbIdx >= 0) {
        const absorbStage = (doc.timeline as any[])[absorbIdx];
        const adjusted = Math.max(
          0,
          Number(absorbStage.dueAmount ?? 0) + diff,
        );
        if (Number(absorbStage.dueAmount ?? 0) !== adjusted) {
          absorbStage.dueAmount = adjusted;
          touchedThisDoc = true;
        }
      }
    }

    // Final doc-level total reflects the now-reconciled stage sum.
    const finalSum = (doc.timeline as any[]).reduce(
      (sum, s) => sum + Number(s?.dueAmount ?? 0) + Number(s?.paid ?? 0),
      0,
    );
    const finalSumRounded = roundToWholeRupee(finalSum);
    if (
      !isCloseToWhole(originalTotalAmount) ||
      Number((doc as any).totalAmount ?? 0) !== finalSumRounded
    ) {
      (doc as any).totalAmount = finalSumRounded;
      touchedThisDoc = true;
    }

    if (touchedThisDoc) {
      if (!DRY_RUN) await doc.save();
      docsTouched += 1;
    } else {
      docsAlreadyClean += 1;
    }
  }

  console.info('---');
  console.info(
    `${DRY_RUN ? 'DRY-RUN' : 'WRITE'} complete. ` +
      `Docs touched: ${docsTouched} | Already clean: ${docsAlreadyClean} | ` +
      `Stages rounded: ${stagesTouched}`,
  );

  process.exit(0);
}

run().catch((err) => {
  console.error('Round-off pass failed:', err);
  process.exit(1);
});
