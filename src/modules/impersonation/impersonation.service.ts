import jwt from 'jsonwebtoken';
import moment from 'moment';
import { Types } from 'mongoose';

import config from '@/shared/config/config';
import tokenTypes from '@/modules/token/token.types';
import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { getObjectId } from '@/shared/utils/commonHelper';
import User from '@/modules/user/user.model';
import { UserType } from '@/shared/constants/enum.constant';
import { buildAuthResponse } from '@/modules/auth/auth.helper';
import { ImpersonationLog } from './impersonationLog.model';

const { UserResponseCodes } = responseCodes;

/** Hardcoded 1h cap per product decision. */
const IMPERSONATION_EXPIRY_MINUTES = 60;

/**
 * Sign an impersonation token. Same shape as the normal access token but carries
 * an extra `impersonatedBy: <superAdminId>` claim the backend can read for audit.
 */
const signImpersonationToken = (
  targetUserId: Types.ObjectId,
  companyId: Types.ObjectId,
  superAdminId: Types.ObjectId,
  expires: moment.Moment,
  type: string,
): string => {
  const payload = {
    sub: targetUserId,
    companyId,
    iat: moment().unix(),
    exp: expires.unix(),
    type,
    impersonatedBy: superAdminId.toString(),
  };
  return jwt.sign(payload, config.jwt.secret);
};

/**
 * Start an impersonation session. SuperAdmin assumes the identity of the
 * company's admin for up to 1 hour.
 *
 * @returns fresh access+refresh tokens scoped to the target admin, plus the
 *   target user's profile and the audit log id.
 */
export const startImpersonation = async (
  superAdmin: {
    _id: Types.ObjectId;
    userType: string;
  },
  targetCompanyId: string,
  meta?: { ip?: string; userAgent?: string },
) => {
  if (superAdmin.userType !== UserType.SUPERADMIN) {
    throw new ApiError(
      defaultStatus.FORBIDDEN,
      'Only a super-admin can impersonate another user.',
      true,
      '',
      UserResponseCodes.PLEASE_AUTHENTICATE,
    );
  }

  const companyOid = getObjectId(targetCompanyId);

  // Pick the first admin on the company (user is aware: currently one admin per
  // company, but this guards against future multi-admin by picking the first).
  // Populate company.id so buildAuthResponse can read the company subdoc.
  const targetAdmin = await User.findOne({
    'company.id': companyOid,
    userType: UserType.ADMIN,
  })
    .sort({ createdAt: 1 })
    .populate('company.id');

  if (!targetAdmin) {
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'No admin user found for this company.',
      true,
      '',
      UserResponseCodes.USER_NOT_FOUND,
    );
  }

  // Build the same { user, permissions } shape that /auth/login returns so the
  // frontend session has everything it needs (middleware checks permissions).
  const { user: targetUserSanitized, permissions } =
    await buildAuthResponse(targetAdmin);

  const targetUserId = getObjectId(targetAdmin._id.toString());
  const companyId = (targetAdmin as any).company?.id?._id
    ? getObjectId(String((targetAdmin as any).company.id._id))
    : companyOid;

  const accessExpires = moment().add(IMPERSONATION_EXPIRY_MINUTES, 'minutes');
  const refreshExpires = moment().add(IMPERSONATION_EXPIRY_MINUTES, 'minutes'); // refresh capped to same window

  const accessToken = signImpersonationToken(
    targetUserId,
    companyId,
    superAdmin._id,
    accessExpires,
    tokenTypes.ACCESS,
  );
  const refreshToken = signImpersonationToken(
    targetUserId,
    companyId,
    superAdmin._id,
    refreshExpires,
    tokenTypes.REFRESH,
  );

  const log = await ImpersonationLog.create({
    superAdminId: superAdmin._id,
    targetUserId,
    targetCompanyId: companyId,
    startedAt: new Date(),
    expiresAt: accessExpires.toDate(),
    ip: meta?.ip,
    userAgent: meta?.userAgent,
  });

  return {
    impersonationLogId: log._id.toString(),
    tokens: {
      access: { token: accessToken, expires: accessExpires.toDate() },
      refresh: { token: refreshToken, expires: refreshExpires.toDate() },
    },
    targetUser: targetUserSanitized,
    permissions,
  };
};

/**
 * End an active impersonation session. Marks the log row as ended AND mints
 * fresh tokens for the original superAdmin so the UI can swap back without a
 * re-login.
 *
 * Security: the caller must already be holding an impersonation token whose
 * JWT payload contains `impersonatedBy: <superAdminId>`. The route layer
 * extracts this from the token and passes it here — we never trust a user-id
 * from request body. If the user fetched is not a superAdmin, we refuse.
 */
export const endImpersonation = async (
  superAdminIdFromTokenClaim: string,
  logId?: string,
) => {
  if (!superAdminIdFromTokenClaim) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Missing impersonatedBy claim in token.',
      true,
      '',
      UserResponseCodes.PLEASE_AUTHENTICATE,
    );
  }

  const superAdminOid = getObjectId(superAdminIdFromTokenClaim);

  const superAdmin = await User.findById(superAdminOid).populate('company.id');
  if (!superAdmin || superAdmin.userType !== UserType.SUPERADMIN) {
    throw new ApiError(
      defaultStatus.FORBIDDEN,
      'Original super-admin not found or not eligible.',
      true,
      '',
      UserResponseCodes.PLEASE_AUTHENTICATE,
    );
  }

  // Close the audit log row.
  const query: Record<string, unknown> = {
    superAdminId: superAdminOid,
    endedAt: null,
  };
  if (logId) query._id = getObjectId(logId);
  await ImpersonationLog.updateMany(query, {
    $set: { endedAt: new Date() },
  });

  // Rebuild the { user, permissions } shape just like login.
  const { user: superAdminSanitized, permissions } =
    await buildAuthResponse(superAdmin);

  // Mint fresh tokens for the superAdmin (NO impersonatedBy claim — these are
  // normal tokens). Uses same expiry config as login.
  const accessExpires = moment().add(
    config.jwt.accessExpirationMinutes,
    'minutes',
  );
  const refreshExpires = moment().add(
    config.jwt.refreshExpirationDays,
    'days',
  );

  const saCompanyId = (superAdmin as any).company?.id?._id
    ? getObjectId(String((superAdmin as any).company.id._id))
    : superAdminOid;

  const signPlain = (expires: moment.Moment, type: string) => {
    const payload = {
      sub: superAdminOid,
      companyId: saCompanyId,
      iat: moment().unix(),
      exp: expires.unix(),
      type,
    };
    return jwt.sign(payload, config.jwt.secret);
  };

  const accessToken = signPlain(accessExpires, tokenTypes.ACCESS);
  const refreshToken = signPlain(refreshExpires, tokenTypes.REFRESH);

  return {
    success: true,
    tokens: {
      access: { token: accessToken, expires: accessExpires.toDate() },
      refresh: { token: refreshToken, expires: refreshExpires.toDate() },
    },
    superAdmin: superAdminSanitized,
    permissions,
  };
};
