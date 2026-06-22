import type { Types } from 'mongoose';
import { Customer } from '@/modules/customer/customer.model';
import { UnitBookingOrHold } from '@/modules/activity/unitBookingOrHold/unitBookingOrHold.model';
import { getUtcMonthRange } from '@/modules/targets/targetActivityAchievements';

export { getUtcMonthRange };

export type MemberSalesAchievements = {
  unitsSold: number;
  salesAmount: number;
};

export type BrokerageBreakdown = {
  sell: { amount: number; deals: number };
  rent: { amount: number; deals: number };
  lease: { amount: number; deals: number };
  preLeased: { amount: number; deals: number };
};

const emptySales = (): MemberSalesAchievements => ({
  unitsSold: 0,
  salesAmount: 0,
});

const emptyBreakdown = (): BrokerageBreakdown => ({
  sell: { amount: 0, deals: 0 },
  rent: { amount: 0, deals: 0 },
  lease: { amount: 0, deals: 0 },
  preLeased: { amount: 0, deals: 0 },
});

function addToMap(
  map: Map<string, MemberSalesAchievements>,
  key: string,
  units: number,
  amount: number,
) {
  const cur = map.get(key) ?? emptySales();
  map.set(key, {
    unitsSold: cur.unitsSold + units,
    salesAmount: cur.salesAmount + amount,
  });
}

type SalesArgs = {
  companyId: Types.ObjectId;
  memberIds: Types.ObjectId[];
  start: Date;
  end: Date;
  /**
   * Builder: count `salesAmount` from sale price.
   * Broker:  count `salesAmount` from `property.brokerageAmount`.
   */
  revenueBasis: 'salePrice' | 'brokerage';
};

/**
 * Per soldBy: closed deals in [start, end] and sum of revenue
 * (sale price for builders, brokerage for brokers).
 */
export async function getSalesAchievementsForMembersInRange({
  companyId,
  memberIds,
  start,
  end,
  revenueBasis,
}: SalesArgs): Promise<{
  byMember: Map<string, MemberSalesAchievements>;
  totals: MemberSalesAchievements;
  brokerageBreakdownByMember: Map<string, BrokerageBreakdown>;
  totalsBreakdown: BrokerageBreakdown;
  missingBrokerageByMember: Map<string, number>;
  missingBrokerageTotal: number;
}> {
  const uniqueIds = [
    ...new Map(memberIds.map((id) => [id.toString(), id])).values(),
  ];

  const byMember = new Map<string, MemberSalesAchievements>();
  const breakdownByMember = new Map<string, BrokerageBreakdown>();
  const missingBrokerageByMember = new Map<string, number>();
  for (const id of uniqueIds) {
    byMember.set(id.toString(), emptySales());
    breakdownByMember.set(id.toString(), emptyBreakdown());
    missingBrokerageByMember.set(id.toString(), 0);
  }

  const empty = {
    byMember,
    totals: emptySales(),
    brokerageBreakdownByMember: breakdownByMember,
    totalsBreakdown: emptyBreakdown(),
    missingBrokerageByMember,
    missingBrokerageTotal: 0,
  };

  if (uniqueIds.length === 0) {
    return empty;
  }

  // Booking-driven sales (preferred path: all customers added through the
  // book/hold flow have a UnitBookingOrHold record).
  const bookingPipeline: Record<string, unknown>[] = [
    {
      $match: {
        action: 'book',
        soldBy: { $in: uniqueIds },
        createdAt: { $gte: start, $lte: end },
      },
    },
    {
      $lookup: {
        from: 'leads',
        localField: 'lead',
        foreignField: '_id',
        as: 'leadDoc',
      },
    },
    { $unwind: { path: '$leadDoc', preserveNullAndEmptyArrays: true } },
    { $match: { 'leadDoc.company': companyId } },
    {
      $lookup: {
        from: 'units',
        localField: 'unit',
        foreignField: '_id',
        as: 'unitDoc',
      },
    },
    {
      $lookup: {
        from: 'individualproperties',
        localField: 'property',
        foreignField: '_id',
        as: 'propertyDoc',
      },
    },
    {
      $addFields: {
        unitPrice: { $arrayElemAt: ['$unitDoc.price', 0] },
        propertyPrice: {
          $ifNull: [
            { $arrayElemAt: ['$propertyDoc.totalPrice', 0] },
            { $arrayElemAt: ['$propertyDoc.price', 0] },
          ],
        },
        propertyBrokerage: {
          $arrayElemAt: ['$propertyDoc.brokerageAmount', 0],
        },
        propertyListingType: {
          $arrayElemAt: ['$propertyDoc.listingType', 0],
        },
        bookingKind: '$kind',
      },
    },
    {
      $addFields: {
        salePrice: { $ifNull: ['$unitPrice', '$propertyPrice'] },
      },
    },
  ];

  if (revenueBasis === 'brokerage') {
    bookingPipeline.push({
      $group: {
        _id: {
          soldBy: '$soldBy',
          listingType: '$propertyListingType',
        },
        deals: { $sum: 1 },
        brokerage: {
          $sum: { $ifNull: ['$propertyBrokerage', 0] },
        },
        missingBrokerage: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ['$bookingKind', 'Property'] },
                  {
                    $or: [
                      { $eq: ['$propertyBrokerage', null] },
                      { $eq: [{ $ifNull: ['$propertyBrokerage', 0] }, 0] },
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
    });
  } else {
    bookingPipeline.push({
      $group: {
        _id: { soldBy: '$soldBy' },
        deals: { $sum: 1 },
        revenue: { $sum: { $ifNull: ['$salePrice', 0] } },
      },
    });
  }

  const bookingRows = await UnitBookingOrHold.aggregate<Record<string, any>>(
    bookingPipeline,
  );

  // Customer-driven sales (legacy path, no booking record yet exists).
  const customerPipeline: Record<string, unknown>[] = [
    {
      $match: {
        $and: [
          { company: companyId },
          {
            $or: [
              { bookingStatus: { $exists: false } },
              { bookingStatus: { $ne: 'cancelled' } },
            ],
          },
          {
            $or: [
              { unitBookingOrHold: { $exists: false } },
              { unitBookingOrHold: null },
            ],
          },
        ],
      },
    },
    { $unwind: '$sales' },
    { $match: { 'sales.soldBy': { $in: uniqueIds } } },
    {
      $addFields: {
        _saleAt: { $ifNull: ['$sales.salesAt', '$createdAt'] },
      },
    },
    { $match: { _saleAt: { $gte: start, $lte: end } } },
    {
      $lookup: {
        from: 'units',
        localField: 'sales.unit',
        foreignField: '_id',
        as: 'unitDoc',
      },
    },
    {
      $lookup: {
        from: 'individualproperties',
        localField: 'sales.property',
        foreignField: '_id',
        as: 'propertyDoc',
      },
    },
    {
      $addFields: {
        unitPrice: { $arrayElemAt: ['$unitDoc.price', 0] },
        propertyPrice: {
          $ifNull: [
            { $arrayElemAt: ['$propertyDoc.totalPrice', 0] },
            { $arrayElemAt: ['$propertyDoc.price', 0] },
          ],
        },
        propertyBrokerage: {
          $arrayElemAt: ['$propertyDoc.brokerageAmount', 0],
        },
        propertyListingType: {
          $arrayElemAt: ['$propertyDoc.listingType', 0],
        },
        salesKind: '$sales.kind',
      },
    },
    {
      $addFields: {
        salePrice: { $ifNull: ['$unitPrice', '$propertyPrice'] },
      },
    },
  ];

  if (revenueBasis === 'brokerage') {
    customerPipeline.push({
      $group: {
        _id: {
          soldBy: '$sales.soldBy',
          listingType: '$propertyListingType',
        },
        deals: { $sum: 1 },
        brokerage: {
          $sum: { $ifNull: ['$propertyBrokerage', 0] },
        },
        missingBrokerage: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ['$salesKind', 'Property'] },
                  {
                    $or: [
                      { $eq: ['$propertyBrokerage', null] },
                      { $eq: [{ $ifNull: ['$propertyBrokerage', 0] }, 0] },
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
    });
  } else {
    customerPipeline.push({
      $group: {
        _id: { soldBy: '$sales.soldBy' },
        deals: { $sum: 1 },
        revenue: { $sum: { $ifNull: ['$salePrice', 0] } },
      },
    });
  }

  const customerRows = await Customer.aggregate<Record<string, any>>(
    customerPipeline,
  );

  const allRows = [...bookingRows, ...customerRows];

  for (const row of allRows) {
    const soldBy = row._id?.soldBy?.toString?.();
    if (!soldBy) continue;
    if (revenueBasis === 'brokerage') {
      const listing = row._id?.listingType as
        | 'sell'
        | 'rent'
        | 'lease'
        | 'preLeased'
        | undefined;
      addToMap(byMember, soldBy, row.deals || 0, row.brokerage || 0);
      if (listing && listing in emptyBreakdown()) {
        const cur = breakdownByMember.get(soldBy) ?? emptyBreakdown();
        cur[listing] = {
          amount: cur[listing].amount + (row.brokerage || 0),
          deals: cur[listing].deals + (row.deals || 0),
        };
        breakdownByMember.set(soldBy, cur);
      }
      const cur = missingBrokerageByMember.get(soldBy) ?? 0;
      missingBrokerageByMember.set(soldBy, cur + (row.missingBrokerage || 0));
    } else {
      addToMap(byMember, soldBy, row.deals || 0, row.revenue || 0);
    }
  }

  const totals = emptySales();
  const totalsBreakdown = emptyBreakdown();
  let missingBrokerageTotal = 0;
  for (const m of uniqueIds) {
    const key = m.toString();
    const s = byMember.get(key) ?? emptySales();
    totals.unitsSold += s.unitsSold;
    totals.salesAmount += s.salesAmount;
    if (revenueBasis === 'brokerage') {
      const b = breakdownByMember.get(key) ?? emptyBreakdown();
      (Object.keys(totalsBreakdown) as (keyof BrokerageBreakdown)[]).forEach(
        (k) => {
          totalsBreakdown[k] = {
            amount: totalsBreakdown[k].amount + b[k].amount,
            deals: totalsBreakdown[k].deals + b[k].deals,
          };
        },
      );
      missingBrokerageTotal += missingBrokerageByMember.get(key) ?? 0;
    }
  }

  return {
    byMember,
    totals,
    brokerageBreakdownByMember: breakdownByMember,
    totalsBreakdown,
    missingBrokerageByMember,
    missingBrokerageTotal,
  };
}

/**
 * Backwards-compatible monthly wrapper used by the dashboard widget.
 */
export async function getSalesAchievementsForMembers(
  companyId: Types.ObjectId,
  memberIds: Types.ObjectId[],
  month: number,
  year: number,
  revenueBasis: 'salePrice' | 'brokerage' = 'salePrice',
): Promise<{
  byMember: Map<string, MemberSalesAchievements>;
  totals: MemberSalesAchievements;
}> {
  const { start, end } = getUtcMonthRange(month, year);
  const result = await getSalesAchievementsForMembersInRange({
    companyId,
    memberIds,
    start,
    end,
    revenueBasis,
  });
  return { byMember: result.byMember, totals: result.totals };
}

const monthYearKey = (year: number, month: number) => `${year}-${month}`;

/**
 * Real booking/customer sales totals per calendar month (for target trend charts).
 */
export async function getSalesAchievementsByCalendarMonths(
  companyId: Types.ObjectId,
  memberIds: Types.ObjectId[],
  months: readonly { month: number; year: number }[],
  revenueBasis: 'salePrice' | 'brokerage' = 'salePrice',
): Promise<Map<string, MemberSalesAchievements>> {
  const map = new Map<string, MemberSalesAchievements>();
  if (months.length === 0) return map;

  const rows = await Promise.all(
    months.map(async (m) => {
      const { totals } = await getSalesAchievementsForMembers(
        companyId,
        memberIds,
        m.month,
        m.year,
        revenueBasis,
      );
      return { key: monthYearKey(m.year, m.month), totals };
    }),
  );

  for (const { key, totals } of rows) {
    map.set(key, totals);
  }
  return map;
}
