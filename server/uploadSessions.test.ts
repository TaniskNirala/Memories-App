import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { UploadSessionManager, MIN_CHUNK_SIZE } from './uploadSessions.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('UploadSessionManager enforces ownership and rejects invalid session IDs / path traversal', () => {
  const dir = makeTempDir('nest-upload-sess-');
  const mgr = new UploadSessionManager(dir);

  try {
    const sess = mgr.createSession({
      userId: 'user-a',
      fileName: 'holiday.mp4',
      mimeType: 'video/mp4',
      fileSize: MIN_CHUNK_SIZE * 2 + 123,
      chunkSize: MIN_CHUNK_SIZE,
    });

    assert.equal(sess.totalChunks, 3);
    assert.ok(mgr.getSession(sess.id, 'user-a'));
    // Another user must never see or touch user-a's session
    assert.equal(mgr.getSession(sess.id, 'user-b'), null);
    assert.equal(mgr.getSession('../../../etc/passwd', 'user-a'), null);
    assert.throws(() => mgr.writeChunkBuffer(sess.id, 'user-b', 0, Buffer.alloc(MIN_CHUNK_SIZE)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UploadSessionManager writes chunks out-of-order, handles idempotent retries, and assembles byte-exact output', async () => {
  const dir = makeTempDir('nest-upload-assemble-');
  const mgr = new UploadSessionManager(dir);

  try {
    const original = crypto.randomBytes(MIN_CHUNK_SIZE * 2 + 4096);
    const sess = mgr.createSession({
      userId: 'u1',
      fileName: 'clip.mp4',
      mimeType: 'video/mp4',
      fileSize: original.length,
      chunkSize: MIN_CHUNK_SIZE,
    });

    const c0 = original.subarray(0, MIN_CHUNK_SIZE);
    const c1 = original.subarray(MIN_CHUNK_SIZE, MIN_CHUNK_SIZE * 2);
    const c2 = original.subarray(MIN_CHUNK_SIZE * 2);

    // Upload out of order (2, 0, then duplicate 2, then 1)
    mgr.writeChunkBuffer(sess.id, 'u1', 2, c2);
    mgr.writeChunkBuffer(sess.id, 'u1', 0, c0);
    mgr.writeChunkBuffer(sess.id, 'u1', 2, c2); // idempotent retry
    assert.deepEqual(mgr.getMissingChunks(mgr.getSession(sess.id, 'u1')!), [1]);

    // Size mismatch must be rejected
    assert.throws(() => mgr.writeChunkBuffer(sess.id, 'u1', 1, Buffer.alloc(10)));

    mgr.writeChunkBuffer(sess.id, 'u1', 1, c1);
    const ready = mgr.getSession(sess.id, 'u1')!;
    assert.deepEqual(ready.receivedChunks, [0, 1, 2]);
    assert.equal(mgr.getReceivedBytes(ready), original.length);
    assert.deepEqual(mgr.getMissingChunks(ready), []);

    // Assemble via streaming & verify byte-for-byte integrity
    const dest = path.join(dir, 'assembled.mp4');
    const progressMarks: number[] = [];
    const { size } = await mgr.assembleToFile(sess.id, 'u1', dest, (p) => progressMarks.push(p));

    assert.equal(size, original.length);
    assert.equal(Buffer.compare(fs.readFileSync(dest), original), 0);
    assert.ok(progressMarks.length >= 3 && progressMarks[progressMarks.length - 1] === 100);

    // Chunk .part files should be cleaned up right after assembly
    assert.equal(fs.existsSync(mgr.getChunkPath(sess.id, 0)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UploadSessionManager recovers session state from disk and prunes expired sessions', () => {
  const dir = makeTempDir('nest-upload-recover-');
  const mgr1 = new UploadSessionManager(dir);

  try {
    const sess = mgr1.createSession({
      userId: 'u1',
      fileName: 'photo.heic',
      mimeType: 'image/heic',
      fileSize: MIN_CHUNK_SIZE + 512,
      chunkSize: MIN_CHUNK_SIZE,
    });
    mgr1.writeChunkBuffer(sess.id, 'u1', 0, Buffer.alloc(MIN_CHUNK_SIZE, 7));

    // Simulate fresh server instance reading meta + chunks from disk
    const mgr2 = new UploadSessionManager(dir);
    const recovered = mgr2.getSession(sess.id, 'u1');
    assert.ok(recovered);
    assert.deepEqual(recovered.receivedChunks, [0]);
    assert.deepEqual(mgr2.getMissingChunks(recovered), [1]);

    // Prune with far-future timestamp removes expired session
    const removed = mgr2.pruneExpiredSessions(Date.now() + 10 * 60 * 60 * 1000);
    assert.equal(removed, 1);
    assert.equal(mgr2.getSession(sess.id, 'u1'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
