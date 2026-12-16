import test from 'node:test';
import assert from 'node:assert/strict';
import { HybridTelegramB2Adapter } from './hybrid';
import { GB, MB } from '../limits';
import type { StorageCapabilities } from './types';

function makeMockTelegram(maxBytes: number, calls: Array<{ lane: string; key: string; size: number }>) {
  return {
    getCapabilities(): StorageCapabilities {
      return {
        backend: 'telegram',
        mode: maxBytes >= GB ? 'Telegram Dual-Lane (Bot API + MTProto)' : 'Telegram Bot API',
        maxFileSizeBytes: maxBytes,
        maxFileSizeLabel: maxBytes >= GB ? `${Math.round(maxBytes / GB)} GB` : `${Math.round(maxBytes / MB)} MB`,
        botApiEnabled: true,
        mtprotoEnabled: maxBytes >= GB,
        mtprotoMode: maxBytes >= GB ? 'embedded' : 'none',
        customBotApiUrl: false,
        b2FallbackEnabled: false,
        archiveOnDelete: true,
      };
    },
    async putObject(key: string, data: Buffer, _ct: string, opts?: { fileSize?: number }) {
      const size = opts?.fileSize ?? data.length;
      calls.push({ lane: 'telegram', key, size });
      return `tgmsg:123/${key.split('/').pop()}`;
    },
  } as any;
}

function makeMockB2(calls: Array<{ lane: string; key: string; size: number; throwOnError?: boolean }>) {
  return {
    async putObject(key: string, data: Buffer, _ct: string, opts?: { fileSize?: number; throwOnError?: boolean }) {
      const size = opts?.fileSize ?? data.length;
      calls.push({ lane: 'b2', key, size, throwOnError: opts?.throwOnError });
    },
  } as any;
}

test('HybridTelegramB2Adapter keeps Telegram primary for files within Telegram limit and overflows >TG files to B2', async () => {
  const calls: Array<{ lane: string; key: string; size: number; throwOnError?: boolean }> = [];
  const tg = makeMockTelegram(2 * GB, calls);
  const b2 = makeMockB2(calls);
  const adapter = new HybridTelegramB2Adapter(tg, b2);

  const caps = adapter.getCapabilities();
  assert.equal(caps.backend, 'telegram');
  assert.equal(caps.b2FallbackEnabled, true);
  assert.equal(caps.maxFileSizeBytes, 5 * GB);
  assert.equal(caps.maxFileSizeLabel, '5 GB');

  // Normal file <= 2 GB goes straight to Telegram primary
  const tgKey = await adapter.putObject('posts/u1/clip.mp4', Buffer.alloc(0), 'video/mp4', {
    fileSize: 500 * MB,
  });
  assert.equal(tgKey, 'tgmsg:123/clip.mp4');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].lane, 'telegram');

  // Giant file > 2 GB overflows to B2 while preserving Telegram as primary backend
  const b2Key = await adapter.putObject('posts/u1/huge.mp4', Buffer.alloc(0), 'video/mp4', {
    fileSize: 3 * GB,
  });
  assert.equal(b2Key, 'posts/u1/huge.mp4');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].lane, 'b2');
  assert.equal(calls[1].throwOnError, true);
});

test('HybridTelegramB2Adapter without B2 keeps Telegram-only capabilities and routes all uploads to Telegram', async () => {
  const calls: Array<{ lane: string; key: string; size: number }> = [];
  const tg = makeMockTelegram(2 * GB, calls);
  const adapter = new HybridTelegramB2Adapter(tg, null);

  const caps = adapter.getCapabilities();
  assert.equal(caps.backend, 'telegram');
  assert.equal(caps.b2FallbackEnabled, false);
  assert.equal(caps.maxFileSizeBytes, 2 * GB);
  assert.equal(caps.maxFileSizeLabel, '2 GB');

  const key = await adapter.putObject('posts/u1/photo.jpg', Buffer.alloc(1024), 'image/jpeg');
  assert.equal(key, 'tgmsg:123/photo.jpg');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].lane, 'telegram');
});
