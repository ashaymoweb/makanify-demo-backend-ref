import { Request, Response } from 'express';

import * as projectChargeService from '@/modules/projectCharge/projectCharge.service';
import catchAsync from '@/shared/utils/catchAsync';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { pick } from '@/shared/utils';

const { ProjectChargeResponseCodes } = responseCodes;

export const createProjectCharge = catchAsync(async (req: Request, res: Response) => {
  // 2026-05-14 fix: stamp companyId + createdBy from the authenticated
  // session. The Add Charge form sheet posts only the charge fields
  // (name, project, chargeType, amount, status) — without companyId
  // the row saves with `companyId: undefined` and the list query
  // (which filters by companyId for non-superAdmin) drops it. Net
  // effect: the toast said "created" but the row never appeared on
  // /settings/project-charges.
  const projectCharge = await projectChargeService.createProjectCharge({
    ...req.body,
    companyId: req.user?.company?.id ?? req.body?.companyId,
    createdBy: req.user?.id ?? req.body?.createdBy,
  });
  res.success(projectCharge, ProjectChargeResponseCodes.SUCCESS, 'ProjectCharge Created Successfully');
});

export const updateProjectCharge = catchAsync(async (req: Request, res: Response) => {
  const { id } = pick(req.params, ['id']);

  const updatedProjectCharge = await projectChargeService.updateProjectCharge(id, {
    ...req.body,
    updatedBy: req.user?.id ?? req.body?.updatedBy,
  });
  res.success(
    updatedProjectCharge,
    ProjectChargeResponseCodes.SUCCESS,
    'ProjectCharge Updated Successfully',
  );
});

export const deleteProjectChargeById = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = pick(req.params, ['id']);

    const projectCharge = await projectChargeService.deleteProjectCharge(id);
    res.success(projectCharge, ProjectChargeResponseCodes.SUCCESS, 'ProjectCharge Deleted Successfully');
  },
);

export const getProjectChargeById = catchAsync(async (req: Request, res: Response) => {
  const { id } = pick(req.params, ['id']);

  const projectCharges = await projectChargeService.getProjectChargeById(id);

  res.success(
    projectCharges,
    ProjectChargeResponseCodes.SUCCESS,
    'ProjectCharge Fetched Successfully',
  );
});

export const getProjectCharges = catchAsync(async (req: Request, res: Response) => {
  const filter = pick(req.query, ['companyId', 'search', 'project']);
  const options = pick(req.query, ['sortBy', 'limit', 'page', 'populate', 'includeTimeStamps']);

  const projectCharges = await projectChargeService.queryProjectCharges(filter, options);

  res.success(
    projectCharges,
    ProjectChargeResponseCodes.SUCCESS,
    'ProjectCharge Fetched Successfully',
  );
});
