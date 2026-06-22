/**
 * Project visibility / access — central helpers used everywhere a project
 * reference flows through the system. Anything that lists projects, filters
 * by project, or aggregates by project should run through one of these so
 * the visibility rule stays consistent.
 *
 * Rules:
 *   1. Admin + super-admin bypass entirely (see all projects in the
 *      company). Operational needs override visibility scoping.
 *   2. Creator always sees their own project, even if they're not in
 *      `visibleToUsers` or any team in `visibleToTeams`. Prevents an
 *      admin from accidentally locking the creator out.
 *   3. Otherwise, a project is visible when any of these is true:
 *        - `isPublicVisibility !== false` (i.e. true or unset → public)
 *        - `visibleToUsers` contains the user
 *        - `visibleToTeams` contains any team the user is a member or
 *          lead of
 *
 * Returning the full id list is fine: a tenant's project count is small
 * (tens to hundreds, not millions) so `{ $in: ids }` filters are cheap.
 */

import { Types } from 'mongoose';

import { Project } from '@/modules/project/project.model';
import { Team } from '@/modules/teams/teams.model';
import { UserType } from '@/shared/constants/enum.constant';
import { getObjectId } from '@/shared/utils/commonHelper';

interface AccessContext {
  userId: string | Types.ObjectId;
  companyId: string | Types.ObjectId;
  userType: string | undefined;
  /** Optional — caller already has the user's team ids on `req.user.team`.
   *  Pass them in to skip the extra Team round-trip. */
  userTeamIds?: Array<string | Types.ObjectId>;
}

/**
 * Sentinel value returned by `getVisibleProjectIdsForUser` for admins /
 * super-admins. Callers should treat `null` as "no project-id filter
 * needed — this user sees everything in the company".
 */
export type VisibleProjectIds = Types.ObjectId[] | null;

const isAdminLike = (userType?: string): boolean =>
  userType === UserType.ADMIN || userType === UserType.SUPERADMIN;

/**
 * Resolve the set of team _ids the user belongs to (as lead or member).
 * Used when the caller didn't already provide them.
 */
const fetchUserTeamIds = async (
  userId: string | Types.ObjectId,
  companyId: string | Types.ObjectId,
): Promise<Types.ObjectId[]> => {
  const uid = getObjectId(userId);
  const cid = getObjectId(companyId);
  const teams = await Team.find({
    companyId: cid,
    $or: [{ lead: uid }, { members: uid }],
  })
    .select('_id')
    .lean();
  return teams.map((t) => t._id as Types.ObjectId);
};

/**
 * Returns the project _ids this user can see. Returns `null` for admins
 * and super-admins (sentinel meaning "no filter").
 *
 * Callers in queries should branch on null:
 *   const visible = await getVisibleProjectIdsForUser(ctx);
 *   if (visible !== null) match.project = { $in: visible };
 */
export const getVisibleProjectIdsForUser = async (
  ctx: AccessContext,
): Promise<VisibleProjectIds> => {
  if (isAdminLike(ctx.userType)) return null;

  const uid = getObjectId(ctx.userId);
  const cid = getObjectId(ctx.companyId);

  const teamIds =
    ctx.userTeamIds && ctx.userTeamIds.length > 0
      ? ctx.userTeamIds.map((id) => getObjectId(id))
      : await fetchUserTeamIds(uid, cid);

  const projects = await Project.find({
    companyId: cid,
    $or: visibilityOrBranches(uid, teamIds),
  })
    .select('_id')
    .lean();

  return projects.map((p) => p._id as Types.ObjectId);
};

/**
 * Shared $or branches for "this user can see this project". Used by all
 * three helpers below + inside the project.service.ts visibility filter
 * so every code path applies the exact same rule. Order doesn't matter
 * for correctness; Mongo treats the $or as a union.
 *
 * Key invariant (2026-05-12 fix): once an admin saves an explicit
 * `visibleToUsers` / `visibleToTeams` list, that list is authoritative —
 * the stale `isPublicVisibility=true` default from project creation is
 * intentionally ignored. Operators reported users seeing projects they
 * had been explicitly excluded from because the "Set Visibility" form
 * didn't flip `isPublicVisibility=false`. The writer now does that too
 * (defence in depth), but the rule guards against any stale data.
 */
const visibilityOrBranches = (
  uid: Types.ObjectId,
  teamIds: Types.ObjectId[],
): Record<string, unknown>[] => [
  // No restriction was ever set — both arrays empty AND the public flag
  // is true (or unset). This is the long-standing "wide open" default.
  // If either array has entries, this branch fails and the user must
  // be on the explicit list (or be the creator) to pass.
  {
    $and: [
      {
        $or: [
          { visibleToUsers: { $exists: false } },
          { visibleToUsers: { $size: 0 } },
        ],
      },
      {
        $or: [
          { visibleToTeams: { $exists: false } },
          { visibleToTeams: { $size: 0 } },
        ],
      },
      // Public flag is true (or never set) AND both lists are empty.
      // We deliberately do NOT have a standalone `isPublicVisibility:
      // true` branch — that was the bug.
      {
        $or: [
          { isPublicVisibility: { $exists: false } },
          { isPublicVisibility: true },
        ],
      },
    ],
  },
  // User explicitly listed.
  { visibleToUsers: uid },
  // One of the user's teams is listed.
  ...(teamIds.length > 0 ? [{ visibleToTeams: { $in: teamIds } }] : []),
  // Creator always sees their own project.
  { createdBy: uid },
];

/**
 * Boolean check: can this user see this specific project? Used by guards
 * on write paths (book unit, schedule site visit, record payment, etc.)
 * to return a clean 403 instead of leaking the project's existence.
 */
export const canUserSeeProject = async (
  ctx: AccessContext & { projectId: string | Types.ObjectId },
): Promise<boolean> => {
  if (isAdminLike(ctx.userType)) return true;

  const uid = getObjectId(ctx.userId);
  const cid = getObjectId(ctx.companyId);
  const pid = getObjectId(ctx.projectId);

  const teamIds =
    ctx.userTeamIds && ctx.userTeamIds.length > 0
      ? ctx.userTeamIds.map((id) => getObjectId(id))
      : await fetchUserTeamIds(uid, cid);

  const match = await Project.exists({
    _id: pid,
    companyId: cid,
    $or: visibilityOrBranches(uid, teamIds),
  });

  return !!match;
};

/**
 * Build a Mongo `$or` fragment for project visibility that callers can
 * inline into an existing aggregation/find without running the helper's
 * own $find first. Returns `null` for admins (no filter needed).
 *
 * Useful in big pipelines where we want to avoid a separate round-trip
 * and instead $match against the project doc fields directly. Most
 * callers should prefer `getVisibleProjectIdsForUser` because it
 * composes more cleanly with $in on the foreign collection.
 */
export const buildProjectVisibilityMatch = (
  ctx: AccessContext,
): Record<string, unknown> | null => {
  if (isAdminLike(ctx.userType)) return null;

  const uid = getObjectId(ctx.userId);
  const teamIds = (ctx.userTeamIds || []).map((id) => getObjectId(id));

  return { $or: visibilityOrBranches(uid, teamIds) };
};

/**
 * Strict per-row visibility filter for reports + dashboards (Phase 5).
 *
 * Unlike the lead / task / customer paths there is NO assignee-exception
 * here — if a user can't see the project, rows on that project simply
 * drop out of the aggregate. Rows with no project at all stay in (e.g.
 * pre-assignment leads). That matches the product rule "no Restricted
 * bucket in reports".
 *
 * Pass the result of `getVisibleProjectIdsForUser(ctx)` directly. Returns
 * `null` (sentinel) for admins so the caller can early-return / skip the
 * $match. For non-admins it returns a single clause callers can spread
 * into any $match stage that already has filters in place.
 *
 * Usage:
 *   const visibleIds = await getVisibleProjectIdsForUser(ctx);
 *   const scope = buildStrictProjectScope(visibleIds, 'project');
 *   if (scope) pipeline.unshift({ $match: scope });
 *
 * `projectField` lets the caller point at the right field name; defaults
 * to `project` because that's what Lead / Task / UnitBookingOrHold use.
 */
export const buildStrictProjectScope = (
  visibleIds: VisibleProjectIds,
  projectField: string = 'project',
): Record<string, unknown> | null => {
  if (visibleIds === null) return null;
  return {
    $or: [
      { [projectField]: { $in: visibleIds } },
      { [projectField]: { $exists: false } },
      { [projectField]: null },
    ],
  };
};

/**
 * Mutator companion to `buildStrictProjectScope` — splices the visibility
 * clause into an existing `$match` document using `$and` so any
 * pre-existing `$or` (search, status filters) isn't clobbered. Safe to
 * call when `visibleIds === null` (admin) — it's a no-op.
 *
 * Mirrors the pattern used by leads / tasks / customers for consistency.
 */
export const applyStrictProjectScope = (
  match: Record<string, unknown>,
  visibleIds: VisibleProjectIds,
  projectField: string = 'project',
): void => {
  const scope = buildStrictProjectScope(visibleIds, projectField);
  if (!scope) return;
  const existing = (match.$and as Array<Record<string, unknown>>) || [];
  match.$and = [...existing, scope];
};
