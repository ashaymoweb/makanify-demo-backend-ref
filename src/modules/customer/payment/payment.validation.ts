import Joi from 'joi';

import { generateJoiValidation } from '@/shared/validations/generateJoiValidation';
import { CustomerPayment } from '@/modules/customer/payment/payment.model';
import { objectId } from '@/shared/validations/custom.validation';
import { PaymentMethod, PaymentStatus } from '@/modules/customer/payment/payment.helper';

const paymentStageSchema = Joi.object()
  .keys({
    label: Joi.string().trim().required(),
    dueDate: Joi.date().optional().allow(null),
    dueAmount: Joi.number().min(0).optional(),
    paid: Joi.number().min(0).optional(),
    lastPaidAt: Joi.date().optional().allow(null),
    bankAccountId: Joi.string().custom(objectId).optional().allow(null),
    status: Joi.string()
      .valid(...Object.values(PaymentStatus))
      .optional(),
    method: Joi.string()
      .valid(...Object.values(PaymentMethod))
      .optional(),
  })
  .unknown(true);

export const createPayment = () => ({
  body: generateJoiValidation(CustomerPayment.schema),
});

/** PATCH /customers/:id/payment — body matches upsertPaymentTimeline (timeline required). */
export const upsertCustomerPaymentTimeline = () => ({
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
  }),
  body: Joi.object()
    .keys({
      timeline: Joi.array().items(paymentStageSchema).required(),
      totalAmount: Joi.number().min(0).optional(),
      paidAmount: Joi.number().min(0).optional(),
    })
    .required(),
});

export const sendPaymentReminder = () => ({
  body: Joi.object().keys({
    stageId: Joi.string().custom(objectId).required(),
  }),
});

export const addPaymentEntry = () => ({
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
    stageId: Joi.string().custom(objectId).required(),
  }),
  body: Joi.object().keys({
    amount: Joi.number().min(0).required(),
    receivedAt: Joi.date().optional(),
    bankAccountId: Joi.string().custom(objectId).optional(),
    method: Joi.string().optional(),
    note: Joi.string().allow('').optional(),
    reference: Joi.string().trim().max(100).allow('').optional(),
  }),
});

/** Bulk "Record Payment" — distribute one amount across milestones (FIFO). */
export const distributePayment = () => ({
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
  }),
  body: Joi.object().keys({
    amount: Joi.number().greater(0).required(),
    receivedAt: Joi.date().optional(),
    bankAccountId: Joi.string().custom(objectId).optional().allow(null, ''),
    method: Joi.string()
      .valid(...Object.values(PaymentMethod))
      .optional(),
    note: Joi.string().allow('').optional(),
    reference: Joi.string().trim().max(100).allow('').optional(),
  }),
});

export const updatePaymentEntry = () => ({
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
    stageId: Joi.string().custom(objectId).required(),
    entryId: Joi.string().custom(objectId).required(),
  }),
  body: Joi.object()
    .keys({
      amount: Joi.number().min(0).optional(),
      receivedAt: Joi.date().optional(),
      bankAccountId: Joi.string().custom(objectId).optional().allow(null, ''),
      method: Joi.string()
        .valid(...Object.values(PaymentMethod))
        .optional(),
      note: Joi.string().allow('').optional(),
      reference: Joi.string().trim().max(100).allow('').optional(),
    }),
});

export const deletePaymentEntry = () => ({
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
    stageId: Joi.string().custom(objectId).required(),
    entryId: Joi.string().custom(objectId).required(),
  }),
});

/** PATCH /:id/payment/group/:reference — bulk-edit. Supports amount change
 *  (triggers a re-distribute under the same reference) plus the usual
 *  shared metadata fields. */
export const updatePaymentEntriesByReference = () => ({
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
    // The reference can be a generated code (RCP-XXXXXX) or an operator-
    // supplied UTR / cheque #. URI-safe by upstream contract.
    reference: Joi.string().trim().min(1).max(100).required(),
  }),
  body: Joi.object()
    .keys({
      amount: Joi.number().greater(0).optional(),
      receivedAt: Joi.date().optional(),
      bankAccountId: Joi.string().custom(objectId).optional().allow(null, ''),
      method: Joi.string()
        .valid(...Object.values(PaymentMethod))
        .optional(),
      note: Joi.string().allow('').optional(),
    })
    .min(1),
});

/** DELETE /:id/payment/group/:reference — bulk-delete the whole transaction. */
export const deletePaymentEntriesByReference = () => ({
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
    reference: Joi.string().trim().min(1).max(100).required(),
  }),
});

/** POST /:id/payment/stages/:stageId/demand-letter/resolve — returns
 *  resolved HTML + meta. Optionally accepts a templateId override. */
export const resolveDemandLetter = () => ({
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
    stageId: Joi.string().custom(objectId).required(),
  }),
  body: Joi.object().keys({
    templateId: Joi.string().custom(objectId).optional(),
  }),
});

/** POST /:id/payment/stages/:stageId/demand-letter/record — appends an
 *  audit-trail entry on the customer once the PDF is uploaded to R2. */
export const recordDemandLetter = () => ({
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
    stageId: Joi.string().custom(objectId).required(),
  }),
  body: Joi.object().keys({
    templateId: Joi.string().custom(objectId).required(),
    templateName: Joi.string().trim().allow('').optional(),
    url: Joi.string().uri({ allowRelative: false }).required(),
    snapshot: Joi.object()
      .keys({
        stageLabel: Joi.string().trim().allow('').optional(),
        amountDue: Joi.number().min(0).optional(),
        daysOverdue: Joi.number().integer().optional(),
      })
      .optional(),
  }),
});

/** POST /:id/payment/receipt/resolve — body identifies the transaction
 *  via `reference` (bulk) OR `stageId + entryId` (singleton). */
export const resolvePaymentReceipt = () => ({
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
  }),
  body: Joi.object()
    .keys({
      reference: Joi.string().trim().min(1).max(100).optional(),
      stageId: Joi.string().custom(objectId).optional(),
      entryId: Joi.string().custom(objectId).optional(),
      templateId: Joi.string().custom(objectId).optional(),
    })
    // Either (reference) or (stageId + entryId) — service-level validation
    // catches absence of both, but enforce shape early for cleaner errors.
    .or('reference', 'stageId'),
});

/** POST /:id/payment/receipt/record — append audit-trail entry. */
export const recordPaymentReceipt = () => ({
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
  }),
  body: Joi.object().keys({
    reference: Joi.string().trim().min(1).max(100).required(),
    templateId: Joi.string().custom(objectId).required(),
    templateName: Joi.string().trim().allow('').optional(),
    url: Joi.string().uri({ allowRelative: false }).required(),
    snapshot: Joi.object()
      .keys({
        amount: Joi.number().min(0).optional(),
        receivedAt: Joi.date().optional(),
        stageLabels: Joi.array().items(Joi.string().trim().allow('')).optional(),
      })
      .optional(),
  }),
});

export const updatePayment = () => ({
  query: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
  }),
  body: generateJoiValidation(CustomerPayment.schema, true),
});

export const getPayments = {
  query: Joi.object().keys({
    name: Joi.string(),
    role: Joi.string(),
    sortBy: Joi.string(),
    projectBy: Joi.string(),
    limit: Joi.number().integer(),
    page: Joi.number().integer(),
    populate: Joi.string(),
    status: Joi.string(),
    paymentType: Joi.string(),
    search: Joi.string(),
    state: Joi.string(),
    company: Joi.string(),
    createdBy: Joi.string(),
  }),
};

export const getPaymentById = {
  params: Joi.object().keys({
    id: Joi.string().custom(objectId),
    populate: Joi.string(),
  }),
};

export const deletePaymentById = {
  params: Joi.object().keys({
    id: Joi.string().custom(objectId),
  }),
};
