import Joi from 'joi';
import { generateJoiValidation } from '@/shared/validations/generateJoiValidation';
import { objectId } from '@/shared/validations/custom.validation';
import { UnitBookingOrHold } from './unitBookingOrHold.model';
import { IUserDoc } from '@/modules/user/user.interfaces';

/** Document URLs on book: optional for all (builder and broker) */
const optionalPersonDocUri = Joi.string().uri().optional();

const baseValidation = generateJoiValidation(UnitBookingOrHold.schema).keys({
  persons: Joi.array()
    .items(
      Joi.object({
        name: Joi.string().required(),
        aadharFront: optionalPersonDocUri,
        aadharBack: optionalPersonDocUri,
        panCard: optionalPersonDocUri,
        passportPhoto: optionalPersonDocUri,
        additionalDocs: Joi.array().items(Joi.string().uri()).optional(),
      }),
    )
    .when('action', {
      is: 'book',
      then: Joi.required(),
      otherwise: Joi.forbidden(),
    }),
  paymentPlan: Joi.string().custom(objectId).optional(),
  totalAmount: Joi.number().optional(),
  // Price split — frontend sends these so the customer-creation flow
  // can split the timeline into base+GST installments + Other Charges.
  // Optional for backward-compat with any caller that still posts only
  // a lump totalAmount; the customer-create step falls back to lump
  // mode in that case.
  basePrice: Joi.number().min(0).optional(),
  gstAmount: Joi.number().min(0).optional(),
  gstRatePct: Joi.number().min(0).optional(),
  otherChargesAmount: Joi.number().min(0).optional(),
  customFields: Joi.object()
    .pattern(Joi.string(), Joi.any())
    .default({}),
});

export const createUnitBookingOrHold = (_user: IUserDoc) => {
  return {
    body: baseValidation.xor('unit', 'property'),
  };
};

export const updateUnitBookingOrHold = () => ({
    query: Joi.object().keys({
      id: Joi.string().custom(objectId).required(),
    }),
    body: generateJoiValidation(UnitBookingOrHold.schema, true).keys({
      persons: Joi.array()
        .items(
          Joi.object({
            name: Joi.string().required(),
            aadharFront: optionalPersonDocUri,
            aadharBack: optionalPersonDocUri,
            panCard: optionalPersonDocUri,
            passportPhoto: optionalPersonDocUri,
            additionalDocs: Joi.array().items(Joi.string().uri()).optional(),
          }),
        )
        .when('action', {
          is: 'book',
          then: Joi.required(),
          otherwise: Joi.forbidden(),
        }),
      customFields: Joi.object()
        .pattern(Joi.string(), Joi.any())
        .default({}),
      createdAt: Joi.date().optional(),
    }),
});

export const getUnitBookingOrHolds = {
  query: Joi.object().keys({
    lead: Joi.string().custom(objectId),
    project: Joi.string().custom(objectId),
    unit: Joi.string().custom(objectId),
    action: Joi.string().valid('book', 'hold'),
    createdBy: Joi.string().custom(objectId),
    updatedBy: Joi.string().custom(objectId),
    sortBy: Joi.string(),
    limit: Joi.number().integer(),
    page: Joi.number().integer(),
    includeTimeStamps: Joi.boolean(),
  }),
};

export const getUnitBookingOrHoldById = {
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
  }),
};

export const deleteUnitBookingOrHoldById = {
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
  }),
};

export const updateBookingDocument = {
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
  }),
  body: Joi.object({
    personIndex: Joi.number().integer().min(0).required(),
    fieldKey: Joi.string()
      .valid(
        'aadharFront',
        'aadharBack',
        'panCard',
        'passportPhoto',
        'additionalDocs',
      )
      .required(),
    url: Joi.string().uri().required(),
    additionalDocIndex: Joi.when('fieldKey', {
      is: 'additionalDocs',
      then: Joi.number().integer().min(0).required(),
      otherwise: Joi.forbidden(),
    }),
  }),
};
