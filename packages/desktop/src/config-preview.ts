import type { XUnityPathReview } from '@indiedeck/core';

// A successful metadata lookup doesn't mean Windows will let the editor
// open a file. Keep the independent path review visible if the read fails.
export async function loadConfigPreview<T>(review: XUnityPathReview | undefined, read: () => Promise<T>) {
  if (review && !['matched', 'missing'].includes(review.status)) {
    return { translatorConfig: null, configReadFailed: false };
  }
  try {
    return { translatorConfig: await read(), configReadFailed: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (!review || !code || !['EACCES', 'EPERM', 'EBUSY', 'EIO', 'ENOENT', 'EISDIR', 'ENOTDIR', 'ELOOP', 'CONFIG_UNSAFE'].includes(code)) throw error;
    return { translatorConfig: null, configReadFailed: true };
  }
}
