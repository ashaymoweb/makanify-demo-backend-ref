import Joi from 'joi';
import { objectId } from '@/shared/validations/custom.validation';


export const getTeamActivitySummaryReport = {
  query: Joi.object().keys({
    source: Joi.string(),
    startDate: Joi.date().iso(),
    endDate: Joi.date().iso(),
  }),
};


export const getPropertyWiseCityReport = {
  query: Joi.object().keys({
    page: Joi.number().integer(),
    limit: Joi.number().integer(),
    search: Joi.string(),
    status: Joi.string().valid('active','inactive','draft','sold',),
    city: Joi.string().custom(objectId),
    propertyType: Joi.string().custom(objectId,),
    // Allow filtering by one or more states (multi-select)
    states: Joi.alternatives().try(
      Joi.array().items(Joi.string().custom(objectId)),
      Joi.string().custom((value: string, helpers) => {
        const parts = value.split(',').map((p) => p.trim()).filter(Boolean);
        if (parts.length === 0) return helpers.message({ custom: '"{{#label}}" must contain valid mongo id(s)' });
        for (const p of parts) {
          if (!p.match(/^[0-9a-fA-F]{24}$/)) {
            return helpers.message({ custom: '"{{#label}}" must contain valid mongo id(s)' });
          }
        }
        return value;
      }),
    ),
  }),
};