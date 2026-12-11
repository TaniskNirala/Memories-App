import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseChunkConcurrency,
  chooseChunkSize,
  computeChunkPlan,
  formatTransferProgress,
  getFileFingerprint,
  runResumableChunkedUpload,
  UploadHttpError,
  UploadStallError,
  type FileLike,
  type ResumableUploadTransport,
} from './resumableUpload.ts';
import { isUploadAbortError } from './uploadQueue.ts';

function makeFakeFile(name: string, size: number, type = 'video/mp4', lastModified = 1700000000000): FileLike {
  const buf = new Uint8Array(size);
  return {
    name,
    size,
    type,
    lastModified,
    slice(start = 0, end = size) {
      return new Blob([buf.subarray(start, end)], { type: 'application/octet-stream' });
    },
  };
}

test('chunk sizing, concurrency, fingerprint, and progress formatting behave accurately', () => {
  assert.equal(chooseChunkSize(5 * 1024 * 1024), 2 * 1024 * 1024);
  assert.equal(chooseChunkSize(120 * 1024 * 1024), 4 * 1024 * 1024);
  assert.equal(chooseChunkConcurrency(1, 1 * 1024 * 1024), 1);
  assert.equal(chooseChunkConcurrency(3, 6 * 1024 * 1024), 2);
  assert.equal(chooseChunkConcurrency(20, 80 * 1024 * 1024), 3);

  const plan = computeChunkPlan(5_000_000, 2_000_000, [0, 2]);
  assert.equal(plan.totalChunks, 3);
  assert.deepEqual(plan.missingIndices, [1]);
  assert.equal(plan.completedBytes, 3_000_000);

  assert.equal(getFileFingerprint({ name: 'a.mp4', size: 100, lastModified: 42 }), 'a.mp4::100::42');
  assert.match(formatTransferProgress(10 * 1024 * 1024, 50 * 1024 * 1024, 2.5 * 1024 * 1024), /10\.0 MB \/ 50\.0 MB · 2\.5 MB\/s/);
});

test('runResumableChunkedUpload resumes existing session and skips already-uploaded chunks', async () => {
  const file = makeFakeFile('trip.mp4', 6_000_000);
  const uploadedIndices: number[] = [];
  let createdCalled = false;

  const transport: ResumableUploadTransport = {
    async createSession() {
      createdCalled = true;
      return { sessionId: 'new-sess', chunkSize: 2_000_000, totalChunks: 3, receivedChunks: [] };
    },
    async getStatus(sid) {
      return {
        sessionId: sid,
        status: uploadedIndices.includes(2) ? 'done' : 'uploading',
        receivedChunks: [0, 1, ...uploadedIndices],
        totalChunks: 3,
        fileSize: 6_000_000,
        chunkSize: 2_000_000,
        result: uploadedIndices.includes(2) ? { success: true, storageKey: 'posts/u1/trip.mp4' } : undefined,
      };
    },
    async uploadChunk({ chunkIndex, blob, onChunkProgress }) {
      onChunkProgress(blob.size);
      uploadedIndices.push(chunkIndex);
      return { receivedChunks: [0, 1, ...uploadedIndices], receivedBytes: 6_000_000 };
    },
    async completeSession() {
      return { status: 'done', result: { success: true, storageKey: 'posts/u1/trip.mp4' } };
    },
    isDocumentHidden: () => false,
    isOnline: () => true,
    waitForForegroundOrOnline: async () => {},
    sleep: async () => {},
    now: () => 10_000,
  };

  const result = await runResumableChunkedUpload(file, transport, {
    existingSessionId: 'existing-sess-123',
    chunkSize: 2_000_000,
  });

  assert.equal(createdCalled, false);
  assert.deepEqual(uploadedIndices, [2]); // chunks 0 and 1 were skipped!
  assert.equal(result.storageKey, 'posts/u1/trip.mp4');
});

test('runResumableChunkedUpload pauses on screen-off / background network drop and auto-resumes with zero lost progress', async () => {
  const file = makeFakeFile('screen_off.mp4', 6_000_000);
  let hidden = false;
  let droppedOnce = false;
  let waitedForForeground = 0;
  const received = new Set<number>();
  const labels: string[] = [];
  let pollCount = 0;

  const transport: ResumableUploadTransport = {
    async createSession() {
      return { sessionId: 'sess-bg', chunkSize: 2_000_000, totalChunks: 3, receivedChunks: [] };
    },
    async getStatus(sid) {
      if (received.size === 3) {
        pollCount++;
        if (pollCount === 1) {
          return {
            sessionId: sid,
            status: 'converting',
            stagePct: 45,
            stageLabel: 'Converting video to MP4…',
            receivedChunks: [0, 1, 2],
            totalChunks: 3,
            fileSize: 6_000_000,
            chunkSize: 2_000_000,
          };
        }
        return {
          sessionId: sid,
          status: 'done',
          stagePct: 100,
          receivedChunks: [0, 1, 2],
          totalChunks: 3,
          fileSize: 6_000_000,
          chunkSize: 2_000_000,
          result: { success: true, storageKey: 'posts/u1/screen_off.mp4' },
        };
      }
      return {
        sessionId: sid,
        status: 'uploading',
        receivedChunks: Array.from(received),
        totalChunks: 3,
        fileSize: 6_000_000,
        chunkSize: 2_000_000,
      };
    },
    async uploadChunk({ chunkIndex, blob, onChunkProgress }) {
      // Simulate user turning off phone screen right during chunk 1!
      if (chunkIndex === 1 && !droppedOnce) {
        droppedOnce = true;
        hidden = true;
        throw new UploadHttpError('Network error during chunk upload', 0, true);
      }
      onChunkProgress(blob.size);
      received.add(chunkIndex);
      return { receivedChunks: Array.from(received), receivedBytes: received.size * 2_000_000 };
    },
    async completeSession() {
      return { status: 'assembling' };
    },
    isDocumentHidden: () => hidden,
    isOnline: () => true,
    waitForForegroundOrOnline: async () => {
      waitedForForeground++;
      hidden = false; // User unlocks screen / returns to app
    },
    sleep: async () => {},
    now: () => 20_000,
  };

  const result = await runResumableChunkedUpload(file, transport, {
    chunkSize: 2_000_000,
    concurrency: 1,
    expectConversion: true,
    pollIntervalMs: 1,
    onProgress: (_pct, _phase, info) => {
      if (info?.label) labels.push(info.label);
    },
  });

  assert.equal(waitedForForeground, 1);
  assert.deepEqual(Array.from(received).sort(), [0, 1, 2]);
  assert.equal(result.storageKey, 'posts/u1/screen_off.mp4');
  assert.ok(labels.some((l) => /paused/i.test(l)), 'should display background pause status');
  assert.ok(labels.some((l) => /converting/i.test(l)), 'should report async server conversion progress');
});

test('runResumableChunkedUpload recovers automatically from a stalled 1% chunk and honors user cancellation', async () => {
  const file = makeFakeFile('stall.mp4', 2_000_000);
  let stallCount = 0;

  const transport: ResumableUploadTransport = {
    async createSession() {
      return { sessionId: 'sess-stall', chunkSize: 2_000_000, totalChunks: 1, receivedChunks: [] };
    },
    async getStatus(sid) {
      return {
        sessionId: sid,
        status: 'done',
        receivedChunks: [0],
        totalChunks: 1,
        fileSize: 2_000_000,
        result: { success: true, storageKey: 'posts/u1/stall.mp4' },
      };
    },
    async uploadChunk({ blob, onChunkProgress }) {
      if (stallCount < 2) {
        stallCount++;
        throw new UploadStallError('Connection stalled — retrying chunk…');
      }
      onChunkProgress(blob.size);
      return { receivedChunks: [0], receivedBytes: blob.size };
    },
    async completeSession() {
      return { status: 'done', result: { success: true, storageKey: 'posts/u1/stall.mp4' } };
    },
    isDocumentHidden: () => false,
    isOnline: () => true,
    waitForForegroundOrOnline: async () => {},
    sleep: async () => {},
    now: () => 30_000,
  };

  const ok = await runResumableChunkedUpload(file, transport, { chunkSize: 2_000_000 });
  assert.equal(stallCount, 2);
  assert.equal(ok.storageKey, 'posts/u1/stall.mp4');

  // Verify AbortSignal cancels immediately
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(
    () => runResumableChunkedUpload(file, transport, { signal: ctrl.signal }),
    (err) => isUploadAbortError(err)
  );
});
