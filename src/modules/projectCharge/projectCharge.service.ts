import { Types } from 'mongoose';
import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import { ProjectCharge } from '@/modules/projectCharge/projectCharge.model';

import responseCodes from '@/shared/utils/responseCode/responseCode';
import {
  IProjectChargeDoc,
  NewCreatedProjectCharge,
  UpdateProjectChargeBody,
} from '@/modules/projectCharge/projectCharge.interface';
import { getObjectId } from '@/shared/utils/commonHelper';
import { safeDeleteById } from '@/shared/utils/guard/ref-guard';
import { ChargeType, Status } from '@/shared/constants/enum.constant';
import { recalcGstForProjectPendingStages } from '@/modules/projectCharge/projectChargeGstRecalc';

const { ProjectChargeResponseCodes } = responseCodes;

/**
 * Reject creating two charges with the same name on the same project
 * (case-insensitive). Operators were able to add a second "GST" row
 * manually after we auto-created one; the result was confusing and the
 * system couldn't tell them apart. Same exact-match check happens on
 * update so a rename can't collide either.
 *
 * Throws PROJECTCHARGE_ALREADY_EXISTS with a clear message; the
 * frontend already surfaces the response message in its error toast.
 */
const assertChargeNameUniqueForProject = async (
  project: string | Types.ObjectId,
  name: string,
  excludeChargeId?: string | Types.ObjectId,
): Promise<void> => {
  if (!name || !project) return;
  const trimmed = name.trim();
  if (!trimmed) return;
  // Anchor the regex to avoid partial matches ("GST 18%" wouldn't
  // collide with "GST") and escape the user-provided value so a name
  // containing regex metachars (e.g. "VAT (state)") still matches
  // literally.
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const existing = await ProjectCharge.findOne({
    project: getObjectId(project),
    name: { $regex: `^${escaped}$`, $options: 'i' },
    ...(excludeChargeId
      ? { _id: { $ne: getObjectId(excludeChargeId) } }
      : {}),
  })
    .select('_id')
    .lean();
  if (existing)
    throw new ApiError(
      defaultStatus.CONFLICT,
      `A charge named "${trimmed}" already exists on this project.`,
      true,
      '',
      ProjectChargeResponseCodes.PROJECTCHARGE_ALREADY_EXISTS,
    );
};

export const createProjectCharge = async (
  data: NewCreatedProjectCharge,
): Promise<boolean> => {
  await assertChargeNameUniqueForProject(data.project, data.name);
  const projectCharge = await ProjectCharge.create(data);

  if (!projectCharge)
    throw new ApiError(
      defaultStatus.OK,
      'Failed to create projectCharge',
      true,
      '',
      ProjectChargeResponseCodes.PROJECTCHARGE_ERROR,
    );

  return true;
};

/**
 * Idempotent helper: ensure a default "GST" charge row exists for the
 * given project. Skips if any charge named "GST" already exists for
 * this project (case-insensitive) — covers the case where an operator
 * created one manually before this feature shipped.
 *
 * Used by:
 *   - project.service.createProject — every new builder project gets
 *     a GST row so its card always appears on /settings/project-charges
 *   - the one-shot backfill script under src/scripts/backfillDefaultGst.ts
 *
 * Defaults match the product spec: ChargeType.PERCENTAGE, amount 0,
 * status Active, isDefault true (which blocks delete). Operators edit
 * the percentage from 0 to their actual GST rate.
 */
export const ensureDefaultGstCharge = async (params: {
  project: string | Types.ObjectId;
  companyId: string | Types.ObjectId;
  createdBy?: string | Types.ObjectId;
}): Promise<IProjectChargeDoc | null> => {
  const projectId = getObjectId(params.project);
  const existing = await ProjectCharge.findOne({
    project: projectId,
    name: { $regex: '^GST$', $options: 'i' },
  });
  if (existing) return existing;

  const created = await ProjectCharge.create({
    project: projectId,
    companyId: getObjectId(params.companyId),
    name: 'GST',
    amount: 0,
    chargeType: ChargeType.PERCENTAGE,
    status: Status.ACTIVE,
    isDefault: true,
    ...(params.createdBy ? { createdBy: getObjectId(params.createdBy) } : {}),
  });
  return created;
};

export const getProjectChargeById = async (id: string) => {
  const projectCharge = await ProjectCharge.findById(id);
  if (!projectCharge)
    throw new ApiError(
      defaultStatus.OK,
      'ProjectCharge not found',
      true,
      '',
      ProjectChargeResponseCodes.PROJECTCHARGE_NOT_FOUND,
    );

  return projectCharge;
};

export const updateProjectCharge = async (
  id: string,
  updateData: UpdateProjectChargeBody,
): Promise<boolean | null> => {
  try {
    // Pre-read: we need the existing doc both for the uniqueness check
    // (above) and to detect whether the GST rate has actually moved
    // (below) so we can fire the recalc hook on pending stages.
    const current = await ProjectCharge.findById(getObjectId(id))
      .select('project isDefault name chargeType amount')
      .lean();

    if (typeof updateData.name === 'string' && updateData.name.trim()) {
      if (current?.project) {
        await assertChargeNameUniqueForProject(
          current.project as Types.ObjectId,
          updateData.name,
          id,
        );
      }
      // Never let a rename flip the system-default flag — that bit is
      // owned by ensureDefaultGstCharge alone.
      if ('isDefault' in updateData) delete (updateData as any).isDefault;
    }

    const result = await ProjectCharge.updateOne(
      { _id: getObjectId(id) },
      { $set: updateData },
    );

    if (result.matchedCount === 0)
      throw new ApiError(
        defaultStatus.OK,
        'ProjectCharge not found',
        false,
        '',
        ProjectChargeResponseCodes.PROJECTCHARGE_NOT_FOUND,
      );

    // GST rate change hook (Phase: GST-aware milestones).
    //
    // If the row being updated is the project's auto-created GST
    // default AND its `amount` (= percentage rate) is changing, ripple
    // the new rate forward to every pending stage on every customer
    // tied to this project. Paid / partial stages stay locked at their
    // original rate per product rule Q1. Wrapped so a recalc failure
    // never blocks the actual charge update.
    const isGstDefault =
      current?.isDefault === true &&
      String(current?.chargeType) === 'percentage';
    const newAmount = (updateData as any)?.amount;
    const amountChanged =
      typeof newAmount === 'number' &&
      Number(newAmount) !== Number(current?.amount ?? 0);
    if (isGstDefault && amountChanged && current?.project) {
      try {
        const summary = await recalcGstForProjectPendingStages({
          projectId: current.project as Types.ObjectId,
          newGstRatePct: Number(newAmount),
        });
        console.log(
          `[GST recalc] project ${String(current.project)} → ${newAmount}% — ` +
            `customers touched: ${summary.customersTouched}, ` +
            `stages recalculated: ${summary.stagesRecalculated}, ` +
            `customers locked: ${summary.customersLocked}`,
        );
      } catch (recalcErr) {
        console.warn(
          '[GST recalc] failed; charge update kept, pending stages NOT re-stamped',
          recalcErr,
        );
      }
    }

    return true;
  } catch (err: unknown) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      defaultStatus.OK,
      'Failed to update projectCharge',
      true,
      '',
      ProjectChargeResponseCodes.PROJECTCHARGE_ERROR,
    );
  }
};

export const deleteProjectCharge = async (id: string): Promise<void> => {
  try {
    // Block deletion of system-created defaults (GST today). The
    // frontend already hides the Delete action on these rows, but a
    // spoofed DELETE could still slip through without this guard.
    const target = await ProjectCharge.findById(getObjectId(id))
      .select('isDefault name')
      .lean();
    if (target?.isDefault) {
      throw new ApiError(
        defaultStatus.FORBIDDEN,
        `"${target.name}" is a system charge and can't be deleted. Deactivate it instead if you don't need it.`,
        true,
        '',
        ProjectChargeResponseCodes.PROJECTCHARGE_ERROR,
      );
    }

    await safeDeleteById(
      ProjectCharge,
      id,
      ProjectChargeResponseCodes.PROJECTCHARGE_IN_USE,
    );
  } catch (err: unknown) {
    if (err instanceof ApiError) throw err;

    throw new ApiError(
      defaultStatus.OK,
      'Failed to delete project charge',
      true,
      '',
      ProjectChargeResponseCodes.PROJECTCHARGE_ERROR,
    );
  }
};

export const queryProjectCharges = async (
  filter: Record<string, string> = {},
  options = {},
) => {
  const { search, project, ...rest } = filter;

  const query: Record<string, unknown> = {
    ...(project && { project: getObjectId(project) }),
    ...rest,
    ...(search && {
      name: { $regex: search, $options: 'i' },
    }),
  };

  return ProjectCharge.paginate(query, options);
};
