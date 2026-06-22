import httpStatus from 'http-status';

import ApiError from '@/shared/utils/errors/ApiError';

const VIDEO_EXTENSIONS = ['mp4', 'webm', 'ogg', 'mov', 'mkv'];
export const MAX_PROPERTY_MEDIA_FILES = 10;
export const MAX_PROPERTY_VIDEOS = 1;

export const getMediaUrlType = (url: string): 'image' | 'video' => {
  const extension = url.split('?')[0].split('.').pop()?.toLowerCase();
  return extension && VIDEO_EXTENSIONS.includes(extension) ? 'video' : 'image';
};

export const validatePropertyMediaUrls = (mediaUrls?: string[]): void => {
  if (!mediaUrls?.length) return;

  if (mediaUrls.length > MAX_PROPERTY_MEDIA_FILES) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      `Maximum ${MAX_PROPERTY_MEDIA_FILES} media files allowed per property`,
    );
  }

  const videoCount = mediaUrls.filter(
    (url) => getMediaUrlType(url) === 'video',
  ).length;

  if (videoCount > MAX_PROPERTY_VIDEOS) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'Only 1 video allowed per property',
    );
  }
};
