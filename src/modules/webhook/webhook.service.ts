/* eslint-disable @typescript-eslint/no-explicit-any */
import { Types } from 'mongoose';
import { LeadStage } from '../master/leadStage/leadStage.model';
import * as leadService from '@/modules/lead/lead.service';
import * as contactService from '@/modules/contacts/contacts.service';
import * as activityService from '@/modules/activity/activity.service';
import * as tasksService from '@/modules/tasks/tasks.service';
import { updateLeadScoreFromActivity } from '../leadScore/leadScore.service';
import { ICaptureLeadBase } from '@/modules/captureLeads/captureLead.interface';
import { TaskActivityType } from '../tasks/tasks.constant';
import { getObjectId } from '@/shared/utils/commonHelper';
import {
  LeadInterestType,
  LeadPriority,
} from '@/shared/constants/enum.constant';
import { Team } from '@/modules/teams/teams.model';
import { Lead } from '@/modules/lead/lead.model';
import { CaptureLead } from '@/modules/captureLeads/captureLeads.model';
import { Company } from '@/modules/company/company.model';
import User from '@/modules/user/user.model';
import { createNotification } from '@/modules/notification/notification.service';
import {
  NotificationStatus,
  UserType,
} from '../notification/notification.constant';
import Configuration from '@/modules/master/property/configuration/configuration.model';
import IndividualProperties from '@/modules/individualProperties/individualProperties.model';
import { WebhookRequest } from './webhook.model';
import { IWebhookRequest } from './webhook.interface';

const findPropertyBySourceAndProjectId = async (
  sourceId: Types.ObjectId,
  sourceProjectId: string,
): Promise<Types.ObjectId | null> => {
  if (!sourceProjectId || !sourceId) return null;

  const property = await IndividualProperties.findOne({
    'source.id': sourceId,
    'source.sourceProjectId': sourceProjectId,
  }).select('_id');

  return property ? (property._id as Types.ObjectId) : null;
};

interface BulkImportInput {
  companyId: string;
  captureLead: ICaptureLeadBase;
  leads: Array<{
    firstName?: string;
    lastName?: string;
    phone?: string;
    email?: string;
    message?: string;
    projectId?: string;
    projectName?: string;
    locality?: string;
    url?: string;
    notes?: string;
  }>;
  isCheckCustomFields?: boolean;
}

const normalizeAssignedTo = (assignedTo: any) => {
  if (Array.isArray(assignedTo)) {
    const first = assignedTo[0];
    return first?._id ? first._id : first;
  } else if (assignedTo?._id) {
    return assignedTo._id;
  }
  return assignedTo;
};

const getActiveCompanyUserIds = async (
  companyId: string,
): Promise<Set<string>> => {
  const users = await User.find({
    'company.id': getObjectId(companyId),
    status: 'active',
  })
    .select('_id')
    .lean();
  return new Set(users.map((u: any) => String(u._id)));
};

/** Active team lead + members; team document is always read fresh from DB. */
const collectActiveMembersFromTeam = (
  team: { lead?: any; members?: any[] },
  activeUserSet: Set<string>,
  excludeUserId?: string,
): string[] => {
  const ids = new Set<string>();
  if (team.lead) ids.add(String(team.lead));
  for (const m of team.members || []) ids.add(String(m));
  return [...ids].filter(
    (id) =>
      activeUserSet.has(id) && (!excludeUserId || id !== excludeUserId),
  );
};

/** Active colleagues from teams the user belongs to (lead, member, or user.team refs). */
const getActiveTeamMembersForUser = async (
  userId: string,
  companyId: string,
  activeUserSet: Set<string>,
  excludeUserId?: string,
): Promise<string[]> => {
  const user = await User.findById(getObjectId(userId)).select('team').lean();
  const teamIdsFromUser = (user?.team || []).map((t: any) =>
    getObjectId(String(t)),
  );

  const orConditions: Record<string, unknown>[] = [
    { lead: getObjectId(userId) },
    { members: getObjectId(userId) },
  ];
  if (teamIdsFromUser.length)
    orConditions.push({ _id: { $in: teamIdsFromUser } });

  const teams = await Team.find({
    companyId: getObjectId(companyId),
    $or: orConditions,
  })
    .select('lead members')
    .lean();

  const memberIds = new Set<string>();
  for (const team of teams) {
    for (const id of collectActiveMembersFromTeam(
      team,
      activeUserSet,
      excludeUserId,
    ))
      memberIds.add(id);
  }
  return [...memberIds];
};

const getRoundRobinCandidates = (
  captureLead: any,
  activeUserSet: Set<string>,
): string[] => {
  if (!Array.isArray(captureLead.assignedTo) || !captureLead.assignedTo.length)
    return [];
  return captureLead.assignedTo
    .map((u: any) => (u && u._id ? String(u._id) : String(u)))
    .filter((id: string) => activeUserSet.has(id));
};

const getEqualModeCandidates = async (
  captureLead: any,
  companyId: string,
  activeUserSet: Set<string>,
): Promise<string[]> => {
  if (!captureLead.team) return [];
  const team = await Team.findById(captureLead.team).lean();
  if (!team) return [];
  return collectActiveMembersFromTeam(team, activeUserSet);
};

const pickLeastLoaded = async (
  candidates: string[],
  companyId: string,
): Promise<string> => {
  if (candidates.length === 1) return candidates[0];

  const agg = await Lead.aggregate([
    {
      $match: {
        company: getObjectId(companyId),
        assignedTo: { $in: candidates.map((id) => getObjectId(id)) },
      },
    },
    { $group: { _id: '$assignedTo', count: { $sum: 1 } } },
  ]);

  const counts = new Map<string, number>(
    agg.map((a: any) => [String(a._id), a.count]),
  );
  let best = candidates[0];
  let bestCount = counts.get(best) ?? 0;
  for (const id of candidates) {
    const c = counts.get(id) ?? 0;
    if (c < bestCount) {
      best = id;
      bestCount = c;
    }
  }
  return best;
};

// Resolve assignee based on assignmentMode
const resolveAssignee = async (
  captureLead: any,
  companyId: string,
): Promise<Types.ObjectId> => {
  const activeUserSet = await getActiveCompanyUserIds(companyId);

  const mode = captureLead.assignmentMode as
    | 'equal'
    | 'roundRobin'
    | 'specificUser';

  // specificUser: assigned user, or active teammate if they became inactive
  if (mode === 'specificUser') {
    const target = normalizeAssignedTo(captureLead.assignedTo);
    const targetStr = target ? String(target) : '';

    if (targetStr && activeUserSet.has(targetStr))
      return getObjectId(targetStr);

    if (targetStr) {
      const teamMembers = await getActiveTeamMembersForUser(
        targetStr,
        companyId,
        activeUserSet,
        targetStr,
      );
      if (teamMembers.length)
        return getObjectId(await pickLeastLoaded(teamMembers, companyId));
    }
  }

  // roundRobin: only active users from the selected list (inactive users are skipped)
  if (mode === 'roundRobin') {
    const candidates = getRoundRobinCandidates(captureLead, activeUserSet);
    if (candidates.length) {
      try {
        if (captureLead?._id) {
          const updated = await CaptureLead.findByIdAndUpdate(
            captureLead._id,
            { $inc: { rrIndex: 1 } },
            { new: true, lean: true },
          );
          const idx = Math.max(
            0,
            ((updated?.rrIndex ?? 1) - 1) % candidates.length,
          );
          return getObjectId(candidates[idx]);
        }
      } catch (_e) {
        void 0; // noop
      }
      const fallbackIdx =
        Math.abs(Number(captureLead.rrIndex || 0)) % candidates.length;
      return getObjectId(candidates[fallbackIdx]);
    }
  }

  // equal: fresh team snapshot — new members are included, inactive members excluded
  if (mode === 'equal') {
    const candidates = await getEqualModeCandidates(
      captureLead,
      companyId,
      activeUserSet,
    );
    if (candidates.length)
      return getObjectId(await pickLeastLoaded(candidates, companyId));
  }

  // Generic fallback: integration creator, company owner, or any active user
  const roundRobinFallback = getRoundRobinCandidates(captureLead, activeUserSet);
  if (roundRobinFallback.length)
    return getObjectId(roundRobinFallback[0]);

  const equalFallback = await getEqualModeCandidates(
    captureLead,
    companyId,
    activeUserSet,
  );
  if (equalFallback.length) return getObjectId(equalFallback[0]);

  // createdBy must belong to the same company
  if (captureLead.createdBy) {
    const creator = await User.findOne({
      _id: captureLead.createdBy,
      'company.id': getObjectId(companyId),
      status: 'active',
    })
      .select('_id')
      .lean();
    if (creator?._id) return getObjectId(creator._id as any);
  }

  try {
    // company owner (createdBy)
    if (captureLead.company) {
      const company = await Company.findById(captureLead.company)
        .select('createdBy')
        .lean();
      if (company?.createdBy) {
        const owner = await User.findOne({
          _id: company.createdBy,
          'company.id': getObjectId(companyId),
          status: 'active',
        })
          .select('_id')
          .lean();
        if (owner?._id) return getObjectId(owner._id as any);
      }

      // any active user in this company
      const anyUser = await User.findOne({
        'company.id': getObjectId(companyId),
        status: 'active',
      })
        .select('_id')
        .lean();
      if (anyUser?._id) return getObjectId(anyUser._id as unknown as string);
    }
  } catch (_e) {
    void 0; // noop
  }

  // If still nothing, signal a 400-style operational error
  throw new Error('No active company users available for assignment');
};

export const leadWebhookService = {
  bulkImportLeads: async ({
    companyId,
    captureLead,
    leads,
    isCheckCustomFields,
  }: BulkImportInput) => {
    const defaultStage = await LeadStage.findOne({
      company: companyId,
      position: 1,
      isActive: true,
    });

    if (!defaultStage) throw new Error('Default Lead Stage not found');

    // Pre-compute batch assignees for Equal Distribution to guarantee deterministic split
    let equalBatchAssignees: Types.ObjectId[] | null = null;
    if (captureLead.assignmentMode === 'equal') {
      const activeUsers = await getActiveCompanyUserIds(companyId);
      const candidates = await getEqualModeCandidates(
        captureLead,
        companyId,
        activeUsers,
      );

      if (!candidates.length)
        throw new Error(
          'No active company users available for equal distribution',
        );

      // Deterministic cycling by index across this batch (active members only)
      equalBatchAssignees = leads.map((_, i) =>
        getObjectId(candidates[i % candidates.length]),
      );
    }

    await Promise.all(
      leads.map(async (row, idx) => {
        // 1️⃣ Create or find contact
        const contact = await contactService.findOrCreateByPhone({
          firstName: row.firstName,
          phone: row.phone,
          company: getObjectId(companyId),
          source: captureLead.source,
          createdBy: captureLead.company,
        });

        // Conditionally enrich the contact with fields provided via webhook
        // Only set fields if they are provided and not already present on the contact
        try {
          const updates: Record<string, unknown> = {};

          if (row.lastName && !contact.lastName)
            updates.lastName = row.lastName;

          if (
            row.email &&
            (!contact.email || String(contact.email).trim() === '')
          )
            updates.email = row.email.toLowerCase();

          if (Object.keys(updates).length > 0)
            await contactService.updateContact(
              String(contact._id),
              updates as any,
            );
        } catch (_e) {
          // swallow non-critical enrichment errors to avoid breaking lead creation
          // console.log(e);
          void 0; // noop
        }

        // 2️⃣ Resolve assignee based on assignment mode (batch-aware for equal)
        const assignee =
          captureLead.assignmentMode === 'equal' && equalBatchAssignees
            ? equalBatchAssignees[idx]
            : await resolveAssignee(captureLead, companyId);

        // 3️⃣ Find property by source and sourceProjectId
        const property = await findPropertyBySourceAndProjectId(
          getObjectId(captureLead.source) as Types.ObjectId,
          row.projectId,
        );

        // 4️⃣ Create lead
        const lead = await leadService.createLead({
          company: getObjectId(companyId),
          contact: getObjectId(contact._id as Types.ObjectId),
          interestType: LeadInterestType.BUY,
          buyingPreference: captureLead.buyingPreference,
          project: captureLead.project,
          category: captureLead.category,
          configuration: captureLead.configuration,
          preferredState: captureLead.preferredState,
          preferredCity: captureLead.preferredCity,
          preferredLocalities: captureLead.preferredLocalities,
          assignedTo: assignee,
          leadStage: getObjectId(defaultStage._id as Types.ObjectId),
          priority: LeadPriority.MEDIUM,
          source: captureLead.source,
          createdBy: captureLead.company,
          captureLead: getObjectId(
            (captureLead as any)?._id || (captureLead as any)?.id,
          ),
          sourceProjectId: row.projectId,
          sourceProjectName: row.projectName,
          sourceLocality: row.locality,
          sourceUrl: row.url,
          property: property || undefined,
        }, isCheckCustomFields);

        const contactActivityPayload = {
          title: 'Contact Created',
          comment: 'New contact created successfully.',
          type: 'notes' as const,
          contact: lead?.contact,
          company: companyId,
          status: 'completed' as const,
          assignedTo: lead?.assignedTo,
          createdBy: lead?.createdBy,
          createdAt: lead?.createdAt,
        };

        // Send Notification to the user who assigned the lead
        const user = await User.findById(lead.assignedTo).lean();

        const configDetails = await Configuration.findById(
          captureLead.configuration,
        );

        let description = `${row.firstName} added to your leads.`;

        if (configDetails)
          description = `${row.firstName} added to your leads. Requirement: ${configDetails.name}.`;

        const appRedirect = {
          screenType: 'Lead_Details',
          id: lead._id as Types.ObjectId,
        };

        if (user)
          await createNotification(
            {
              title: `New Lead from ${captureLead.platform}`,
              description: description,
              userType: UserType.SELF,
              user: getObjectId(user._id as Types.ObjectId),
              status: NotificationStatus.SEND,
            },
            appRedirect,
          );

        // 4️⃣ Create activity (include submitted message if present)
        await activityService.createActivity({
          title: 'Lead Created from Webhook',
          comment: `New lead captured from ${captureLead.platform}${row.message ? `\n\nMessage: ${row.message}` : ''
            }${row.notes ? `\n\n${row.notes}` : ''
            }`,
          type: 'notes' as const,
          lead: lead._id as Types.ObjectId,
          contact: getObjectId(contact._id as Types.ObjectId),
          company: companyId,
          status: 'completed',
          assignedTo: lead.assignedTo,
          createdBy: lead.createdBy,
          createdAt: new Date(),
        });

        // 5️⃣ Create follow-up task
        const task = await tasksService.createTasks({
          assignedTo: lead.assignedTo[0],
          notes: 'Follow up on new lead',
          activityType: TaskActivityType.CALL,
          activityDate: new Date(),
          callStatus: 'scheduled' as const,
          companyId: getObjectId(companyId),
          leadId: getObjectId(lead._id as string),
          createdBy: lead.createdBy,
        });

        await activityService.createActivity({
          title: 'Schedule - call',
          type: 'schedule' as const,
          task: task?.id as Types.ObjectId,
          lead: lead?.id as Types.ObjectId,
          company: companyId,
          status: 'pending',
          assignedTo: lead?.assignedTo,
          createdBy: lead?.createdBy,
          createdAt: task?.createdAt,
          scheduleDateTime: lead?.createdAt,
        });

        // 6️⃣ Update Lead Score
        await updateLeadScoreFromActivity(
          'contact_added',
          getObjectId(lead._id as string),
        );
      }),
    );
  },

  async createWebhookRequest(
    data: Partial<IWebhookRequest>,
  ): Promise<IWebhookRequest> {
    return await WebhookRequest.create(data);
  },

  async updateWebhookRequest(
    id: string,
    updates: Partial<IWebhookRequest>,
  ): Promise<IWebhookRequest | null> {
    return await WebhookRequest.findByIdAndUpdate(id, updates, { new: true });
  },
};
