import Joi from 'joi';

import { objectId } from '@/shared/validations/custom.validation';
import { TargetType } from '@/shared/constants/enum.constant';

const periodSchema = Joi.object({
  type: Joi.string().valid('monthly', 'quarterly', 'yearly').required(),
  year: Joi.number().integer().min(2000).max(2100).required(),
  month: Joi.when('type', {
    is: 'monthly',
    then: Joi.number().integer().min(1).max(12).required(),
    otherwise: Joi.forbidden(),
  }),
  quarter: Joi.when('type', {
    is: 'quarterly',
    then: Joi.number().integer().min(1).max(4).required(),
    otherwise: Joi.forbidden(),
  }),
});

const metricsBody = {
  salesAmount: Joi.number().min(0).default(0),
  unitsSold: Joi.number().integer().min(0).default(0),
  meetings: Joi.number().integer().min(0).default(0),
  siteVisits: Joi.number().integer().min(0).default(0),
  calls: Joi.number().integer().min(0).default(0),
};

export const createTargets = {
  body: Joi.object({
    targetType: Joi.string()
      .valid(TargetType.Individual, TargetType.WholeTeam)
      .required(),
    period: periodSchema.required(),
    team: Joi.string().custom(objectId).required(),
    member: Joi.when('targetType', {
      is: TargetType.Individual,
      then: Joi.string().custom(objectId).required(),
      otherwise: Joi.forbidden(),
    }),
    ...metricsBody,
  }).custom((value, helpers) => {
    const totals =
      (value.salesAmount || 0) +
      (value.unitsSold || 0) +
      (value.meetings || 0) +
      (value.siteVisits || 0) +
      (value.calls || 0);
    if (totals === 0) {
      return helpers.error('any.invalid', {
        message: 'At least one metric must be greater than zero',
      });
    }
    return value;
  }, 'at-least-one-metric'),
};

export const updateTargets = {
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
  }),
  body: Joi.object({
    salesAmount: Joi.number().min(0),
    unitsSold: Joi.number().integer().min(0),
    meetings: Joi.number().integer().min(0),
    siteVisits: Joi.number().integer().min(0),
    calls: Joi.number().integer().min(0),
    reason: Joi.string().allow('').max(500),
  }).min(1),
};

export const getScorecard = {
  query: Joi.object().keys({
    type: Joi.string().valid('monthly', 'quarterly', 'yearly').default('monthly'),
    year: Joi.number().integer().min(2000).max(2100).required(),
    month: Joi.when('type', {
      is: 'monthly',
      then: Joi.number().integer().min(1).max(12).required(),
      otherwise: Joi.forbidden(),
    }),
    quarter: Joi.when('type', {
      is: 'quarterly',
      then: Joi.number().integer().min(1).max(4).required(),
      otherwise: Joi.forbidden(),
    }),
    scope: Joi.string().valid('individual', 'team', 'company').required(),
    teamId: Joi.string().custom(objectId),
    memberId: Joi.string().custom(objectId),
  }),
};

export const getHistory = {
  query: Joi.object().keys({
    year: Joi.number().integer().min(2000).max(2100),
    type: Joi.string().valid('monthly', 'quarterly', 'yearly'),
    teamId: Joi.string().custom(objectId),
    memberId: Joi.string().custom(objectId),
    page: Joi.number().integer().min(1),
    limit: Joi.number().integer().min(1).max(100),
  }),
};

export const getTargetById = {
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
  }),
};

export const deleteTargetById = {
  params: Joi.object().keys({
    id: Joi.string().custom(objectId).required(),
  }),
};

export const getCloneSource = {
  query: Joi.object().keys({
    type: Joi.string().valid('monthly', 'quarterly', 'yearly').required(),
    year: Joi.number().integer().min(2000).max(2100).required(),
    month: Joi.when('type', {
      is: 'monthly',
      then: Joi.number().integer().min(1).max(12).required(),
      otherwise: Joi.forbidden(),
    }),
    quarter: Joi.when('type', {
      is: 'quarterly',
      then: Joi.number().integer().min(1).max(4).required(),
      otherwise: Joi.forbidden(),
    }),
    teamId: Joi.string().custom(objectId).required(),
    memberId: Joi.string().custom(objectId),
  }),
};
