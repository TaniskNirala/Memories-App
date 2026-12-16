import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import { TelegramStorageAdapter, isTelegramKey, parseTelegramKey } from './telegram.ts';
import { InMemorySplitManifestStore } from './telegram-split.ts';

function makeMockResponse() {
  const emitter = new EventEmitter() as any;
  emitter.statusCode = 200;
  emitter.headers = new Map<string, string>();
  const chunks: Buffer[] = [];
  emitter.ended = false;
  emitter.status = (code: number) => {
    emitter.statusCode = code;
    return emitter;
  };
  emitter.setHeader = (name: string, value: string) => {
    emitter.headers.set(name.toLowerCase(), String(value));
  };
  emitter.write = (buf: Buffer | string) => {
    chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
    return true;
  };
  emitter.end = (buf?: Buffer | string) => {
    if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
    emitter.ended = true;
    emitter.emit('finish');
    return emitter;
  };
  emitter.bodyBuffer = () => Buffer.concat(chunks);
  return emitter;
}

test('TelegramStorageAdapter splits oversized uploads into parts and rejoins full + Range requests byte-identically', async () => {
  const prevThresh = process.env.TELEGRAM_SPLIT_THRESHOLD_MB;
  const prevPart = process.env.TELEGRAM_SPLIT_PART_MB;
  process.env.TELEGRAM_SPLIT_THRESHOLD_MB = '1';
  process.env.TELEGRAM_SPLIT_PART_MB = '1';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-tg-split-test-'));
  const manifestStore = new InMemorySplitManifestStore();

  // Mock Telegram Bot API HTTP server in memory via global fetch
  const storedMessages = new Map<number, { fileId: string; data: Buffer; fileName: string }>();
  let nextMsgId = 500;
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.includes('/sendDocument')) {
      const form = init?.body as FormData;
      const doc = form.get('document') as Blob;
      const fileName = String(form.get('caption') || 'part.bin');
      const data = Buffer.from(await doc.arrayBuffer());
      const msgId = nextMsgId++;
      const fileId = `FILE_${msgId}`;
      storedMessages.set(msgId, { fileId, data, fileName });
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: msgId, document: { file_id: fileId } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/getFile?')) {
      const u = new URL(url);
      const fileId = u.searchParams.get('file_id') || '';
      const entry = [...storedMessages.entries()].find(([, v]) => v.fileId === fileId);
      if (!entry) return new Response(JSON.stringify({ ok: false }), { status: 404 });
      return new Response(
        JSON.stringify({ ok: true, result: { file_path: `docs/${fileId}.bin` } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/file/bot')) {
      const fileId = path.basename(url).replace(/\.bin$/, '');
      const entry = [...storedMessages.entries()].find(([, v]) => v.fileId === fileId);
      if (!entry) return new Response('Not found', { status: 404 });
      const data = entry[1].data;
      const rangeHeader = (init?.headers as Record<string, string> | undefined)?.Range;
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        if (m) {
          const s = parseInt(m[1], 10);
          const e = Math.min(parseInt(m[2], 10), data.length - 1);
          return new Response(new Uint8Array(data.subarray(s, e + 1)), {
            status: 206,
            headers: {
              'content-range': `bytes ${s}-${e}/${data.length}`,
              'content-length': String(e - s + 1),
            },
          });
        }
      }
      return new Response(new Uint8Array(data), { status: 200 });
    }

    if (url.includes('/editMessageCaption')) {
      const body = JSON.parse(String(init?.body || '{}'));
      const exists = storedMessages.has(Number(body.message_id));
      return new Response(
        JSON.stringify(
          exists
            ? { ok: false, description: 'Bad Request: message is not modified' }
            : { ok: false, description: 'Bad Request: message to edit not found' }
        ),
        { status: exists ? 400 : 400 }
      );
    }

    throw new Error(`Unexpected fetch URL in test: ${url}`);
  }) as typeof fetch;

  try {
    const adapter = new TelegramStorageAdapter({
      botToken: 'TEST_TOKEN',
      chatId: '-100123456',
      cacheDir: path.join(tmpDir, 'cache'),
      manifestStore,
      splitEnabled: true,
    });

    // Build a 2.5 MB deterministic payload -> splits into 1 MB + 1 MB + 0.5 MB = 3 parts
    const totalSize = Math.floor(2.5 * 1024 * 1024);
    const originalData = crypto.randomBytes(totalSize);
    const srcPath = path.join(tmpDir, 'sample_video.mp4');
    fs.writeFileSync(srcPath, originalData);

    const progressEvents: number[] = [];
    const splitKey = await adapter.putObject('posts/u1/sample_video.mp4', Buffer.alloc(0), 'video/mp4', {
      filePath: srcPath,
      fileName: 'sample_video.mp4',
      fileSize: totalSize,
      onProgress: (pct) => progressEvents.push(pct),
    });

    assert.equal(isTelegramKey(splitKey), true);
    const parsed = parseTelegramKey(splitKey);
    assert.equal(parsed?.lane, 'split');
    assert.equal(storedMessages.size, 3);
    assert.equal(progressEvents[progressEvents.length - 1], 100);

    // Clear local cache so streamToResponse + getObject truly exercise Telegram split reassembly
    await adapter.purgeAllObjects();

    // 1. Verify signed view URL uses /api/storage/split/<manifestId>/<fileName>
    const viewUrl = await adapter.getSignedViewUrl(splitKey);
    assert.match(viewUrl, /^\/api\/storage\/split\/[A-Za-z0-9]+\/sample_video\.mp4$/);

    // 2. Verify full HTTP 200 streaming reassembly matches original bytes exactly
    const res200 = makeMockResponse();
    const ok200 = await adapter.streamToResponse(
      splitKey,
      { method: 'GET', headers: {}, query: {} } as any,
      res200
    );
    if (!res200.ended) await new Promise<void>((r) => res200.once('finish', r));
    assert.equal(ok200, true);
    assert.equal(res200.statusCode, 200);
    assert.equal(res200.headers.get('content-length'), String(totalSize));
    assert.equal(Buffer.compare(res200.bodyBuffer(), originalData), 0);

    // 3. Verify HTTP 206 cross-part Range seeking (spans Part 0 -> Part 1 -> Part 2) from Telegram directly
    await adapter.purgeAllObjects();
    const rangeStart = 900 * 1024;
    const rangeEnd = 2 * 1024 * 1024 + 12345;
    const res206 = makeMockResponse();
    const ok206 = await adapter.streamToResponse(
      splitKey,
      { method: 'GET', headers: { range: `bytes=${rangeStart}-${rangeEnd}` }, query: {} } as any,
      res206
    );
    if (!res206.ended) await new Promise<void>((r) => res206.once('finish', r));
    assert.equal(ok206, true);
    assert.equal(res206.statusCode, 206);
    assert.equal(res206.headers.get('content-range'), `bytes ${rangeStart}-${rangeEnd}/${totalSize}`);
    assert.equal(Buffer.compare(res206.bodyBuffer(), originalData.subarray(rangeStart, rangeEnd + 1)), 0);

    // 4. Verify parallel getObject reassembly matches original bytes
    await adapter.purgeAllObjects();
    const downloaded = await adapter.getObject(splitKey);
    assert.ok(downloaded);
    assert.equal(Buffer.compare(downloaded.data, originalData), 0);

    // 5. Verify deletion sync flags the split file as deleted if any part message disappears
    const beforeDelete = await adapter.checkTelegramExistence([splitKey]);
    assert.equal(beforeDelete[splitKey], 'exists');

    storedMessages.delete(501);
    const afterDelete = await adapter.checkTelegramExistence([splitKey]);
    assert.equal(afterDelete[splitKey], 'deleted');
  } finally {
    globalThis.fetch = originalFetch;
    if (prevThresh === undefined) delete process.env.TELEGRAM_SPLIT_THRESHOLD_MB;
    else process.env.TELEGRAM_SPLIT_THRESHOLD_MB = prevThresh;
    if (prevPart === undefined) delete process.env.TELEGRAM_SPLIT_PART_MB;
    else process.env.TELEGRAM_SPLIT_PART_MB = prevPart;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TelegramStorageAdapter pools multiple bots in parallel for split upload, download, Range seeking, and health checks', async () => {
  const prevThresh = process.env.TELEGRAM_SPLIT_THRESHOLD_MB;
  const prevPart = process.env.TELEGRAM_SPLIT_PART_MB;
  process.env.TELEGRAM_SPLIT_THRESHOLD_MB = '1';
  process.env.TELEGRAM_SPLIT_PART_MB = '1';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-tg-multibot-test-'));
  const manifestStore = new InMemorySplitManifestStore();
  const tokens = ['100:BOT_ALPHA_SECRET', '200:BOT_BETA_SECRET', '300:BOT_GAMMA_SECRET'];

  // Track which bot uploaded each fileId so getFile & /file/ strictly enforce per-bot ownership
  const storedMessages = new Map<number, { fileId: string; ownerToken: string; data: Buffer; fileName: string }>();
  const uploadTokensUsed = new Set<string>();
  const downloadTokensUsed = new Set<string>();
  let activeUploads = 0;
  let maxConcurrentUploads = 0;
  let nextMsgId = 900;
  const originalFetch = globalThis.fetch;

  const extractToken = (url: string): string => {
    const m = /\/(?:file\/)?bot([^/]+)\//.exec(url);
    return m ? m[1] : '';
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const token = extractToken(url);
    const botIdx = tokens.indexOf(token);
    if (botIdx === -1) {
      return new Response(JSON.stringify({ ok: false, description: `Unauthorized token ${token}` }), { status: 401 });
    }

    if (url.includes('/getMe')) {
      return new Response(
        JSON.stringify({ ok: true, result: { username: `nest_bot_${botIdx}` } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/getChat?')) {
      return new Response(
        JSON.stringify({ ok: true, result: { title: 'Family Archive' } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/sendDocument')) {
      activeUploads += 1;
      maxConcurrentUploads = Math.max(maxConcurrentUploads, activeUploads);
      uploadTokensUsed.add(token);
      await new Promise((r) => setTimeout(r, 25));
      try {
        const form = init?.body as FormData;
        const doc = form.get('document') as Blob;
        const fileName = String(form.get('caption') || 'part.bin');
        const data = Buffer.from(await doc.arrayBuffer());
        const msgId = nextMsgId++;
        const fileId = `MBFILE_${botIdx}_${msgId}`;
        storedMessages.set(msgId, { fileId, ownerToken: token, data, fileName });
        return new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: msgId, document: { file_id: fileId } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      } finally {
        activeUploads -= 1;
      }
    }

    if (url.includes('/getFile?')) {
      const u = new URL(url);
      const fileId = u.searchParams.get('file_id') || '';
      const entry = [...storedMessages.entries()].find(([, v]) => v.fileId === fileId);
      if (!entry || entry[1].ownerToken !== token) {
        return new Response(
          JSON.stringify({ ok: false, description: 'Bad Request: wrong file_id for bot' }),
          { status: 400 }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, result: { file_path: `docs/${fileId}.bin` } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.includes('/file/bot')) {
      downloadTokensUsed.add(token);
      const fileId = path.basename(url).replace(/\.bin$/, '');
      const entry = [...storedMessages.entries()].find(([, v]) => v.fileId === fileId);
      if (!entry || entry[1].ownerToken !== token) {
        return new Response('Forbidden', { status: 403 });
      }
      const data = entry[1].data;
      const rangeHeader = (init?.headers as Record<string, string> | undefined)?.Range;
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        if (m) {
          const s = parseInt(m[1], 10);
          const e = Math.min(parseInt(m[2], 10), data.length - 1);
          return new Response(new Uint8Array(data.subarray(s, e + 1)), {
            status: 206,
            headers: {
              'content-range': `bytes ${s}-${e}/${data.length}`,
              'content-length': String(e - s + 1),
            },
          });
        }
      }
      return new Response(new Uint8Array(data), { status: 200 });
    }

    throw new Error(`Unexpected fetch URL in multi-bot test: ${url}`);
  }) as typeof fetch;

  try {
    const adapter = new TelegramStorageAdapter({
      botToken: tokens[0],
      botTokensRaw: `${tokens[1]}, ${tokens[2]}`,
      chatId: '-100998877',
      cacheDir: path.join(tmpDir, 'cache'),
      manifestStore,
      splitEnabled: true,
    });

    const caps = adapter.getCapabilities();
    assert.equal(caps.botCount, 3);
    assert.match(caps.mode, /3 Bots/);

    const conn = await adapter.testConnection();
    assert.equal(conn.ok, true);
    assert.equal(conn.lanes.botApi?.botCount, 3);
    assert.match(conn.lanes.botApi?.botUsername || '', /@nest_bot_0.*@nest_bot_1.*@nest_bot_2/);

    // 4.2 MB file -> 5 parts -> must upload concurrently across all 3 bots
    const totalSize = Math.floor(4.2 * 1024 * 1024);
    const originalData = crypto.randomBytes(totalSize);
    const srcPath = path.join(tmpDir, 'vacation.mov');
    fs.writeFileSync(srcPath, originalData);

    const splitKey = await adapter.putObject('posts/u1/vacation.mov', Buffer.alloc(0), 'video/quicktime', {
      filePath: srcPath,
      fileName: 'vacation.mov',
      fileSize: totalSize,
    });

    assert.equal(storedMessages.size, 5);
    assert.equal(uploadTokensUsed.size, 3);
    assert.ok(maxConcurrentUploads >= 2, `Expected parallel uploads across pooled bots, got maxConcurrent=${maxConcurrentUploads}`);

    await adapter.purgeAllObjects();

    // Stream full 200 back via each part's owning bot token
    const res200 = makeMockResponse();
    const ok200 = await adapter.streamToResponse(splitKey, { method: 'GET', headers: {}, query: {} } as any, res200);
    if (!res200.ended) await new Promise<void>((r) => res200.once('finish', r));
    assert.equal(ok200, true);
    assert.equal(Buffer.compare(res200.bodyBuffer(), originalData), 0);
    assert.equal(downloadTokensUsed.size, 3);

    // Parallel getObject + 206 cross-part range
    await adapter.purgeAllObjects();
    const rangeStart = 1_500_000;
    const rangeEnd = 3_600_000;
    const res206 = makeMockResponse();
    const ok206 = await adapter.streamToResponse(
      splitKey,
      { method: 'GET', headers: { range: `bytes=${rangeStart}-${rangeEnd}` }, query: {} } as any,
      res206
    );
    if (!res206.ended) await new Promise<void>((r) => res206.once('finish', r));
    assert.equal(ok206, true);
    assert.equal(res206.statusCode, 206);
    assert.equal(Buffer.compare(res206.bodyBuffer(), originalData.subarray(rangeStart, rangeEnd + 1)), 0);

    await adapter.purgeAllObjects();
    const downloaded = await adapter.getObject(splitKey);
    assert.ok(downloaded);
    assert.equal(Buffer.compare(downloaded.data, originalData), 0);

    // Verify botTokensRaw alone (without legacy TELEGRAM_BOT_TOKEN) works AND beats MTProto for parallel split uploads
    const botTokensOnlyAdapter = new TelegramStorageAdapter({
      botTokensRaw: `${tokens[0]}\n${tokens[1]}\n${tokens[2]}`,
      chatId: '-100998877',
      mtprotoServerUrl: 'https://mtproto.invalid',
      cacheDir: path.join(tmpDir, 'cache2'),
      manifestStore,
      splitEnabled: true,
    });
    assert.equal(botTokensOnlyAdapter.getBotCount(), 3);
    assert.equal(botTokensOnlyAdapter.hasMtproto(), true);
    const keyWithoutPrimaryToken = await botTokensOnlyAdapter.putObject(
      'posts/u1/no_primary_tok.mov',
      originalData.subarray(0, 2 * 1024 * 1024 + 512),
      'video/quicktime',
      { fileName: 'no_primary_tok.mov' }
    );
    assert.equal(parseTelegramKey(keyWithoutPrimaryToken)?.lane, 'split');
  } finally {
    globalThis.fetch = originalFetch;
    if (prevThresh === undefined) delete process.env.TELEGRAM_SPLIT_THRESHOLD_MB;
    else process.env.TELEGRAM_SPLIT_THRESHOLD_MB = prevThresh;
    if (prevPart === undefined) delete process.env.TELEGRAM_SPLIT_PART_MB;
    else process.env.TELEGRAM_SPLIT_PART_MB = prevPart;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
