/**
 * Single source of truth for "what is the ₹ value of a deal".
 *
 * Why this exists: today (Apr 2026) the Sales-by-Agent, Sales-by-Property-
 * Type, and Sales-by-Lead-Source reports each compute deal value with a
 * slightly different switch on `interestType`. That produces the
 * "conversion rate showing 4% / 10.1% / 10.7% for the same data" bug the
 * product team flagged in the Knowledge Documents.
 *
 * From here on, every sales report computes value through one of two
 * helpers below.
 */
import { PipelineStage } from 'mongoose';

/**
 * For an OPEN LEAD (no booking yet) — what is its expected ₹ value?
 *
 *   • Buy   → buyer's budget
 *   • Sell  → seller's askingPrice
 *   • Rent  → monthly rentAmount (× 12 to get an annualised value)
 *   • Lease → leaseAmount (typically already a total, not monthly)
 *
 * Used in pipeline / forecast reports.
 */
export const leadDealValueExpression: Record<string, unknown> = {
  $switch: {
    branches: [
      {
        case: { $eq: ['$interestType', 'buy'] },
        then: { $ifNull: ['$budget', 0] },
      },
      {
        case: { $eq: ['$interestType', 'sell'] },
        then: { $ifNull: ['$askingPrice', 0] },
      },
      {
        case: { $eq: ['$interestType', 'rent'] },
        then: {
          $multiply: [{ $ifNull: ['$rentAmount', 0] }, 12],
        },
      },
      {
        case: { $eq: ['$interestType', 'lease'] },
        then: { $ifNull: ['$leaseAmount', 0] },
      },
    ],
    default: { $ifNull: ['$budget', 0] },
  },
};

/**
 * For a CLOSED BOOKING — what is the actual ₹ value?
 *
 * The Sales Summary base pipeline already computes this as `totalUnitPrice`
 * with the right fallback chain (unit price → property dealValue →
 * bookingAmount). Reports that already run through the Sales Summary base
 * pipeline should keep using `$totalUnitPrice`. This expression is the
 * same logic for reports that build their own pipelines.
 */
export const bookingDealValueExpression: Record<string, unknown> = {
  $ifNull: [
    '$unitInfo.price',
    {
      $ifNull: [
        '$propertyInfo.totalPrice',
        {
          $ifNull: [
            '$propertyInfo.price',
            {
              $ifNull: [
                '$propertyInfo.monthlyRent',
                { $ifNull: ['$bookingAmount', 0] },
              ],
            },
          ],
        },
      ],
    },
  ],
};

/**
 * Shorthand to add a `dealValue` field to a pipeline that has joined
 * unitInfo / propertyInfo.
 */
export const addBookingDealValueStage = (): PipelineStage => ({
  $addFields: { dealValue: bookingDealValueExpression },
});

/**
 * Shorthand to add a `dealValue` field to a leads-only pipeline.
 */
export const addLeadDealValueStage = (): PipelineStage => ({
  $addFields: { dealValue: leadDealValueExpression },
});
