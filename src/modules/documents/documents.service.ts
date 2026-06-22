import { Types } from 'mongoose';

import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import { Documents } from '@/modules/documents/documents.model';
import {
  DOCUMENT_PURPOSE,
  SCOPE,
  STATUS,
} from '@/modules/documents/documents.constant';

import responseCodes from '@/shared/utils/responseCode/responseCode';
import {
  NewCreatedDocuments,
  UpdateDocumentsBody,
} from '@/modules/documents/documents.interface';
import { getObjectId } from '@/shared/utils/commonHelper';
import { safeDeleteById } from '@/shared/utils/guard/ref-guard';

const { DocumentsResponseCodes } = responseCodes;

/**
 * Enforce the at-most-one-default rule per (companyId, project, purpose).
 *
 * When `data.isDefaultForPurpose === true`, find every other document in the
 * same company that:
 *   - shares this purpose,
 *   - overlaps any of the new document's projects (or both are
 *     ALL_PROJECTS scope, which "covers" any project),
 *   - is currently flagged as default,
 *   - is NOT the document we're updating (when `excludeId` is set).
 * Flip those off so this one becomes the new default.
 *
 * GENERAL purpose is exempt — defaulting only matters when automation needs
 * to pick a template. Two GENERAL templates can both be "default" without
 * meaning anything (and that's fine, because no automation looks at it).
 */
const flipExistingDefaultsForPurpose = async (data: {
  companyId: Types.ObjectId | string;
  purpose: DOCUMENT_PURPOSE | string;
  scope: SCOPE | string;
  projectIds?: (Types.ObjectId | string)[];
  excludeId?: Types.ObjectId | string;
}): Promise<void> => {
  if (
    !data.purpose ||
    data.purpose === DOCUMENT_PURPOSE.GENERAL ||
    !data.companyId
  ) {
    return;
  }

  // Project overlap: if the incoming doc is ALL_PROJECTS scope, it conflicts
  // with EVERY existing default for the same purpose. Otherwise it conflicts
  // only with defaults that share a project — or with ALL_PROJECTS-scoped
  // defaults (which apply to every project anyway).
  const conflictMatch: Record<string, unknown>[] = [
    { scope: SCOPE.ALL_PROJECTS },
  ];
  if (data.scope !== SCOPE.ALL_PROJECTS) {
    const projectObjectIds = (data.projectIds || [])
      .map((p) => {
        try {
          return getObjectId(p as any);
        } catch {
          return null;
        }
      })
      .filter(Boolean) as Types.ObjectId[];

    if (projectObjectIds.length > 0) {
      conflictMatch.push({
        scope: SCOPE.SPECIFIC_PROJECTS,
        projectIds: { $in: projectObjectIds },
      });
    }
  } else {
    // Incoming is ALL_PROJECTS — conflicts with every other published
    // default for the same purpose regardless of their scope.
    conflictMatch.push({ scope: SCOPE.SPECIFIC_PROJECTS });
  }

  const filter: Record<string, unknown> = {
    companyId: getObjectId(data.companyId as any),
    purpose: data.purpose,
    isDefaultForPurpose: true,
    $or: conflictMatch,
  };
  if (data.excludeId) {
    filter._id = { $ne: getObjectId(data.excludeId as any) };
  }

  await Documents.updateMany(filter, {
    $set: { isDefaultForPurpose: false },
  });
};

/**
 * Find the default published template for the given (companyId, projectId,
 * purpose). Returns null when none is configured — callers surface a clear
 * "no template configured" message in that case.
 *
 * Match order:
 *   1. SPECIFIC_PROJECTS template that includes this projectId AND is marked
 *      default (project-specific override wins).
 *   2. ALL_PROJECTS template marked default.
 *   3. Any project-specific template for that purpose (fallback if no
 *      default flagged but exactly one matching template exists).
 *   4. Any ALL_PROJECTS template for that purpose.
 */
export const findDefaultTemplateForPurpose = async ({
  companyId,
  projectId,
  purpose,
}: {
  companyId: string;
  projectId?: string;
  purpose: DOCUMENT_PURPOSE;
}) => {
  const baseFilter = {
    companyId: getObjectId(companyId as any),
    purpose,
    status: STATUS.PUBLISHED,
  };

  if (projectId) {
    const projectObjectId = (() => {
      try {
        return getObjectId(projectId as any);
      } catch {
        return null;
      }
    })();
    if (projectObjectId) {
      const specificDefault = await Documents.findOne({
        ...baseFilter,
        scope: SCOPE.SPECIFIC_PROJECTS,
        projectIds: projectObjectId,
        isDefaultForPurpose: true,
      });
      if (specificDefault) return specificDefault;
    }
  }

  const allProjectsDefault = await Documents.findOne({
    ...baseFilter,
    scope: SCOPE.ALL_PROJECTS,
    isDefaultForPurpose: true,
  });
  if (allProjectsDefault) return allProjectsDefault;

  // Fallbacks — if no default is flagged but a single template exists for
  // this purpose, use it. Project-specific match preferred over all-projects.
  if (projectId) {
    const projectObjectId = (() => {
      try {
        return getObjectId(projectId as any);
      } catch {
        return null;
      }
    })();
    if (projectObjectId) {
      const specificAny = await Documents.findOne({
        ...baseFilter,
        scope: SCOPE.SPECIFIC_PROJECTS,
        projectIds: projectObjectId,
      });
      if (specificAny) return specificAny;
    }
  }

  return Documents.findOne({
    ...baseFilter,
    scope: SCOPE.ALL_PROJECTS,
  });
};

export const createDocuments = async (
  data: NewCreatedDocuments,
): Promise<boolean> => {
  // If this template is being created as the new default for its purpose,
  // flip the existing default off first so we don't end up with two.
  if (data.isDefaultForPurpose) {
    await flipExistingDefaultsForPurpose({
      companyId: data.companyId,
      purpose: data.purpose,
      scope: data.scope,
      projectIds: data.projectIds as any,
    });
  }

  const documents = await Documents.create(data);

  if (!documents)
    throw new ApiError(
      defaultStatus.OK,
      'Failed to create documents',
      true,
      '',
      DocumentsResponseCodes.DOCUMENTS_ERROR,
    );

  return true;
};

export const getDocumentsById = async (id: string) => {
  const documents = await Documents.findById(id);
  if (!documents)
    throw new ApiError(
      defaultStatus.OK,
      'Documents not found',
      true,
      '',
      DocumentsResponseCodes.DOCUMENTS_NOT_FOUND,
    );

  return documents;
};

export const updateDocuments = async (
  id: string,
  updateData: UpdateDocumentsBody,
): Promise<boolean | null> => {
  try {
    // If the caller is flipping THIS template into the default for its
    // purpose, we need to know its (final) companyId / purpose / scope /
    // projectIds — they may be in the patch or only on the existing doc.
    if (updateData.isDefaultForPurpose === true) {
      const existing = await Documents.findById(getObjectId(id)).lean();
      if (!existing)
        throw new ApiError(
          defaultStatus.OK,
          'Documents not found',
          false,
          '',
          DocumentsResponseCodes.DOCUMENTS_NOT_FOUND,
        );

      await flipExistingDefaultsForPurpose({
        companyId: (updateData.companyId ?? existing.companyId) as any,
        purpose: (updateData.purpose ?? existing.purpose) as any,
        scope: (updateData.scope ?? existing.scope) as any,
        projectIds: (updateData.projectIds ?? existing.projectIds) as any,
        excludeId: id,
      });
    }

    const result = await Documents.updateOne(
      { _id: getObjectId(id) },
      { $set: updateData },
    );

    if (result.matchedCount === 0)
      throw new ApiError(
        defaultStatus.OK,
        'Documents not found',
        false,
        '',
        DocumentsResponseCodes.DOCUMENTS_NOT_FOUND,
      );

    return true;
  } catch (err: unknown) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      defaultStatus.OK,
      'Failed to update documents',
      true,
      '',
      DocumentsResponseCodes.DOCUMENTS_ERROR,
    );
  }
};

export const deleteDocuments = async (id: string): Promise<void> => {
  try {
    await safeDeleteById(
      Documents,
      id,
      DocumentsResponseCodes.DOCUMENTS_IN_USE,
    );
  } catch (err: unknown) {
    if (err instanceof ApiError) throw err;

    throw new ApiError(
      defaultStatus.OK,
      'Failed to delete documents',
      true,
      '',
      DocumentsResponseCodes.DOCUMENTS_ERROR,
    );
  }
};

export const queryDocuments = async (
  filter: Record<string, string> = {},
  options = {},
) => {
  const { search, project, status, companyId, purpose, ...rest } = filter;

  const query: Record<string, unknown> = {
    ...rest,
    ...(search && {
      name: { $regex: search, $options: 'i' },
    }),
    ...(status && {
      status,
    }),
    ...(companyId && {
      companyId: getObjectId(companyId),
    }),
    ...(purpose && {
      purpose,
    }),
  };

  if (project) {
    let projectObjectId;
    try {
      projectObjectId = getObjectId(project);
    } catch {
      projectObjectId = undefined;
    }

    const projectMatchOr: Record<string, unknown>[] = [
      { projectIds: project },
      { 'projectIds.id': project },
      { 'projectIds._id': project },
    ];

    if (projectObjectId) {
      projectMatchOr.push(
        { projectIds: projectObjectId },
        { 'projectIds.id': projectObjectId },
        { 'projectIds._id': projectObjectId },
      );
    }

    query.$or = [
      { scope: 'ALL_PROJECTS' },
      {
        scope: 'SPECIFIC_PROJECTS',
        $or: projectMatchOr,
      },
    ];

    if (process.env.NODE_ENV === 'development') {
      console.debug('[documents] queryDocuments project filter query:', query);
    }
  }

  return Documents.paginate(query, options);
};
