import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseFileQueueConcurrency,
  collectCompletedFiles,
  createUploadAbortError,
  getQueueStats,
  inferMediaFileType,
  isActiveUploadStatus,
  isRetryableStatus,
  isUploadAbortError,
  markItemsCanceled,
  prepareQueueForRun,
  shouldAutoPublishAfterBatch,
  type UploadedFileMeta,
  type UploadQueueItemLike,
} from './uploadQueue';

function makeMeta(storageKey: string): UploadedFileMeta {
  return {
    storageKey,
    thumbKey: `thumb_${storageKey}`,
    fileType: 'photo',
    mimeType: 'image/jpeg',
    fileSize: 120_000,
    width: 1200,
    height: 800,
  };
}

test('createUploadAbortError and isUploadAbortError recognize abort errors only', () => {
  const abortErr = createUploadAbortError('Stopped by user');
  assert.equal(isUploadAbortError(abortErr), true);
  assert.equal(abortErr.message, 'Stopped by user');

  const domAbort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  assert.equal(isUploadAbortError(domAbort), true);

  assert.equal(isUploadAbortError(new Error('Network error')), false);
  assert.equal(isUploadAbortError(null), false);
  assert.equal(isUploadAbortError('canceled'), false);
});

test('getQueueStats summarizes mixed queue states accurately', () => {
  const items: UploadQueueItemLike[] = [
    { id: '1', status: 'done', progress: 100, uploadedMeta: makeMeta('k1') },
    { id: '2', status: 'uploading', progress: 50 },
    { id: '3', status: 'converting', progress: 60 },
    { id: '4', status: 'error', progress: 20, error: '500' },
    { id: '5', status: 'canceled', progress: 0, error: 'Canceled' },
    { id: '6', status: 'pending', progress: 0 },
  ];

  const stats = getQueueStats(items);
  assert.equal(stats.total, 6);
  assert.equal(stats.done, 1);
  assert.equal(stats.active, 2);
  assert.equal(stats.failed, 1);
  assert.equal(stats.canceled, 1);
  assert.equal(stats.pending, 1);
  assert.equal(stats.retryable, 2);
  assert.equal(stats.allDone, false);
  assert.equal(stats.canPublishReady, false); // active uploads still running
  assert.equal(stats.overallProgress, Math.round((100 + 50 + 60) / 6));
});

test('shouldAutoPublishAfterBatch prevents partial auto-publish when errors or cancellations occur', () => {
  const allDone: UploadQueueItemLike[] = [
    { id: '1', status: 'done', progress: 100, uploadedMeta: makeMeta('k1') },
    { id: '2', status: 'done', progress: 100, uploadedMeta: makeMeta('k2') },
  ];
  assert.equal(shouldAutoPublishAfterBatch(allDone, false), true);
  assert.equal(shouldAutoPublishAfterBatch(allDone, true), false);

  const partialFailure: UploadQueueItemLike[] = [
    { id: '1', status: 'done', progress: 100, uploadedMeta: makeMeta('k1') },
    { id: '2', status: 'error', progress: 15, error: 'Timeout' },
  ];
  assert.equal(shouldAutoPublishAfterBatch(partialFailure, false), false);

  const partialCanceled: UploadQueueItemLike[] = [
    { id: '1', status: 'done', progress: 100, uploadedMeta: makeMeta('k1') },
    { id: '2', status: 'canceled', progress: 0, error: 'Canceled' },
  ];
  assert.equal(shouldAutoPublishAfterBatch(partialCanceled, false), false);
});

test('prepareQueueForRun preserves done items and only targets failed/canceled/pending items', () => {
  const doneMeta = makeMeta('already-uploaded');
  const queue: UploadQueueItemLike[] = [
    { id: '1', status: 'done', progress: 100, uploadedMeta: doneMeta },
    { id: '2', status: 'error', progress: 40, error: 'Network dropped' },
    { id: '3', status: 'canceled', progress: 10, error: 'Canceled' },
    { id: '4', status: 'pending', progress: 0 },
  ];

  // Retry all retryable + pending
  const { nextQueue, targetIds } = prepareQueueForRun(queue);
  assert.deepEqual([...targetIds], ['2', '3', '4']);
  assert.equal(nextQueue[0].status, 'done');
  assert.equal(nextQueue[0].uploadedMeta, doneMeta);
  assert.equal(nextQueue[1].status, 'pending');
  assert.equal(nextQueue[1].error, undefined);
  assert.equal(nextQueue[2].status, 'pending');
  assert.equal(nextQueue[2].error, undefined);
  assert.equal(nextQueue[3].status, 'pending');

  // Retry single item only
  const single = prepareQueueForRun(queue, { onlyIds: ['2'], includePending: false });
  assert.deepEqual([...single.targetIds], ['2']);
  assert.equal(single.nextQueue[0].status, 'done');
  assert.equal(single.nextQueue[1].status, 'pending');
  assert.equal(single.nextQueue[2].status, 'canceled');
  assert.equal(single.nextQueue[3].status, 'pending');
});

test('markItemsCanceled cancels active items without discarding done items', () => {
  const doneMeta = makeMeta('saved-1');
  const queue: UploadQueueItemLike[] = [
    { id: '1', status: 'done', progress: 100, uploadedMeta: doneMeta },
    { id: '2', status: 'uploading', progress: 35, stageLabel: 'Uploading…' },
    { id: '3', status: 'converting', progress: 55, stageLabel: 'Converting…' },
    { id: '4', status: 'pending', progress: 0 },
  ];

  // Single-item cancel only touches item 2
  const singleCanceled = markItemsCanceled(queue, '2');
  assert.equal(singleCanceled[0].status, 'done');
  assert.equal(singleCanceled[1].status, 'canceled');
  assert.equal(singleCanceled[1].error, 'Canceled');
  assert.equal(singleCanceled[2].status, 'converting');
  assert.equal(singleCanceled[3].status, 'pending');

  // Batch cancel touches uploading/converting/pending but keeps item 1 done!
  const allCanceled = markItemsCanceled(queue);
  assert.equal(allCanceled[0].status, 'done');
  assert.equal(allCanceled[0].uploadedMeta, doneMeta);
  assert.equal(allCanceled[1].status, 'canceled');
  assert.equal(allCanceled[2].status, 'canceled');
  assert.equal(allCanceled[3].status, 'canceled');
});

test('collectCompletedFiles returns contiguous positions for ready items only', () => {
  const queue: UploadQueueItemLike[] = [
    { id: 'a', status: 'done', progress: 100, uploadedMeta: makeMeta('k-a') },
    { id: 'b', status: 'error', progress: 0, error: 'Failed' },
    { id: 'c', status: 'done', progress: 100, uploadedMeta: makeMeta('k-c') },
  ];

  const completed = collectCompletedFiles(queue);
  assert.equal(completed.length, 2);
  assert.equal(completed[0].storageKey, 'k-a');
  assert.equal(completed[0].position, 0);
  assert.equal(completed[0].itemIndex, 0);
  assert.equal(completed[1].storageKey, 'k-c');
  assert.equal(completed[1].position, 1);
  assert.equal(completed[1].itemIndex, 2);
});

test('status predicates and inferMediaFileType handle all media types', () => {
  assert.equal(isActiveUploadStatus('resizing'), true);
  assert.equal(isActiveUploadStatus('uploading'), true);
  assert.equal(isActiveUploadStatus('converting'), true);
  assert.equal(isActiveUploadStatus('done'), false);
  assert.equal(isRetryableStatus('error'), true);
  assert.equal(isRetryableStatus('canceled'), true);
  assert.equal(isRetryableStatus('pending'), false);

  assert.equal(inferMediaFileType('image/heic', 'photo'), 'photo');
  assert.equal(inferMediaFileType('video/mp4'), 'video');
  assert.equal(inferMediaFileType('audio/mpeg'), 'audio');
  assert.equal(inferMediaFileType('image/png'), 'photo');
});

test('chooseFileQueueConcurrency scales up for photo batches and protects bandwidth for heavy videos', () => {
  const photos = Array.from({ length: 6 }, () => ({
    file: { size: 3 * 1024 * 1024, type: 'image/jpeg' },
  }));
  assert.equal(chooseFileQueueConcurrency(photos), 4);

  const mixed = [
    { file: { size: 4 * 1024 * 1024, type: 'image/jpeg' } },
    { file: { size: 10 * 1024 * 1024, type: 'video/mp4' } },
    { file: { size: 3 * 1024 * 1024, type: 'image/jpeg' } },
    { file: { size: 12 * 1024 * 1024, type: 'video/mp4' } },
  ];
  assert.equal(chooseFileQueueConcurrency(mixed), 3);
  assert.equal(chooseFileQueueConcurrency(mixed.slice(0, 2)), 2);

  const heavyVideo = [
    { file: { size: 3 * 1024 * 1024, type: 'image/jpeg' } },
    { file: { size: 55 * 1024 * 1024, type: 'video/mp4' } },
    { file: { size: 65 * 1024 * 1024, type: 'video/quicktime' } },
  ];
  assert.equal(chooseFileQueueConcurrency(heavyVideo), 2);
  assert.equal(chooseFileQueueConcurrency([photos[0]]), 1);
});
