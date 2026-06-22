import express, { Router } from 'express';

import * as targetsValidation from '@/modules/targets/targets.validation';
import * as targetsController from '@/modules/targets/targets.controller';

import { validateMiddleware } from '@/shared/utils/middlewares/index';
import userAuthAndCheckPermissions from '@/modules/auth/auth.user.middleware';
import { setAuditFields } from '@/shared/middleware/setAuditFields';
import { AuditMode } from '@/shared/constants/enum.constant';
import { MODULE_LIST } from '@/shared/constants/module.constant';
import { ACTIONS } from '@/shared/constants';

const router: Router = express.Router();

router
  .route('/scorecard')
  .get(
    userAuthAndCheckPermissions(MODULE_LIST.TARGETS, ACTIONS.READ),
    validateMiddleware(targetsValidation.getScorecard),
    targetsController.getScorecard,
  );

router
  .route('/history')
  .get(
    userAuthAndCheckPermissions(MODULE_LIST.TARGETS, ACTIONS.READ),
    validateMiddleware(targetsValidation.getHistory),
    targetsController.getHistory,
  );

router
  .route('/clone-source')
  .get(
    userAuthAndCheckPermissions(MODULE_LIST.TARGETS, ACTIONS.READ),
    validateMiddleware(targetsValidation.getCloneSource),
    targetsController.getCloneSource,
  );

router
  .route('/')
  .post(
    userAuthAndCheckPermissions(MODULE_LIST.TARGETS, ACTIONS.CREATE),
    validateMiddleware(targetsValidation.createTargets),
    setAuditFields({ mode: AuditMode.CREATE, companyField: 'companyId' }),
    targetsController.createTargets,
  );

router
  .route('/:id')
  .get(
    userAuthAndCheckPermissions(MODULE_LIST.TARGETS, ACTIONS.READ),
    validateMiddleware(targetsValidation.getTargetById),
    targetsController.getTargetById,
  )
  .patch(
    userAuthAndCheckPermissions(MODULE_LIST.TARGETS, ACTIONS.UPDATE),
    validateMiddleware(targetsValidation.updateTargets),
    setAuditFields({ mode: AuditMode.UPDATE }),
    targetsController.updateTarget,
  )
  .delete(
    userAuthAndCheckPermissions(MODULE_LIST.TARGETS, ACTIONS.DELETE),
    validateMiddleware(targetsValidation.deleteTargetById),
    targetsController.deleteTargetById,
  );

export default router;
