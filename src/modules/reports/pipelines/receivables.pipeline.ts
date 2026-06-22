/**
 * Receivables — operational pipeline used by the /payments page (Builders →
 * Accountants view).
 *
 * Differs from the analytical Payment Forecast pipeline in three ways:
 *
 *  1. **Carry-over overdue** is included by default. The forecast pipeline
 *     filters strictly by `dueDate` window. For collections work you need
 *     to also see milestones whose due date has already passed but are
 *     still unpaid (carried over from prior months) — those are the most
 *     urgent rows. We model this as `(dueDate in window) OR (dueDate <
 *     windowStart AND status in [overdue, partial])`. Caller can disable
 *     the OR-leg via `includeCarryOverOverdue: false` if they really want
 *     a strict "due in window" view.
 *
 *  2. **`daysOverdue`** is computed in-pipeline (positive when overdue,
 *     negative when upcoming) so the frontend can sort + group without a
 *     second pass.
 *
 *  3. **`lastDemandLetterAt`** is joined from `customer.demandLetters[]`
 *     for the matching `(customerId, stageId)` pair, so the table can show
 *     "Last demand sent: 18 Apr · 14d ago" without per-row round trips.
 *
 * Source of truth: `customerpayments` collection, $unwind timeline.
 */

import { PipelineStage, Types } from 'mongoose';

import { getObjectId } from '@/shared/utils/commonHelper';

type BuildBaseParams = {
  companyId: string | Types.ObjectId;
  visibleUserIds: Types.ObjectId[] | null;
  startDate?: string;
  endDate?: string;
  selectedProjectIds: Types.ObjectId[];
  selectedSoldByIds: Types.ObjectId[];
  customerSearch?: string;
  /** Statuses to include. Default: pending + partial + overdue. */
  selectedStatuses?: Array<'pending' | 'partial' | 'overdue'>;
  /** Whether to include milestones whose dueDate is BEFORE startDate but
   *  are still unpaid (overdue or partial). Defaults to true. */
  includeCarryOverOverdue?: boolean;
};

export const buildReceivablesBasePipeline = ({
  companyId,
  visibleUserIds,
  startDate,
  endDate,
  selectedProjectIds,
  selectedSoldByIds,
  customerSearch,
  selectedStatuses,
  includeCarryOverOverdue = true,
}: BuildBaseParams): PipelineStage[] => {
  const today = new Date();
  const startBoundary = startDate ? new Date(startDate) : null;
  const endBoundary = endDate ? new Date(endDate) : null;

  const allowedStatuses =
    selectedStatuses && selectedStatuses.length > 0
      ? selectedStatuses
      : (['pending', 'partial', 'overdue'] as const);

  const stages: PipelineStage[] = [
    {
      $match: {
        company: getObjectId(companyId),
        overallStatus: { $ne: 'paid' },
      },
    },
    { $unwind: { path: '$timeline', preserveNullAndEmptyArrays: false } },
    {
      $match: {
        'timeline.status': { $in: allowedStatuses as unknown as string[] },
      },
    },

    // Customer / booking / unit / project / soldBy / bank joins — same as
    // the forecast pipeline. Kept inline (rather than imported) so this
    // module is independently readable.
    {
      $lookup: {
        from: 'customers',
        localField: 'customerId',
        foreignField: '_id',
        as: 'customerInfo',
      },
    },
    { $unwind: { path: '$customerInfo', preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: 'unitbookingorholds',
        localField: 'customerInfo.unitBookingOrHold',
        foreignField: '_id',
        as: 'bookingInfo',
      },
    },
    { $unwind: { path: '$bookingInfo', preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: 'units',
        localField: 'bookingInfo.unit',
        foreignField: '_id',
        as: 'unitInfo',
      },
    },
    { $unwind: { path: '$unitInfo', preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: 'projects',
        localField: 'bookingInfo.project',
        foreignField: '_id',
        as: 'projectInfo',
      },
    },
    { $unwind: { path: '$projectInfo', preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: 'users',
        localField: 'bookingInfo.soldBy',
        foreignField: '_id',
        as: 'soldByInfo',
      },
    },
    { $unwind: { path: '$soldByInfo', preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: 'bankaccounts',
        localField: 'timeline.bankAccountId',
        foreignField: '_id',
        as: 'bankInfo',
      },
    },
    { $unwind: { path: '$bankInfo', preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: 'leads',
        localField: 'customerInfo.leadId',
        foreignField: '_id',
        as: 'leadInfo',
      },
    },
    { $unwind: { path: '$leadInfo', preserveNullAndEmptyArrays: true } },
  ];

  // Visibility (organogram-aware): admins → null → no filter; others
  // restricted to bookings sold by visible users.
  if (visibleUserIds) {
    stages.push({
      $match: { 'bookingInfo.soldBy': { $in: visibleUserIds } },
    });
  }

  if (selectedProjectIds.length > 0) {
    stages.push({
      $match: {
        'bookingInfo.project':
          selectedProjectIds.length === 1
            ? selectedProjectIds[0]
            : { $in: selectedProjectIds },
      },
    });
  }

  if (selectedSoldByIds.length > 0) {
    stages.push({
      $match: {
        'bookingInfo.soldBy':
          selectedSoldByIds.length === 1
            ? selectedSoldByIds[0]
            : { $in: selectedSoldByIds },
      },
    });
  }

  // Date-window filter — operational version. Default: in-window OR
  // carry-over overdue (dueDate < windowStart AND still owed). Toggling
  // `includeCarryOverOverdue: false` collapses to the strict in-window slice.
  if (startBoundary || endBoundary) {
    if (includeCarryOverOverdue && startBoundary) {
      stages.push({
        $match: {
          $or: [
            // In-window slice
            {
              'timeline.dueDate': {
                ...(startBoundary ? { $gte: startBoundary } : {}),
                ...(endBoundary ? { $lte: endBoundary } : {}),
              },
            },
            // Carry-over: overdue / partial milestones whose dueDate is
            // BEFORE the window. Pending pre-window doesn't make sense
            // (would already be marked overdue by the schedule recalc), so
            // we restrict to overdue + partial here.
            {
              'timeline.dueDate': { $lt: startBoundary },
              'timeline.status': { $in: ['overdue', 'partial'] },
            },
          ],
        },
      });
    } else {
      const cond: Record<string, Date> = {};
      if (startBoundary) cond.$gte = startBoundary;
      if (endBoundary) cond.$lte = endBoundary;
      stages.push({ $match: { 'timeline.dueDate': cond } });
    }
  }

  if (customerSearch && customerSearch.trim().length > 0) {
    const re = new RegExp(
      customerSearch.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      'i',
    );
    stages.push({
      $match: {
        $or: [
          { 'leadInfo.contactDetails.name': re },
          { 'leadInfo.contactDetails.phone': re },
          { 'customerInfo.name': re },
        ],
      },
    });
  }

  // Pending balance + daysOverdue + isCarryOver (for the row badge).
  stages.push({
    $addFields: {
      pendingAmount: {
        $max: [
          0,
          {
            $subtract: [
              { $ifNull: ['$timeline.dueAmount', 0] },
              { $ifNull: ['$timeline.paid', 0] },
            ],
          },
        ],
      },
      daysOverdue: {
        // Floor-divide ms-difference into whole days. Positive = overdue,
        // 0 = due today, negative = upcoming.
        $floor: {
          $divide: [
            { $subtract: [today, '$timeline.dueDate'] },
            1000 * 60 * 60 * 24,
          ],
        },
      },
      isCarryOver: startBoundary
        ? { $lt: ['$timeline.dueDate', startBoundary] }
        : false,
    },
  });

  // Last-demand-letter lookup: scan customerInfo.demandLetters[] for the
  // most recent entry whose stageId matches this row's milestone _id.
  stages.push({
    $addFields: {
      _matchingDemandLetters: {
        $filter: {
          input: { $ifNull: ['$customerInfo.demandLetters', []] },
          as: 'dl',
          cond: { $eq: ['$$dl.stageId', '$timeline._id'] },
        },
      },
    },
  });
  stages.push({
    $addFields: {
      lastDemandLetterAt: {
        $max: '$_matchingDemandLetters.generatedAt',
      },
    },
  });

  return stages;
};

/**
 * Operational KPIs — four numbers shown above the receivables table.
 *
 *  - totalReceivableInPeriod: pending sum across `dueDate ∈ [start, end]`.
 *    Excludes carry-over so the accountant can answer "what's due in May?"
 *    without the chase tail muddying the answer.
 *  - overdueToday: pending sum for everything currently overdue regardless
 *    of when due. Includes carry-over.
 *  - customersWithPending: distinct customer count across the whole result
 *    set (in-window + carry-over).
 *  - avgDaysOverdue: mean across the overdue subset only.
 */
export const buildReceivablesAnalyticsPipeline = (
  base: PipelineStage[],
  windowStart: Date | null,
  windowEnd: Date | null,
): PipelineStage[] => {
  // Build the "due date is inside the requested window" predicate up-front
  // and reference it inside the $sum/$cond. Trying to inline this with
  // ternaries inside the $cond array got tangled — easier to produce the
  // expression here and pass it in as a single value.
  const inWindowExpr: unknown =
    windowStart || windowEnd
      ? {
          $and: [
            ...(windowStart
              ? [{ $gte: ['$timeline.dueDate', windowStart] }]
              : []),
            ...(windowEnd
              ? [{ $lte: ['$timeline.dueDate', windowEnd] }]
              : []),
          ],
        }
      : true;

  return [
    ...base,
    {
      $group: {
        _id: null,
        totalReceivableInPeriod: {
          $sum: {
            $cond: [inWindowExpr, '$pendingAmount', 0],
          },
        },
        overdueToday: {
          $sum: {
            $cond: [
              { $eq: ['$timeline.status', 'overdue'] },
              '$pendingAmount',
              0,
            ],
          },
        },
        customersWithPending: { $addToSet: '$customerId' },
        // Sum of days-overdue and a count, so the projection can compute
        // the mean. We guard against partial / pending rows where days is
        // negative — those would skew the average down.
        _overdueDaysSum: {
          $sum: {
            $cond: [{ $gt: ['$daysOverdue', 0] }, '$daysOverdue', 0],
          },
        },
        _overdueRowCount: {
          $sum: { $cond: [{ $gt: ['$daysOverdue', 0] }, 1, 0] },
        },
        milestoneCount: { $sum: 1 },
      },
    },
    {
      $project: {
        _id: 0,
        totalReceivableInPeriod: 1,
        overdueToday: 1,
        customersWithPending: { $size: '$customersWithPending' },
        avgDaysOverdue: {
          $cond: [
            { $gt: ['$_overdueRowCount', 0] },
            {
              $round: [
                { $divide: ['$_overdueDaysSum', '$_overdueRowCount'] },
                0,
              ],
            },
            0,
          ],
        },
        milestoneCount: 1,
      },
    },
  ];
};

/** Detail rows — one per pending milestone, ready for the table. */
export const buildReceivablesDetailPipeline = (
  base: PipelineStage[],
): PipelineStage[] => [
  ...base,
  // Most-overdue first, then by due date ascending so the chase priority
  // bubbles to the top.
  { $sort: { daysOverdue: -1, 'timeline.dueDate': 1 } },
  {
    $project: {
      _id: 0,
      id: '$timeline._id',
      stageId: '$timeline._id',
      customerPaymentId: '$_id',
      customerId: '$customerId',
      customerName: {
        $ifNull: ['$leadInfo.contactDetails.name', '$customerInfo.name'],
      },
      customerPhone: { $ifNull: ['$leadInfo.contactDetails.phone', ''] },
      projectId: '$bookingInfo.project',
      projectName: { $ifNull: ['$projectInfo.projectName', '-'] },
      unitNumber: { $ifNull: ['$unitInfo.unitNumber', '-'] },
      unitBlock: { $ifNull: ['$unitInfo.block', ''] },
      unitFloor: { $ifNull: ['$unitInfo.floor', null] },
      milestoneLabel: '$timeline.label',
      dueDate: {
        $dateToString: { format: '%Y-%m-%d', date: '$timeline.dueDate' },
      },
      dueAmount: { $ifNull: ['$timeline.dueAmount', 0] },
      paid: { $ifNull: ['$timeline.paid', 0] },
      pendingAmount: '$pendingAmount',
      status: '$timeline.status',
      daysOverdue: '$daysOverdue',
      isCarryOver: '$isCarryOver',
      bankAccountName: {
        $ifNull: [
          '$bankInfo.bankName',
          { $ifNull: ['$bankInfo.accountName', ''] },
        ],
      },
      soldByName: {
        $trim: {
          input: {
            $concat: [
              { $ifNull: ['$soldByInfo.firstName', ''] },
              ' ',
              { $ifNull: ['$soldByInfo.lastName', ''] },
            ],
          },
        },
      },
      lastDemandLetterAt: {
        $cond: [
          { $eq: ['$lastDemandLetterAt', null] },
          null,
          {
            $dateToString: {
              format: '%Y-%m-%dT%H:%M:%S.%LZ',
              date: '$lastDemandLetterAt',
            },
          },
        ],
      },
      // Phase: GST-aware milestones. Project stage.kind and the
      // breakdown so the /payments Receivables table can render a
      // "Base ₹X + GST ₹Y" subtitle under each row. Optional on legacy
      // stages — the frontend skips rendering when missing.
      kind: { $ifNull: ['$timeline.kind', null] },
      breakdown: {
        baseAmount: { $ifNull: ['$timeline.breakdown.baseAmount', 0] },
        gstAmount: { $ifNull: ['$timeline.breakdown.gstAmount', 0] },
        gstRatePct: { $ifNull: ['$timeline.breakdown.gstRatePct', 0] },
      },
    },
  },
];

/** Status-chip counts: `{ all, overdue, partial, pending }`. */
export const buildReceivablesStatusCountsPipeline = (
  base: PipelineStage[],
): PipelineStage[] => [
  ...base,
  {
    $group: {
      _id: null,
      all: { $sum: 1 },
      overdue: {
        $sum: { $cond: [{ $eq: ['$timeline.status', 'overdue'] }, 1, 0] },
      },
      partial: {
        $sum: { $cond: [{ $eq: ['$timeline.status', 'partial'] }, 1, 0] },
      },
      pending: {
        $sum: { $cond: [{ $eq: ['$timeline.status', 'pending'] }, 1, 0] },
      },
    },
  },
  { $project: { _id: 0, all: 1, overdue: 1, partial: 1, pending: 1 } },
];
