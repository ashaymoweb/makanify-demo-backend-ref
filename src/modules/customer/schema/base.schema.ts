import { Schema } from 'mongoose';
import { paginate, toJSON } from '@/shared/utils/plugins/index.js';
import { salesBaseSchema } from '@/modules/customer/schema/sale.schema';
import { ICustomerDoc } from '@/modules/customer/customer.interface';
import { CUSTOMER_DOCUMENT_STATUS } from '../customer.constant';

export const customerSchema = new Schema<ICustomerDoc>(
  {
    company: { type: Schema.Types.ObjectId, ref: 'Company' },
    unitBookingOrHold: {
      type: Schema.Types.ObjectId,
      ref: 'UnitBookingOrHold',
    },
    paymentPlan: {
      type: Schema.Types.ObjectId,
      ref: 'PaymentPlan',
    },
    propertyTitle: { type: String },
    name: { type: String },
    email: { type: String },
    phone: { type: Number },
    contactId: { type: Schema.Types.ObjectId, ref: 'Contact' },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead' },
    sales: [salesBaseSchema],
    bookingStatus: {
      type: String,
      enum: ['active', 'cancelled'],
      default: 'active',
    },
    cancellationDetails: {
      cancelledAt: { type: Date },
      cancelledBy: { type: Schema.Types.ObjectId, ref: 'User' },
      reason: { type: String },
    },
    // Bank loan tracking — single loan per customer for now (per product
    // 2026-04-29). Stage flows: Not Applied → Applied → Under Process →
    // Approved → Disbursed (or Rejected). Loan amount only meaningful when
    // stage is Approved or Disbursed.
    bankLoan: {
      bankAccountId: {
        type: Schema.Types.ObjectId,
        ref: 'BankAccount',
      },
      bankName: { type: String, trim: true },
      loanStage: {
        type: String,
        enum: [
          'notApplied',
          'applied',
          'underProcess',
          'approved',
          'disbursed',
          'rejected',
        ],
        default: 'notApplied',
      },
      loanAmount: { type: Number, default: 0, min: 0 },
      updatedAt: { type: Date, default: Date.now },
    },
    documents: [
      {
        document: {
          type: Schema.Types.ObjectId,
          ref: 'Documents',
          required: true,
        },

        status: {
          type: String,
          enum: Object.values(CUSTOMER_DOCUMENT_STATUS),
          default: CUSTOMER_DOCUMENT_STATUS.NOT_GENERATED,
        },
        url: { type: String },

        generatedAt: { type: Date },
        generatedBy: { type: Schema.Types.ObjectId, ref: 'User' },

        sentAt: { type: Date },
        sentBy: { type: Schema.Types.ObjectId, ref: 'User' },
      },
    ],
    /**
     * Audit trail of demand letters generated for this customer. Each entry
     * is one PDF that was generated and uploaded — multiple entries per
     * milestone are expected (operator may regenerate after a partial
     * payment, send first reminder + final notice from different templates,
     * etc.). Most recent first when displayed.
     *
     * This is intentionally separate from `documents[]` (which keys by
     * template id and overwrites the previous URL on regeneration). For
     * demand letters we want the full history.
     */
    demandLetters: [
      {
        stageId: { type: Schema.Types.ObjectId, required: true },
        templateId: {
          type: Schema.Types.ObjectId,
          ref: 'Documents',
          required: true,
        },
        templateName: { type: String, trim: true },
        url: { type: String, required: true },
        generatedAt: { type: Date, default: Date.now },
        generatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        // Snapshot at generation time — useful in the audit list even if
        // the operator later renames the milestone or changes the schedule.
        stageLabel: { type: String, trim: true },
        amountDue: { type: Number },
        daysOverdue: { type: Number },
      },
    ],
    /**
     * Audit trail of payment receipts generated for this customer. Mirrors
     * `demandLetters` but keyed by the payment-record `reference` (or the
     * entry id for singletons). One entry per receipt PDF generated; bulk
     * records that span multiple milestones produce ONE combined receipt
     * (since the dialog records them as one transaction).
     */
    paymentReceipts: [
      {
        // Bulk reference (RCP-XXXXXX or operator UTR) for grouped records,
        // OR the entry id for singletons. Either identifies the transaction.
        reference: { type: String, required: true, trim: true },
        templateId: {
          type: Schema.Types.ObjectId,
          ref: 'Documents',
          required: true,
        },
        templateName: { type: String, trim: true },
        url: { type: String, required: true },
        generatedAt: { type: Date, default: Date.now },
        generatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        // Snapshot at generation time.
        amount: { type: Number },
        receivedAt: { type: Date },
        /** Names of milestones this receipt was applied to. For singletons
         *  it's a 1-element array; for bulk it's N. */
        stageLabels: [{ type: String, trim: true }],
      },
    ],
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },

  {
    timestamps: true,
    discriminatorKey: 'kind',
  },
);

customerSchema.index({ _id: 1, 'documents.document': 1 }, { unique: true });

// add plugin that converts mongoose to json
customerSchema.plugin(toJSON);
customerSchema.plugin(paginate);
