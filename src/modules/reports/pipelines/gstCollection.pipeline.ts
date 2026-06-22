/**
 * GST Collection Report — drives /reports/gst-collection-report.
 *
 * Source: `customerpayments` → $unwind timeline → $unwind timeline.payments
 * → $match payments.receivedAt within [start, end].
 *
 * For each payment entry we compute the GST portion using Option A
 * (proportional split):
 *
 *     gstReceived = (entry.amount / stageTotal) × stage.breakdown.gstAmount
 *
 *     where stageTotal = stage.dueAmount + stage.paid
 *
 * Legacy stages with no breakdown stamped (pre-feature customers that
 * the migration couldn't reconstruct) fall back to a best-effort
 * back-derivation from the project's CURRENT default GST charge
 * (operator decision Q3b):
 *
 *     gstReceived = entry.amount × gstRate / (100 + gstRate)
 *
 * This assumes the legacy stage's dueAmount was GST-inclusive at the
 * project's current rate — the closest accountants can get without
 * re-running the full migration on those rows. For projects with no
 * default GST charge or rate = 0, gstReceived = 0.
 *
 * Bulk records (one Record-Payment that distributed across multiple
 * milestones — every split entry shares a `reference`) are grouped
 * back into ONE row, with `gstCollected` = sum of per-split shares
 * across that reference.
 *
 * Status filter: 'active' (default) / 'cancelled' / 'all' — maps to
 * customerInfo.bookingStatus per operator decision Q2b.
 */

import { PipelineStage, Types } from 'mongoose';

import { getObjectId } from '@/shared/utils/commonHelper';

type BuildBaseParams = {
  companyId: string | Types.ObjectId;
  visibleProjectIds: Types.ObjectId[] | null;
  startDate?: string;
  endDate?: string;
  selectedProjectIds: Types.ObjectId[];
  customerSearch?: string;
  bookingStatus?: 'active' | 'cancelled' | 'all';
};

export const buildGstCollectionBasePipeline = ({
  companyId,
  visibleProjectIds,
  startDate,
  endDate,
  selectedProjectIds,
  customerSearch,
  bookingStatus,
}: BuildBaseParams): PipelineStage[] => {
  const startBoundary = startDate ? new Date(startDate) : null;
  const endBoundary = endDate ? new Date(endDate) : null;

  const stages: PipelineStage[] = [
    { $match: { company: getObjectId(companyId) } },
    { $unwind: { path: '$timeline', preserveNullAndEmptyArrays: false } },
    { $unwind: { path: '$timeline.payments', preserveNullAndEmptyArrays: false } },
  ];

  // Receipt date window — push BEFORE joins so the working set is
  // trimmed early. Without a window the report could span years.
  if (startBoundary || endBoundary) {
    const cond: Record<string, Date> = {};
    if (startBoundary) cond.$gte = startBoundary;
    if (endBoundary) cond.$lte = endBoundary;
    stages.push({ $match: { 'timeline.payments.receivedAt': cond } });
  }

  // Same join chain as paymentReceived — keeps the projection
  // consistent (customer name + project + unit + bank).
  stages.push(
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
        from: 'bankaccounts',
        localField: 'timeline.payments.bankAccountId',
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
    // Project's current default GST charge — used by the legacy
    // fallback to back-derive the GST share when the stage has no
    // breakdown.gstAmount stamped.
    {
      $lookup: {
        from: 'projectcharges',
        let: { pid: '$bookingInfo.project' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$project', '$$pid'] },
                  { $eq: ['$isDefault', true] },
                ],
              },
            },
          },
          { $limit: 1 },
          { $project: { amount: 1, chargeType: 1 } },
        ],
        as: 'projectGstCharge',
      },
    },
    {
      $unwind: { path: '$projectGstCharge', preserveNullAndEmptyArrays: true },
    },
  );

  // Project-visibility scoping (Phase 5). Non-admins only see receipts
  // on projects they're allowed to view. `null` (sentinel) means
  // admin — skip the filter.
  if (visibleProjectIds) {
    stages.push({
      $match: { 'bookingInfo.project': { $in: visibleProjectIds } },
    });
  }

  // Booking status — Q2b. Active by default, cancelled or all on demand.
  if (bookingStatus === 'active' || bookingStatus === 'cancelled') {
    stages.push({
      $match: { 'customerInfo.bookingStatus': bookingStatus },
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

  // Per-entry GST share — computed inline so both the detail and
  // analytics pipelines can use it. We $addFields once here.
  //
  // stageTotal = stage.dueAmount + stage.paid (gross size of the stage)
  // entryShare = entry.amount / stageTotal (clamped to [0,1])
  //
  // gstCollected:
  //   - If stage.breakdown.gstAmount > 0 → proportional split
  //   - Else if project default GST rate > 0 → back-derive from rate
  //   - Else → 0
  stages.push({
    $addFields: {
      __stageTotal: {
        $add: [
          { $ifNull: ['$timeline.dueAmount', 0] },
          { $ifNull: ['$timeline.paid', 0] },
        ],
      },
      __entryAmount: { $ifNull: ['$timeline.payments.amount', 0] },
      __breakdownGst: { $ifNull: ['$timeline.breakdown.gstAmount', 0] },
      __projectGstRate: {
        $cond: [
          { $eq: ['$projectGstCharge.chargeType', 'percentage'] },
          { $ifNull: ['$projectGstCharge.amount', 0] },
          0,
        ],
      },
    },
  });

  stages.push({
    $addFields: {
      gstCollectedForEntry: {
        $cond: [
          // Option A — proportional, when stage has breakdown
          { $gt: ['$__breakdownGst', 0] },
          {
            $cond: [
              { $gt: ['$__stageTotal', 0] },
              {
                $multiply: [
                  { $divide: ['$__entryAmount', '$__stageTotal'] },
                  '$__breakdownGst',
                ],
              },
              0,
            ],
          },
          // Q3b — back-derive from project's current GST rate
          {
            $cond: [
              { $gt: ['$__projectGstRate', 0] },
              {
                $divide: [
                  { $multiply: ['$__entryAmount', '$__projectGstRate'] },
                  { $add: [100, '$__projectGstRate'] },
                ],
              },
              0,
            ],
          },
        ],
      },
    },
  });

  return stages;
};

/** KPI block — total GST, total amount received, customers, top project. */
export const buildGstCollectionAnalyticsPipeline = (
  base: PipelineStage[],
): PipelineStage[] => [
  ...base,
  // Group per receipt (bulk records → one row; singletons → one row).
  // Sum GST shares across splits of the same receipt.
  {
    $group: {
      _id: {
        customerPaymentId: '$_id',
        receiptKey: {
          $cond: [
            {
              $and: [
                { $ne: [{ $ifNull: ['$timeline.payments.reference', ''] }, ''] },
              ],
            },
            { $concat: ['ref:', '$timeline.payments.reference'] },
            { $concat: ['entry:', { $toString: '$timeline.payments._id' }] },
          ],
        },
      },
      amount: { $sum: { $ifNull: ['$timeline.payments.amount', 0] } },
      gstCollected: { $sum: '$gstCollectedForEntry' },
      customerId: { $first: '$customerId' },
      projectId: { $first: '$bookingInfo.project' },
      projectName: { $first: '$projectInfo.projectName' },
    },
  },
  {
    $group: {
      _id: null,
      totalGstCollected: { $sum: '$gstCollected' },
      totalAmountReceived: { $sum: '$amount' },
      receiptCount: { $sum: 1 },
      _customerIds: { $addToSet: '$customerId' },
      _byProject: {
        $push: {
          projectId: '$projectId',
          projectName: '$projectName',
          amount: '$gstCollected',
        },
      },
    },
  },
  {
    $project: {
      _id: 0,
      totalGstCollected: 1,
      totalAmountReceived: 1,
      receiptCount: 1,
      customerCount: { $size: '$_customerIds' },
      // Reduce by-project array to a per-project sum, then pick the
      // project with the highest GST collected.
      topProject: {
        $let: {
          vars: {
            grouped: {
              $reduce: {
                input: '$_byProject',
                initialValue: [],
                in: {
                  $let: {
                    vars: {
                      existingIdx: {
                        $indexOfArray: [
                          '$$value.projectId',
                          '$$this.projectId',
                        ],
                      },
                    },
                    in: {
                      $cond: [
                        { $eq: ['$$existingIdx', -1] },
                        { $concatArrays: ['$$value', ['$$this']] },
                        {
                          $map: {
                            input: '$$value',
                            as: 'p',
                            in: {
                              $cond: [
                                {
                                  $eq: [
                                    '$$p.projectId',
                                    '$$this.projectId',
                                  ],
                                },
                                {
                                  projectId: '$$p.projectId',
                                  projectName: '$$p.projectName',
                                  amount: {
                                    $add: ['$$p.amount', '$$this.amount'],
                                  },
                                },
                                '$$p',
                              ],
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
          in: {
            $reduce: {
              input: '$$grouped',
              initialValue: { name: '', amount: 0 },
              in: {
                $cond: [
                  { $gt: ['$$this.amount', '$$value.amount'] },
                  {
                    name: { $ifNull: ['$$this.projectName', 'Unknown'] },
                    amount: '$$this.amount',
                  },
                  '$$value',
                ],
              },
            },
          },
        },
      },
    },
  },
];

/** Detail rows — one per receipt (bulk records collapsed). */
export const buildGstCollectionDetailPipeline = (
  base: PipelineStage[],
): PipelineStage[] => [
  ...base,
  {
    $group: {
      _id: {
        customerPaymentId: '$_id',
        receiptKey: {
          $cond: [
            {
              $and: [
                { $ne: [{ $ifNull: ['$timeline.payments.reference', ''] }, ''] },
              ],
            },
            { $concat: ['ref:', '$timeline.payments.reference'] },
            { $concat: ['entry:', { $toString: '$timeline.payments._id' }] },
          ],
        },
      },
      amount: { $sum: { $ifNull: ['$timeline.payments.amount', 0] } },
      gstCollected: { $sum: '$gstCollectedForEntry' },
      receivedAt: { $first: '$timeline.payments.receivedAt' },
      reference: { $first: { $ifNull: ['$timeline.payments.reference', ''] } },
      method: { $first: { $ifNull: ['$timeline.payments.method', ''] } },
      bankAccountId: { $first: '$timeline.payments.bankAccountId' },
      bankName: { $first: '$bankInfo.bankName' },
      bankAccountNumber: { $first: '$bankInfo.accountNumber' },
      customerId: { $first: '$customerId' },
      customerName: {
        $first: {
          $ifNull: ['$leadInfo.contactDetails.name', '$customerInfo.name'],
        },
      },
      customerPhone: {
        $first: { $ifNull: ['$leadInfo.contactDetails.phone', ''] },
      },
      bookingStatus: {
        $first: { $ifNull: ['$customerInfo.bookingStatus', 'active'] },
      },
      projectId: { $first: '$bookingInfo.project' },
      projectName: { $first: { $ifNull: ['$projectInfo.projectName', '-'] } },
      unitNumber: { $first: { $ifNull: ['$unitInfo.unitNumber', '-'] } },
      unitBlock: { $first: { $ifNull: ['$unitInfo.block', ''] } },
      unitFloor: { $first: { $ifNull: ['$unitInfo.floor', null] } },
    },
  },
  // Most recent first.
  { $sort: { receivedAt: -1 } },
  {
    $project: {
      _id: 0,
      id: '$_id.receiptKey',
      customerPaymentId: '$_id.customerPaymentId',
      reference: 1,
      receivedAt: {
        $dateToString: {
          format: '%Y-%m-%dT%H:%M:%S.%LZ',
          date: '$receivedAt',
        },
      },
      amount: 1,
      gstCollected: 1,
      method: 1,
      bankAccountId: 1,
      bankName: 1,
      bankAccountNumber: 1,
      customerId: 1,
      customerName: 1,
      customerPhone: 1,
      bookingStatus: 1,
      projectId: 1,
      projectName: 1,
      unitNumber: 1,
      unitBlock: 1,
      unitFloor: 1,
    },
  },
];
