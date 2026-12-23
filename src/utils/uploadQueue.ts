export type UploadItemStatus =
  | 'pending'
  | 'resizing'
  | 'uploading'
  | 'converting'
  | 'done'
  | 'error'
  | 'canceled';

export interface UploadedFileMeta {
  storageKey: string;
  thumbKey?: string;
  liveVideoKey?: string;
  fileType: 'photo' | 'video' | 'audio' | 'pdf' | 'html';
  mimeType: string;
  fileSize: number;
  width: number;
  height: number;
}

export interface UploadQueueItemLike {
  id: string;
  status: UploadItemStatus;
  progress: number;
  error?: string;
  stageLabel?: string;
  uploadedMeta?: UploadedFileMeta;
}

export interface QueueStats {
  total: number;
  done: number;
  failed: number;
  canceled: number;
  active: number;
  pending: number;
  retryable: number;
  allDone: boolean;
  canPublishReady: boolean;
  overallProgress: number;
}

const UPLOAD_ABORT_ERROR_NAME = 'UploadAbortError';

export function createUploadAbortError(message = 'Upload canceled'): Error {
  const err = new Error(message);
  err.name = UPLOAD_ABORT_ERROR_NAME;
  return err;
}

export function isUploadAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === UPLOAD_ABORT_ERROR_NAME || name === 'AbortError';
}

export function isActiveUploadStatus(status: UploadItemStatus): boolean {
  return status === 'resizing' || status === 'uploading' || status === 'converting';
}

export function isRetryableStatus(status: UploadItemStatus): boolean {
  return status === 'error' || status === 'canceled';
}

export function getQueueStats<T extends UploadQueueItemLike>(items: readonly T[]): QueueStats {
  let done = 0;
  let failed = 0;
  let canceled = 0;
  let active = 0;
  let pending = 0;
  let progressSum = 0;

  for (const item of items) {
    if (item.status === 'done') {
      done++;
      progressSum += 100;
    } else if (item.status === 'error') {
      failed++;
    } else if (item.status === 'canceled') {
      canceled++;
    } else if (isActiveUploadStatus(item.status)) {
      active++;
      progressSum += Math.max(0, Math.min(99, item.progress || 0));
    } else {
      pending++;
    }
  }

  const total = items.length;
  const retryable = failed + canceled;
  const allDone = total > 0 && done === total;
  const canPublishReady = done > 0 && active === 0;
  const overallProgress = total > 0 ? Math.round(progressSum / total) : 0;

  return {
    total,
    done,
    failed,
    canceled,
    active,
    pending,
    retryable,
    allDone,
    canPublishReady,
    overallProgress,
  };
}

/**
 * Only auto-publish when the batch was NOT manually canceled and every item
 * currently in the queue finished cleanly. If any item failed, was canceled,
 * or is still pending, keep the modal open so completed photos are preserved
 * and the user can retry failed items or choose to publish the ready ones.
 */
export function shouldAutoPublishAfterBatch<T extends UploadQueueItemLike>(
  items: readonly T[],
  wasBatchCanceled: boolean
): boolean {
  if (wasBatchCanceled) return false;
  const stats = getQueueStats(items);
  return stats.total > 0 && stats.done === stats.total;
}

/**
 * Returns uploaded metadata for every completed item in queue order,
 * assigning contiguous `position` indices (0..N-1) so partial publishes
 * or retried queues always have clean positions.
 */
export function collectCompletedFiles<T extends UploadQueueItemLike>(
  items: readonly T[]
): Array<UploadedFileMeta & { position: number; itemIndex: number; itemId: string }> {
  const result: Array<UploadedFileMeta & { position: number; itemIndex: number; itemId: string }> = [];
  items.forEach((item, idx) => {
    if (item.status === 'done' && item.uploadedMeta?.storageKey) {
      result.push({
        ...item.uploadedMeta,
        position: result.length,
        itemIndex: idx,
        itemId: item.id,
      });
    }
  });
  return result;
}

/**
 * Resets matching retryable (`error` / `canceled`) items back to `pending` so
 * they can be uploaded again, while strictly preserving every `done` item's
 * status, progress, and `uploadedMeta` so completed files are NEVER re-uploaded.
 */
export function prepareQueueForRun<T extends UploadQueueItemLike>(
  items: readonly T[],
  options: { onlyIds?: readonly string[]; includePending?: boolean } = {}
): { nextQueue: T[]; targetIds: Set<string> } {
  const { onlyIds, includePending = true } = options;
  const explicitSet = onlyIds && onlyIds.length > 0 ? new Set(onlyIds) : null;
  const targetIds = new Set<string>();

  const nextQueue = items.map((item) => {
    if (item.status === 'done' && item.uploadedMeta?.storageKey) {
      return item;
    }

    const targeted = explicitSet ? explicitSet.has(item.id) : true;
    if (!targeted) {
      return item;
    }

    if (isRetryableStatus(item.status)) {
      targetIds.add(item.id);
      return {
        ...item,
        status: 'pending' as UploadItemStatus,
        progress: 0,
        error: undefined,
        stageLabel: undefined,
      };
    }

    if (includePending && item.status === 'pending') {
      targetIds.add(item.id);
      return {
        ...item,
        error: undefined,
        stageLabel: undefined,
      };
    }

    return item;
  });

  return { nextQueue, targetIds };
}

/**
 * Marks active/pending items as canceled (for a single item or the whole batch)
 * while leaving every `done` item untouched.
 */
export function markItemsCanceled<T extends UploadQueueItemLike>(
  items: readonly T[],
  onlyId?: string
): T[] {
  return items.map((item) => {
    if (onlyId && item.id !== onlyId) return item;
    if (item.status === 'done') return item;
    if (isActiveUploadStatus(item.status) || (!onlyId && item.status === 'pending')) {
      return {
        ...item,
        status: 'canceled' as UploadItemStatus,
        progress: 0,
        stageLabel: undefined,
        error: 'Canceled',
      };
    }
    return item;
  });
}

export function inferMediaFileType(
  mimeType: string,
  serverFileType?: string
): 'photo' | 'video' | 'audio' | 'pdf' | 'html' {
  if (
    serverFileType === 'photo' ||
    serverFileType === 'video' ||
    serverFileType === 'audio' ||
    serverFileType === 'pdf' ||
    serverFileType === 'html'
  ) {
    return serverFileType;
  }
  const m = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m === 'application/pdf') return 'pdf';
  if (m === 'text/html') return 'html';
  return 'photo';
}

const MB_BYTES = 1024 * 1024;

/**
 * Picks optimal simultaneous file workers for the queue:
 * - Photo/small-clip batches upload 4 files in parallel (vastly faster multi-photo memories).
 * - Heavy video batches (> 40 MB) run 2 files in parallel so each video keeps parallel chunk streams saturated.
 */
export function chooseFileQueueConcurrency(
  items: ReadonlyArray<{ file?: { size?: number; type?: string } }>
): number {
  if (!items || items.length <= 1) return 1;
  let hasHeavyVideo = false;
  let hasMediumFile = false;
  for (const item of items) {
    const size = item.file?.size || 0;
    const isVideo = Boolean(item.file?.type?.startsWith('video/'));
    if (size >= 40 * MB_BYTES || (isVideo && size >= 16 * MB_BYTES)) {
      hasHeavyVideo = true;
      break;
    }
    if (size > 8 * MB_BYTES || isVideo) {
      hasMediumFile = true;
    }
  }
  if (hasHeavyVideo) return Math.min(2, items.length);
  if (hasMediumFile) return Math.min(3, items.length);
  return Math.min(4, items.length);
}
