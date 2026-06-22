import { PipelineStage, UpdateQuery } from 'mongoose';
import mongoose from 'mongoose';
import dayjs from 'dayjs';

import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import { Tasks } from '@/modules/tasks/tasks.model';
import {
  ITasksDoc,
  NewCreatedTasks,
  PopulatedTask,
  UpdateTasksBody,
} from '@/modules/tasks/tasks.interface';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { escapeRegex, getObjectId } from '@/shared/utils/commonHelper';
import { validateCustomFields } from '@/shared/utils/customFieldValidation';
import { CustomFormNames } from '../customFields/customFields.constant';
import {
  getPopulatedTask,
  handleLeadUpdateFromTask,
  handleTaskCompletionUpdate,
  sendMail,
  sendMeetingWhatsApp,
} from './tasks.helper';
import { TaskActivityType, TaskStatus } from './tasks.constant';
import { ActivityStatus } from '@/shared/constants/enum.constant';
import { Activity } from '../activity/activity.model';
import { updateActivity as updateActivityService } from '../activity/activity.service';
import { safeDeleteById } from '@/shared/utils/guard/ref-guard';
import { createNotification } from '../notification/notification.service';
import {
  NotificationStatus,
  NotificationType,
  UserType,
} from '../notification/notification.constant';
import { generateNotifyAtDatesDynamic } from '@/shared/utils/date';
import { getEntityByIdWithQueryString } from '@/shared/utils/modelPopulateFields';
import { ActivityRemainder } from '../activity/activityRemainder/activityRemainder.model';
import { LeadStage } from '../master/leadStage/leadStage.model';

const { TasksResponseCodes } = responseCodes;

/**
 * Per-request access context for task read endpoints. Same shape as
 * LeadAccessCtx — controllers compute it once and thread it into the
 * service variants so they all apply the same project-visibility rule
 * with the same assignee-exception.
 *
 * `null` means "no filter" — admin / super-admin bypass.
 */
export interface TaskAccessCtx {
  userId: import('mongoose').Types.ObjectId;
  visibleProjectIds: import('mongoose').Types.ObjectId[];
}

/**
 * Build the visibility `$or` clause for a task's $match stage. Includes
 * tasks with no project (most ad-hoc tasks have no project ref at all)
 * and the assignee-exception so users can keep working tasks they own
 * even when the underlying project has been restricted.
 */
const taskVisibilityOrBranches = (
  ctx: TaskAccessCtx,
): Array<Record<string, unknown>> => [
  { project: { $in: ctx.visibleProjectIds } },
  { project: { $exists: false } },
  { project: null },
  { assignedTo: ctx.userId },
];

/**
 * Same redaction shape as the lead service uses — keep the field type
 * stable but swap the project name + null the id so the frontend can
 * show a "Restricted" badge without crashing on deep access. Tasks
 * whose project the user CAN see (via the user being its assignee but
 * NOT in the visible-project set) trigger this — admins always pass
 * a null accessCtx and skip the redaction entirely.
 */
const RESTRICTED_TASK_PROJECT_PLACEHOLDER = Object.freeze({
  id: null,
  _id: null,
  projectName: 'Restricted',
  isRestricted: true,
});

const redactRestrictedProjectsOnTasks = (
  tasks: unknown[] | undefined,
  accessCtx: TaskAccessCtx | null | undefined,
): void => {
  if (!accessCtx || !Array.isArray(tasks) || tasks.length === 0) return;
  const visibleSet = new Set(
    accessCtx.visibleProjectIds.map((id) => String(id)),
  );
  for (const task of tasks as Record<string, any>[]) {
    const project = task?.project;
    if (!project) continue;
    const rawProjectId =
      typeof project === 'string' || typeof project === 'number'
        ? project
        : project?.id || project?._id;
    if (!rawProjectId) continue;
    if (visibleSet.has(String(rawProjectId))) continue;
    task.project = { ...RESTRICTED_TASK_PROJECT_PLACEHOLDER };
  }
};

/**
 * Inject the visibility $or into a $match baseMatch. We compose with $and
 * so any pre-existing filter (status, activityType, assignedTo, …) is
 * preserved — same trick as the lead service. Admin / super-admin call
 * sites pass a null accessCtx and skip this entirely.
 */
const applyTaskVisibilityFilter = (
  baseMatch: Record<string, unknown>,
  accessCtx: TaskAccessCtx | null | undefined,
): void => {
  if (!accessCtx) return;
  const visibilityClause = {
    $or: taskVisibilityOrBranches(accessCtx),
  };
  const existing = (baseMatch.$and as Array<Record<string, unknown>>) || [];
  baseMatch.$and = [...existing, visibilityClause];
};

/**
 * Single-doc gate for `getTasksById`. Mirrors `evaluateLeadAccess` —
 * returns whether the task is visible at all and whether the resolved
 * project should be replaced with the Restricted placeholder.
 *
 * `visible: false` means the user is neither the assignee nor allowed
 * to see the project, so we 403 in the controller. `redact: true` means
 * they ARE allowed (via assignee-exception) but the project itself is
 * outside their scope.
 */
export const evaluateTaskAccess = (
  task: { project?: unknown; assignedTo?: unknown } | null | undefined,
  accessCtx: TaskAccessCtx | null | undefined,
): { visible: boolean; redact: boolean } => {
  if (!task) return { visible: false, redact: false };
  if (!accessCtx) return { visible: true, redact: false };

  const project: any = task.project;
  if (!project) return { visible: true, redact: false };

  // Handle three shapes: scalar (string/number), populated object
  // ({id, _id, projectName}), and a raw ObjectId from a non-populated
  // mongoose doc — falling back to String(project) covers ObjectId
  // because `.toString()` returns the hex form.
  const extracted =
    typeof project === 'string' || typeof project === 'number'
      ? project
      : project?.id || project?._id;
  const rawProjectId = extracted ?? project;

  if (!rawProjectId) return { visible: true, redact: false };

  const visibleSet = new Set(
    accessCtx.visibleProjectIds.map((id) => String(id)),
  );
  if (visibleSet.has(String(rawProjectId))) {
    return { visible: true, redact: false };
  }

  const assignedTo: any = task.assignedTo;
  const extractedAssignee =
    typeof assignedTo === 'string' || typeof assignedTo === 'number'
      ? assignedTo
      : assignedTo?.id || assignedTo?._id;
  const assignedId = extractedAssignee ?? assignedTo;

  if (assignedId && String(assignedId) === String(accessCtx.userId)) {
    return { visible: true, redact: true };
  }

  return { visible: false, redact: false };
};

/**
 * Single-doc redact wrapper so controllers can swap the project field
 * after the access check without re-implementing the placeholder shape.
 */
export const redactRestrictedProjectOnTask = (
  task: Record<string, any> | null | undefined,
): void => {
  if (!task) return;
  task.project = { ...RESTRICTED_TASK_PROJECT_PLACEHOLDER };
};

export const createTasks = async (
  data: NewCreatedTasks,
): Promise<ITasksDoc> => {
  // Follow-up tasks from "Complete Task" may omit assignee when the parent
  // task wasn't populated with assignedUser — default to the creator.
  if (!data.assignedTo && data.createdBy) {
    data.assignedTo = getObjectId(String(data.createdBy));
  }

  const customFields = await validateCustomFields({
    customFields: data.customFields,
    companyId: data.companyId,
    formName: CustomFormNames.TASKS,
    errorCode: TasksResponseCodes.TASKS_INVALID_CUSTOM_FIELDS,
    section: data.activityType,
  });
  console.log('🚀 ~ createTasks ~ customFields:', customFields);

  const notifyAt = await generateNotifyAtDatesDynamic(
    data.activityDate,
    [-30, 0, 15],
  );

  data = {
    ...data,
    ...(customFields && { customFields }),
    ...(notifyAt && { notifyAt }),
  };
  const createdTask = await Tasks.create(data);
  const tasks = await Tasks.findById(createdTask._id)
    .populate([
      {
        path: 'assignedTo',
        select: 'firstName lastName profileImage',
      },
      {
        path: 'createdBy',
        select: 'firstName lastName profileImage',
      },
    ])
    .lean<PopulatedTask>();

  if (!tasks)
    throw new ApiError(
      defaultStatus.CONFLICT,
      'Failed to create tasks',
      true,
      '',
      TasksResponseCodes.TASKS_ERROR,
    );

  await handleLeadUpdateFromTask(createdTask);

  if (
    createdTask.assignedTo &&
    createdTask.createdBy &&
    !createdTask.assignedTo.equals(createdTask.createdBy)
  ) {
    const appRedirect = {
      screenType: 'Tasks_Details',
      id: tasks._id,
    };

    const taskActivitydate = dayjs(tasks.activityDate).format('DD-MM-YYYY');
    const description = `${tasks.createdBy.firstName} ${tasks.createdBy.lastName} assigned you a task: ${tasks.activityType} with ${tasks.assignedTo.firstName} ${tasks.assignedTo.lastName} due on ${taskActivitydate}`;

    await Promise.all([
      sendMail(createdTask._id),
      createNotification(
        {
          title: 'New Task Assigned',
          description,
          userType: UserType.SELF,
          user: getObjectId(createdTask.assignedTo),
          status: NotificationStatus.SEND,
          notificationType: NotificationType.ALERT,
        },
        appRedirect,
      ),
    ]);
  }

  if (
    data.activityType === TaskActivityType.MEETING ||
    data.activityType === TaskActivityType.SITE_VISIT
  )
    await sendMeetingWhatsApp({
      data,
      taskId: tasks._id,
      triggerPoint: 'OnSchedule',
      assignDate: true,
      activityType: data.activityType,
    });

  return createdTask;
};

export const getTasksById = async (
  id: string,
  fields?: string,
  populate?: string,
) => {
  const tasks = await getEntityByIdWithQueryString({
    model: Tasks,
    entityId: id,
    fields,
    populate,
    responseCode: TasksResponseCodes.TASKS_NOT_FOUND,
  });

  const activity = await Activity.findOne({ task: tasks._id }).select('_id');
  if (activity) {
    (tasks as any).activityId = activity._id;
  }

  return tasks;
};

export const updateTasks = async (
  id: string,
  updateData: UpdateTasksBody,
): Promise<boolean> => {
  try {
    const existingTask = await Tasks.findOne({
      _id: id,
      companyId: updateData.companyId,
    }).exec();

    if (!existingTask)
      throw new ApiError(
        defaultStatus.OK,
        'Tasks not found',
        true,
        '',
        TasksResponseCodes.TASKS_NOT_FOUND,
      );

    updateData = {
      ...updateData,
      ...(updateData.project && { project: getObjectId(updateData.project) }),
      ...(updateData.property && {
        property: getObjectId(updateData.property),
      }),
    };

    if (updateData.status !== TaskStatus.COMPLETED) {
      const customFields = await validateCustomFields({
        customFields: updateData.customFields,
        companyId: updateData.companyId,
        formName: CustomFormNames.TASKS,
        errorCode: TasksResponseCodes.TASKS_INVALID_CUSTOM_FIELDS,
        section: updateData.activityType,
      });
      updateData = {
        ...updateData,
        ...(customFields && { customFields }),
      };
    }

    const updateQuery: UpdateQuery<ITasksDoc> = { $set: updateData };

    if (updateData.contactId) updateQuery.$unset = { leadId: '' };
    else if (updateData.leadId) updateQuery.$unset = { contactId: '' };

    const oldDate = dayjs(existingTask?.activityDate);
    const newDate = dayjs(updateData?.activityDate);

    if (
      newDate &&
      oldDate &&
      newDate > oldDate &&
      updateData.status !== TaskStatus.COMPLETED
    )
      updateData = {
        ...updateData,
        status: TaskStatus.PENDING,
      };

    const result = await Tasks.findOneAndUpdate(
      { _id: id, companyId: updateData.companyId },
      updateData,
      {
        new: true,
        runValidators: true,
        strict: false,
      },
    ).exec();

    if (!result)
      throw new ApiError(
        defaultStatus.OK,
        'Tasks not found',
        true,
        '',
        TasksResponseCodes.TEAM_NOT_FOUND,
      );

    if (
      result.assignedTo &&
      result.createdBy &&
      !result.assignedTo.equals(result.createdBy)
    ) {
      const appRedirect = {
        screenType: 'Tasks_Details',
        id: id,
      };

      const tasks = await getPopulatedTask({ taskId: id });

      const taskActivitydate = dayjs(result.activityDate).format('DD-MM-YYYY');
      const description = `${tasks.createdBy.firstName} ${tasks.createdBy.lastName} assigned you a task: ${tasks.activityType} with ${tasks.assignedTo.firstName} ${tasks.assignedTo.lastName} due on ${taskActivitydate}`;

      await Promise.all([
        sendMail(result._id),
        createNotification(
          {
            title: 'New Task Assigned',
            description,
            userType: UserType.SELF,
            user: getObjectId(result.assignedTo),
            status: NotificationStatus.SEND,
            notificationType: NotificationType.ALERT,
          },
          appRedirect,
        ),
      ]);
    }

    if (!oldDate.isSame(newDate))
      await sendMeetingWhatsApp({
        data: updateData,
        taskId: id,
        triggerPoint: 'WhenMeetingRescheduled',
        assignDate: true,
        activityType: result.activityType,
      });

    if (result.status === TaskStatus.COMPLETED) {
      const activity = await Activity.findOne({
        task: result._id,
        company: result.companyId,
      })
        .select('_id')
        .lean();

      if (activity?._id)
        await updateActivityService(activity._id.toString(), {
          status: ActivityStatus.COMPLETED,
        });

      if (activity)
        await ActivityRemainder.findOneAndUpdate(
          { activityId: getObjectId(activity._id.toString()) },
          { $set: { status: ActivityStatus.COMPLETED } },
          { new: true },
        ).exec();

      if (
        result.activityType === TaskActivityType.MEETING ||
        result.activityType === TaskActivityType.SITE_VISIT
      )
        await sendMeetingWhatsApp({
          data: updateData,
          taskId: id,
          triggerPoint: 'AfterMeetingCompletedSuccessfully',
          assignDate: true,
          activityType: result.activityType,
        });
    }

    await handleTaskCompletionUpdate(result);

    return true;
  } catch (err) {
    console.log('🚀 ~ updateTasks ~ err:', err);
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      defaultStatus.OK,
      'Failed to update tasks',
      true,
      '',
      TasksResponseCodes.TASKS_ERROR,
    );
  }
};

export const deleteTasks = async (id: string): Promise<boolean> => {
  try {
    const activities = await Activity.find({ task: id }).select('_id').lean();
    const activityIds = activities.map((activity) => activity._id.toString());

    await safeDeleteById(Tasks, id, TasksResponseCodes.TASKS_IN_USE);

    if (activityIds.length > 0) {
      await ActivityRemainder.deleteMany({
        activityId: { $in: activityIds },
      }).exec();

      await Activity.deleteMany({ task: id }).exec();
    }

    return true;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      defaultStatus.OK,
      'Failed to delete tasks',
      true,
      '',
      TasksResponseCodes.TASKS_ERROR,
    );
  }
};

export const bulkUpdateTasks = async (
  ids: string[],
  updateData: UpdateTasksBody,
  assignedBody: { firstName: string; lastName: string },
): Promise<ITasksDoc[]> => {
  try {
    // Filter out empty values
    const filteredUpdateData = Object.fromEntries(
      Object.entries(updateData).filter(
        ([_, value]) => value !== undefined && value !== '',
      ),
    );

    // Validate that all tasks exist and belong to the company
    const existingTasks = await Tasks.find({
      _id: { $in: ids },
      companyId: updateData.companyId,
    })
      .select('assignedTo createdBy status activityType')
      .lean();

    if (existingTasks.length !== ids.length) {
      throw new ApiError(
        defaultStatus.NOT_FOUND,
        'One or more tasks not found',
        true,
        '',
        TasksResponseCodes.TASKS_NOT_FOUND,
      );
    }

    // Validate custom fields if status is not completed
    if (
      filteredUpdateData.status !== TaskStatus.COMPLETED &&
      filteredUpdateData.customFields
    ) {
      const customFields = await validateCustomFields({
        customFields: filteredUpdateData.customFields,
        companyId: updateData.companyId,
        formName: CustomFormNames.TASKS,
        errorCode: TasksResponseCodes.TASKS_INVALID_CUSTOM_FIELDS,
        section: filteredUpdateData.activityType,
      });
      filteredUpdateData.customFields = customFields;
    }

    // Handle project and property ID conversion
    if (filteredUpdateData.project) {
      filteredUpdateData.project = getObjectId(
        filteredUpdateData.project as string,
      );
    }
    if (filteredUpdateData.property) {
      filteredUpdateData.property = getObjectId(
        filteredUpdateData.property as string,
      );
    }

    // Perform bulk update
    const result = await Tasks.updateMany(
      { _id: { $in: ids }, companyId: updateData.companyId },
      {
        ...filteredUpdateData,
        updatedAt: new Date(),
      },
      {
        runValidators: true,
        strict: false,
      },
    );

    if (result.modifiedCount === 0) {
      throw new ApiError(
        defaultStatus.INTERNAL_SERVER_ERROR,
        'Failed to update tasks',
        true,
        '',
        TasksResponseCodes.TASKS_ERROR,
      );
    }

    // Get updated tasks for return
    const updatedTasks = await Tasks.find({
      _id: { $in: ids },
      companyId: updateData.companyId,
    })
      .populate([
        {
          path: 'assignedTo',
          select: 'firstName lastName profileImage',
        },
        {
          path: 'createdBy',
          select: 'firstName lastName profileImage',
        },
      ])
      .lean<PopulatedTask[]>();

    // Handle notifications for assignedTo changes
    if (filteredUpdateData.assignedTo) {
      const task = await getPopulatedTask({ taskId: ids[0] });
      const taskActivitydate = dayjs(task?.activityDate).format('DD-MM-YYYY');

      const description = `${assignedBody.firstName} ${assignedBody.lastName} assigned you multiple tasks due on ${taskActivitydate}`;

      await createNotification(
        {
          title: 'Multiple Tasks Assigned',
          description,
          userType: UserType.SELF,
          user: getObjectId(filteredUpdateData.assignedTo as string),
          status: NotificationStatus.SEND,
          notificationType: NotificationType.ALERT,
        },
        {
          screenType: 'Tasks_List',
          id: null,
        },
      );
    }

    // Handle notifications for status changes to completed
    if (filteredUpdateData.status === TaskStatus.COMPLETED) {
      // Update associated activities to completed
      const activities = await Activity.find({
        task: { $in: ids },
        company: updateData.companyId,
      })
        .select('_id')
        .lean();

      if (activities.length > 0) {
        // Update each activity individually
        await Promise.all(
          activities.map((activity) =>
            updateActivityService(activity._id.toString(), {
              completionNote: updateData.notes,
              status: ActivityStatus.COMPLETED,
            }),
          ),
        );

        const activityIds = activities.map((a) => a._id.toString());

        await ActivityRemainder.updateMany(
          { activityId: { $in: activityIds } },
          { $set: { status: ActivityStatus.COMPLETED } },
        ).exec();
      }

      // Notify the user who completed the tasks
      await createNotification(
        {
          title: 'Multiple Tasks Completed',
          description: `${updatedTasks.length} task(s) marked as completed`,
          userType: UserType.SELF,
          user: getObjectId(updateData.updatedBy as string),
          status: NotificationStatus.SEND,
        },
        {
          screenType: 'Tasks_List',
          id: null,
        },
      );
    }

    return updatedTasks as ITasksDoc[];
  } catch (err) {
    console.log('🚀 ~ bulkUpdateTasks ~ err:', err);
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      defaultStatus.INTERNAL_SERVER_ERROR,
      'Failed to bulk update tasks',
      true,
      '',
      TasksResponseCodes.TASKS_ERROR,
    );
  }
};

export const bulkDeleteTasks = async (
  taskIds: string[],
): Promise<{ deletedCount: number }> => {
  if (!taskIds || taskIds.length < 1)
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'At least one task ID is required',
      true,
      '',
      TasksResponseCodes.TASKS_ERROR,
    );

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    // First, find all activities associated with these tasks (before deletion)
    const activities = await Activity.find({ task: { $in: taskIds } })
      .select('_id')
      .lean();
    const activityIds = activities.map((activity) => activity._id.toString());

    // Delete the tasks themselves first (this validates each task)
    for (const taskId of taskIds) {
      await safeDeleteById(Tasks, taskId, TasksResponseCodes.TASKS_IN_USE);
    }

    // Only after all tasks are successfully deleted, delete associated activities and reminders
    if (activityIds.length > 0) {
      await ActivityRemainder.deleteMany({
        activityId: { $in: activityIds },
      }).exec();

      await Activity.deleteMany({ task: { $in: taskIds } }).exec();
    }

    await session.commitTransaction();
    return { deletedCount: taskIds.length };
  } catch (error) {
    await session.abortTransaction();
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      defaultStatus.INTERNAL_SERVER_ERROR,
      'Failed to bulk delete tasks',
      true,
      '',
      TasksResponseCodes.TASKS_ERROR,
    );
  } finally {
    session.endSession();
  }
};

export const queryTasksForExport = async (
  filter: Record<string, string> = {},
  accessCtx: TaskAccessCtx | null = null,
) => {
  try {
    const {
      search,
      status,
      activityType,
      contactId,
      leadId,
      assignedTo,
      companyId,
      activityDate,
      dueDateFrom,
      dueDateTo,
      taskIds,
    } = filter;

    const baseMatch: Record<string, unknown> = {};
    // if (status)
    //   baseMatch.status = status === 'all' ? { $ne: 'completed' } : status;

    // if (activityType && activityType !== 'all')
    //   baseMatch.activityType = activityType;

    // STATUS FILTER
    if (status && typeof status === 'string') {
      if (status === 'all') {
        baseMatch.status = { $ne: 'completed' };
      } else if (status.includes(',')) {
        baseMatch.status = {
          $in: status.split(',').map((s) => s.trim()),
        };
      } else {
        baseMatch.status = status;
      }
    }

    // ACTIVITY TYPE FILTER
    if (activityType && typeof activityType === 'string') {
      if (activityType !== 'all') {
        if (activityType.includes(',')) {
          baseMatch.activityType = {
            $in: activityType.split(',').map((t) => t.trim()),
          };
        } else {
          baseMatch.activityType = activityType;
        }
      }
    }

    if (contactId) baseMatch.contactId = getObjectId(contactId);
    if (companyId) baseMatch.companyId = getObjectId(companyId);
    if (leadId) baseMatch.leadId = getObjectId(leadId);
    if (assignedTo && typeof assignedTo === 'string') {
      if (assignedTo.includes(',')) {
        baseMatch.assignedTo = {
          $in: assignedTo.split(',').map((id) => getObjectId(id.trim())),
        };
      } else {
        baseMatch.assignedTo = getObjectId(assignedTo);
      }
    }
    // console.log("tasks assignes",JSON.stringify(baseMatch.assignedTo,null,2))

    // Add taskIds filter if provided
    if (taskIds) {
      const idsArray = Array.isArray(taskIds) ? taskIds : taskIds.split(',');
      baseMatch._id = { $in: idsArray.map((id: string) => getObjectId(id)) };
    }

    // Project visibility — admins pass `null` and the helper short-circuits.
    applyTaskVisibilityFilter(baseMatch, accessCtx);

    const pipeline: PipelineStage[] = [
      { $match: baseMatch },

      {
        $lookup: {
          from: 'contacts',
          localField: 'contactId',
          foreignField: '_id',
          as: 'directContact',
        },
      },
      {
        $unwind: {
          path: '$directContact',
          preserveNullAndEmptyArrays: true,
        },
      },

      {
        $lookup: {
          from: 'leads',
          localField: 'leadId',
          foreignField: '_id',
          as: 'leadDoc',
        },
      },
      {
        $unwind: {
          path: '$leadDoc',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $lookup: {
          from: 'contacts',
          localField: 'leadDoc.contact',
          foreignField: '_id',
          as: 'leadContact',
        },
      },
      {
        $unwind: {
          path: '$leadContact',
          preserveNullAndEmptyArrays: true,
        },
      },

      {
        $addFields: {
          contact: {
            $ifNull: ['$directContact', '$leadContact'],
          },
        },
      },

      ...[
        { from: 'users', localField: 'assignedTo', as: 'assignedUser' },
        { from: 'users', localField: 'createdBy', as: 'createdByUser' },
      ].flatMap(({ from, localField, as }) => [
        {
          $lookup: { from, localField, foreignField: '_id', as },
        },
        {
          $unwind: { path: `$${as}`, preserveNullAndEmptyArrays: true },
        },
      ]),
      {
        // Populate locality / city / state inline so the /tasks
        // Preference column can render the project's location the
        // same way /leads does. Sub-pipeline runs once per matched
        // project doc.
        $lookup: {
          from: 'projects',
          localField: 'project',
          foreignField: '_id',
          as: 'taskProjectDoc',
          pipeline: [
            {
              $lookup: {
                from: 'areas',
                localField: 'locality',
                foreignField: '_id',
                as: 'locality',
              },
            },
            { $unwind: { path: '$locality', preserveNullAndEmptyArrays: true } },
            {
              $lookup: {
                from: 'cities',
                localField: 'city',
                foreignField: '_id',
                as: 'city',
              },
            },
            { $unwind: { path: '$city', preserveNullAndEmptyArrays: true } },
            {
              $lookup: {
                from: 'states',
                localField: 'state',
                foreignField: '_id',
                as: 'state',
              },
            },
            { $unwind: { path: '$state', preserveNullAndEmptyArrays: true } },
          ],
        },
      },
      {
        $unwind: {
          path: '$taskProjectDoc',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $addFields: {
          'leadDoc.projectObjectId': {
            $cond: {
              if: { $ne: ['$leadDoc.project', null] },
              then: { $toObjectId: { $toString: '$leadDoc.project' } },
              else: null,
            },
          },
          'leadDoc.unitObjectId': {
            $cond: {
              if: { $ne: ['$leadDoc.unit', null] },
              then: { $toObjectId: { $toString: '$leadDoc.unit' } },
              else: null,
            },
          },
        },
      },
      {
        // Same locality/city/state population as taskProjectDoc above —
        // ensures the $ifNull fallback in the $project block carries a
        // location regardless of which project source won.
        $lookup: {
          from: 'projects',
          localField: 'leadDoc.projectObjectId',
          foreignField: '_id',
          as: 'projectDoc',
          pipeline: [
            {
              $lookup: {
                from: 'areas',
                localField: 'locality',
                foreignField: '_id',
                as: 'locality',
              },
            },
            { $unwind: { path: '$locality', preserveNullAndEmptyArrays: true } },
            {
              $lookup: {
                from: 'cities',
                localField: 'city',
                foreignField: '_id',
                as: 'city',
              },
            },
            { $unwind: { path: '$city', preserveNullAndEmptyArrays: true } },
            {
              $lookup: {
                from: 'states',
                localField: 'state',
                foreignField: '_id',
                as: 'state',
              },
            },
            { $unwind: { path: '$state', preserveNullAndEmptyArrays: true } },
          ],
        },
      },
      { $unwind: { path: '$projectDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'units',
          localField: 'leadDoc.unitObjectId',
          foreignField: '_id',
          as: 'unitDoc',
        },
      },
      { $unwind: { path: '$unitDoc', preserveNullAndEmptyArrays: true } },
      // Add task's own unit lookup
      {
        $lookup: {
          from: 'units',
          localField: 'unit',
          foreignField: '_id',
          as: 'taskUnitDoc',
        },
      },
      { $unwind: { path: '$taskUnitDoc', preserveNullAndEmptyArrays: true } },
      // Add property lookup for site-visit tasks
      {
        $lookup: {
          from: 'individualproperties',
          localField: 'property',
          foreignField: '_id',
          as: 'propertyDoc',
        },
      },
      { $unwind: { path: '$propertyDoc', preserveNullAndEmptyArrays: true } },
      {
        $addFields: {
          property: {
            $ifNull: ['$propertyDoc', null],
          },
        },
      },
      {
        $lookup: {
          from: 'sources',
          localField: 'leadDoc.source',
          foreignField: '_id',
          as: 'contactSourceDoc',
        },
      },
      {
        $unwind: {
          path: '$contactSourceDoc',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $addFields: {
          'contact.source': {
            id: '$contactSourceDoc._id',
            name: '$contactSourceDoc.name',
          },
        },
      },
      {
        $lookup: {
          from: 'configurations',
          localField: 'leadDoc.configuration',
          foreignField: '_id',
          as: 'configurationDoc',
        },
      },
      {
        $lookup: {
          from: 'localities',
          localField: 'leadDoc.preferredLocalities',
          foreignField: '_id',
          as: 'localityDoc',
        },
      },
    ];

    if (search && search.trim()) {
      const term = escapeRegex(search.trim());
      const parts = term.split(/\s+/);

      if (parts.length === 1) {
        pipeline.push({
          $match: {
            $or: [
              { 'contact.firstName': { $regex: parts[0], $options: 'i' } },
              { 'contact.lastName': { $regex: parts[0], $options: 'i' } },
            ],
          },
        });
      } else {
        const regexStr = parts.join('.*');
        pipeline.push({
          $match: {
            $expr: {
              $regexMatch: {
                input: {
                  $concat: ['$contact.firstName', ' ', '$contact.lastName'],
                },
                regex: regexStr,
                options: 'i',
              },
            },
          },
        });
      }
    }

    if (activityDate)
      pipeline.push({
        $match: {
          $expr: {
            $eq: [
              { $dateToString: { format: '%d-%m-%Y', date: '$activityDate' } },
              activityDate,
            ],
          },
        },
      });

    if (dueDateFrom || dueDateTo) {
      const dateFilter: any = {};
      if (dueDateFrom) dateFilter.$gte = new Date(dueDateFrom);
      if (dueDateTo) dateFilter.$lte = new Date(dueDateTo);
      pipeline.push({
        $match: {
          activityDate: dateFilter,
        },
      });
    }

    pipeline.push({
      $project: {
        _id: 1,
        activityType: 1,
        activityDate: 1,
        notes: 1,
        callStatus: 1,
        location: 1,
        activityName: 1,
        status: 1,
        companyId: 1,

        'contact.id': '$contact._id',
        'contact.firstName': '$contact.firstName',
        'contact.lastName': '$contact.lastName',
        'contact.phone': '$contact.phone',
        'contact.source.id': '$contact.source.id',
        'contact.source.name': '$contact.source.name',

        'assignedUser.id': '$assignedUser._id',
        'assignedUser.firstName': '$assignedUser.firstName',
        'assignedUser.lastName': '$assignedUser.lastName',
        'createdByUser.id': '$createdByUser._id',
        'createdByUser.firstName': '$createdByUser.firstName',
        'createdByUser.lastName': '$createdByUser.lastName',

        'project.id': {
          $ifNull: ['$taskProjectDoc._id', '$projectDoc._id'],
        },
        'project.projectName': {
          $ifNull: ['$taskProjectDoc.projectName', '$projectDoc.projectName'],
        },
        // Project's own location — read from whichever project doc
        // won the $ifNull above so the Preference column can render
        // "Project Name / Locality, City, State" like /leads does.
        'project.locality.name': {
          $ifNull: [
            '$taskProjectDoc.locality.name',
            '$projectDoc.locality.name',
          ],
        },
        'project.city.name': {
          $ifNull: ['$taskProjectDoc.city.name', '$projectDoc.city.name'],
        },
        'project.state.name': {
          $ifNull: ['$taskProjectDoc.state.name', '$projectDoc.state.name'],
        },

        'property.id': '$propertyDoc._id',
        'property.title': '$propertyDoc.title',
        'property.address': '$propertyDoc.address',

        'unit.id': {
          $ifNull: ['$taskUnitDoc._id', '$unitDoc._id'],
        },
        'unit.unitNumber': {
          $ifNull: ['$taskUnitDoc.unitNumber', '$unitDoc.unitNumber'],
        },

        configuration: '$configurationDoc.name',

        locality: '$localityDoc.name',

        leadScore: '$leadDoc.leadScore',
        leadId: 1,
        contactId: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    });

    const result = await Tasks.aggregate(pipeline);

    // Tasks that survived the filter via the assignee-exception (user owns
    // the task but the project itself is restricted) need their project
    // field swapped before the export hits the wire.
    redactRestrictedProjectsOnTasks(result, accessCtx);

    return result;
  } catch (_error) {
    throw new ApiError(
      defaultStatus.INTERNAL_SERVER_ERROR,
      'Failed to fetch tasks for export',
      true,
      '',
      TasksResponseCodes.TASKS_ERROR,
    );
  }
};

/** Lost-stage IDs for the tenant — mirrors lead list default exclusion. */
const getLostStageIds = async (
  companyId?: string | mongoose.Types.ObjectId | null,
): Promise<mongoose.Types.ObjectId[]> => {
  const stageQuery: Record<string, unknown> = {
    $or: [{ isLost: true }, { stageName: { $regex: /^lead\s*lost$/i } }],
  };
  if (companyId) {
    stageQuery.company = getObjectId(companyId);
  }

  const lostStages = await LeadStage.find(stageQuery).select('_id').lean();
  return lostStages.map((s) => getObjectId(s._id));
};

/**
 * After leadId lookup: also resolve stage via contact+company for tasks that
 * only store contactId, then drop rows in Lead Lost.
 */
const buildExcludeLeadLostPipelineStages = (
  lostStageIds: mongoose.Types.ObjectId[],
): PipelineStage[] => {
  if (!lostStageIds.length) return [];

  return [
    {
      $lookup: {
        from: 'leads',
        let: { cId: '$contactId', compId: '$companyId' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $ne: ['$$cId', null] },
                  { $eq: ['$contact', '$$cId'] },
                  { $eq: ['$company', '$$compId'] },
                ],
              },
            },
          },
          { $sort: { updatedAt: -1 } },
          { $limit: 1 },
        ],
        as: 'contactLeadDoc',
      },
    },
    {
      $addFields: {
        resolvedLeadStage: {
          $ifNull: [
            '$leadDoc.leadStage',
            { $arrayElemAt: ['$contactLeadDoc.leadStage', 0] },
          ],
        },
      },
    },
    {
      $match: {
        $or: [
          { resolvedLeadStage: { $exists: false } },
          { resolvedLeadStage: null },
          { resolvedLeadStage: { $nin: lostStageIds } },
        ],
      },
    },
  ];
};

// TODO: can optimised pipeline

export const queryTasks = async (
  filter: Record<string, string> = {},
  options = {},
  accessCtx: TaskAccessCtx | null = null,
  companyScopeId?: string | null,
) => {
  try {
    const {
      search,
      status,
      activityType,
      contactId,
      leadId,
      assignedTo,
      companyId,
      activityDate,
      dueDateFrom,
      dueDateTo,
    } = filter;

    const baseMatch: Record<string, unknown> = {};
    // if (status)
    //   baseMatch.status = status === 'all' ? { $ne: 'completed' } : status;

    // if (activityType && activityType !== 'all')
    //   baseMatch.activityType = activityType;

    //  STATUS FILTER
    if (status && typeof status === 'string') {
      if (status === 'all') {
        baseMatch.status = { $ne: 'completed' };
      } else if (status.includes(',')) {
        baseMatch.status = {
          $in: status.split(',').map((s) => s.trim()),
        };
      } else {
        baseMatch.status = status;
      }
    }

    //  ACTIVITY TYPE FILTER
    if (activityType && typeof activityType === 'string') {
      if (activityType !== 'all') {
        if (activityType.includes(',')) {
          baseMatch.activityType = {
            $in: activityType.split(',').map((t) => t.trim()),
          };
        } else {
          baseMatch.activityType = activityType;
        }
      }
    }

    if (contactId) baseMatch.contactId = getObjectId(contactId);
    if (companyId) baseMatch.companyId = getObjectId(companyId);
    if (leadId) baseMatch.leadId = getObjectId(leadId);
    if (assignedTo && typeof assignedTo === 'string') {
      if (assignedTo.includes(',')) {
        baseMatch.assignedTo = {
          $in: assignedTo.split(',').map((id) => getObjectId(id.trim())),
        };
      } else {
        baseMatch.assignedTo = getObjectId(assignedTo);
      }
    }

    // Project visibility — admins pass `null` and the helper short-circuits.
    applyTaskVisibilityFilter(baseMatch, accessCtx);

    const resolvedCompanyId = companyId || companyScopeId;
    const lostStageIds = await getLostStageIds(resolvedCompanyId);

    const pipeline: PipelineStage[] = [
      { $match: baseMatch },

      {
        $lookup: {
          from: 'contacts',
          localField: 'contactId',
          foreignField: '_id',
          as: 'directContact',
        },
      },
      {
        $unwind: {
          path: '$directContact',
          preserveNullAndEmptyArrays: true,
        },
      },

      {
        $lookup: {
          from: 'leads',
          localField: 'leadId',
          foreignField: '_id',
          as: 'leadDoc',
        },
      },
      {
        $unwind: {
          path: '$leadDoc',
          preserveNullAndEmptyArrays: true,
        },
      },
      ...buildExcludeLeadLostPipelineStages(lostStageIds),
      {
        $lookup: {
          from: 'contacts',
          localField: 'leadDoc.contact',
          foreignField: '_id',
          as: 'leadContact',
        },
      },
      {
        $unwind: {
          path: '$leadContact',
          preserveNullAndEmptyArrays: true,
        },
      },

      {
        $addFields: {
          contact: {
            $ifNull: ['$directContact', '$leadContact'],
          },
        },
      },

      ...[
        { from: 'users', localField: 'assignedTo', as: 'assignedUser' },
        { from: 'users', localField: 'createdBy', as: 'createdByUser' },
      ].flatMap(({ from, localField, as }) => [
        {
          $lookup: { from, localField, foreignField: '_id', as },
        },
        {
          $unwind: { path: `$${as}`, preserveNullAndEmptyArrays: true },
        },
      ]),
      {
        // Populate locality / city / state inline so the /tasks
        // Preference column can render the project's location the
        // same way /leads does. Sub-pipeline runs once per matched
        // project doc.
        $lookup: {
          from: 'projects',
          localField: 'project',
          foreignField: '_id',
          as: 'taskProjectDoc',
          pipeline: [
            {
              $lookup: {
                from: 'areas',
                localField: 'locality',
                foreignField: '_id',
                as: 'locality',
              },
            },
            { $unwind: { path: '$locality', preserveNullAndEmptyArrays: true } },
            {
              $lookup: {
                from: 'cities',
                localField: 'city',
                foreignField: '_id',
                as: 'city',
              },
            },
            { $unwind: { path: '$city', preserveNullAndEmptyArrays: true } },
            {
              $lookup: {
                from: 'states',
                localField: 'state',
                foreignField: '_id',
                as: 'state',
              },
            },
            { $unwind: { path: '$state', preserveNullAndEmptyArrays: true } },
          ],
        },
      },
      { $unwind: { path: '$taskProjectDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'individualproperties',
          localField: 'property',
          foreignField: '_id',
          as: 'taskPropertyDoc',
        },
      },
      { $unwind: { path: '$taskPropertyDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'units',
          localField: 'unit',
          foreignField: '_id',
          as: 'taskUnitDoc',
        },
      },
      { $unwind: { path: '$taskUnitDoc', preserveNullAndEmptyArrays: true } },
      {
        $addFields: {
          'leadDoc.projectObjectId': {
            $cond: {
              if: { $ne: ['$leadDoc.project', null] },
              then: { $toObjectId: { $toString: '$leadDoc.project' } },
              else: null,
            },
          },
          'leadDoc.unitObjectId': {
            $cond: {
              if: { $ne: ['$leadDoc.unit', null] },
              then: { $toObjectId: { $toString: '$leadDoc.unit' } },
              else: null,
            },
          },
        },
      },
      {
        // Same locality/city/state population as taskProjectDoc above —
        // ensures the $ifNull fallback in the $project block carries a
        // location regardless of which project source won.
        $lookup: {
          from: 'projects',
          localField: 'leadDoc.projectObjectId',
          foreignField: '_id',
          as: 'projectDoc',
          pipeline: [
            {
              $lookup: {
                from: 'areas',
                localField: 'locality',
                foreignField: '_id',
                as: 'locality',
              },
            },
            { $unwind: { path: '$locality', preserveNullAndEmptyArrays: true } },
            {
              $lookup: {
                from: 'cities',
                localField: 'city',
                foreignField: '_id',
                as: 'city',
              },
            },
            { $unwind: { path: '$city', preserveNullAndEmptyArrays: true } },
            {
              $lookup: {
                from: 'states',
                localField: 'state',
                foreignField: '_id',
                as: 'state',
              },
            },
            { $unwind: { path: '$state', preserveNullAndEmptyArrays: true } },
          ],
        },
      },
      { $unwind: { path: '$projectDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'units',
          localField: 'leadDoc.unitObjectId',
          foreignField: '_id',
          as: 'unitDoc',
        },
      },
      { $unwind: { path: '$unitDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'sources',
          localField: 'leadDoc.source',
          foreignField: '_id',
          as: 'contactSourceDoc',
        },
      },
      {
        $unwind: {
          path: '$contactSourceDoc',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $addFields: {
          'contact.source': {
            id: '$contactSourceDoc._id',
            name: '$contactSourceDoc.name',
          },
        },
      },
      {
        $lookup: {
          from: 'configurations',
          localField: 'leadDoc.configuration',
          foreignField: '_id',
          as: 'configurationDoc',
        },
      },
      {
        $lookup: {
          from: 'localities',
          localField: 'leadDoc.preferredLocalities',
          foreignField: '_id',
          as: 'localityDoc',
        },
      },
    ];

    if (search && search.trim()) {
      const term = escapeRegex(search.trim());
      const parts = term.split(/\s+/);

      if (parts.length === 1) {
        pipeline.push({
          $match: {
            $or: [
              { 'contact.firstName': { $regex: parts[0], $options: 'i' } },
              { 'contact.lastName': { $regex: parts[0], $options: 'i' } },
            ],
          },
        });
      } else {
        const regexStr = parts.join('.*');
        pipeline.push({
          $match: {
            $expr: {
              $regexMatch: {
                input: {
                  $concat: ['$contact.firstName', ' ', '$contact.lastName'],
                },
                regex: regexStr,
                options: 'i',
              },
            },
          },
        });
      }
    }

    if (activityDate)
      pipeline.push({
        $match: {
          $expr: {
            $eq: [
              { $dateToString: { format: '%d-%m-%Y', date: '$activityDate' } },
              activityDate,
            ],
          },
        },
      });

    if (dueDateFrom || dueDateTo) {
      const dateFilter: any = {};
      if (dueDateFrom) dateFilter.$gte = new Date(dueDateFrom);
      if (dueDateTo) dateFilter.$lte = new Date(dueDateTo);
      pipeline.push({
        $match: {
          activityDate: dateFilter,
        },
      });
    }

    pipeline.push({
      $project: {
        _id: 1,
        activityType: 1,
        activityDate: 1,
        notes: 1,
        callStatus: 1,
        location: 1,
        activityName: 1,
        status: 1,
        companyId: 1,

        'contact.id': '$contact._id',
        'contact.firstName': '$contact.firstName',
        'contact.lastName': '$contact.lastName',
        'contact.phone': '$contact.phone',
        'contact.source.id': '$contact.source.id',
        'contact.source.name': '$contact.source.name',

        'assignedUser.id': '$assignedUser._id',
        'assignedUser.firstName': '$assignedUser.firstName',
        'assignedUser.lastName': '$assignedUser.lastName',
        'createdByUser.id': '$createdByUser._id',
        'createdByUser.firstName': '$createdByUser.firstName',
        'createdByUser.lastName': '$createdByUser.lastName',

        'project.id': {
          $ifNull: ['$taskProjectDoc._id', '$projectDoc._id'],
        },
        'project.projectName': {
          $ifNull: ['$taskProjectDoc.projectName', '$projectDoc.projectName'],
        },
        // Project's own location — read from whichever project doc
        // won the $ifNull above so the Preference column can render
        // "Project Name / Locality, City, State" like /leads does.
        'project.locality.name': {
          $ifNull: [
            '$taskProjectDoc.locality.name',
            '$projectDoc.locality.name',
          ],
        },
        'project.city.name': {
          $ifNull: ['$taskProjectDoc.city.name', '$projectDoc.city.name'],
        },
        'project.state.name': {
          $ifNull: ['$taskProjectDoc.state.name', '$projectDoc.state.name'],
        },

        'property.id': '$taskPropertyDoc._id',
        'property.title': '$taskPropertyDoc.title',
        'property.address': '$taskPropertyDoc.address',

        'unit.id': {
          $ifNull: ['$taskUnitDoc._id', '$unitDoc._id'],
        },
        'unit.unitNumber': {
          $ifNull: ['$taskUnitDoc.unitNumber', '$unitDoc.unitNumber'],
        },

        configuration: '$configurationDoc.name',

        locality: '$localityDoc.name',

        leadScore: '$leadDoc.leadScore',
        leadId: 1,
        contactId: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    });

    const paged = await Tasks.paginate(
      {},
      { ...options, aggregation: pipeline },
    );

    // Post-fetch redaction for the assignee-exception rows — same shape
    // and reason as the lead path. Skipped entirely for admins because
    // accessCtx is null in that branch.
    const pagedAny = paged as unknown as {
      results?: Record<string, unknown>[];
    };
    if (pagedAny?.results) {
      redactRestrictedProjectsOnTasks(pagedAny.results, accessCtx);
    }

    return paged;
  } catch (_error) {
    throw new ApiError(
      defaultStatus.INTERNAL_SERVER_ERROR,
      'Failed to fetch tasks',
      true,
      '',
      TasksResponseCodes.TASKS_ERROR,
    );
  }
};
