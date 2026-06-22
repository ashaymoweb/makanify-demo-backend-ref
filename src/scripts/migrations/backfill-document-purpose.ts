/**
 * Backfill `purpose` (and `isDefaultForPurpose`) on existing Documents
 * templates so the Demand Letter feature can roll out without breaking any
 * already-published booking confirmations / allotment letters / receipts.
 *
 * Run (development DB from .env.dev):
 *   npm run migrate:backfill:document-purpose
 *
 * Dry-run (no writes):
 *   npm run migrate:backfill:document-purpose -- --dry-run
 *
 * Production: set NODE_ENV=production so `.env` is used, then run the same npm script.
 *
 * Behaviour:
 *  - Every document missing `purpose` gets `purpose: 'general'`.
 *  - Every document missing `isDefaultForPurpose` gets `false`.
 *  - Idempotent — safe to run more than once.
 */

/* eslint-disable no-console */
import connectToDatabase from '@/shared/config/dbConfig';
import { Documents } from '@/modules/documents/documents.model';
import { DOCUMENT_PURPOSE } from '@/modules/documents/documents.constant';

function parseArgs() {
  const dryRun = process.argv.includes('--dry-run');
  return { dryRun };
}

async function main() {
  const { dryRun } = parseArgs();

  console.log(
    `[backfill-document-purpose] starting (dryRun=${dryRun ? 'YES' : 'no'})`,
  );

  await connectToDatabase();

  const purposeMissing = await Documents.countDocuments({
    purpose: { $exists: false },
  });
  const defaultMissing = await Documents.countDocuments({
    isDefaultForPurpose: { $exists: false },
  });

  console.log(
    `[backfill-document-purpose] documents without purpose: ${purposeMissing}`,
  );
  console.log(
    `[backfill-document-purpose] documents without isDefaultForPurpose: ${defaultMissing}`,
  );

  if (dryRun) {
    console.log('[backfill-document-purpose] dry run — no writes performed.');
    process.exit(0);
  }

  const purposeRes = await Documents.updateMany(
    { purpose: { $exists: false } },
    { $set: { purpose: DOCUMENT_PURPOSE.GENERAL } },
  );

  const defaultRes = await Documents.updateMany(
    { isDefaultForPurpose: { $exists: false } },
    { $set: { isDefaultForPurpose: false } },
  );

  console.log(
    `[backfill-document-purpose] purpose updated: ${purposeRes.modifiedCount}`,
  );
  console.log(
    `[backfill-document-purpose] isDefaultForPurpose updated: ${defaultRes.modifiedCount}`,
  );

  process.exit(0);
}

main().catch((err) => {
  console.error('[backfill-document-purpose] failed:', err);
  process.exit(1);
});
