/* eslint-disable no-console */
/**
 * Backfills isWon / isLost on existing LeadStage documents per tenant.
 *
 * Heuristic (case-insensitive):
 *   isWon  → stageName matches /\bwon\b/  (e.g. "Lead Won", "Won", "Deal Won")
 *   isLost → stageName matches /\blost\b/ (e.g. "Lead Lost", "Lost", "Deal Lost")
 *
 * After this runs, reports use the flags instead of brittle stageName
 * string matching, fixing the "₹0 totals" / "counts inconsistent across
 * reports" cluster of bugs from the product knowledge documents.
 *
 * Idempotent — safe to re-run.
 */
import connectToDatabase from '@/shared/config/dbConfig';
import { LeadStage } from '@/modules/master/leadStage/leadStage.model';

async function run(): Promise<void> {
  try {
    console.info('Connecting to MongoDB...');
    await connectToDatabase();

    console.info('Backfilling LeadStage.isWon (stageName matches /won/i)...');
    const wonRes = await LeadStage.updateMany(
      { stageName: { $regex: /\bwon\b/i }, isWon: { $ne: true } },
      { $set: { isWon: true, isLost: false } },
    );
    // @ts-ignore mongoose v8 UpdateResult typing
    const wonCount = (wonRes && (wonRes.modifiedCount ?? wonRes.nModified)) || 0;
    console.info(`  Marked ${wonCount} stages as isWon=true.`);

    console.info('Backfilling LeadStage.isLost (stageName matches /lost/i)...');
    const lostRes = await LeadStage.updateMany(
      { stageName: { $regex: /\blost\b/i }, isLost: { $ne: true } },
      { $set: { isLost: true, isWon: false } },
    );
    // @ts-ignore mongoose v8 UpdateResult typing
    const lostCount =
      (lostRes && (lostRes.modifiedCount ?? lostRes.nModified)) || 0;
    console.info(`  Marked ${lostCount} stages as isLost=true.`);

    // Default false on any stages still missing the field, so queries with
    // { isWon: true } / { isLost: true } never match unintentionally.
    console.info('Defaulting isWon/isLost to false on remaining stages...');
    await LeadStage.updateMany(
      { isWon: { $exists: false } },
      { $set: { isWon: false } },
    );
    await LeadStage.updateMany(
      { isLost: { $exists: false } },
      { $set: { isLost: false } },
    );

    // Report tenants with no Won stage so we can flag for product follow-up.
    const tenantsMissingWon = await LeadStage.aggregate([
      { $group: { _id: '$company', hasWon: { $max: { $cond: ['$isWon', 1, 0] } } } },
      { $match: { hasWon: 0 } },
      { $count: 'tenantsWithNoWonStage' },
    ]);
    const missing = tenantsMissingWon[0]?.tenantsWithNoWonStage || 0;
    if (missing > 0) {
      console.warn(
        `  ⚠ ${missing} tenant(s) have no stage matching /won/i. ` +
          'Their sales reports will return 0 until a stage is marked isWon=true.',
      );
    }

    console.info('Backfill complete.');
    process.exit(0);
  } catch (err) {
    console.error('Migration failed:', err);
    process.exit(1);
  }
}

run();
