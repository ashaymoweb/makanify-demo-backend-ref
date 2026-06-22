/**
 * Payment Received — operational pipeline used by the /payments page
 * "Received" tab.
 *
 * Source: `customerpayments` → $unwind timeline → $unwind timeline.payments
 * → $match payments.receivedAt within [start, end].
 *
 * Bulk records (a single Record-Payment that distributed one amount across
 * multiple milestones — every split entry shares a `reference`) are grouped
 * back into ONE row. Singletons (no reference) become one row each. The
 * group's "Adjusted Against" column lists every milestone the transaction
 * touched, with the per-stage allocated amount.
 *
 * Caller must pass a date window — receipts without a window aren't useful
 * (would return the entire history). The frontend defaults the window to
 * the current month.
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
};

export const buildPaymentReceivedBasePipeline = ({
  companyId,
  visibleUserIds,
  startDate,
  endDate,
  selectedProjectIds,
  selectedSoldByIds,
  customerSearch,
}: BuildBaseParams): PipelineStage[] => {
  const startBoundary = startDate ? new Date(startDate) : null;
  const endBoundary = endDate ? new Date(endDate) : null;

  const stages: PipelineStage[] = [
    { $match: { company: getObjectId(companyId) } },
    { $unwind: { path: '$timeline', preserveNullAndEmptyArrays: false } },
    { $unwind: { path: '$timeline.payments', preserveNullAndEmptyArrays: false } },
  ];

  // Receipt date window — the operational filter. We push this BEFORE the
  // joins so we trim the working set as early as possible.
  if (startBoundary || endBoundary) {
    const cond: Record<string, Date> = {};
    if (startBoundary) cond.$gte = startBoundary;
    if (endBoundary) cond.$lte = endBoundary;
    stages.push({ $match: { 'timeline.payments.receivedAt': cond } });
  }

  // Joins — same chain as receivables.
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
    {
      $lookup: {
        from: 'users',
        localField: 'timeline.payments.createdBy',
        foreignField: '_id',
        as: 'recordedByInfo',
      },
    },
    { $unwind: { path: '$recordedByInfo', preserveNullAndEmptyArrays: true } },
  );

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

  return stages;
};

/** KPI block — total received, receipt count, top project, today's collections. */
export const buildPaymentReceivedAnalyticsPipeline = (
  base: PipelineStage[],
  todayStart: Date,
  todayEnd: Date,
): PipelineStage[] => [
  ...base,
  // Bucket per receipt: bulk records (same reference) collapse to one row;
  // singletons (no reference) stay independent via their entry _id.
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
      // The receipt's amount is the SUM of every split sharing the same
      // (customerPaymentId, reference). For singletons it's just the entry.
      amount: { $sum: { $ifNull: ['$timeline.payments.amount', 0] } },
      receivedAt: { $first: '$timeline.payments.receivedAt' },
      projectId: { $first: '$bookingInfo.project' },
      projectName: { $first: '$projectInfo.projectName' },
    },
  },
  {
    $group: {
      _id: null,
      totalReceived: { $sum: '$amount' },
      receiptCount: { $sum: 1 },
      todayReceived: {
        $sum: {
          $cond: [
            {
              $and: [
                { $gte: ['$receivedAt', todayStart] },
                { $lte: ['$receivedAt', todayEnd] },
              ],
            },
            '$amount',
            0,
          ],
        },
      },
      // For "Top Project" — collect tuples then pick max in projection.
      _byProject: { $push: { projectId: '$projectId', projectName: '$projectName', amount: '$amount' } },
    },
  },
  {
    $project: {
      _id: 0,
      totalReceived: 1,
      receiptCount: 1,
      todayReceived: 1,
      // Reduce _byProject to a per-project sum, then pick the max.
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
                        $indexOfArray: ['$$value.projectId', '$$this.projectId'],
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
                                { $eq: ['$$p.projectId', '$$this.projectId'] },
                                {
                                  projectId: '$$p.projectId',
                                  projectName: '$$p.projectName',
                                  amount: { $add: ['$$p.amount', '$$this.amount'] },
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
export const buildPaymentReceivedDetailPipeline = (
  base: PipelineStage[],
): PipelineStage[] => [
  ...base,
  // First group all splits sharing the same reference (or entry id for
  // singletons). Each group becomes one row with a `splits[]` array
  // describing which milestone got how much.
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
      // Stable, useful rollups for the row.
      amount: { $sum: { $ifNull: ['$timeline.payments.amount', 0] } },
      receivedAt: { $first: '$timeline.payments.receivedAt' },
      reference: { $first: { $ifNull: ['$timeline.payments.reference', ''] } },
      method: { $first: { $ifNull: ['$timeline.payments.method', ''] } },
      bankAccountId: { $first: '$timeline.payments.bankAccountId' },
      bankName: { $first: '$bankInfo.bankName' },
      bankAccountNumber: { $first: '$bankInfo.accountNumber' },
      customerId: { $first: '$customerId' },
      customerName: {
        $first: { $ifNull: ['$leadInfo.contactDetails.name', '$customerInfo.name'] },
      },
      customerPhone: { $first: { $ifNull: ['$leadInfo.contactDetails.phone', ''] } },
      projectId: { $first: '$bookingInfo.project' },
      projectName: { $first: { $ifNull: ['$projectInfo.projectName', '-'] } },
      unitNumber: { $first: { $ifNull: ['$unitInfo.unitNumber', '-'] } },
      unitBlock: { $first: { $ifNull: ['$unitInfo.block', ''] } },
      unitFloor: { $first: { $ifNull: ['$unitInfo.floor', null] } },
      recordedByName: {
        $first: {
          $trim: {
            input: {
              $concat: [
                { $ifNull: ['$recordedByInfo.firstName', ''] },
                ' ',
                { $ifNull: ['$recordedByInfo.lastName', ''] },
              ],
            },
          },
        },
      },
      // Splits payload — one entry per affected milestone, with that
      // milestone's allocated amount.
      splits: {
        $push: {
          stageId: '$timeline._id',
          stageLabel: '$timeline.label',
          amount: { $ifNull: ['$timeline.payments.amount', 0] },
          entryId: '$timeline.payments._id',
        },
      },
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
      method: 1,
      bankAccountId: 1,
      bankName: 1,
      bankAccountNumber: 1,
      customerId: 1,
      customerName: 1,
      customerPhone: 1,
      projectId: 1,
      projectName: 1,
      unitNumber: 1,
      unitBlock: 1,
      unitFloor: 1,
      recordedByName: 1,
      splits: 1,
      isGroup: { $gt: [{ $size: '$splits' }, 1] },
    },
  },
];
