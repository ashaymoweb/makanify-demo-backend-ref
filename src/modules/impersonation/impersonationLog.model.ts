import mongoose, { Schema, Document, Types, Model } from 'mongoose';
import { paginate, toJSON } from '@/shared/utils/plugins';

/**
 * Audit entry for a superAdmin impersonating a company admin.
 * One row per impersonation session.
 */
export interface IImpersonationLog extends Document {
  superAdminId: Types.ObjectId;
  targetUserId: Types.ObjectId;
  targetCompanyId: Types.ObjectId;
  startedAt: Date;
  endedAt?: Date | null;
  expiresAt: Date;
  ip?: string;
  userAgent?: string;
  createdAt: Date;
  updatedAt: Date;
}

const impersonationLogSchema = new Schema<IImpersonationLog>(
  {
    superAdminId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    targetUserId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    targetCompanyId: {
      type: Schema.Types.ObjectId,
      ref: 'Company',
      required: true,
      index: true,
    },
    startedAt: { type: Date, default: Date.now, required: true },
    endedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
    ip: { type: String, default: null },
    userAgent: { type: String, default: null },
  },
  { timestamps: true },
);

impersonationLogSchema.plugin(toJSON);
impersonationLogSchema.plugin(paginate);

export const ImpersonationLog: Model<IImpersonationLog> =
  mongoose.model<IImpersonationLog>(
    'ImpersonationLog',
    impersonationLogSchema,
  );

export default ImpersonationLog;
