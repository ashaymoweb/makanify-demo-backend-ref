import { Request, Response } from 'express';

import * as dashboardService from '@/modules/dashboard/dashboard.service';
import catchAsync from '@/shared/utils/catchAsync';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { pick } from '@/shared/utils';
import { getObjectId } from '@/shared/utils/commonHelper';
import { getVisibleProjectIdsForUser } from '@/modules/project/project.access';

const { DashboardResponseCodes } = responseCodes;

/**
 * Phase 5: resolve the visibility set once per dashboard hit and pass it
 * into the service so every widget aggregate applies the same strict
 * filter. Admins / super-admins get `null` (sentinel) and bypass.
 */
const resolveVisibleProjectIds = async (req: Request) => {
  if (!req.user?.company?.id) return null;
  return getVisibleProjectIdsForUser({
    userId: req.user.id,
    companyId: req.user.company.id,
    userType: req.user.userType,
    userTeamIds: req.user.team,
  });
};

export const getBrokerDashboard = catchAsync(
  async (req: Request, res: Response) => {
    const { id, userType, company } = req.user;

    const filters = pick(req.query, ['projectId', 'startDate', 'endDate']);

    const visibleProjectIds = await resolveVisibleProjectIds(req);
    const dashboardData = await dashboardService.getBrokerDashboard(
      id,
      userType,
      company.id,
      filters,
      visibleProjectIds,
      req.user.team,
    );

    res.success(
      dashboardData,
      DashboardResponseCodes.SUCCESS,
      'Broker Dashboard fetched successfully',
    );
  },
);

export const getTeamActivitySummaryReport = catchAsync(
  async (req: Request, res: Response) => {
    const { id, userType, company } = req.user;

    const filters = pick(req.query, ['startDate', 'endDate', 'source']);

    const visibleProjectIds = await resolveVisibleProjectIds(req);
    const dashboardData = await dashboardService.getTeamActivitySummaryReport(
      id,
      userType,
      company.id,
      filters,
      visibleProjectIds,
      req.user.team,
    );

    res.success(
      dashboardData,
      DashboardResponseCodes.SUCCESS,
      'Team Activity Summary Report fetched successfully',
    );
  },
);

export const getTeamActivityDrill = catchAsync(
  async (req: Request, res: Response) => {
    const filter = pick(req.query, [
      'userId',
      'type',
      'status',
      'startDate',
      'endDate',
      'source',
    ]);

    const visibleProjectIds = await resolveVisibleProjectIds(req);
    const data = await dashboardService.getTeamActivityDrill({
      user: req.user as any,
      filter: filter as Record<string, string>,
      visibleProjectIds,
    });

    res.success(
      data,
      DashboardResponseCodes.SUCCESS,
      'Team activity drill records fetched',
    );
  },
);

export const getBuilderDashboard = catchAsync(
  async (req: Request, res: Response) => {
    const { id, userType, company } = req.user;

    const visibleProjectIds = await resolveVisibleProjectIds(req);
    const dashboardData = await dashboardService.getBuilderDashboard(
      getObjectId(id),
      userType,
      getObjectId(company.id),
      visibleProjectIds,
      req.user.team,
    );

    res.success(
      dashboardData,
      DashboardResponseCodes.SUCCESS,
      'Builder Dashboard fetched successfully',
    );
  },
);

export const getSuperAdminDashboard = catchAsync(
  async (req: Request, res: Response) => {
    const { id, company } = req.user;
    const filter = pick(req.query, ['startDate', 'endDate']);

    const dashboardData = await dashboardService.getSuperAdminDashboard(
      getObjectId(id),
      getObjectId(company.id),
      filter,
    );

    res.success(
      dashboardData,
      DashboardResponseCodes.SUCCESS,
      'SuperAdmin Dashboard fetched successfully',
    );
  },
);

export const getActivityStatus = catchAsync(
  async (req: Request, res: Response) => {
    const { id, userType, company } = req.user;
    const filter = pick(req.query, ['startDate', 'endDate']);

    const visibleProjectIds = await resolveVisibleProjectIds(req);
    const dashboardData = await dashboardService.activityStatus(
      company.id,
      id,
      userType,
      filter,
      visibleProjectIds,
    );

    res.success(
      dashboardData,
      DashboardResponseCodes.SUCCESS,
      'Activity Status fetched successfully',
    );
  },
);


export const getPropertyWiseCityReport =
  catchAsync(async (req: Request, res: Response) => {
    const filter = pick(req.query, [
      'search',
      'status',
      'city',
      'propertyType',
      'states',
    ]);

    const options = pick(req.query, ['page', 'limit']);

    const report = await dashboardService.getPropertyWiseCityReport(
      filter as Record<string, unknown>,
      options,
    );

    res.success(report, DashboardResponseCodes.SUCCESS,
      'Property wise city report fetched successfully',
    );
  });