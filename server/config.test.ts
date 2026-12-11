import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveServerPort, resolveServerHost } from './config.ts';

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
