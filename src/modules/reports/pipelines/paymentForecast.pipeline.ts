/**
 * Payment Forecast Report — Mongo aggregation pipelines.
 *
 * Source of truth: `customerpayments` collection. Each booking creates one
 * CustomerPayment doc with a `timeline[]` array of milestones (Booking
 * Amount, Installment 1, etc.) — each carries dueDate, dueAmount, paid,
 * status, bankAccountId. We $unwind the timeline so every milestone becomes
 * an independent row to forecast against.
 *
 * "Pending" for forecasting = stages where status is 'pending' or 'partial'
 * (NOT 'paid'). We deliberately INCLUDE overdue stages in the forecast view
 * — managers want to see them in the receivables pipeline even though they
 * are past due. A separate Collections Aging report (next sprint) will
 * focus on aging buckets.
 */
import { PipelineStage, Types } from 'mongoose';

import { getObjectId } from '@/shared/utils/commonHelper';

export type PaymentForecastView = 'overview' | 'detail' | 'all';

export const getPaymentForecastView = (
  view?: string,
): PaymentForecastView => {
  if (view === 'overview' || view === 'detail' || view === 'all') return view;
  return 'all';
};

type BuildBaseParams = {
  companyId: string | Types.ObjectId;
  visibleUserIds: Types.ObjectId[] | null;
  startDate?: string;
  endDate?: string;
  selectedProjectIds: Types.ObjectId[];
  selectedSoldByIds: Types.ObjectId[];
  customerSearch?: string;
};

/**
 * Builds the shared base pipeline that every forecast aggregation reuses.
 * After running it, each document represents ONE pending milestone with all
 * the joined context (customer, booking, unit, project, soldBy, bank).
 */
export const buildPaymentForecastBasePipeline = ({
  companyId,
  visibleUserIds,
  startDate,
  endDate,
  selectedProjectIds,
  selectedSoldByIds,
  customerSearch,
}: BuildBaseParams): PipelineStage[] => {
  const stages: PipelineStage[] = [
    {
      $match: {
        company: getObjectId(companyId),
        overallStatus: { $ne: 'paid' },
      },
    },
    { $unwind: { path: '$timeline', preserveNullAndEmptyArrays: false } },
    // Only pending / partial milestones — i.e. money still expected.
    {
      $match: {
        'timeline.status': { $in: ['pending', 'partial', 'overdue'] },
      },
    },
    // Join the customer → booking → unit → project chain so we have the
    // attribution data we need (project, tower/unit, soldBy, etc).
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

  // Visibility (organogram-aware): admins null → no filter; others restricted
  // to bookings sold by visible users.
  if (visibleUserIds) {
    stages.push({
      $match: {
        'bookingInfo.soldBy': { $in: visibleUserIds },
      },
    });
  }

  // Project filter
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

  // Sales-agent (soldBy) filter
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

  // Date-range filter applies to the milestone's dueDate (not the booking
  // date). For the forecast we want milestones falling DUE in the window.
  if (startDate || endDate) {
    const cond: Record<string, Date> = {};
    if (startDate) cond.$gte = new Date(startDate);
    if (endDate) cond.$lte = new Date(endDate);
    stages.push({ $match: { 'timeline.dueDate': cond } });
  }

  // Customer search by name or phone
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

  // Compute the pending balance per milestone (dueAmount − paid).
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
    },
  });

  return stages;
};

// ─────────────────────────────────────────────────────────────────────────
// Aggregations on top of the base pipeline
// ─────────────────────────────────────────────────────────────────────────

/** Single-row analytics: 30-day / 90-day / FY / total expected. */
export const buildPaymentForecastAnalyticsPipeline = (
  base: PipelineStage[],
  today: Date,
  fyStart: Date,
  fyEnd: Date,
): PipelineStage[] => {
  const in30 = new Date(today);
  in30.setDate(in30.getDate() + 30);
  const in90 = new Date(today);
  in90.setDate(in90.getDate() + 90);

  return [
    ...base,
    {
      $group: {
        _id: null,
        totalPending: { $sum: '$pendingAmount' },
        next30: {
          $sum: {
            $cond: [
              { $lte: ['$timeline.dueDate', in30] },
              '$pendingAmount',
              0,
            ],
          },
        },
        next90: {
          $sum: {
            $cond: [
              { $lte: ['$timeline.dueDate', in90] },
              '$pendingAmount',
              0,
            ],
          },
        },
        currentFY: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $gte: ['$timeline.dueDate', fyStart] },
                  { $lte: ['$timeline.dueDate', fyEnd] },
                ],
              },
              '$pendingAmount',
              0,
            ],
          },
        },
        milestoneCount: { $sum: 1 },
        customerCount: { $addToSet: '$customerId' },
      },
    },
    {
      $project: {
        _id: 0,
        totalPending: 1,
        next30: 1,
        next90: 1,
        currentFY: 1,
        milestoneCount: 1,
        customerCount: { $size: '$customerCount' },
      },
    },
  ];
};

/** Monthly cashflow projection — ₹ pending grouped by dueDate's YYYY-MM. */
export const buildMonthlyCashflowPipeline = (
  base: PipelineStage[],
): PipelineStage[] => [
  ...base,
  {
    $group: {
      _id: {
        year: { $year: '$timeline.dueDate' },
        month: { $month: '$timeline.dueDate' },
      },
      amount: { $sum: '$pendingAmount' },
      count: { $sum: 1 },
    },
  },
  { $sort: { '_id.year': 1, '_id.month': 1 } },
  {
    $project: {
      _id: 0,
      year: '$_id.year',
      month: '$_id.month',
      label: {
        $concat: [
          {
            $switch: {
              branches: [
                { case: { $eq: ['$_id.month', 1] }, then: 'Jan' },
                { case: { $eq: ['$_id.month', 2] }, then: 'Feb' },
                { case: { $eq: ['$_id.month', 3] }, then: 'Mar' },
                { case: { $eq: ['$_id.month', 4] }, then: 'Apr' },
                { case: { $eq: ['$_id.month', 5] }, then: 'May' },
                { case: { $eq: ['$_id.month', 6] }, then: 'Jun' },
                { case: { $eq: ['$_id.month', 7] }, then: 'Jul' },
                { case: { $eq: ['$_id.month', 8] }, then: 'Aug' },
                { case: { $eq: ['$_id.month', 9] }, then: 'Sep' },
                { case: { $eq: ['$_id.month', 10] }, then: 'Oct' },
                { case: { $eq: ['$_id.month', 11] }, then: 'Nov' },
                { case: { $eq: ['$_id.month', 12] }, then: 'Dec' },
              ],
              default: '',
            },
          },
          ' ',
          { $toString: '$_id.year' },
        ],
      },
      amount: 1,
      count: 1,
    },
  },
];

/** Receipts by Project — for the stacked-bar / pie chart. */
export const buildReceiptsByProjectPipeline = (
  base: PipelineStage[],
): PipelineStage[] => [
  ...base,
  {
    $group: {
      _id: '$bookingInfo.project',
      name: { $first: { $ifNull: ['$projectInfo.projectName', 'Unknown'] } },
      amount: { $sum: '$pendingAmount' },
      milestones: { $sum: 1 },
    },
  },
  { $sort: { amount: -1 } },
  {
    $project: { _id: 0, id: '$_id', name: 1, amount: 1, milestones: 1 },
  },
];

/** Receipts by Bank Account — pie chart. */
export const buildReceiptsByBankPipeline = (
  base: PipelineStage[],
): PipelineStage[] => [
  ...base,
  {
    $group: {
      _id: '$timeline.bankAccountId',
      bankName: {
        $first: {
          $ifNull: [
            '$bankInfo.bankName',
            { $ifNull: ['$bankInfo.accountName', 'Not Assigned'] },
          ],
        },
      },
      accountNumber: {
        $first: { $ifNull: ['$bankInfo.accountNumber', null] },
      },
      amount: { $sum: '$pendingAmount' },
    },
  },
  { $sort: { amount: -1 } },
  {
    $project: {
      _id: 0,
      id: '$_id',
      bankName: 1,
      accountNumber: 1,
      amount: 1,
    },
  },
];

/** Detailed list — one row per pending milestone. */
export const buildPaymentForecastDetailPipeline = (
  base: PipelineStage[],
): PipelineStage[] => [
  ...base,
  { $sort: { 'timeline.dueDate': 1 } },
  {
    $project: {
      _id: 0,
      id: '$timeline._id',
      customerPaymentId: '$_id',
      customerId: '$customerId',
      customerName: {
        $ifNull: ['$leadInfo.contactDetails.name', '$customerInfo.name'],
      },
      customerPhone: { $ifNull: ['$leadInfo.contactDetails.phone', ''] },
      projectId: '$bookingInfo.project',
      projectName: { $ifNull: ['$projectInfo.projectName', '-'] },
      towerUnitLabel: {
        $cond: [
          { $and: ['$unitInfo.block', '$unitInfo.unitNumber'] },
          { $concat: ['$unitInfo.block', '-', '$unitInfo.unitNumber'] },
          { $ifNull: ['$unitInfo.unitNumber', '-'] },
        ],
      },
      milestoneLabel: '$timeline.label',
      dueDate: {
        $dateToString: { format: '%Y-%m-%d', date: '$timeline.dueDate' },
      },
      dueAmount: { $ifNull: ['$timeline.dueAmount', 0] },
      paid: { $ifNull: ['$timeline.paid', 0] },
      pendingAmount: '$pendingAmount',
      status: '$timeline.status',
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
    },
  },
];
