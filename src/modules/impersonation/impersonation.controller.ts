import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';

import catchAsync from '@/shared/utils/catchAsync';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import config from '@/shared/config/config';
import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import * as impersonationService from './impersonation.service';

const { UserResponseCodes } = responseCodes;

/**
 * Extract the `impersonatedBy` claim from the incoming Bearer token.
 * The auth middleware has already verified the JWT by the time we reach here,
 * so decoding (not verifying) is safe — we just need to read the claim.
 */
const extractImpersonatedByFromRequest = (req: Request): string | undefined => {
  const header = req.get('authorization') || req.get('Authorization');
  if (!header) return undefined;
  const parts = header.split(' ');
  const token = parts.length === 2 ? parts[1] : undefined;
  if (!token) return undefined;
  try {
    const decoded = jwt.verify(token, config.jwt.secret) as Record<string, any>;
    return decoded?.impersonatedBy;
  } catch {
    return undefined;
  }
};

export const startImpersonation = catchAsync(
  async (req: Request, res: Response) => {
    const { companyId } = req.params;
    const user = req.user as any;

    const result = await impersonationService.startImpersonation(
      { _id: user._id, userType: user.userType },
      companyId,
      {
        ip: req.ip,
        userAgent: req.get('user-agent') || undefined,
      },
    );

    res.success(
      result,
      UserResponseCodes.SUCCESS,
      'Impersonation session started',
    );
  },
);

export const endImpersonation = catchAsync(
  async (req: Request, res: Response) => {
    const { logId } = req.body || {};

    const impersonatedBy = extractImpersonatedByFromRequest(req);
    if (!impersonatedBy) {
      throw new ApiError(
        defaultStatus.BAD_REQUEST,
        'Not in an impersonation session.',
        true,
        '',
        UserResponseCodes.PLEASE_AUTHENTICATE,
      );
    }

    const result = await impersonationService.endImpersonation(
      impersonatedBy,
      logId,
    );

    res.success(
      result,
      UserResponseCodes.SUCCESS,
      'Impersonation session ended',
    );
  },
);
