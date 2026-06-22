import Joi from 'joi';

import { objectId } from '@/shared/validations/custom.validation';

export const getEmail = {
  query: Joi.object().keys({
    name: Joi.string(),
    email: Joi.string(),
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
