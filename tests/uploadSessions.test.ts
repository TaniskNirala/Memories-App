import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { UploadSessionManager } from '../server/uploadSessions.ts';

test('UploadSessionManager writes parallel chunks asynchronously and resolves waitForFinalization immediately on completion', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-upload-sess-'));
  const manager = new UploadSessionManager(tmpDir);

  try {
    const chunkSize = 256 * 1024;
    const totalSize = chunkSize * 2 + 128;
    const session = manager.createSession({
      userId: 'user-1',
      fileName: 'clip.mp4',
      mimeType: 'video/mp4',
      fileSize: totalSize,
      chunkSize,
    });

    const buf0 = Buffer.alloc(chunkSize, 0xaa);
    const buf1 = Buffer.alloc(chunkSize, 0xbb);
    const buf2 = Buffer.alloc(128, 0xcc);

    // Parallel async chunk ingestion
    await Promise.all([
      manager.writeChunkBufferAsync(session.id, 'user-1', 2, buf2),
      manager.writeChunkBufferAsync(session.id, 'user-1', 0, buf0),
      manager.writeChunkBufferAsync(session.id, 'user-1', 1, buf1),
    ]);

    const refreshed = manager.getSession(session.id, 'user-1')!;
    assert.deepEqual(refreshed.receivedChunks, [0, 1, 2]);
    assert.equal(manager.getMissingChunks(refreshed).length, 0);

    const outPath = path.join(tmpDir, 'assembled.mp4');
    manager.startFinalization(session.id, async () => {
      await manager.assembleToFile(session.id, 'user-1', outPath);
      manager.markDone(session.id, {
        success: true,
        storageKey: 'posts/user-1/clip.mp4',
        thumbKey: 'posts/user-1/clip.mp4',
        fileType: 'video',
        mimeType: 'video/mp4',
        fileSize: totalSize,
        width: 1920,
        height: 1080,
        checksum: 'abc',
        converted: false,
      });
    });

    await manager.waitForFinalization(session.id, 2000);
    const doneMeta = manager.getSession(session.id, 'user-1')!;
    assert.equal(doneMeta.status, 'done');
    assert.equal(doneMeta.result?.storageKey, 'posts/user-1/clip.mp4');
    assert.equal(fs.statSync(outPath).size, totalSize);
  } finally {
    manager.stopReaper();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
