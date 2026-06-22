/* eslint-disable camelcase */
import mongoose, { Types } from 'mongoose';

import {
  IProjectDoc,
  IProjectFilter,
  IUnitDoc,
  NewCreatedProject,
  PopulatedProject,
  UpdateProjectBody,
} from '@/modules/project/project.interface';
import { ApiError } from '@/shared/utils/errors';
import { PaginateOptions } from '@/shared/utils/plugins/paginate/paginate';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import {
  buildSearchPipeline,
  findSimilarProjects,
  normalizeSearchQuery,
  processFilter,
} from './project.constant';
import IndividualProperties from '@/modules/individualProperties/individualProperties.model.js';
import Project from './project.model';
import { parsePopulateString, removeBlankKeys } from '@/shared/utils';
import { safeDeleteById } from '@/shared/utils/guard/ref-guard';
import Unit from './unit/unit.model';
import { createNotification } from '../notification/notification.service';
import { getObjectId, safeFallbackValues } from '@/shared/utils/commonHelper';
import {
  NotificationStatus,
  UserType,
} from '../notification/notification.constant';
import { Team } from '../teams/teams.model';
import { Lead } from '../lead/lead.model';
import { LeadInterestType } from '@/shared/constants/enum.constant';
import { ensureDefaultGstCharge } from '@/modules/projectCharge/projectCharge.service';

const { ProjectResponseCodes } = responseCodes;

const TERMINAL_STAGE_NAMES = [
  'Lead Won',
  'Lead Lost',
  'lead won',
  'lead lost',
] as const;

/** Active leads linked to a project via shortlistedProject or buy lead `project`. */
const getActiveLeadCountByProjectIds = async (
  projectIds: Types.ObjectId[],
): Promise<Map<string, number>> => {
  const map = new Map<string, number>();
  if (!projectIds.length) return map;

  const rows = await Lead.aggregate([
    {
      $match: {
        $or: [
          { shortlistedProject: { $in: projectIds } },
          {
            $and: [
              { interestType: LeadInterestType.BUY },
              { project: { $in: projectIds } },
            ],
          },
        ],
      },
    },
    {
      $lookup: {
        from: 'leadstages',
        localField: 'leadStage',
        foreignField: '_id',
        as: '_stage',
      },
    },
    { $unwind: { path: '$_stage', preserveNullAndEmptyArrays: true } },
    {
      $match: {
        $or: [
          { _stage: null },
          { '_stage.stageName': { $nin: [...TERMINAL_STAGE_NAMES] } },
        ],
      },
    },
    {
      $addFields: {
        buyProjectArray: {
          $cond: [
            {
              $and: [
                { $eq: ['$interestType', LeadInterestType.BUY] },
                { $ne: [{ $ifNull: ['$project', null] }, null] },
              ],
            },
            ['$project'],
            [],
          ],
        },
      },
    },
    {
      $addFields: {
        projectLinks: {
          $setUnion: [{ $ifNull: ['$shortlistedProject', []] }, '$buyProjectArray'],
        },
      },
    },
    { $unwind: '$projectLinks' },
    { $match: { projectLinks: { $in: projectIds } } },
    { $group: { _id: '$projectLinks', activeLeads: { $sum: 1 } } },
  ]);

  for (const row of rows) {
    if (row._id) map.set(String(row._id), row.activeLeads);
  }
  return map;
};

const attachActiveLeadsToProjectResults = async (results: unknown[]) => {
  if (!Array.isArray(results) || !results.length) return;

  const ids = results
    .map((r: any) => r?._id ?? r?.id)
    .filter(Boolean)
    .map((id) => getObjectId(id));

  if (!ids.length) return;

  const counts = await getActiveLeadCountByProjectIds(ids);
  for (const r of results as any[]) {
    const key = String(r._id ?? r.id);
    r.activeLeads = counts.get(key) ?? 0;
  }
};

/**
 * Builds a visibility filter query for projects
 * @param userId - Current user ObjectId
 * @param userTeams - Array of user's team ObjectIds
 * @returns MongoDB query object for visibility filtering
 */
const buildVisibilityQuery = (
  userId?: Types.ObjectId,
  userTeams?: Types.ObjectId[],
  userType?: string,
): Record<string, unknown> => {
  // Admin + super-admin bypass: no filter at all. They see every project
  // in the company regardless of visibleToUsers / visibleToTeams.
  if (userType === UserType.ADMIN || userType === UserType.SUPERADMIN) {
    return {};
  }
  return {
    $or: [
      // "Wide open" default — both arrays empty AND the public flag is
      // true (or unset). If either array has entries, this branch fails
      // and the user must be on the explicit list (or be the creator).
      // The standalone `isPublicVisibility: true` branch is intentionally
      // gone: it caused users to keep seeing projects they had been
      // excluded from because the visibility writer never flipped the
      // flag (fixed 2026-05-12 alongside this rule change).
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
          {
            $or: [
              { isPublicVisibility: { $exists: false } },
              { isPublicVisibility: true },
            ],
          },
        ],
      },
      // User is in visibleToUsers list
      { visibleToUsers: userId },
      // User's team is in visibleToTeams list
      { visibleToTeams: { $in: userTeams || [] } },
      // Creator bypass — the user who created the project always retains
      // access even if an admin later restricted visibility to specific
      // users or teams that don't include them.
      ...(userId ? [{ createdBy: userId }] : []),
    ],
  };
};

export const createProject = async (
  data: NewCreatedProject,
): Promise<IProjectDoc | null> => {
  let project: IProjectDoc | null;

  try {
    if (data.team === undefined || (typeof data.team === 'string' && data.team === '')) {
      data.team = null as any;
    }

    if (data.projectName && !data.normalizedName)
      data.normalizedName = data.projectName.toLowerCase().trim();

    project = await Project.create(data);

    // Seed the default GST charge so the project's card appears on
    // /settings/project-charges immediately (operators previously had
    // to add at least one charge before the card surfaced). Wrapped in
    // try/catch so a charge-side failure can't tank project creation —
    // the charge can always be added later from the settings page.
    try {
      await ensureDefaultGstCharge({
        project: project._id as Types.ObjectId,
        companyId: project.companyId as Types.ObjectId,
        createdBy: data.createdBy as Types.ObjectId | undefined,
      });
    } catch (chargeErr) {
      console.warn(
        '[createProject] failed to seed default GST charge',
        chargeErr,
      );
    }

    const populatedProject = await Project.findById(project._id)
      .populate({
        path: 'propertyType',
        select: 'name',
      })
      .lean<PopulatedProject>();

    const teamLead = await Team.findOne({
      $or: [
        { members: getObjectId(data.createdBy) },
        { lead: getObjectId(data.createdBy) },
      ],
    }).lean();

    const appRedirect = {
      screenType: 'Project_Details',
      id: project._id as Types.ObjectId,
    };

    if (
      teamLead &&
      teamLead?._id &&
      teamLead?.lead &&
      project?.isDraft === false
    )
      // send notification to Team manager and lead
      await createNotification(
        {
          title: 'New Project Added',
          description: `${safeFallbackValues(populatedProject?.projectName, 'Project')} is now live. Type: ${safeFallbackValues(
            populatedProject?.propertyType?.name,
          )}, Status: ${safeFallbackValues(populatedProject?.status)}`,
          userType: UserType.SELF,
          user: teamLead.lead as Types.ObjectId,
          status: NotificationStatus.SEND,
        },
        appRedirect,
      );
  } catch (error) {
    if (error.code === 11000)
      throw new ApiError(
        defaultStatus.FOUND,
        'Project with this name already exists',
        true,
        '',
        ProjectResponseCodes.PROJECT_DUPLICATE,
      );

    throw new ApiError(
      defaultStatus.OK,
      'Failed to create project',
      true,
      '',
      ProjectResponseCodes.PROJECT_ERROR,
    );
  }

  return project;
};

export const getProjectById = async (
  id: string,
  userId?: Types.ObjectId,
  userTeams?: Types.ObjectId[],
  userType?: string,
): Promise<IProjectDoc | null> => {
  const populateStr =
    'propertyType:name;subCategory:name;units;files;locality;paymentTerms;timelines;city:loc name;state:name;updatedBy:firstName email lastName createdAt updatedAt;amenities:name icon;createdBy:firstName email lastName createdAt updatedAt mediaUrls;companyId:name logo';
  const populateFields = parsePopulateString(populateStr);

  const query: any = { _id: id };

  // Add team-based access filter (backward compatibility)
  if (userTeams && userTeams.length > 0) {
    query.$or = [
      { team: { $in: userTeams } },
      { team: { $exists: false } },
      { team: null }
    ];
  } else {
    query.$or = [
      { team: { $exists: false } },
      { team: null }
    ];
  }

  // Add visibility filter (new feature)
  const visibilityQuery = buildVisibilityQuery(userId, userTeams, userType);
  Object.assign(query, visibilityQuery);

  const project = await Project.findOne(query).populate(populateFields);

  if (!project)
    throw new ApiError(
      defaultStatus.OK,
      'Project not found or access denied',
      true,
      '',
      ProjectResponseCodes.PROJECT_NOT_FOUND,
    );

  return project;
};

export const updateProject = async (
  id: Types.ObjectId,
  updateData: UpdateProjectBody,
  userId?: Types.ObjectId,
  userTeams?: Types.ObjectId[],
  userType?: string,
): Promise<IProjectDoc | null> => {
  let project: IProjectDoc | null;

  try {
    // If project rate changes, keep unit listing prices in sync.
    // Units are stored with `price` and the listing reads `Unit.price`.
    // We update only `available` units (strict) so `hold`/`sold` are untouched.
    const nextPricePerSqYardRaw = (updateData as any)?.pricePerSqYard;
    const nextPricePerSqYard =
      typeof nextPricePerSqYardRaw === 'number'
        ? nextPricePerSqYardRaw
        : nextPricePerSqYardRaw != null
          ? Number(nextPricePerSqYardRaw)
          : null;

    const finalUpdateData = removeBlankKeys(updateData, { removeWhitespace: true }); 

    const query: any = { _id: id };

    // Add team-based access filter (backward compatibility)
    if (userTeams && userTeams.length > 0) {
      query.$or = [
        { team: { $in: userTeams } },
        { team: { $exists: false } },
        { team: null }
      ];
    } else {
      query.$or = [
        { team: { $exists: false } },
        { team: null }
      ];
    }

    // Add visibility filter (new feature)
    const visibilityQuery = buildVisibilityQuery(userId, userTeams, userType);
    Object.assign(query, visibilityQuery);

    project = await Project.findOneAndUpdate(query, finalUpdateData, {
      new: true,
      runValidators: true,
    });

    if (nextPricePerSqYard != null && !Number.isNaN(nextPricePerSqYard)) {
      await Unit.updateMany(
        { project: id, status: 'available' },
        [
          {
            $set: {
              price: {
                $round: [{ $multiply: ['$size', nextPricePerSqYard] }, 0],
              },
            },
          },
        ],
      );
    }
  } catch (_error) {
    throw new ApiError(
      defaultStatus.OK,
      'Failed to update project',
      true,
      '',
      ProjectResponseCodes.PROJECT_ERROR,
    );
  }

  if (!project)
    throw new ApiError(
      defaultStatus.OK,
      'Project not found or access denied',
      true,
      '',
      ProjectResponseCodes.PROJECT_NOT_FOUND,
    );

  return project;
};

export const updateProjectAmenities = async (
  id: Types.ObjectId,
  amenities: Types.ObjectId[],
): Promise<IProjectDoc | null> => {
  let project: IProjectDoc | null;

  try {
    project = await Project.findByIdAndUpdate(
      id,
      { amenities },
      {
        new: true,
        runValidators: false,
      },
    );
  } catch (_error) {
    console.log('🚀 ~ _error:', _error);
    throw new ApiError(
      defaultStatus.OK,
      'Failed to update project amenities',
      true,
      '',
      ProjectResponseCodes.PROJECT_ERROR,
    );
  }

  if (!project)
    throw new ApiError(
      defaultStatus.OK,
      'Project not found',
      true,
      '',
      ProjectResponseCodes.PROJECT_NOT_FOUND,
    );

  return project;
};

export const deleteProject = async (
  id: string,
  userId?: Types.ObjectId,
  userTeams?: Types.ObjectId[],
  userType?: string,
): Promise<boolean> => {
  try {
    const query: any = { _id: id };

    // Add team-based access filter (backward compatibility)
    if (userTeams && userTeams.length > 0) {
      query.$or = [
        { team: { $in: userTeams } },
        { team: { $exists: false } },
        { team: null }
      ];
    } else {
      query.$or = [
        { team: { $exists: false } },
        { team: null }
      ];
    }

    // Add visibility filter (new feature)
    const visibilityQuery = buildVisibilityQuery(userId, userTeams, userType);
    Object.assign(query, visibilityQuery);

    const project = await Project.findOne(query);
    if (!project) {
      throw new ApiError(
        defaultStatus.OK,
        'Project not found or access denied',
        true,
        '',
        ProjectResponseCodes.PROJECT_NOT_FOUND,
      );
    }

    await safeDeleteById(Project, id, ProjectResponseCodes.PROJECT_IN_USE);
    return true;
  } catch (_error) {
    throw new ApiError(
      defaultStatus.OK,
      'Failed to delete project',
      true,
      '',
      ProjectResponseCodes.PROJECT_ERROR,
    );
  }
};

/**
 * Project ids referenced on individual properties for a company (may be
 * owned by another company — e.g. property created via global project list).
 */
export const getProjectIdsLinkedFromProperties = async (
  companyId: string | Types.ObjectId,
): Promise<Types.ObjectId[]> => {
  const cid = getObjectId(companyId);
  const ids = await IndividualProperties.distinct('project', {
    companyId: cid,
    project: { $ne: null },
  });
  return ids
    .filter((id) => id != null)
    .map((id) => getObjectId(id as Types.ObjectId | string));
};

/**
 * Expands list filter: owned projects (company + team + visibility) OR
 * projects linked from this company's individual properties.
 */
export const applyIncludeLinkedFromPropertiesFilter = (
  filter: Record<string, unknown>,
  linkedProjectIds: Types.ObjectId[],
): Record<string, unknown> => {
  const companyIdRaw = filter.companyId;
  const ownedCompanyId =
    typeof companyIdRaw === 'string'
      ? getObjectId(companyIdRaw)
      : (companyIdRaw as Types.ObjectId);

  const teamOr = filter.$or;
  const visibilityId = filter._id;

  const ownedBranch: Record<string, unknown> = {
    companyId: ownedCompanyId,
    ...(teamOr ? { $or: teamOr } : {}),
    ...(visibilityId ? { _id: visibilityId } : {}),
  };

  const next: Record<string, unknown> = { ...filter };
  delete next.companyId;
  delete next.$or;
  delete next._id;

  const scopeOr: Record<string, unknown>[] = [ownedBranch];
  if (linkedProjectIds.length > 0) {
    scopeOr.push({ _id: { $in: linkedProjectIds } });
  }

  const existingAnd = Array.isArray(next.$and) ? [...next.$and] : [];
  existingAnd.push({ $or: scopeOr });
  next.$and = existingAnd;

  return next;
};

export const queryProjects = async (
  filter: IProjectFilter = {},
  options: PaginateOptions = {},
) => {
  if (!options.fields)
    options.fields =
      'id projectName description propertyType pricePerSqYard minimumPricePerSqYard locality city possessionStatus status createdBy createdAt units hasBlockLayout mediaUrls';
  const updatedFilter = processFilter(filter as Record<string, unknown>);
  if (filter.search) {
    const searchValue = filter.search as string;

    const pipeline = buildSearchPipeline(
      filter as Record<string, unknown>,
      searchValue,
      options.fields as string,
    );

    const response = await Project.paginate(
      {},
      {
        ...options,
        aggregation: pipeline,
      },
    );
    await attachActiveLeadsToProjectResults(response.results);
    await enrichProjectsWithUnitsAndPayments(response.results);
    return response;
  }
  const response = await Project.paginate(updatedFilter, options);
  await attachActiveLeadsToProjectResults(response.results);
  await enrichProjectsWithUnitsAndPayments(response.results);
  return response;
};

const enrichProjectsWithUnitsAndPayments = async (projects: any[]) => {
  if (!projects || projects.length === 0) return;
  
  // Get project IDs
  const projectIds = projects.map((p) => getObjectId(p.id || p._id));
  
  // Fetch units with payment data for all projects in one query
  const unitsWithPayments = await Unit.aggregate([
    { $match: { project: { $in: projectIds } } },
    
    // Lookup booking
    {
      $lookup: {
        from: 'unitbookingorholds',
        let: { unitId: '$_id' },
        pipeline: [
          { $match: { $expr: { $eq: ['$unit', '$$unitId'] } } },
          { $sort: { createdAt: -1 } },
          { $limit: 1 },
        ],
        as: 'bookingArray',
      },
    },
    { $addFields: { booking: { $arrayElemAt: ['$bookingArray', 0] } } },
    
    // Lookup customer (exclude cancelled)
    {
      $lookup: {
        from: 'customers',
        let: { bookingId: '$booking._id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$unitBookingOrHold', '$$bookingId'] },
                  { $ne: ['$bookingStatus', 'cancelled'] },
                ],
              },
            },
          },
          { $limit: 1 },
        ],
        as: 'customerArray',
      },
    },
    { $addFields: { customer: { $arrayElemAt: ['$customerArray', 0] } } },
    
    // Lookup payments
    {
      $lookup: {
        from: 'customerpayments',
        let: { customerId: '$customer._id' },
        pipeline: [
          { $match: { $expr: { $eq: ['$customerId', '$$customerId'] } } },
        ],
        as: 'payments',
      },
    },
    
    // Add payment fields
    {
      $addFields: {
        paymentReceived: { $sum: '$payments.paidAmount' },
        paymentDue: {
          $subtract: [
            { $sum: '$payments.totalAmount' },
            { $sum: '$payments.paidAmount' },
          ],
        },
      },
    },
    
    // Clean up
    {
      $project: {
        bookingArray: 0,
        booking: 0,
        customerArray: 0,
        customer: 0,
        payments: 0,
      },
    },
  ]);
  
  // Group units by project ID
  const unitsByProjectId = new Map<string, any[]>();
  unitsWithPayments.forEach((unit: any) => {
    const pid = unit.project.toString();
    if (!unitsByProjectId.has(pid)) {
      unitsByProjectId.set(pid, []);
    }
    unitsByProjectId.get(pid)!.push(unit);
  });
  
  // Attach enriched units to each project
  projects.forEach((project) => {
    const pid = (project.id || project._id).toString();
    project.units = unitsByProjectId.get(pid) || [];
  });
};

export const searchProjectsWithAutocomplete = async (
  searchQuery: string,
  limit: number = 10,
  companyId?: Types.ObjectId,
  userId?: Types.ObjectId,
  userTeams?: Types.ObjectId[],
  userType?: string,
) => {
  try {
    const normalized = normalizeSearchQuery(searchQuery);

    const query: any = {
      companyId,
      $or: [
        { normalizedName: { $regex: normalized, $options: 'i' } },
        { projectName: { $regex: searchQuery, $options: 'i' } },
      ],
    };

    // Add team-based access filter (backward compatibility)
    if (userTeams && userTeams.length > 0) {
      query.$and = [
        {
          $or: [
            { team: { $in: userTeams } },
            { team: { $exists: false } },
            { team: null }
          ],
        },
      ];
    } else {
      query.$and = [
        {
          $or: [
            { team: { $exists: false } },
            { team: null }
          ],
        },
      ];
    }

    // Add visibility filter (new feature)
    const visibilityQuery = buildVisibilityQuery(userId, userTeams, userType);
    Object.assign(query, visibilityQuery);

    // Search for projects
    const projects = await Project.find(query)
      .select('projectName _id type')
      .limit(limit)
      .sort({ searchCount: -1, createdAt: -1 });

    if (projects.length > 0)
      await Project.updateMany(
        { _id: { $in: projects.map((p) => p._id) } },
        { $inc: { searchCount: 1 } },
      );

    const formattedProjects = projects.map((project) => ({
      value: project._id.toString(),
      label: project.projectName,
      type: project.type,
    }));

    return {
      data: formattedProjects,
      total: projects.length,
      query: searchQuery,
    };
  } catch (_error) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Failed to search projects',
      true,
      '',
      ProjectResponseCodes.PROJECT_ERROR,
    );
  }
};

const calculateUnitStats = async (units: IUnitDoc[], companyId?: Types.ObjectId) => {
  const totalUnits = units.length;

  const availableUnits = units.filter((u) => u.status === 'available').length;

  const soldUnits = units.filter((u) => u.status === 'sold').length;

  // Get actual payment data from customers instead of unit prices
  const unitIds = units.map((u) => u._id);
  
  const paymentStats = await mongoose.model('Customer').aggregate([
    {
      $match: {
        ...(companyId && { company: companyId }),
        unitBookingOrHold: { $exists: true, $ne: null },
        bookingStatus: { $ne: 'cancelled' },
      },
    },
    {
      $lookup: {
        from: 'unitbookingorholds',
        localField: 'unitBookingOrHold',
        foreignField: '_id',
        as: 'booking',
      },
    },
    { $unwind: '$booking' },
    {
      $match: {
        'booking.unit': { $in: unitIds },
      },
    },
    {
      $lookup: {
        from: 'customerpayments',
        localField: '_id',
        foreignField: 'customerId',
        as: 'payments',
      },
    },
    {
      $lookup: {
        from: 'units',
        localField: 'booking.unit',
        foreignField: '_id',
        as: 'unit',
      },
    },
    { $unwind: { path: '$unit', preserveNullAndEmptyArrays: true } },
    {
      $group: {
        _id: '$unit.status',
        totalPaid: { $sum: { $sum: '$payments.paidAmount' } },
        totalDue: {
          $sum: {
            $subtract: [
              { $sum: '$payments.totalAmount' },
              { $sum: '$payments.paidAmount' },
            ],
          },
        },
      },
    },
  ]);
  
  const soldStats = paymentStats.find((s) => s._id === 'sold') || { totalPaid: 0, totalDue: 0 };
  const holdStats = paymentStats.find((s) => s._id === 'hold') || { totalPaid: 0, totalDue: 0 };

  const paymentReceived = soldStats.totalPaid  + holdStats.totalPaid;
  const paymentReceivable = soldStats.totalDue + holdStats.totalDue;

  return {
    totalUnits,
    availableUnits,
    soldUnits,
    paymentReceived,
    paymentReceivable,
  };
};

export const projectAnalytics = async (
  companyId?: Types.ObjectId,
  userId?: Types.ObjectId,
  userTeams?: Types.ObjectId[],
  userType?: string,
) => {
  // Step 1: Find all projects for this company, scoped by visibility.
  // Admin / super-admin sees every project; non-admins see only the
  // projects they've been granted access to (matches Q7 — reports
  // respect visibility, no special bucket for restricted projects).
  const baseMatch: Record<string, unknown> = companyId ? { companyId } : {};
  const visibilityQuery = buildVisibilityQuery(userId, userTeams, userType);
  Object.assign(baseMatch, visibilityQuery);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const projects: any[] = await Project.find(baseMatch).lean();

  if (!projects.length)
    return {
      totalProjects: 0,
      totalUnits: 0,
      availableUnits: 0,
      soldUnits: 0,
      statusCounts: {
        under_construction: 0,
        possession_soon: 0,
        ready_possession: 0,
        launch: 0,
      },
      totalActiveLeads: 0,
      totalPaymentReceivable: 0,
      totalPaymentReceived: 0,
      totalProjectValue: 0,
    };

  // Step 2: Collect project IDs
  const projectIds = projects.map((p) => p._id);

  // Step 3: Fetch all units for these projects
  const units: IUnitDoc[] = await Unit.find({
    project: { $in: projectIds },
  }).lean();

  // Step 4: Calculate unit stats
  const {
    totalUnits,
    availableUnits,
    soldUnits,
    paymentReceived,
    paymentReceivable,
  } = await calculateUnitStats(units, companyId);

  // Step 5: Status counts
  const statusCounts = projects.reduce(
    (acc, project) => {
      acc[project.status] = (acc[project.status] || 0) + 1;
      return acc;
    },
    {
      under_construction: 0,
      possession_soon: 0,
      ready_possession: 0,
      launch: 0,
    } as Record<IProjectDoc['status'], number>,
  );

  const activeLeadsAgg = await Lead.aggregate([
    {
      $match: {
        $or: [
          { shortlistedProject: { $in: projectIds } },
          {
            $and: [
              { interestType: LeadInterestType.BUY },
              { project: { $in: projectIds } },
            ],
          },
        ],
      },
    },
    {
      $lookup: {
        from: 'leadstages',
        localField: 'leadStage',
        foreignField: '_id',
        as: '_stage',
      },
    },
    { $unwind: { path: '$_stage', preserveNullAndEmptyArrays: true } },
    {
      $match: {
        $or: [
          { _stage: null },
          { '_stage.stageName': { $nin: [...TERMINAL_STAGE_NAMES] } },
        ],
      },
    },
    { $group: { _id: '$_id' } },
    { $count: 'total' },
  ]);
  const totalActiveLeads = activeLeadsAgg[0]?.total ?? 0;

  return {
    totalProjects: projects.length,
    totalUnits,
    availableUnits,
    soldUnits,
    statusCounts,
    totalActiveLeads,
    totalPaymentReceivable: paymentReceivable,
    totalPaymentReceived: paymentReceived,
    totalProjectValue: paymentReceivable + paymentReceived,
  };
};

export const createProjectFromSearch = async (
  searchQuery: string,
  userId: Types.ObjectId,
  companyId: Types.ObjectId,
  location?: { area?: string; city?: string; state?: string },
) => {
  try {
    const { exact } = await findSimilarProjects(searchQuery, location);

    if (exact)
      return {
        data: {
          value: exact._id.toString(),
          label: exact.projectName,
          type: exact.type,
        },
        message: 'Existing project found',
      };

    const newProject = await Project.create({
      projectName: searchQuery,
      normalizedName: searchQuery.toLowerCase().trim(),
      createdBy: userId,
      companyId: companyId,
      isSystemGenerated: true,
      searchCount: 1,
      isDraft: true,
      locality: getObjectId(location?.area),
      city: getObjectId(location?.city),
      state: getObjectId(location?.state),
    });

    // Same default-GST seed as createProject — keeps the project-charges
    // page consistent regardless of which entry point created the
    // project. try/catch so a charge-side failure doesn't break the
    // search-typeahead UX.
    try {
      await ensureDefaultGstCharge({
        project: newProject._id as Types.ObjectId,
        companyId,
        createdBy: userId,
      });
    } catch (chargeErr) {
      console.warn(
        '[createProjectFromSearch] failed to seed default GST charge',
        chargeErr,
      );
    }

    return {
      data: {
        value: newProject._id.toString(),
        label: newProject.projectName,
        type: newProject.type,
      },
      message: 'New project created from search',
    };
  } catch (_error) {
    throw new ApiError(
      defaultStatus.OK,
      'Failed to create project from search',
      true,
      '',
      ProjectResponseCodes.PROJECT_ERROR,
    );
  }
};

/**
 * Updates the visibility settings for a project
 * @param projectId - Project ObjectId
 * @param visibleToUsers - Array of user ObjectIds
 * @param visibleToTeams - Array of team ObjectIds
 * @returns Updated project
 */
export const updateProjectVisibility = async (
  projectId: Types.ObjectId,
  visibleToUsers: Types.ObjectId[],
  visibleToTeams: Types.ObjectId[],
): Promise<IProjectDoc | null> => {
  try {
    // 2026-05-12 fix: when an admin saves an explicit user/team list,
    // also flip `isPublicVisibility` so the project is no longer
    // matched by the public-flag branch of the visibility rule. Old
    // projects had `isPublicVisibility=true` from their schema default
    // and the writer used to leave it unchanged — yagnik was still
    // seeing projects he had been explicitly excluded from. If both
    // lists are empty, treat that as "back to wide open" and set the
    // flag to true so the rule's default branch matches.
    const hasExplicitList =
      (Array.isArray(visibleToUsers) && visibleToUsers.length > 0) ||
      (Array.isArray(visibleToTeams) && visibleToTeams.length > 0);
    const project = await Project.findByIdAndUpdate(
      projectId,
      {
        visibleToUsers,
        visibleToTeams,
        isPublicVisibility: !hasExplicitList,
      },
      { new: true, runValidators: true },
    );

    if (!project)
      throw new ApiError(
        defaultStatus.OK,
        'Project not found',
        true,
        '',
        ProjectResponseCodes.PROJECT_NOT_FOUND,
      );

    return project;
  } catch (_error) {
    throw new ApiError(
      defaultStatus.OK,
      'Failed to update project visibility',
      true,
      '',
      ProjectResponseCodes.PROJECT_ERROR,
    );
  }
};

/**
 * Updates the public visibility setting for multiple projects
 * @param projectIds - Array of project ObjectIds
 * @param isPublicVisibility - Boolean flag for visibility (true = public, false = private)
 * @returns Object with success and failed updates
 */
export const updateProjectsPublicVisibility = async (
  projectIds: string[],
  isPublicVisibility: boolean,
): Promise<{ updated: string[]; failed: { id: string; error: string }[] }> => {
  const updated: string[] = [];
  const failed: { id: string; error: string }[] = [];

  for (const projectId of projectIds) {
    try {
      await Project.findByIdAndUpdate(
        projectId,
        { isPublicVisibility },
        { new: true, runValidators: true },
      );
      updated.push(projectId);
    } catch (_error) {
      failed.push({ id: projectId, error: 'Failed to update visibility' });
    }
  }

  return { updated, failed };
};
