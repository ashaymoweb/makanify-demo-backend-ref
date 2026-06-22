import { Types } from 'mongoose';
import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import responseCodes from '@/shared/utils/responseCode/responseCode';

import { Targets } from '@/modules/targets/targets.model';
import {
  HistoryRow,
  ITargetPeriod,
  ITargetsPayload,
  PeriodType,
  PersonalTarget,
  ScorecardResponse,
  TargetDetailResponse,
  TeamMemberRow,
} from '@/modules/targets/targets.interface';
import { getObjectId } from '@/shared/utils/commonHelper';
import { Team } from '@/modules/teams/teams.model';
import type { ITeamDoc } from '@/modules/teams/teams.interface';
import {
  CompanyType,
  TargetType,
} from '@/shared/constants/enum.constant';
import User from '@/modules/user/user.model';
import { Company } from '@/modules/company/company.model';
import {
  getPeriodLabel,
  getPeriodRange,
  getPriorPeriod,
  daysInRange,
  daysElapsedInRange,
} from '@/modules/targets/targetPeriod.helper';
import { getActivityAchievementsForMembersInRange } from '@/modules/targets/targetActivityAchievements';
import { getSalesAchievementsForMembersInRange } from '@/modules/targets/targetSalesAchievements';
import { getVisibleUserIds } from '@/modules/reports/reportVisibility';
import type { IUserDoc } from '@/modules/user/user.interfaces';

const { TargetsResponseCodes } = responseCodes;

const ZERO_METRIC = { target: 0, achieved: 0 };

const emptyMetrics = (): PersonalTarget => ({
  salesAmount: { ...ZERO_METRIC },
  unitsSold: { ...ZERO_METRIC },
  meetings: { ...ZERO_METRIC },
  siteVisits: { ...ZERO_METRIC },
  calls: { ...ZERO_METRIC },
});

const fullName = (u: { firstName?: string; lastName?: string } | null): string =>
  u
    ? (`${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || 'Unknown')
    : 'Unknown';

async function resolveCompanyType(
  companyId: Types.ObjectId,
): Promise<'builder' | 'broker'> {
  const company = await Company.findById(companyId)
    .select('companyType')
    .lean<{ companyType?: string } | null>();
  return company?.companyType === CompanyType.BROKER ? 'broker' : 'builder';
}

const revenueBasisFor = (
  companyType: 'builder' | 'broker',
): 'salePrice' | 'brokerage' =>
  companyType === 'broker' ? 'brokerage' : 'salePrice';

function teamReceiverIds(team: ITeamDoc): Types.ObjectId[] {
  const members = Array.isArray(team.members)
    ? team.members.map((m) => getObjectId(String(m)))
    : [];
  const lead = team.lead?.toString();
  const memberStrings = members.map(String);
  if (lead && !memberStrings.includes(lead)) {
    return [...members, getObjectId(lead)];
  }
  return members;
}

// ─────────────────────────────────────────────────────────────────────────
// Create
// ─────────────────────────────────────────────────────────────────────────

export const createTargets = async (data: ITargetsPayload & { createdBy?: Types.ObjectId }) => {
  const {
    targetType,
    companyId,
    team,
    period,
    salesAmount = 0,
    unitsSold = 0,
    meetings = 0,
    siteVisits = 0,
    calls = 0,
    createdBy,
  } = data;

  if (!team) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Team is required',
      true,
      '',
      TargetsResponseCodes.TARGETS_ERROR,
    );
  }

  const { startDate, endDate } = getPeriodRange(period);
  const periodPayload: ITargetPeriod = {
    type: period.type,
    year: period.year,
    month: period.type === 'monthly' ? period.month : undefined,
    quarter: period.type === 'quarterly' ? period.quarter : undefined,
    startDate,
    endDate,
  };

  if (targetType === TargetType.Individual) {
    const { member } = data;
    if (!member) {
      throw new ApiError(
        defaultStatus.BAD_REQUEST,
        'Member is required for individual target',
        true,
        '',
        TargetsResponseCodes.TARGETS_ERROR,
      );
    }
    const created = await Targets.create({
      companyId,
      targetType,
      period: periodPayload,
      team,
      member,
      salesAmount: { target: salesAmount, achieved: 0 },
      unitsSold: { target: unitsSold, achieved: 0 },
      meetings: { target: meetings, achieved: 0 },
      siteVisits: { target: siteVisits, achieved: 0 },
      calls: { target: calls, achieved: 0 },
      createdBy,
      updatedBy: createdBy,
    });
    return created;
  }

  // Whole-team: split equally across active members + lead
  const teamDoc = await Team.findById(team).lean<ITeamDoc | null>();
  if (
    !teamDoc ||
    !Array.isArray(teamDoc.members) ||
    teamDoc.members.length === 0
  ) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Team not found or has no members',
      true,
      '',
      TargetsResponseCodes.TARGETS_ERROR,
    );
  }

  const receivers = teamReceiverIds(teamDoc);
  const count = receivers.length;
  if (count === 0) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Team has no eligible members to receive targets',
      true,
      '',
      TargetsResponseCodes.TARGETS_ERROR,
    );
  }

  const split = (n: number) => Math.floor(n / count);
  const perMember = receivers.map((memberId) => ({
    companyId,
    targetType: TargetType.WholeTeam,
    period: periodPayload,
    team,
    member: memberId,
    salesAmount: { target: split(salesAmount), achieved: 0 },
    unitsSold: { target: split(unitsSold), achieved: 0 },
    meetings: { target: split(meetings), achieved: 0 },
    siteVisits: { target: split(siteVisits), achieved: 0 },
    calls: { target: split(calls), achieved: 0 },
    createdBy,
    updatedBy: createdBy,
  }));

  return Targets.insertMany(perMember);
};

// ─────────────────────────────────────────────────────────────────────────
// Update with revision log
// ─────────────────────────────────────────────────────────────────────────

export const updateTarget = async (
  id: string,
  body: {
    salesAmount?: number;
    unitsSold?: number;
    meetings?: number;
    siteVisits?: number;
    calls?: number;
    reason?: string;
  },
  updatedBy?: Types.ObjectId,
) => {
  const target = await Targets.findOne({
    _id: getObjectId(id),
    deletedAt: null,
  });
  if (!target) {
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Target not found',
      false,
      '',
      TargetsResponseCodes.TARGETS_NOT_FOUND,
    );
  }

  const before = {
    salesAmount: target.salesAmount?.target,
    unitsSold: target.unitsSold?.target,
    meetings: target.meetings?.target,
    siteVisits: target.siteVisits?.target,
    calls: target.calls?.target,
  };

  const after: typeof before = { ...before };

  if (body.salesAmount !== undefined) {
    target.salesAmount.target = body.salesAmount;
    after.salesAmount = body.salesAmount;
  }
  if (body.unitsSold !== undefined) {
    target.unitsSold.target = body.unitsSold;
    after.unitsSold = body.unitsSold;
  }
  if (body.meetings !== undefined) {
    target.meetings.target = body.meetings;
    after.meetings = body.meetings;
  }
  if (body.siteVisits !== undefined) {
    target.siteVisits.target = body.siteVisits;
    after.siteVisits = body.siteVisits;
  }
  if (body.calls !== undefined) {
    target.calls.target = body.calls;
    after.calls = body.calls;
  }

  const changed = (Object.keys(after) as (keyof typeof after)[]).some(
    (k) => before[k] !== after[k],
  );
  if (changed && updatedBy) {
    target.revisions.push({
      changedAt: new Date(),
      changedBy: updatedBy,
      reason: body.reason || '',
      before,
      after,
    });
    target.updatedBy = updatedBy;
  }

  await target.save();
  return target;
};

// ─────────────────────────────────────────────────────────────────────────
// Soft-delete
// ─────────────────────────────────────────────────────────────────────────

export const softDeleteTarget = async (
  id: string,
  deletedBy?: Types.ObjectId,
): Promise<void> => {
  const result = await Targets.updateOne(
    { _id: getObjectId(id), deletedAt: null },
    { $set: { deletedAt: new Date(), deletedBy } },
  );
  if (result.matchedCount === 0) {
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Target not found',
      false,
      '',
      TargetsResponseCodes.TARGETS_NOT_FOUND,
    );
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Get target by id (with revision log expanded)
// ─────────────────────────────────────────────────────────────────────────

export const getTargetById = async (
  id: string,
): Promise<TargetDetailResponse> => {
  const target = await Targets.findOne({
    _id: getObjectId(id),
    deletedAt: null,
  })
    .populate('team', 'name')
    .populate('member', 'firstName lastName')
    .populate('createdBy', 'firstName lastName')
    .populate('revisions.changedBy', 'firstName lastName')
    .lean();
  if (!target) {
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Target not found',
      true,
      '',
      TargetsResponseCodes.TARGETS_NOT_FOUND,
    );
  }

  const period = target.period as ITargetPeriod;
  const start = period.startDate;
  const end = period.endDate;
  const now = new Date();
  const daysTotal = daysInRange(start, end);
  const daysElapsed = daysElapsedInRange(start, end, now);

  const memberDoc = target.member as
    | { _id: Types.ObjectId; firstName?: string; lastName?: string }
    | undefined;
  const teamDoc = target.team as { name?: string } | undefined;
  const creatorDoc = target.createdBy as
    | { _id: Types.ObjectId; firstName?: string; lastName?: string }
    | undefined;

  const scopeLabel = memberDoc
    ? fullName(memberDoc)
    : teamDoc?.name || 'Team';

  return {
    id: String(target._id),
    period: {
      type: period.type,
      label: getPeriodLabel(period),
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      daysElapsed,
      daysTotal,
      daysRemaining: Math.max(0, daysTotal - daysElapsed),
    },
    scope: target.targetType === TargetType.Individual ? 'individual' : 'team',
    scopeLabel,
    metrics: {
      salesAmount: target.salesAmount,
      unitsSold: target.unitsSold,
      meetings: target.meetings,
      siteVisits: target.siteVisits,
      calls: target.calls,
    },
    revisions: (target.revisions || []).map((r) => {
      const u = r.changedBy as
        | { _id: Types.ObjectId; firstName?: string; lastName?: string }
        | undefined;
      return {
        changedAt: r.changedAt.toISOString(),
        changedBy: { id: String(u?._id || ''), name: fullName(u || null) },
        reason: r.reason,
        before: r.before,
        after: r.after,
      };
    }),
    createdBy: creatorDoc
      ? { id: String(creatorDoc._id), name: fullName(creatorDoc) }
      : undefined,
    createdAt: (target as { createdAt?: Date }).createdAt?.toISOString() ?? '',
  };
};

// ─────────────────────────────────────────────────────────────────────────
// Scorecard (main /targets page)
// ─────────────────────────────────────────────────────────────────────────

export const getScorecard = async ({
  user,
  type,
  year,
  month,
  quarter,
  scope,
  teamId,
  memberId,
}: {
  user: IUserDoc;
  type: PeriodType;
  year: number;
  month?: number;
  quarter?: number;
  scope: 'individual' | 'team' | 'company';
  teamId?: string;
  memberId?: string;
}): Promise<ScorecardResponse> => {
  const companyObjectId = getObjectId(String(user.company.id));
  const companyType = await resolveCompanyType(companyObjectId);
  const revenueBasis = revenueBasisFor(companyType);

  const periodArgs = { type, year, month, quarter };
  const { startDate, endDate } = getPeriodRange(periodArgs);
  const now = new Date();
  const daysTotal = daysInRange(startDate, endDate);
  const daysElapsed = daysElapsedInRange(startDate, endDate, now);
  const daysRemaining = Math.max(0, daysTotal - daysElapsed);

  // Resolve member set
  let memberIds: Types.ObjectId[] = [];
  let teamMembersToReturn: TeamMemberRow[] | undefined;

  const visible = await getVisibleUserIds(user);
  const isAdmin = visible === null;

  if (scope === 'individual') {
    const target = memberId
      ? getObjectId(memberId)
      : getObjectId(String(user._id));
    if (!isAdmin) {
      const visibleStr = (visible || []).map((v) => v.toString());
      if (!visibleStr.includes(target.toString())) {
        throw new ApiError(
          defaultStatus.FORBIDDEN,
          'You cannot view this member',
          true,
          '',
          TargetsResponseCodes.TARGETS_ERROR,
        );
      }
    }
    memberIds = [target];
  } else if (scope === 'team') {
    let resolvedTeamId = teamId;
    if (!resolvedTeamId) {
      // Auto-pick the caller's first led team
      const ledTeam = await Team.findOne({
        companyId: companyObjectId,
        lead: getObjectId(String(user._id)),
      })
        .select('_id')
        .lean<{ _id: Types.ObjectId } | null>();
      if (!ledTeam) {
        throw new ApiError(
          defaultStatus.FORBIDDEN,
          "You don't lead any team",
          true,
          '',
          TargetsResponseCodes.TARGETS_ERROR,
        );
      }
      resolvedTeamId = String(ledTeam._id);
    }
    const teamDoc = await Team.findById(getObjectId(resolvedTeamId)).lean<ITeamDoc | null>();
    if (!teamDoc) {
      throw new ApiError(
        defaultStatus.NOT_FOUND,
        'Team not found',
        true,
        '',
        TargetsResponseCodes.TARGETS_NOT_FOUND,
      );
    }
    if (!isAdmin) {
      const leadStr = teamDoc.lead?.toString();
      if (leadStr !== String(user._id)) {
        throw new ApiError(
          defaultStatus.FORBIDDEN,
          "You don't lead this team",
          true,
          '',
          TargetsResponseCodes.TARGETS_ERROR,
        );
      }
    }
    memberIds = teamReceiverIds(teamDoc);
  } else {
    // company
    if (!isAdmin) {
      throw new ApiError(
        defaultStatus.FORBIDDEN,
        'Only admins can view company-wide scorecard',
        true,
        '',
        TargetsResponseCodes.TARGETS_ERROR,
      );
    }
    const allTeams = await Team.find({ companyId: companyObjectId })
      .select('members lead')
      .lean<ITeamDoc[]>();
    const seen = new Set<string>();
    for (const t of allTeams) {
      for (const r of teamReceiverIds(t)) {
        seen.add(r.toString());
      }
    }
    memberIds = Array.from(seen).map((id) => getObjectId(id));
  }

  // Pull configured target rows for these members in this period
  const baseMatch: Record<string, unknown> = {
    companyId: companyObjectId,
    deletedAt: null,
    'period.startDate': startDate,
    'period.endDate': endDate,
  };
  if (memberIds.length > 0) {
    baseMatch.member = { $in: memberIds };
  }
  const targetDocs = await Targets.aggregate<{
    _id: { member: Types.ObjectId | null };
    salesAmount: number;
    unitsSold: number;
    meetings: number;
    siteVisits: number;
    calls: number;
  }>([
    { $match: baseMatch },
    {
      $group: {
        _id: { member: '$member' },
        salesAmount: { $sum: '$salesAmount.target' },
        unitsSold: { $sum: '$unitsSold.target' },
        meetings: { $sum: '$meetings.target' },
        siteVisits: { $sum: '$siteVisits.target' },
        calls: { $sum: '$calls.target' },
      },
    },
  ]);

  const targetByMember = new Map<string, PersonalTarget>();
  for (const row of targetDocs) {
    const key = row._id.member?.toString() ?? '';
    targetByMember.set(key, {
      salesAmount: { target: row.salesAmount, achieved: 0 },
      unitsSold: { target: row.unitsSold, achieved: 0 },
      meetings: { target: row.meetings, achieved: 0 },
      siteVisits: { target: row.siteVisits, achieved: 0 },
      calls: { target: row.calls, achieved: 0 },
    });
  }

  // Compute achievements (live, period-aware)
  const [activity, sales] = await Promise.all([
    getActivityAchievementsForMembersInRange(
      companyObjectId,
      memberIds,
      startDate,
      endDate,
    ),
    getSalesAchievementsForMembersInRange({
      companyId: companyObjectId,
      memberIds,
      start: startDate,
      end: endDate,
      revenueBasis,
    }),
  ]);

  // Aggregate metrics
  const metrics = emptyMetrics();
  for (const m of memberIds) {
    const key = m.toString();
    const t = targetByMember.get(key) ?? emptyMetrics();
    metrics.salesAmount.target += t.salesAmount.target;
    metrics.unitsSold.target += t.unitsSold.target;
    metrics.meetings.target += t.meetings.target;
    metrics.siteVisits.target += t.siteVisits.target;
    metrics.calls.target += t.calls.target;

    const a = activity.byMember.get(key) ?? {
      calls: 0,
      meetings: 0,
      siteVisits: 0,
    };
    const s = sales.byMember.get(key) ?? { unitsSold: 0, salesAmount: 0 };
    metrics.salesAmount.achieved += s.salesAmount;
    metrics.unitsSold.achieved += s.unitsSold;
    metrics.meetings.achieved += a.meetings;
    metrics.siteVisits.achieved += a.siteVisits;
    metrics.calls.achieved += a.calls;
  }

  // Hero
  const salesPercent =
    metrics.salesAmount.target > 0
      ? Math.round(
          (metrics.salesAmount.achieved / metrics.salesAmount.target) * 100,
        )
      : 0;
  const salesPaceProjection =
    daysElapsed > 0 && metrics.salesAmount.target > 0
      ? Math.round(
          ((metrics.salesAmount.achieved * daysTotal) / daysElapsed /
            metrics.salesAmount.target) *
            100,
        )
      : salesPercent;

  let statusBucket: 'ahead' | 'onTrack' | 'behind' = 'onTrack';
  if (salesPercent >= 100 || salesPaceProjection >= 105) {
    statusBucket = 'ahead';
  } else if (salesPaceProjection < 75) {
    statusBucket = 'behind';
  }

  // Team members rows (only meaningful for scope=team or company)
  if (scope === 'team' || scope === 'company') {
    const users = await User.find({ _id: { $in: memberIds } })
      .select('firstName lastName')
      .lean<{ _id: Types.ObjectId; firstName?: string; lastName?: string }[]>();
    const userById = new Map<string, string>(
      users.map((u) => [u._id.toString(), fullName(u)]),
    );

    teamMembersToReturn = memberIds.map((m) => {
      const key = m.toString();
      const t = targetByMember.get(key) ?? emptyMetrics();
      const a = activity.byMember.get(key) ?? {
        calls: 0,
        meetings: 0,
        siteVisits: 0,
      };
      const s = sales.byMember.get(key) ?? {
        unitsSold: 0,
        salesAmount: 0,
      };
      return {
        memberId: key,
        name: userById.get(key) ?? 'Unknown',
        salesAmount: {
          target: t.salesAmount.target,
          achieved: s.salesAmount,
        },
        unitsSold: { target: t.unitsSold.target, achieved: s.unitsSold },
        meetings: { target: t.meetings.target, achieved: a.meetings },
        siteVisits: { target: t.siteVisits.target, achieved: a.siteVisits },
        calls: { target: t.calls.target, achieved: a.calls },
      };
    });
  }

  // Brokerage breakdown (brokers only, viewer-side)
  let brokerageBreakdown: ScorecardResponse['brokerageBreakdown'];
  let missingBrokerageDeals: number | undefined;
  if (companyType === 'broker') {
    brokerageBreakdown = (
      ['sell', 'rent', 'lease', 'preLeased'] as const
    ).map((listingType) => ({
      listingType,
      amount: sales.totalsBreakdown[listingType].amount,
      deals: sales.totalsBreakdown[listingType].deals,
    }));
    missingBrokerageDeals = sales.missingBrokerageTotal;
  }

  return {
    period: {
      type,
      label: getPeriodLabel(periodArgs),
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
      daysElapsed,
      daysTotal,
      daysRemaining,
    },
    scope,
    companyType,
    hero: { salesPercent, salesPaceProjection, statusBucket },
    metrics,
    brokerageBreakdown,
    missingBrokerageDeals,
    teamMembers: teamMembersToReturn,
  };
};

// ─────────────────────────────────────────────────────────────────────────
// History
// ─────────────────────────────────────────────────────────────────────────

export const getHistory = async ({
  user,
  type,
  year,
  teamId,
  memberId,
  page = 1,
  limit = 20,
}: {
  user: IUserDoc;
  type?: PeriodType;
  year?: number;
  teamId?: string;
  memberId?: string;
  page?: number;
  limit?: number;
}): Promise<{
  results: HistoryRow[];
  page: number;
  limit: number;
  totalPages: number;
  totalResults: number;
}> => {
  const companyObjectId = getObjectId(String(user.company.id));
  const visible = await getVisibleUserIds(user);
  const isAdmin = visible === null;

  const filter: Record<string, unknown> = {
    companyId: companyObjectId,
    deletedAt: null,
    // Skip rows from before the period rebuild (no startDate/endDate yet).
    'period.startDate': { $exists: true },
    'period.endDate': { $exists: true },
  };
  if (type) filter['period.type'] = type;
  if (year) filter['period.year'] = year;
  if (teamId) filter.team = getObjectId(teamId);
  if (memberId) filter.member = getObjectId(memberId);
  if (!isAdmin && !memberId) {
    filter.member = { $in: visible };
  }

  const totalResults = await Targets.countDocuments(filter);
  const totalPages = Math.max(1, Math.ceil(totalResults / limit));
  const docs = await Targets.find(filter)
    .sort({ 'period.startDate': -1, createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .populate('team', 'name')
    .populate('member', 'firstName lastName')
    .lean();

  // Recompute live achievement per row for the period range
  const results: HistoryRow[] = [];
  const companyType = await resolveCompanyType(companyObjectId);
  const revenueBasis = revenueBasisFor(companyType);

  for (const d of docs) {
    const period = d.period as ITargetPeriod;
    if (!period?.startDate || !period?.endDate) continue;
    const memberObj = d.member as
      | { _id: Types.ObjectId; firstName?: string; lastName?: string }
      | undefined;
    const teamObj = d.team as { name?: string } | undefined;
    const ids = memberObj
      ? [getObjectId(String(memberObj._id))]
      : [];

    const [activity, sales] = await Promise.all([
      getActivityAchievementsForMembersInRange(
        companyObjectId,
        ids,
        period.startDate,
        period.endDate,
      ),
      getSalesAchievementsForMembersInRange({
        companyId: companyObjectId,
        memberIds: ids,
        start: period.startDate,
        end: period.endDate,
        revenueBasis,
      }),
    ]);

    results.push({
      id: String(d._id),
      periodType: period.type,
      periodLabel: getPeriodLabel(period),
      startDate: period.startDate.toISOString(),
      endDate: period.endDate.toISOString(),
      scope: d.targetType === TargetType.Individual ? 'individual' : 'team',
      scopeLabel: memberObj
        ? fullName(memberObj)
        : teamObj?.name || 'Team',
      metrics: {
        salesAmount: {
          target: d.salesAmount?.target || 0,
          achieved: sales.totals.salesAmount,
        },
        unitsSold: {
          target: d.unitsSold?.target || 0,
          achieved: sales.totals.unitsSold,
        },
        meetings: {
          target: d.meetings?.target || 0,
          achieved: activity.totals.meetings,
        },
        siteVisits: {
          target: d.siteVisits?.target || 0,
          achieved: activity.totals.siteVisits,
        },
        calls: {
          target: d.calls?.target || 0,
          achieved: activity.totals.calls,
        },
      },
    });
  }

  return { results, page, limit, totalPages, totalResults };
};

// ─────────────────────────────────────────────────────────────────────────
// Clone source — return prior period's metric values (target only) so the
// setup form can pre-fill.
// ─────────────────────────────────────────────────────────────────────────

export const getCloneSource = async ({
  user,
  type,
  year,
  month,
  quarter,
  teamId,
  memberId,
}: {
  user: IUserDoc;
  type: PeriodType;
  year: number;
  month?: number;
  quarter?: number;
  teamId: string;
  memberId?: string;
}) => {
  const companyObjectId = getObjectId(String(user.company.id));

  const prior = getPriorPeriod({ type, year, month, quarter });
  const { startDate, endDate } = getPeriodRange(prior);

  const filter: Record<string, unknown> = {
    companyId: companyObjectId,
    deletedAt: null,
    team: getObjectId(teamId),
    'period.startDate': startDate,
    'period.endDate': endDate,
  };

  if (memberId) {
    filter.member = getObjectId(memberId);
  } else {
    filter.targetType = TargetType.WholeTeam;
  }

  const rows = await Targets.aggregate<{
    salesAmount: number;
    unitsSold: number;
    meetings: number;
    siteVisits: number;
    calls: number;
  }>([
    { $match: filter },
    {
      $group: {
        _id: null,
        salesAmount: { $sum: '$salesAmount.target' },
        unitsSold: { $sum: '$unitsSold.target' },
        meetings: { $sum: '$meetings.target' },
        siteVisits: { $sum: '$siteVisits.target' },
        calls: { $sum: '$calls.target' },
      },
    },
  ]);

  const row = rows[0] ?? {
    salesAmount: 0,
    unitsSold: 0,
    meetings: 0,
    siteVisits: 0,
    calls: 0,
  };

  return {
    found: rows.length > 0,
    priorPeriod: { ...prior, label: getPeriodLabel(prior) },
    metrics: row,
  };
};

// ─────────────────────────────────────────────────────────────────────────
// Used by dashboard widget — kept for backwards compat with broker dashboard
// ─────────────────────────────────────────────────────────────────────────

export const getMonthlyTargetForDashboard = async ({
  companyId,
  memberId: memberIdRaw,
  month,
  year,
}: {
  companyId: Types.ObjectId | string;
  memberId: Types.ObjectId | string;
  month: number;
  year: number;
}): Promise<PersonalTarget> => {
  const companyObjectId = getObjectId(String(companyId));
  const companyType = await resolveCompanyType(companyObjectId);
  const revenueBasis = revenueBasisFor(companyType);
  const memberId = getObjectId(String(memberIdRaw));
  const { startDate, endDate } = getPeriodRange({
    type: 'monthly',
    year,
    month,
  });

  const docs = await Targets.aggregate<{
    salesAmount: number;
    unitsSold: number;
    meetings: number;
    siteVisits: number;
    calls: number;
  }>([
    {
      $match: {
        companyId: companyObjectId,
        deletedAt: null,
        member: memberId,
        'period.type': 'monthly',
        'period.startDate': startDate,
        'period.endDate': endDate,
      },
    },
    {
      $group: {
        _id: null,
        salesAmount: { $sum: '$salesAmount.target' },
        unitsSold: { $sum: '$unitsSold.target' },
        meetings: { $sum: '$meetings.target' },
        siteVisits: { $sum: '$siteVisits.target' },
        calls: { $sum: '$calls.target' },
      },
    },
  ]);

  const t = docs[0];
  const [activity, sales] = await Promise.all([
    getActivityAchievementsForMembersInRange(
      companyObjectId,
      [memberId],
      startDate,
      endDate,
    ),
    getSalesAchievementsForMembersInRange({
      companyId: companyObjectId,
      memberIds: [memberId],
      start: startDate,
      end: endDate,
      revenueBasis,
    }),
  ]);

  return {
    salesAmount: {
      target: t?.salesAmount || 0,
      achieved: sales.totals.salesAmount,
    },
    unitsSold: {
      target: t?.unitsSold || 0,
      achieved: sales.totals.unitsSold,
    },
    meetings: {
      target: t?.meetings || 0,
      achieved: activity.totals.meetings,
    },
    siteVisits: {
      target: t?.siteVisits || 0,
      achieved: activity.totals.siteVisits,
    },
    calls: { target: t?.calls || 0, achieved: activity.totals.calls },
  };
};
