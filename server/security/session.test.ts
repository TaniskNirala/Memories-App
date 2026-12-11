import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCookieOptions } from './session.ts';

test('resolveCookieOptions keeps SameSite=Lax on plain localhost HTTP', () => {
  const opts = resolveCookieOptions(
    { secure: false, headers: { host: '127.0.0.1:3000' } },
    { NODE_ENV: 'development' }
  );
  assert.deepEqual(opts, { sameSite: 'lax', secure: false, partitioned: false });
});

test('resolveCookieOptions upgrades to SameSite=None; Secure; Partitioned on *.run.app even when COOKIE_SAMESITE=lax is inherited in dev', () => {
  const opts = resolveCookieOptions(
    {
      secure: false,
      headers: {
        host: 'ais-dev-example.asia-southeast1.run.app',
      },
    },
    { NODE_ENV: 'development', COOKIE_SAMESITE: 'lax' }
  );
  assert.deepEqual(opts, { sameSite: 'none', secure: true, partitioned: true });
});

test('resolveCookieOptions upgrades cross-site HTTPS origin requests to Partitioned SameSite=None', () => {
  const opts = resolveCookieOptions(
    {
      secure: false,
      headers: {
        host: 'custom.example.com',
        origin: 'https://custom.example.com',
        'sec-fetch-site': 'cross-site',
      },
    },
    { NODE_ENV: 'production' }
  );
  assert.deepEqual(opts, { sameSite: 'none', secure: true, partitioned: true });
});

test('resolveCookieOptions respects explicit COOKIE_SAMESITE env override', () => {
  const opts = resolveCookieOptions(
    {
      secure: false,
      headers: {
        host: 'ais-dev-example.asia-southeast1.run.app',
        'x-forwarded-proto': 'https',
      },
    },
    { NODE_ENV: 'production', COOKIE_SAMESITE: 'strict' }
  );
  assert.deepEqual(opts, { sameSite: 'strict', secure: true, partitioned: false });
});
