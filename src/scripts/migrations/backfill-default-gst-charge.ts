/* eslint-disable no-console */
/**
 * One-shot backfill: every existing project gets a default "GST" row on
 * the projectCharges collection so it shows up on
 * /settings/project-charges immediately. Idempotent — re-running it is
 * safe; projects that already have any charge named "GST"
 * (case-insensitive) are skipped.
 *
 * Run once on each environment after deploy:
 *   npx ts-node src/scripts/migrations/backfill-default-gst-charge.ts
 * or via the project's existing script runner.
 */
import connectToDatabase from '@/shared/config/dbConfig';
import Project from '@/modules/project/project.model';
import { ensureDefaultGstCharge } from '@/modules/projectCharge/projectCharge.service';

async function run() {
  try {
    console.info('Connecting to MongoDB...');
    await connectToDatabase();

    console.info('Loading all projects...');
    const projects = await Project.find({}, { _id: 1, companyId: 1, createdBy: 1, projectName: 1 })
      .lean();
    console.info(`Found ${projects.length} project(s) to inspect.`);

    let created = 0;
    let skipped = 0;
    let failed = 0;

    for (const project of projects) {
      try {
        if (!project.companyId) {
          console.warn(
            `Skipping project ${String(project._id)} (${project.projectName}) — missing companyId`,
          );
          failed += 1;
          continue;
        }

        const existing = await ensureDefaultGstCharge({
          project: project._id,
          companyId: project.companyId,
          createdBy: project.createdBy,
        });

        // ensureDefaultGstCharge returns the existing row if one
        // already existed; we can tell created from skipped by
        // checking whether isDefault is true on the returned doc.
        // (Manually-created "GST" rows from before this feature won't
        // have isDefault set.)
        if (existing?.isDefault) created += 1;
        else skipped += 1;
      } catch (err) {
        failed += 1;
        console.error(
          `Failed for project ${String(project._id)} (${project.projectName})`,
          err,
        );
      }
    }

    console.info('---');
    console.info(`Default GST backfill complete.`);
    console.info(`  Newly created (or already isDefault): ${created}`);
    console.info(`  Skipped (manual GST already existed): ${skipped}`);
    console.info(`  Failed:                               ${failed}`);
    process.exit(0);
  } catch (err) {
    console.error('Migration failed:', err);
    process.exit(1);
  }
}

run();
