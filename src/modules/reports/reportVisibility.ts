/**
 * Organogram-aware visibility helper for reports.
 *
 * Per the Broker / Builder Knowledge Documents (section 3.1.4 — Organogram):
 *   • Admin / SuperAdmin → see all data in the tenant.
 *   • Team Lead         → see their own data + every member of every team
 *                          where they are the lead.
 *   • Team Member       → see only their own data.
 *
 * The Team model has a single `lead` field plus an array of `members`. There
 * is no parent-team chain, so visibility is single-level (no transitive
 * "manager of manager"). This helper returns either `null` (meaning "no
 * filter — see everything") for admins, or an exhaustive list of user IDs
 * the caller is allowed to see.
 *
 * Used by every report controller / service. Plug it in as:
 *
 *     const visible = await getVisibleUserIds(currentUser);
 *     const userFilter = visible ? { $in: visible } : { $exists: true };
 *     // …then `assignedTo: userFilter`, `soldBy: userFilter`, etc.
 *
 * Fixes the "only 2 team members showing in all reports" bug from the
 * functional bug doc.
 */
import { Types } from 'mongoose';

import { Team } from '@/modules/teams/teams.model';
import type { IUserDoc } from '@/modules/user/user.interfaces';
import { UserType } from '@/shared/constants/enum.constant';
import { getObjectId } from '@/shared/utils/commonHelper';

export type VisibleUserIds = Types.ObjectId[] | null;

export const isAdminUser = (user: IUserDoc): boolean =>
  user.userType === UserType.SUPERADMIN || user.userType === UserType.ADMIN;

/**
 * Returns the set of user IDs the caller can see in reports.
 *   • null  → no filter (admin / superadmin).
 *   • ObjectId[] → caller can only see these users (always includes self).
 */
export async function getVisibleUserIds(
  user: IUserDoc,
): Promise<VisibleUserIds> {
  if (isAdminUser(user)) return null;

  const selfId = getObjectId(String(user._id));
  const ledTeams = await Team.find({ lead: selfId })
    .select('members')
    .lean<{ members: Types.ObjectId[] }[]>();

  const ids = new Map<string, Types.ObjectId>();
  ids.set(selfId.toString(), selfId);
  for (const team of ledTeams) {
    for (const memberId of team.members || []) {
      ids.set(memberId.toString(), memberId);
    }
  }
  return Array.from(ids.values());
}

/**
 * Sugar for the common Mongo filter pattern.
 *   • Admin → `{}` (matches anything; caller still constrains by company).
 *   • Else  → `{ $in: visibleIds }`
 */
export function visibleUserMatch(
  visible: VisibleUserIds,
): Record<string, unknown> {
  return visible ? { $in: visible } : { $exists: true };
}
