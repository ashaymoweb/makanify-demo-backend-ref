import Joi from 'joi';

import { objectId } from '@/shared/validations/custom.validation';

export const getWhatsapp = {
  query: Joi.object().keys({
    name: Joi.string(),
    whatsapp: Joi.string(),
    sortBy: Joi.string(),
    search: Joi.string(),
    limit: Joi.number().integer(),
    page: Joi.number().integer(),
    companyId: Joi.string(),
    includeTimeStamps: Joi.boolean(),
    project: Joi.string(),
    status: Joi.string(),
  }),
};

export const updateTemplate = {
  params: Joi.object().keys({
    templateId: Joi.string().custom(objectId),
  }),
};

export const addWhatsappCreds = {
  body: Joi.object().keys({
    accessToken: Joi.string(),
    phoneNumberId: Joi.string(),
    fbAppId: Joi.string(),
    fbSecretId: Joi.string(),
    businessId: Joi.string(),
  }),
};
