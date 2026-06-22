// models/customerPayment.ts
import { Schema, model } from 'mongoose';
import { paginate, toJSON } from '@/shared/utils/plugins';
import { PaymentMethod, PaymentStatus } from './payment.helper';

const PaymentEntrySchema = new Schema(
  {
    amount: { type: Number, required: true, min: 0 },
    receivedAt: { type: Date, default: new Date() },
    bankAccountId: { type: Schema.Types.ObjectId, ref: 'BankAccount' },
    method: {
      type: String,
      enum: Object.values(PaymentMethod),
      default: PaymentMethod.CASH,
    },
    note: { type: String, trim: true },
    // External / receipt reference. Either a user-supplied UTR / cheque #, or
    // an auto-generated short code (e.g. "RCP-A4F2BC") for bulk distributions.
    // All split entries from the same bulk record share this value.
    reference: { type: String, trim: true },
    // Who logged this entry — surfaced in the Payment History view.
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { _id: true, timestamps: true },
);

const StageSchema = new Schema(
  {
    label: { type: String, required: true, trim: true },
    dueDate: { type: Date },
    dueAmount: { type: Number, min: 0 },
    paid: { type: Number, default: 0, min: 0 },
    lastPaidAt: { type: Date },
    bankAccountId: { type: Schema.Types.ObjectId, ref: 'BankAccount' },
    payments: { type: [PaymentEntrySchema], default: [] },
    status: {
      type: String,
      enum: Object.values(PaymentStatus),
      default: PaymentStatus.PENDING,
      index: true,
    },
    method: {
      type: String,
      enum: Object.values(PaymentMethod),
      default: PaymentMethod.CASH,
    },
    // Per-stage breakdown (Phase: GST-aware milestones).
    //
    // `kind` tells the rest of the system what the stage represents:
    //   - 'installment' (default) — Booking + EMI rows. dueAmount =
    //     baseAmount + gstAmount. Carries gstRatePct snapshot so the
    //     PATCH /projectCharge/:id hook can recompute the GST portion
    //     for any stage whose `paid === 0` (a stage gets "locked" at
    //     its original rate the moment any rupee is collected against
    //     it — see customerPaymentGstRecalc.ts).
    //   - 'otherCharges' — single trailing milestone that sums every
    //     non-GST ProjectCharge on the project. No GST, no base; the
    //     full dueAmount is the other-charges total. Due date matches
    //     the last installment.
    //
    // breakdown.baseAmount + breakdown.gstAmount === dueAmount for
    // 'installment' rows. For 'otherCharges' rows both breakdown
    // numbers are 0 and dueAmount is the lump.
    kind: {
      type: String,
      enum: ['installment', 'otherCharges'],
      default: 'installment',
    },
    breakdown: {
      baseAmount: { type: Number, default: 0, min: 0 },
      gstAmount: { type: Number, default: 0, min: 0 },
      // Rate at stage-creation time. The recalc hook uses this to
      // detect when the project's GST has moved and the unpaid stage
      // needs to be re-stamped. Once any payment lands on the stage
      // (paid > 0), this value is frozen.
      gstRatePct: { type: Number, default: 0, min: 0 },
    },
  },
  { _id: true },
);

export const CustomerPaymentSchema = new Schema(
  {
    company: { type: Schema.Types.ObjectId, ref: 'Company', index: true },
    customerId: {
      type: Schema.Types.ObjectId,
      ref: 'Customer',
      index: true,
    },

    totalAmount: { type: Number, default: 0, min: 0 }, // sum of dueAmount
    paidAmount: { type: Number, default: 0, min: 0 }, // sum of all stage.paid
    overallStatus: {
      type: String,
      enum: ['pending', 'partial', 'paid', 'overdue'],
      default: 'pending',
      index: true,
    },

    timeline: { type: [StageSchema], default: [] },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

// plugins
CustomerPaymentSchema.plugin(toJSON);
CustomerPaymentSchema.plugin(paginate);

// indexes helpful for reminders and lists
CustomerPaymentSchema.index({ 'timeline.dueDate': 1 });
CustomerPaymentSchema.index({ customerId: 1, projectId: 1 });

export const CustomerPayment = model('CustomerPayment', CustomerPaymentSchema);
