import { Request, Response } from 'express';
import * as unitBookingOrHoldService from './unitBookingOrHold.service';
import catchAsync from '@/shared/utils/catchAsync';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { pick } from '@/shared/utils';
import { canUserSeeProject } from '@/modules/project/project.access';
import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';

const { UnitBookingOrHoldResponseCodes } = responseCodes;

/**
 * Block book/hold on a project the user can't see. The Sell or Hold
 * Unit form already hides such projects from the dropdown (Phase 2),
 * but a spoofed request would still bypass the UI — guard server-side.
 */
const assertCanBookOnProject = async (
  req: Request,
  projectId: unknown,
): Promise<void> => {
  if (!projectId) return;
  const companyId = req.user?.company?.id;
  if (!companyId) return;
  const allowed = await canUserSeeProject({
    userId: req.user.id,
    companyId,
    userType: req.user.userType,
    userTeamIds: req.user.team,
    projectId: String(projectId),
  });
  if (!allowed) {
    throw new ApiError(
      defaultStatus.FORBIDDEN,
      "You don't have access to this project. Transfer the lead to a colleague with access.",
      true,
      '',
      UnitBookingOrHoldResponseCodes.ERROR,
    );
  }
};

export const createUnitBookingOrHold = catchAsync(async (req: Request, res: Response) => {
  const { company, id: userId } = req.user;

  await assertCanBookOnProject(req, req.body?.project);

  const unitBookingOrHold = await unitBookingOrHoldService.createUnitBookingOrHold({
    ...req.body,
    company: company?.id,
    createdBy: userId,
  });

  res.success(unitBookingOrHold, UnitBookingOrHoldResponseCodes.SUCCESS, 'Booking/Hold Created Successfully');
});

export const getUnitBookingOrHoldById = catchAsync(async (req: Request, res: Response) => {
  const { id } = pick(req.params, ['id']);
  const record = await unitBookingOrHoldService.getUnitBookingOrHoldById(id);
  res.success(record, UnitBookingOrHoldResponseCodes.SUCCESS, 'Booking/Hold Fetched Successfully');
});

export const updateUnitBookingOrHold = catchAsync(async (req: Request, res: Response) => {
  const { id } = pick(req.params, ['id']);
  await unitBookingOrHoldService.updateUnitBookingOrHold(id, req.body);
  res.success(true, UnitBookingOrHoldResponseCodes.SUCCESS, 'Booking/Hold Updated Successfully');
});

export const updateBookingDocument = catchAsync(async (req: Request, res: Response) => {
  const { id } = pick(req.params, ['id']);
  const { personIndex, fieldKey, url, additionalDocIndex } = pick(req.body, [
    'personIndex',
    'fieldKey',
    'url',
    'additionalDocIndex',
  ]);
  await unitBookingOrHoldService.updateBookingDocument(id, {
    personIndex,
    fieldKey,
    url,
    additionalDocIndex,
    updatedBy: req.body.updatedBy,
  });
  res.success(
    true,
    UnitBookingOrHoldResponseCodes.SUCCESS,
    'Booking document updated successfully',
  );
});

export const deleteUnitBookingOrHoldById = catchAsync(async (req: Request, res: Response) => {
  const { id } = pick(req.params, ['id']);
  await unitBookingOrHoldService.deleteUnitBookingOrHold(id);
  res.success(null, UnitBookingOrHoldResponseCodes.SUCCESS, 'Booking/Hold Deleted Successfully');
});

export const getUnitBookingOrHolds = catchAsync(async (req: Request, res: Response) => {
  const filter = pick(req.query, ['lead', 'project', 'unit', 'action', 'createdBy', 'updatedBy']);
  const options = pick(req.query, ['sortBy', 'limit', 'page', 'fields', 'populate', 'includeTimeStamps']);

  const result = await unitBookingOrHoldService.queryUnitBookingOrHold(filter, options);
  res.success(result, UnitBookingOrHoldResponseCodes.SUCCESS, 'Booking/Hold Records Fetched Successfully');
});

export const getLatestHoldByUnitId = catchAsync(
  async (req: Request, res: Response) => {
    const { unitId } = pick(req.params, ['unitId']);

    const record = await unitBookingOrHoldService.getLatestHoldByUnitId(unitId);

    res.success(
      record,
      UnitBookingOrHoldResponseCodes.SUCCESS,
      'Hold Record Fetched Successfully',
    );
  },
);
