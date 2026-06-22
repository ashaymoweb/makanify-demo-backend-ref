import express, { Router, Request, Response, NextFunction } from 'express';

import userAuthAndCheckPermissions from '@/modules/auth/auth.user.middleware';
import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { UserType } from '@/shared/constants/enum.constant';
import * as impersonationController from './impersonation.controller';

const { UserResponseCodes } = responseCodes;

/**
 * Guard that allows only superAdmin users through.
 * Must run AFTER userAuthAndCheckPermissions() which attaches req.user.
 */
const requireSuperAdmin = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  const user = req.user as any;
  if (!user || user.userType !== UserType.SUPERADMIN) {
    return next(
      new ApiError(
        defaultStatus.FORBIDDEN,
        'Only a super-admin can perform this action.',
        true,
        '',
        UserResponseCodes.PLEASE_AUTHENTICATE,
      ),
    );
  }
  return next();
};

const router: Router = express.Router();

// Start impersonating the admin of a specific company.
router
  .route('/:companyId/start')
  .post(
    userAuthAndCheckPermissions(), // just authenticate
    requireSuperAdmin,
    impersonationController.startImpersonation,
  );

// End an impersonation session. Called while holding the impersonation token
// (whose userType is 'admin' at that moment). Auth is enforced via the JWT
// middleware; the controller validates the `impersonatedBy` claim is present
// and resolves the original superAdmin from it.
router
  .route('/end')
  .post(
    userAuthAndCheckPermissions(),
    impersonationController.endImpersonation,
  );

export default router;
