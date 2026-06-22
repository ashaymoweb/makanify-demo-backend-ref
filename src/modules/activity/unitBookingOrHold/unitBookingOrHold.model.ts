import { Schema, model } from 'mongoose';
import { toJSON, paginate } from '@/shared/utils/plugins';
import {
  IUnitBookingOrHoldDoc,
  IUnitBookingOrHoldModel,
} from './unitBookingOrHold.interface';

// Person sub-schema for documents
const PersonSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
    },
    aadharFront: {
      type: String,
      // required: true,
    },
    aadharBack: {
      type: String,
      // required: true,
    },
    panCard: {
      type: String,
      // required: true,
    },
    passportPhoto: {
      type: String,
      // required: true,
    },
    additionalDocs: [
      {
        type: String,
      },
    ],
  },
  { _id: false },
);

const unitBookingOrHoldSchema = new Schema<IUnitBookingOrHoldDoc>(
  {
    lead: {
      type: Schema.Types.ObjectId,
      ref: 'Lead',
    },
    contactId: {
      type: Schema.Types.ObjectId,
      ref: 'Contacts',
    },
    project: {
      type: Schema.Types.ObjectId,
      ref: 'Project',
    },
    property: {
      type: Schema.Types.ObjectId,
      ref: 'individualProperties',
    },
    unit: {
      type: Schema.Types.ObjectId,
      ref: 'Unit',
    },
    paymentPlan: {
      type: Schema.Types.ObjectId,
      ref: 'PaymentPlan',
      required: function (this: IUnitBookingOrHoldDoc) {
        return (this.action === 'book' || this.action === 'sold') && !!this.unit;
      },
    },
    soldBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    cpContact: {
      type: Schema.Types.ObjectId,
      ref: 'CPContact',
    },
    action: {
      type: String,
      enum: ['book', 'hold'],
      required: true,
    },
    comment: {
      type: String,
      trim: true,
    },
    holdUntil: {
      type: Date,
    },
    bookingAmount: {
      type: Number,
    },
    totalAmount: {
      type: Number,
    },
    ratePerSqYard: {
      type: Number,
    },
    // Price split (Phase: GST-aware milestones). Captured at booking
    // time so the customer-creation step can build a base+GST-only
    // installment plan plus a single trailing "Other Charges" milestone
    // — see buildBuilderCustomerPaymentTimeline. Legacy bookings don't
    // have these fields; the backfill migration script populates them
    // by re-reading the project's active ProjectCharge rows.
    //
    // Invariant: basePrice + gstAmount + otherChargesAmount === totalAmount
    // (within rounding). The frontend Sell or Hold form already shows
    // these in the Price Bifurcation popover — it just wasn't sending
    // them up to the backend until now.
    basePrice: { type: Number, default: 0, min: 0 },
    gstAmount: { type: Number, default: 0, min: 0 },
    // Snapshot of the GST percentage at booking time. Frozen for any
    // payment timeline stage that's already been touched; updated for
    // pending stages when the project's GST ProjectCharge changes.
    gstRatePct: { type: Number, default: 0, min: 0 },
    otherChargesAmount: { type: Number, default: 0, min: 0 },

    // Persons array of PersonSchema type, required only if action = book
    persons: {
      type: [PersonSchema],
      required: function (this: IUnitBookingOrHoldDoc) {
        return this.action === 'book';
      },
      default: undefined,
    },

    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    updatedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    customFields: {
      type: Map,
      of: Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true,
  },
);

unitBookingOrHoldSchema.plugin(toJSON);
unitBookingOrHoldSchema.plugin(paginate);

export const UnitBookingOrHold = model<
  IUnitBookingOrHoldDoc,
  IUnitBookingOrHoldModel
>('UnitBookingOrHold', unitBookingOrHoldSchema);
