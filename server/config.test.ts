import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  resolveServerPort,
  resolveServerHost,
  shouldServeStaticDist,
  isMainEntrypoint,
} from './config.ts';
import { createApp } from '../server.ts';

test('resolveServerPort prefers explicit CLI --port flags over env PORT', () => {
  assert.equal(resolveServerPort(['--port', '3000', '--host', '0.0.0.0'], { PORT: '8080', NGINX_PORT: '8080' }), 3000);
  assert.equal(resolveServerPort(['--port=4000'], { PORT: '8080' }), 4000);
  assert.equal(resolveServerPort(['-p', '5173'], { PORT: '8080' }), 5173);
});

test('resolveServerPort avoids colliding with NGINX_PORT when PORT matches NGINX_PORT', () => {
  assert.equal(
    resolveServerPort([], { PORT: '8080', NGINX_PORT: '8080', DEFAULT_APP_PORT: '3000' }),
    3000
  );
  assert.equal(
    resolveServerPort([], { PORT: '8080', NGINX_PORT: '8080' }),
    3000
  );
});

test('resolveServerPort respects PORT in standard cloud deployments without NGINX_PORT collision', () => {
  assert.equal(resolveServerPort([], { PORT: '10000' }), 10000);
  assert.equal(resolveServerPort([], {}), 3000);
});

test('resolveServerHost parses CLI --host flags and falls back to env HOST or 0.0.0.0', () => {
  assert.equal(resolveServerHost(['--host', '127.0.0.1'], {}), '127.0.0.1');
  assert.equal(resolveServerHost(['--host=localhost'], {}), 'localhost');
  assert.equal(resolveServerHost([], { HOST: '127.0.0.1' }), '127.0.0.1');
  assert.equal(resolveServerHost([], {}), '0.0.0.0');
});

test('resolveServerHost forces 0.0.0.0 on Render when HOST is unset or loopback', () => {
  assert.equal(resolveServerHost([], { RENDER: 'true' }), '0.0.0.0');
  assert.equal(resolveServerHost([], { RENDER: 'true', HOST: 'localhost' }), '0.0.0.0');
  assert.equal(resolveServerHost([], { RENDER: 'true', HOST: '127.0.0.1' }), '0.0.0.0');
  assert.equal(resolveServerHost(['--host', '127.0.0.1'], { RENDER: 'true' }), '127.0.0.1');
});

test('shouldServeStaticDist serves dist in production or on Render when dist exists', () => {
  assert.equal(shouldServeStaticDist(true, { NODE_ENV: 'production' }), true);
  assert.equal(shouldServeStaticDist(false, { NODE_ENV: 'production' }), true);
  assert.equal(shouldServeStaticDist(true, { RENDER: 'true' }), true);
  assert.equal(shouldServeStaticDist(false, { RENDER: 'true' }), false);
  assert.equal(shouldServeStaticDist(true, { NODE_ENV: 'development' }), false);
  assert.equal(shouldServeStaticDist(true, {}), false);
});

test('isMainEntrypoint matches direct script paths and rejects non-matching paths', () => {
  const selfPath = path.resolve(process.cwd(), 'server/config.test.ts');
  const selfUrl = pathToFileURL(selfPath).href;
  assert.equal(isMainEntrypoint(selfUrl, selfPath), true);
  assert.equal(isMainEntrypoint(selfUrl, 'server/config.test.ts'), true);
  assert.equal(isMainEntrypoint(selfUrl, 'server.ts'), false);
  assert.equal(isMainEntrypoint(selfUrl, ''), false);
  assert.equal(isMainEntrypoint(selfUrl, '/nonexistent/script.ts'), false);
});

test('createApp with deferDbInit answers /api/health immediately before DB finishes hydrating', async () => {
  let resolveDb!: () => void;
  const dbReadyPromise = new Promise<void>((resolve) => {
    resolveDb = resolve;
  });

  const app = await createApp({ deferDbInit: true, dbReadyPromise });
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Before DB finishes booting, /api/health must respond immediately with ready: false
    const res1 = await fetch(`${baseUrl}/api/health`);
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as { status: string; ready: boolean };
    assert.equal(body1.status, 'ok');
    assert.equal(body1.ready, false);

    // Once DB finishes booting, /api/health flips to ready: true
    resolveDb();
    await dbReadyPromise;
    // Allow microtask queue to flush readyPromise.then()
    await new Promise((r) => setImmediate(r));

    const res2 = await fetch(`${baseUrl}/api/health`);
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as { status: string; ready: boolean };
    assert.equal(body2.status, 'ok');
    assert.equal(body2.ready, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

