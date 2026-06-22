import express, { Router } from 'express';

import * as DashboardController from '@/modules/dashboard/dashboard.controller';
import * as dashboardValidation from '@/modules/dashboard/dashboard.validation';
import userAuthAndCheckPermissions from '@/modules/auth/auth.user.middleware';
import { validateMiddleware } from '@/shared/utils/middlewares/index';
import { MODULE_LIST } from '@/shared/constants/module.constant';
import { ACTIONS } from '@/shared/constants';

const router: Router = express.Router();

router.route('/broker').get(
  userAuthAndCheckPermissions(),
  // validateMiddleware(CustomFieldsValidation.getCustomFields),
  DashboardController.getBrokerDashboard,
);

router.route('/broker/team-report').get(
  userAuthAndCheckPermissions(),
  validateMiddleware(dashboardValidation.getTeamActivitySummaryReport),
  DashboardController.getTeamActivitySummaryReport,
);

router.route('/team-activity/drill').get(
  userAuthAndCheckPermissions(),
  DashboardController.getTeamActivityDrill,
);

router.route('/builder').get(
  userAuthAndCheckPermissions(),
  // validateMiddleware(CustomFieldsValidation.getCustomFieldsById),
  DashboardController.getBuilderDashboard,
);

router.route('/superAdmin').get(
  userAuthAndCheckPermissions(),
  // validateMiddleware(CustomFieldsValidation.getCustomFieldsById),
  DashboardController.getSuperAdminDashboard,
);


router.route('/activity-status').get(
  userAuthAndCheckPermissions(),
  DashboardController.getActivityStatus,
);


router.route('/property-wise-city').get(
  userAuthAndCheckPermissions(MODULE_LIST.COMPANY, ACTIONS.READ),
  validateMiddleware(dashboardValidation.getPropertyWiseCityReport),
  DashboardController.getPropertyWiseCityReport,
);

export default router;
