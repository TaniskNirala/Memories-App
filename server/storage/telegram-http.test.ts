import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  configureIpv4PreferredNetwork,
  formatNetworkError,
  isRetryableNetworkError,
  telegramFetch,
} from './telegram-http.ts';
import { TelegramStorageAdapter } from './telegram.ts';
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

test('isRetryableNetworkError recognizes AggregateError [ETIMEDOUT] and undici timeouts', () => {
  const inner = Object.assign(new Error('connect ETIMEDOUT 149.154.167.220:443'), { code: 'ETIMEDOUT' });
  const agg = new AggregateError([inner], 'AggregateError');
  const fetchErr = new TypeError('fetch failed', { cause: agg });

  assert.equal(isRetryableNetworkError(fetchErr), true);
  assert.match(formatNetworkError(fetchErr), /ETIMEDOUT/);

  const authErr = new Error('Unauthorized');
  assert.equal(isRetryableNetworkError(authErr), false);
});

test('telegramFetch retries transient ETIMEDOUT errors and 503 responses before succeeding', async () => {
  let calls = 0;
  const mockFetch = (async (): Promise<Response> => {
    calls++;
    if (calls === 1) {
      const inner = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
      throw new TypeError('fetch failed', { cause: new AggregateError([inner]) });
    }
    if (calls === 2) {
      return new Response('Bad Gateway', { status: 502 });
    }
    return new Response(JSON.stringify({ ok: true, attempt: calls }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const res = await telegramFetch(
    'https://api.telegram.org/botTEST/getMe',
    {},
    { attempts: 3, retryDelayMs: 5, fetchImpl: mockFetch }
  );
  assert.equal(calls, 3);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; attempt: number };
  assert.equal(body.ok, true);
  assert.equal(body.attempt, 3);
});

test('telegramFetch performs real IPv4 HTTP GET, Range 206, and HEAD over Node keep-alive socket', async () => {
  configureIpv4PreferredNetwork();
  const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');

  const srv = http.createServer((req, res) => {
    const range = req.headers.range;
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': String(payload.length), 'Content-Type': 'application/octet-stream' });
      res.end();
      return;
    }
    if (range === 'bytes=10-19') {
      const slice = payload.subarray(10, 20);
      res.writeHead(206, {
        'Content-Length': String(slice.length),
        'Content-Range': `bytes 10-19/${payload.length}`,
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'Content-Length': String(payload.length) });
    res.end(payload);
  });

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const { port } = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}/file.bin`;

  try {
    const resFull = await telegramFetch(baseUrl, {}, { attempts: 2, timeoutMs: 5000 });
    assert.equal(resFull.status, 200);
    assert.equal(Buffer.compare(Buffer.from(await resFull.arrayBuffer()), payload), 0);

    const resRange = await telegramFetch(baseUrl, { headers: { Range: 'bytes=10-19' } }, { attempts: 2, timeoutMs: 5000 });
    assert.equal(resRange.status, 206);
    assert.equal(Buffer.from(await resRange.arrayBuffer()).toString(), 'ABCDEFGHIJ');

    const resHead = await telegramFetch(baseUrl, { method: 'HEAD' }, { attempts: 2, timeoutMs: 5000 });
    assert.equal(resHead.status, 200);
    assert.equal(resHead.headers.get('content-length'), String(payload.length));
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('TelegramStorageAdapter falls back to MTProto via msgId when Bot API fetch throws ETIMEDOUT', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-tg-fallback-test-'));
  const manifestStore = new InMemorySplitManifestStore();
  const mtprotoPayload = Buffer.from('MTPROTO_FALLBACK_BYTES_HELLO_WORLD');
  const originalFetch = globalThis.fetch;

  // Local HTTP server acting as external MTProto storage backend
  const mtprotoSrv = http.createServer((req, res) => {
    const url = req.url || '';
    if (url.startsWith('/file/777')) {
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(String(range));
        if (m) {
          const s = parseInt(m[1], 10);
          const e = Math.min(parseInt(m[2], 10), mtprotoPayload.length - 1);
          const slice = mtprotoPayload.subarray(s, e + 1);
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes ${s}-${e}/${mtprotoPayload.length}`,
            'Content-Length': String(slice.length),
          });
          res.end(slice);
          return;
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(mtprotoPayload.length),
      });
      res.end(mtprotoPayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => mtprotoSrv.listen(0, '127.0.0.1', () => r()));
  const { port } = mtprotoSrv.address() as { port: number };
  const mtprotoUrl = `http://127.0.0.1:${port}`;

  // Force all Bot API calls to fail with ETIMEDOUT while allowing localhost MTProto fallback
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://api.telegram.org')) {
      const inner = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
      throw new TypeError('fetch failed', { cause: new AggregateError([inner]) });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    const adapter = new TelegramStorageAdapter({
      botToken: '123:FALLBACK_SECRET',
      chatId: '-100999',
      mtprotoServerUrl: mtprotoUrl,
      cacheDir: path.join(tmpDir, 'cache'),
      manifestStore,
      splitEnabled: true,
    });

    // 1. Direct Bot API key with @777 falls back cleanly on getObject and streamToResponse
    const directKey = 'tg:FILE_TIMEOUT@777/photo.jpg';
    const obj = await adapter.getObject(directKey);
    assert.ok(obj, 'Expected MTProto fallback to return Buffer on Bot API timeout');
    assert.equal(Buffer.compare(obj.data, mtprotoPayload), 0);

    await adapter.purgeAllObjects();
    const res = makeMockResponse();
    const streamed = await adapter.streamToResponse(
      directKey,
      { method: 'GET', headers: {}, query: {} } as any,
      res
    );
    if (!res.ended) await new Promise<void>((r) => res.once('finish', r));
    assert.equal(streamed, true);
    assert.equal(Buffer.compare(res.bodyBuffer(), mtprotoPayload), 0);

    // 2. Split manifest referencing Bot API parts with @777 also falls back cleanly to MTProto!
    manifestStore.save({
      id: 'splitfallback1',
      fileName: 'clip.mp4',
      contentType: 'video/mp4',
      totalSize: mtprotoPayload.length,
      parts: [{ index: 0, storageKey: 'tg:PART_TIMEOUT@777/part_001.bin', size: mtprotoPayload.length, offset: 0 }],
      createdAt: new Date().toISOString(),
    });

    await adapter.purgeAllObjects();
    const splitRes = makeMockResponse();
    const splitOk = await adapter.streamToResponse(
      'tgparts:splitfallback1/clip.mp4',
      { method: 'GET', headers: {}, query: {} } as any,
      splitRes
    );
    if (!splitRes.ended) await new Promise<void>((r) => splitRes.once('finish', r));
    assert.equal(splitOk, true);
    assert.equal(Buffer.compare(splitRes.bodyBuffer(), mtprotoPayload), 0);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((r) => mtprotoSrv.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
