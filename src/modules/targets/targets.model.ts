import { Schema, model } from 'mongoose';
import { ITargetsDoc, ITargetsModel } from '@/modules/targets/targets.interface.js';
import { paginate, toJSON } from '@/shared/utils/plugins/index.js';
import { TargetType } from '@/shared/constants/enum.constant.js';

const metricSchema = new Schema(
  {
    target: { type: Number, required: true, min: 0, default: 0 },
    achieved: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const revisionEntrySchema = new Schema(
  {
    changedAt: { type: Date, required: true },
    changedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    reason: { type: String, default: '' },
    before: {
      salesAmount: { type: Number },
      unitsSold: { type: Number },
      meetings: { type: Number },
      siteVisits: { type: Number },
      calls: { type: Number },
    },
    after: {
      salesAmount: { type: Number },
      unitsSold: { type: Number },
      meetings: { type: Number },
      siteVisits: { type: Number },
      calls: { type: Number },
    },
  },
  { _id: false },
);

const targetsSchema = new Schema<ITargetsDoc>(
  {
    companyId: {
      type: Schema.Types.ObjectId,
      ref: 'Company',
    },

    period: {
      type: {
        type: String,
        enum: ['monthly', 'quarterly', 'yearly'],
        required: true,
        default: 'monthly',
      },
      month: { type: Number, min: 1, max: 12 },
      quarter: { type: Number, min: 1, max: 4 },
      year: { type: Number, required: true },
      startDate: { type: Date, required: true, index: true },
      endDate: { type: Date, required: true, index: true },
    },

    targetType: {
      type: String,
      required: true,
      enum: Object.values(TargetType),
    },

    team: {
      type: Schema.Types.ObjectId,
      ref: 'Team',
      required: true,
    },

    member: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },

    salesAmount: metricSchema,
    unitsSold: metricSchema,
    meetings: metricSchema,
    siteVisits: metricSchema,
    calls: metricSchema,

    revisions: { type: [revisionEntrySchema], default: [] },

    deletedAt: { type: Date, default: null },
    deletedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  {
    timestamps: true,
  },
);

// One target row per (company, period range, scope, member?). Soft-deleted
// rows are excluded so a recreated target after deletion is allowed.
targetsSchema.index(
  {
    companyId: 1,
    'period.startDate': 1,
    'period.endDate': 1,
    targetType: 1,
    team: 1,
    member: 1,
  },
  {
    unique: true,
    partialFilterExpression: {
      member: { $exists: true },
      deletedAt: null,
    },
  },
);

targetsSchema.index(
  {
    companyId: 1,
    'period.startDate': 1,
    'period.endDate': 1,
    targetType: 1,
    team: 1,
  },
  {
    unique: true,
    partialFilterExpression: {
      member: { $exists: false },
      deletedAt: null,
    },
  },
);

targetsSchema.plugin(toJSON);
targetsSchema.plugin(paginate);

export const Targets = model<ITargetsDoc, ITargetsModel>('Targets', targetsSchema);
