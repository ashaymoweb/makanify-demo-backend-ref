import { Request, Response } from 'express';

import * as targetsService from '@/modules/targets/targets.service';
import catchAsync from '@/shared/utils/catchAsync';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { pick } from '@/shared/utils';
import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import { getObjectId } from '@/shared/utils/commonHelper';
import type { PeriodType } from '@/modules/targets/targets.interface';

const { TargetsResponseCodes } = responseCodes;

export const createTargets = catchAsync(
  async (req: Request, res: Response) => {
    const companyId = getObjectId(String(req.user.company.id));
    const result = await targetsService.createTargets({
      ...req.body,
      companyId,
      createdBy: getObjectId(String(req.user._id)),
    });
    res.success(
      result,
      TargetsResponseCodes.SUCCESS,
      'Target created successfully',
    );
  },
);

export const updateTarget = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = pick(req.params, ['id']);
    const result = await targetsService.updateTarget(
      id,
      req.body,
      getObjectId(String(req.user._id)),
    );
    res.success(
      result,
      TargetsResponseCodes.SUCCESS,
      'Target updated successfully',
    );
  },
);

export const deleteTargetById = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = pick(req.params, ['id']);
    await targetsService.softDeleteTarget(
      id,
      getObjectId(String(req.user._id)),
    );
    res.success(
      { id },
      TargetsResponseCodes.SUCCESS,
      'Target deleted successfully',
    );
  },
);

export const getTargetById = catchAsync(
  async (req: Request, res: Response) => {
    const { id } = pick(req.params, ['id']);
    const result = await targetsService.getTargetById(id);
    res.success(
      result,
      TargetsResponseCodes.SUCCESS,
      'Target fetched successfully',
    );
  },
);

export const getScorecard = catchAsync(
  async (req: Request, res: Response) => {
    if (!req.user) {
      throw new ApiError(
        defaultStatus.UNAUTHORIZED,
        'Authentication required',
        true,
        '',
        TargetsResponseCodes.TARGET_ERROR,
      );
    }
    const { type, year, month, quarter, scope, teamId, memberId } =
      req.query;

    const result = await targetsService.getScorecard({
      user: req.user,
      type: (type as PeriodType) || 'monthly',
      year: Number(year),
      month: month !== undefined ? Number(month) : undefined,
      quarter: quarter !== undefined ? Number(quarter) : undefined,
      scope: scope as 'individual' | 'team' | 'company',
      teamId: teamId ? String(teamId) : undefined,
      memberId: memberId ? String(memberId) : undefined,
    });
    res.success(
      result,
      TargetsResponseCodes.SUCCESS,
      'Scorecard fetched successfully',
    );
  },
);

export const getHistory = catchAsync(
  async (req: Request, res: Response) => {
    const { type, year, teamId, memberId, page, limit } = req.query;
    const result = await targetsService.getHistory({
      user: req.user,
      type: type ? (type as PeriodType) : undefined,
      year: year ? Number(year) : undefined,
      teamId: teamId ? String(teamId) : undefined,
      memberId: memberId ? String(memberId) : undefined,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
    res.success(
      result,
      TargetsResponseCodes.SUCCESS,
      'History fetched successfully',
    );
  },
);

export const getCloneSource = catchAsync(
  async (req: Request, res: Response) => {
    const { type, year, month, quarter, teamId, memberId } = req.query;
    const result = await targetsService.getCloneSource({
      user: req.user,
      type: type as PeriodType,
      year: Number(year),
      month: month !== undefined ? Number(month) : undefined,
      quarter: quarter !== undefined ? Number(quarter) : undefined,
      teamId: String(teamId),
      memberId: memberId ? String(memberId) : undefined,
    });
    res.success(
      result,
      TargetsResponseCodes.SUCCESS,
      'Clone source fetched successfully',
    );
  },
);
