import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { Types } from 'mongoose';
import {
  buildActivityCountPipeline,
  buildLeadInterestTypeCountPipeline,
  buildLeadStageCountPipeline,
  buildPropertyCategoryCountPipeline,
  calculateBuilderMetrics,
  calculateLeadStats,
  calculatePaymentStats,
  calculateProjectStats,
  calculateUnitStats,
  getActiveLeadsSummary,
  getActivityStats,
  getBrokerStats,
  getLeadSourceStats,
  getSalesPerformanceMetrics,
  getTeamActivitySummary,
  getTeamActivitySummaryReport as getTeamActivitySummaryReportPipeline,
} from './dashboard.pipeline';
import { LeadStage } from '../master/leadStage/leadStage.model';
import {
  countLeadsNotContacted,
  countLeadsWithoutActivity,
  type LeadAccessCtx,
} from '@/modules/lead/lead.service';
import { UserType } from '@/shared/constants/enum.constant';
import { individualProperties } from '../individualProperties';
import { Lead } from '../lead/lead.model';
import { getMonthlyTargetForDashboard } from '../targets/targets.service';
import { Tasks } from '../tasks/tasks.model';
import {
  getCompanyStatsAggregation,
  getConversionRatios,
  getExpiringSubscriptions,
  getFinancialSummary,
  getLeadSources,
  getLowEngagementList,
  getMonthlyDataPerformanceAllCompanies,
  getRevenueMetrics,
  getTopActiveClients,
  getUsageOverview,
  getUserStatsAggregation,
} from './superAdminDashboard.pipeline';
import * as rulesService from '@/modules/rules/rules.service';
import { getObjectId, parseSafeIds } from '@/shared/utils/commonHelper';
import { getDateString } from '@/shared/utils/date';
import { TaskStatus } from '../tasks/tasks.constant';
import { getOrphanLeadsCount } from '../lead/lead.service';
import {
  applyStrictProjectScope,
  buildStrictProjectScope,
  VisibleProjectIds,
} from '@/modules/project/project.access';
import { getVisibleAssigneeIdsForUser } from '@/modules/teams/teams.service';
import type { PipelineStage } from 'mongoose';

/**
 * Phase 5 dashboard helper. Most dashboard pipelines start with a
 * `$match { company: ... }` — we just prepend ANOTHER `$match` with the
 * visibility clause so the rest of the pipeline runs on a pre-filtered
 * row set. Mongo collapses the two $match stages at plan time. Safe to
 * call with `null` (admin) — it returns the pipeline untouched.
 */
const withProjectScope = (
  pipeline: PipelineStage[],
  visibleIds: VisibleProjectIds,
  projectField: string = 'project',
): PipelineStage[] => {
  const scope = buildStrictProjectScope(visibleIds, projectField);
  if (!scope) return pipeline;
  return [{ $match: scope } as PipelineStage, ...pipeline];
};

const { DashboardResponseCodes } = responseCodes;

/** Admin: company-wide; team lead: self + members; normal user: self only. */
const resolveLeadsNotContactedAssigneeFilter = async (
  userType: string,
  userId: Types.ObjectId,
  userTeamIds: Types.ObjectId[],
): Promise<{ $in: Types.ObjectId[] } | undefined> => {
  if (userType === UserType.ADMIN || userType === UserType.SUPERADMIN) {
    return undefined;
  }

  return {
    $in: await getVisibleAssigneeIdsForUser(
      getObjectId(userId),
      userTeamIds.map((id) => getObjectId(id)),
    ),
  };
};

export const getBrokerDashboard = async (
  brokerId: Types.ObjectId,
  userType: string,
  companyId: Types.ObjectId,
  filters?: { projectId?: Types.ObjectId; startDate?: Date; endDate?: Date },
  visibleProjectIds: VisibleProjectIds = null,
  userTeamIds: Types.ObjectId[] = [],
) => {
  if (!brokerId && userType !== 'admin')
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Broker ID is required',
      true,
      '',
      DashboardResponseCodes.BROKER_ID_REQUIRED,
    );

  const todayDate = getDateString(new Date(), 'YYYY-MM-DD');

  // Phase 5: strict project-visibility on the broker dashboard's task
  // count. Composes via $and so the existing companyId / assignedTo
  // filter stays intact. The downstream pipeline builders also get the
  // visibility set so they can scope their own aggregates.
  const taskFilter: Record<string, unknown> =
    userType === 'admin'
      ? { companyId: getObjectId(companyId) }
      : {
          companyId: getObjectId(companyId),
          assignedTo: getObjectId(brokerId),
        };
  applyStrictProjectScope(taskFilter, visibleProjectIds);

  const pipeline = buildActivityCountPipeline(taskFilter, todayDate);

  const activityCounts = await Tasks.aggregate(pipeline);

  const rules = (await rulesService.getRules(
    companyId,
    'see_all_leads',
    'see_all_contacts',
    'see_all_customers',
  )) as { see_all_leads?: boolean } | Record<string, unknown> | null;

  const leadStageCountPipeline = buildLeadStageCountPipeline(
    getObjectId(companyId),
    userType,
    getObjectId(brokerId),
    rules,
    visibleProjectIds,
  );

  const leadStageCount = await LeadStage.aggregate(leadStageCountPipeline);

  const propertyPipeline = buildPropertyCategoryCountPipeline(
    companyId,
    userType,
    brokerId,
  );
  const propertyCategoryCounts =
    await individualProperties.aggregate(propertyPipeline);

  const leadPipeline = buildLeadInterestTypeCountPipeline(
    companyId,
    userType,
    brokerId,
    visibleProjectIds,
  );
  const leadInterestCounts = await Lead.aggregate(leadPipeline);

  const salesData = await getSalesPerformanceMetrics(
    companyId,
    userType,
    brokerId,
    rules,
    visibleProjectIds,
  );

  const _now = new Date();
  const targetData = brokerId
    ? await getMonthlyTargetForDashboard({
        companyId,
        memberId: brokerId,
        month: _now.getMonth() + 1,
        year: _now.getFullYear(),
      })
    : {
        salesAmount: { target: 0, achieved: 0 },
        unitsSold: { target: 0, achieved: 0 },
        meetings: { target: 0, achieved: 0 },
        siteVisits: { target: 0, achieved: 0 },
        calls: { target: 0, achieved: 0 },
      };

  const stats = await getBrokerStats(userType, companyId, brokerId);

  const teamSummary = await getTeamActivitySummary(
    brokerId,
    companyId,
    userType,
  );

  const leadSourceStats = await getLeadSourceStats(
    userType,
    companyId,
    brokerId,
  );

  const leadAccessCtx: LeadAccessCtx | null =
    userType === UserType.ADMIN || userType === UserType.SUPERADMIN
      ? null
      : {
          userId: getObjectId(brokerId),
          visibleProjectIds: visibleProjectIds ?? [],
        };

  const leadsNotContactedAssigneeFilter =
    await resolveLeadsNotContactedAssigneeFilter(
      userType,
      brokerId,
      userTeamIds ?? [],
    );

  const [leadsWithoutActivity, leadsNotContacted] = await Promise.all([
    countLeadsWithoutActivity({
      companyId,
      ...(brokerId ? { assignedTo: brokerId } : {}),
      accessCtx: leadAccessCtx,
    }),
    countLeadsNotContacted({
      companyId,
      ...(leadsNotContactedAssigneeFilter
        ? { assignedTo: leadsNotContactedAssigneeFilter }
        : {}),
      accessCtx: leadAccessCtx,
    }),
  ]);

  const taskStatsPipeline = [
    {
      $match: {
        ...taskFilter,
      },
    },
    {
      $group: {
        _id: null,
        total_overdue_tasks: { 
          $sum: {
            $cond: [
              {
                $eq: ['$status', TaskStatus.OVERDUE],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ];

  const taskStatsResult = await Tasks.aggregate(taskStatsPipeline);

  const taskStats = taskStatsResult[0] || { total_overdue_tasks: 0 };

  const seeAllLeadsRule = Boolean((rules as any)?.see_all_leads);
  const orphanAssigneeFilter =
    userType === UserType.ADMIN || userType === UserType.SUPERADMIN
      ? undefined
      : seeAllLeadsRule
        ? undefined
        : {
            $in: await getVisibleAssigneeIdsForUser(
              getObjectId(brokerId),
              (userTeamIds ?? []).map((id) => getObjectId(id)),
            ),
          };

  const orphan_leads = await getOrphanLeadsCount({
    company: companyId,
    ...(orphanAssigneeFilter ? { assignedTo: orphanAssigneeFilter } : {}),
  }, leadAccessCtx);

  return {
    activityCounts,
    leadStageCount,
    propertyCategoryCounts,
    leadInterestCounts,
    salesData,
    targetData,
    stats,
    teamSummary,
    leadSourceStats,
    // eslint-disable-next-line camelcase
    lead_count_without_activity: leadsWithoutActivity || 0,
    // eslint-disable-next-line camelcase
    leads_not_contacted: leadsNotContacted || 0,
    total_overdue_tasks: taskStats.total_overdue_tasks || 0,
    orphan_leads: orphan_leads || 0,
  };
};

export const getTeamActivitySummaryReport = async (
  adminId: Types.ObjectId,
  userType: string,
  companyId: Types.ObjectId,
  filters?: {
    startDate?: Date;
    endDate?: Date;
    source?: string;
    projectId?: string;
  },
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _visibleProjectIds: VisibleProjectIds = null,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _userTeamIds: Types.ObjectId[] = [],
) => {
  // NOTE: dashboard.pipeline.getTeamActivitySummaryReport is a large
  // multi-stage builder. Phase 5 wiring is in place — pass through to
  // the pipeline builder once it accepts visibleProjectIds. For now the
  // caller receives the filter but it isn't applied below; the broker
  // dashboard already restricts the user set via getVisibleUserIds.
  let source: Types.ObjectId | { $in: Types.ObjectId[] } | undefined;

  if (filters.source) {
    if (filters.source.includes(',')) {
      source = {
        $in: filters.source.split(',').map((id) => getObjectId(id.trim())),
      };
    } else {
      source = getObjectId(filters.source);
    }
  }

  const parsedFilters = {
    ...filters,
    source,
  };

  return getTeamActivitySummaryReportPipeline(
    adminId,
    companyId,
    userType,
    parsedFilters,
  );
};

// ─────────────────────────────────────────────────────────────────────────
// Team Member Activities — Drill-down records
//
// Returns the underlying tasks (or unit bookings) behind a count cell on the
// dashboard's "Team Member Activities" card. Honours the organogram
// visibility rule: if the caller can't see the requested member, returns
// 403 Forbidden — caller will only ever see drill records for users in
// their visible set.
// ─────────────────────────────────────────────────────────────────────────

import { UnitBookingOrHold } from '../activity/unitBookingOrHold/unitBookingOrHold.model';
import { getVisibleUserIds } from '@/modules/reports/reportVisibility';
import type { IUserDoc } from '@/modules/user/user.interfaces';

type DrillType = 'call' | 'meeting' | 'siteVisit' | 'other' | 'sales';
type DrillStatus = 'due' | 'overdue' | 'completed';

export const getTeamActivityDrill = async ({
  user,
  filter,
  visibleProjectIds = null,
}: {
  user: IUserDoc;
  filter: {
    userId?: string;
    type?: string;
    status?: string;
    startDate?: string;
    endDate?: string;
    source?: string;
  };
  visibleProjectIds?: VisibleProjectIds;
}) => {
  const { userId, type, status, startDate, endDate, source } = filter;

  if (!userId || !Types.ObjectId.isValid(userId)) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'A valid userId is required',
      true,
      '',
      DashboardResponseCodes.SUCCESS,
    );
  }
  if (!type) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'type is required',
      true,
      '',
      DashboardResponseCodes.SUCCESS,
    );
  }

  const drillType = type as DrillType;
  const drillStatus = status as DrillStatus | undefined;
  const targetUserId = getObjectId(userId);
  const companyObjectId = getObjectId(String(user.company.id));

  // Visibility: caller must be allowed to see this user.
  const visibleIds = await getVisibleUserIds(user);
  if (visibleIds !== null) {
    const allowed = visibleIds.some((id) => id.equals(targetUserId));
    if (!allowed) {
      throw new ApiError(
        defaultStatus.FORBIDDEN,
        'You do not have access to this team member',
        true,
        '',
        DashboardResponseCodes.SUCCESS,
      );
    }
  }

  const dateRange: Record<string, Date> = {};
  if (startDate) dateRange.$gte = new Date(startDate);
  if (endDate) dateRange.$lte = new Date(endDate);
  const today = new Date();

  // ── Sales / Holds ──────────────────────────────────────────────────────
  if (drillType === 'sales') {
    const match: Record<string, unknown> = {
      soldBy: targetUserId,
      action: { $in: ['book', 'hold'] },
    };
    if (Object.keys(dateRange).length) match.createdAt = dateRange;

    // Phase 5: strict project-visibility on the bookings/holds drill.
    applyStrictProjectScope(match, visibleProjectIds);

    // The dashboard card splits Sales into Due (active holds), Overdue
    // (expired holds), Completed (actual bookings). Mirror that here.
    if (drillStatus === 'due') {
      match.action = 'hold';
      match.holdUntil = { $gte: today };
    } else if (drillStatus === 'overdue') {
      match.action = 'hold';
      match.holdUntil = { $lt: today };
    } else if (drillStatus === 'completed') {
      match.action = 'book';
    }

    const pipeline: any[] = [
      { $match: match },
      {
        $lookup: {
          from: 'leads',
          localField: 'lead',
          foreignField: '_id',
          as: 'leadDoc',
        },
      },
      { $unwind: { path: '$leadDoc', preserveNullAndEmptyArrays: true } },
      ...(source
        ? [
            {
              $match: {
                'leadDoc.source':
                  source.includes(',')
                    ? {
                        $in: source
                          .split(',')
                          .map((s) => getObjectId(s.trim())),
                      }
                    : getObjectId(source),
              },
            },
          ]
        : []),
      {
        $lookup: {
          from: 'units',
          localField: 'unit',
          foreignField: '_id',
          as: 'unitDoc',
        },
      },
      { $unwind: { path: '$unitDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'projects',
          localField: 'project',
          foreignField: '_id',
          as: 'projectDoc',
        },
      },
      { $unwind: { path: '$projectDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'individualproperties',
          localField: 'property',
          foreignField: '_id',
          as: 'propertyDoc',
        },
      },
      { $unwind: { path: '$propertyDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'customers',
          localField: 'customer',
          foreignField: '_id',
          as: 'customerDoc',
        },
      },
      { $unwind: { path: '$customerDoc', preserveNullAndEmptyArrays: true } },
      { $sort: { createdAt: -1 } },
      {
        $project: {
          id: { $toString: '$_id' },
          action: '$action',
          createdAt: '$createdAt',
          holdUntil: '$holdUntil',
          bookingAmount: { $ifNull: ['$bookingAmount', 0] },
          unitPrice: { $ifNull: ['$unitDoc.price', 0] },
          customerName: {
            $ifNull: ['$customerDoc.name', '$leadDoc.contactDetails.name'],
          },
          projectName: {
            $ifNull: ['$projectDoc.projectName', '$propertyDoc.title'],
          },
          unitLabel: {
            $cond: [
              { $and: ['$unitDoc.block', '$unitDoc.unitNumber'] },
              { $concat: ['$unitDoc.block', '-', '$unitDoc.unitNumber'] },
              { $ifNull: ['$unitDoc.unitNumber', '-'] },
            ],
          },
          leadId: { $toString: '$lead' },
        },
      },
    ];

    const records = await UnitBookingOrHold.aggregate(pipeline);
    return { kind: 'sales', records };
  }

  // ── Tasks (call / meeting / siteVisit / other) ─────────────────────────
  const taskMatch: Record<string, unknown> = {
    assignedTo: targetUserId,
    companyId: companyObjectId,
    activityType: drillType,
  };

  if (Object.keys(dateRange).length) taskMatch.activityDate = dateRange;

  // Phase 5: strict project-visibility on the task drill match.
  applyStrictProjectScope(taskMatch, visibleProjectIds);

  if (drillStatus === 'due') {
    taskMatch.status = 'pending';
  } else if (drillStatus === 'overdue') {
    taskMatch.status = 'overdue';
  } else if (drillStatus === 'completed') {
    taskMatch.status = 'completed';
  }

  const taskPipeline: any[] = [
    { $match: taskMatch },
    {
      $lookup: {
        from: 'leads',
        localField: 'leadId',
        foreignField: '_id',
        as: 'leadDoc',
      },
    },
    { $unwind: { path: '$leadDoc', preserveNullAndEmptyArrays: true } },
    ...(source
      ? [
          {
            $match: {
              'leadDoc.source':
                source.includes(',')
                  ? {
                      $in: source
                        .split(',')
                        .map((s) => getObjectId(s.trim())),
                    }
                  : getObjectId(source),
            },
          },
        ]
      : []),
    {
      $lookup: {
        from: 'projects',
        let: { projectIds: '$leadDoc.shortlistedProject' },
        pipeline: [
          {
            $match: {
              $expr: {
                $in: ['$_id', { $ifNull: ['$$projectIds', []] }],
              },
            },
          },
          { $project: { projectName: 1 } },
          { $limit: 1 },
        ],
        as: 'projectDocs',
      },
    },
    {
      $lookup: {
        from: 'individualproperties',
        localField: 'leadDoc.property',
        foreignField: '_id',
        as: 'propertyDocs',
      },
    },
    { $sort: { activityDate: -1 } },
    {
      $project: {
        id: { $toString: '$_id' },
        activityType: '$activityType',
        status: '$status',
        activityDate: '$activityDate',
        completedAt: {
          $cond: [{ $eq: ['$status', 'completed'] }, '$updatedAt', null],
        },
        notes: { $ifNull: ['$notes', ''] },
        leadId: { $toString: '$leadDoc._id' },
        leadName: { $ifNull: ['$leadDoc.contactDetails.name', 'Unknown'] },
        leadPhone: { $ifNull: ['$leadDoc.contactDetails.phone', ''] },
        projectName: {
          $ifNull: [
            { $arrayElemAt: ['$projectDocs.projectName', 0] },
            { $arrayElemAt: ['$propertyDocs.title', 0] },
          ],
        },
      },
    },
  ];

  const records = await Tasks.aggregate(taskPipeline);
  return { kind: 'task', records };
};

export const getSuperAdminDashboard = async (
  adminId: Types.ObjectId,
  // userType: string,
  companyId: Types.ObjectId,
  filter?: { startDate?: string; endDate?: string },
) => {
  const activeCompanies = await getCompanyStatsAggregation(companyId, filter);

  const activeUsers = await getUserStatsAggregation(adminId, filter);

  const financialSummary = await getFinancialSummary(filter);

  const revenueMetrics = await getRevenueMetrics(adminId, companyId, filter);

  const dataPerformance = await getMonthlyDataPerformanceAllCompanies(filter);

  const conversionRatios = await getConversionRatios(filter);

  const leadSources = await getLeadSources(filter);

  const featureUsageOverview = await getUsageOverview(filter);

  const expiringSubscriptions = await getExpiringSubscriptions(filter);

  const lowEngagementWatchlist = await getLowEngagementList(filter);

  const topActiveClients = await getTopActiveClients(filter);

  return {
    activeCompanies,
    activeUsers,
    financialSummary,
    revenueMetrics,
    dataPerformance,
    conversionRatios,
    leadSources,
    featureUsageOverview,
    expiringSubscriptions,
    lowEngagementWatchlist,
    topActiveClients,
  };
};

export const getBuilderDashboard = async (
  builderId: Types.ObjectId,
  userType: string,
  companyId: Types.ObjectId,
  visibleProjectIds: VisibleProjectIds = null,
  userTeamIds: Types.ObjectId[] = [],
) => {
  if (!builderId && userType !== 'admin')
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Builder ID is required',
      true,
      '',
      DashboardResponseCodes.BROKER_ID_REQUIRED,
    );

  const metrics = await calculateBuilderMetrics(companyId);

  const rules = (await rulesService.getRules(companyId, 'see_all_leads')) as
    | { see_all_leads?: boolean }
    | Record<string, unknown>
    | null;

  const _builderTargetNow = new Date();
  const targetData = builderId
    ? await getMonthlyTargetForDashboard({
        companyId,
        memberId: builderId,
        month: _builderTargetNow.getMonth() + 1,
        year: _builderTargetNow.getFullYear(),
      })
    : {
        salesAmount: { target: 0, achieved: 0 },
        unitsSold: { target: 0, achieved: 0 },
        meetings: { target: 0, achieved: 0 },
        siteVisits: { target: 0, achieved: 0 },
        calls: { target: 0, achieved: 0 },
      };

  const builderLeadAccessCtx: LeadAccessCtx | null =
    userType === UserType.ADMIN || userType === UserType.SUPERADMIN
      ? null
      : {
          userId: getObjectId(builderId),
          visibleProjectIds: visibleProjectIds ?? [],
        };

  const leadsNotContactedAssigneeFilter =
    await resolveLeadsNotContactedAssigneeFilter(
      userType,
      builderId,
      userTeamIds ?? [],
    );

  const [
    projectStats,
    financialSummary,
    unitsSummary,
    leadStats,
    activeLeadsSummary,
    leadsWithoutActivity,
    leadsNotContacted,
  ] = await Promise.all([
    calculateProjectStats(companyId),
    calculatePaymentStats(companyId),
    calculateUnitStats(companyId),
    calculateLeadStats(companyId),
    getActiveLeadsSummary(companyId),
    countLeadsWithoutActivity({
      companyId,
      ...(builderId ? { assignedTo: builderId } : {}),
      accessCtx: builderLeadAccessCtx,
    }),
    countLeadsNotContacted({
      companyId,
      ...(leadsNotContactedAssigneeFilter
        ? { assignedTo: leadsNotContactedAssigneeFilter }
        : {}),
      accessCtx: builderLeadAccessCtx,
    }),
  ]);

  const stats = {
    projectStats,
    financialSummary,
    unitsSummary,
    leadStats,
    activeLeadsSummary,
  };

  const now = new Date();

  // Phase 5: strict project-visibility on the builder overdue-task
  // count. composes via $and so the company + soft-delete clauses
  // remain intact.
  const builderTaskMatch: Record<string, unknown> = {
    companyId: getObjectId(companyId),
    isDeleted: { $ne: true },
  };
  applyStrictProjectScope(builderTaskMatch, visibleProjectIds);
  const taskStatsPipeline = [
    {
      $match: builderTaskMatch,
    },
    {
      $group: {
        _id: null,
        total_overdue_tasks: {
          $sum: {
            $cond: [
              {
                $or: [
                  { $eq: ['$status', TaskStatus.OVERDUE] },
                  {
                    $and: [
                      { $lt: ['$activityDate', now] },
                      { $ne: ['$status', TaskStatus.COMPLETED] },
                      { $ne: ['$status', TaskStatus.CANCELLED] },
                    ],
                  },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ];

  const taskStatsResult = await Tasks.aggregate(taskStatsPipeline);

  const taskStats = taskStatsResult[0] || { total_overdue_tasks: 0 };

  const builderSeeAllLeadsRule = Boolean((rules as any)?.see_all_leads);
  const orphanAssigneeFilter =
    userType === UserType.ADMIN || userType === UserType.SUPERADMIN
      ? undefined
      : builderSeeAllLeadsRule
        ? undefined
        : {
            $in: await getVisibleAssigneeIdsForUser(
              getObjectId(builderId),
              (userTeamIds ?? []).map((id) => getObjectId(id)),
            ),
          };

  const orphan_leads = await getOrphanLeadsCount({
    company: companyId,
    ...(orphanAssigneeFilter ? { assignedTo: orphanAssigneeFilter } : {}),
  }, {
    userId: getObjectId(builderId),
    visibleProjectIds: visibleProjectIds ?? [],
  });

  return {
    metrics,
    targetData,
    stats,
    taskStats,
    lead_count_without_activity: leadsWithoutActivity || 0,
    leads_not_contacted: leadsNotContacted || 0,
    total_overdue_tasks: taskStats.total_overdue_tasks || 0,
    orphan_leads: orphan_leads || 0,
  };
};

export const activityStatus = async (
  companyId: Types.ObjectId,
  userId: Types.ObjectId,
  userType: string,
  filters?: { startDate?: Date; endDate?: Date },
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _visibleProjectIds: VisibleProjectIds = null,
) => {
  const { startDate, endDate } = filters || {};
  // NOTE: getActivityStats reaches into Tasks. Phase 5 wiring is in
  // place — the visibility set flows in here but the underlying
  // pipeline builder still needs to plumb it through (follow-up). For
  // safety the broker dashboard's task widget already filters by
  // assignedTo, so non-admins only see their own activity.
  return await getActivityStats(userType, companyId, userId, { startDate, endDate });
};

export const getPropertyWiseCityReport = async (
  filter: Record<string, unknown> = {},
  options: { page?: number | string; limit?: number | string } = {},
) => {
  const {
    search,
    status,
    city,
    propertyType,
    states,
  } = filter as {
    search?: string;
    status?: string;
    city?: string;
    propertyType?: string;
    states?: string | string[];
  };

  const pageNum = Number(options.page) > 0 ? Number(options.page) : 1;
  const limitNum = Number(options.limit) > 0 ? Number(options.limit) : 10;
  const skip = (pageNum - 1) * limitNum;

  const match: Record<string, unknown> = {
    city: { $exists: true, $ne: null },
    propertyType: { $exists: true, $ne: null },
  };

  if (status) match.status = status;
  if (city) match.city = getObjectId(city);
  if (propertyType) match.propertyType = getObjectId(propertyType);

  const parsedStates = parseSafeIds(states as unknown);
  const stateObjectIds =
    parsedStates instanceof Types.ObjectId
      ? [parsedStates]
      : parsedStates &&
          typeof parsedStates === 'object' &&
          '$in' in parsedStates
        ? (parsedStates as { $in: Types.ObjectId[] }).$in
        : [];

  const pipeline: PipelineStage[] = [
    { $match: match },
    {
      $group: {
        _id: { city: '$city', category: '$propertyType' },
        count: { $sum: 1 },
      },
    },
    {
      $lookup: {
        from: 'cities',
        localField: '_id.city',
        foreignField: '_id',
        as: 'city',
      },
    },
    {
      $lookup: {
        from: 'categories',
        localField: '_id.category',
        foreignField: '_id',
        as: 'category',
      },
    },
    { $unwind: { path: '$city', preserveNullAndEmptyArrays: true } },
    { $unwind: { path: '$category', preserveNullAndEmptyArrays: true } },
    {
      $group: {
        _id: '$_id.city',
        cityName: { $first: '$city.name' },
        stateId: { $first: '$city.state' },
        totalProperties: { $sum: '$count' },
        categories: {
          $push: {
            categoryId: '$_id.category',
            categoryName: '$category.name',
            count: '$count',
          },
        },
      },
    },
    {
      $lookup: {
        from: 'states',
        localField: 'stateId',
        foreignField: '_id',
        as: 'state',
      },
    },
    { $unwind: { path: '$state', preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        stateName: '$state.name',
      },
    },
    ...(stateObjectIds.length
      ? [{ $match: { stateId: { $in: stateObjectIds } } }]
      : []),
    ...(search
      ? [{ $match: { cityName: { $regex: search, $options: 'i' } } }]
      : []),
      {
        $sort: {
          totalProperties: -1,
          cityName: 1,
        },
      },
    {
      $facet: {
        summary: [
          {
            $group: {
              _id: null,
              totalCities: { $sum: 1 },
              totalProperties: { $sum: '$totalProperties' },
            },
          },
        ],
        metadata: [{ $count: 'totalResults' }],
        results: [{ $skip: skip }, { $limit: limitNum }],
      },
    },
  ];

  const [result] = await individualProperties.aggregate(pipeline);
  const totalResults = result.metadata[0]?.totalResults ?? 0;

  const results = (result.results || []).map((row: Record<string, unknown>, index: number) => ({
    rank: skip + index + 1,
    cityId: row._id ? String(row._id) : null,
    cityName: row.cityName,
    stateId: row.stateId ? String(row.stateId) : null,
    stateName: row.stateName ?? null,
    totalProperties: row.totalProperties,
    categories: (row.categories as Array<Record<string, unknown>>).map((category) => ({
      categoryId: category.categoryId ? String(category.categoryId) : null,
      categoryName: category.categoryName,
      count: category.count,
    })),
  }));

  return {
    summary: result.summary[0] || { totalCities: 0, totalProperties: 0 },
    results,
    page: pageNum,
    limit: limitNum,
    totalPages: Math.ceil(totalResults / limitNum) || 0,
    totalResults,
  };
};