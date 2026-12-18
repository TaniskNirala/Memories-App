import test from 'node:test';
import assert from 'node:assert/strict';
import { isDbReady } from '../server/db.ts';
import { authMiddleware, type AuthenticatedRequest } from '../server/middleware/auth.ts';
import { logger } from '../server/logger.ts';

test('authMiddleware skips DB session lookup cleanly before database initialization completes', () => {
  assert.equal(isDbReady(), false);

  const originalError = logger.error;
  const loggedErrors: unknown[] = [];
  logger.error = (...args: unknown[]) => {
    loggedErrors.push(args);
  };

  let nextCalled = false;
  const req = {
    headers: {},
    cookies: { kinfolk_session: 'some-stale-session-cookie-during-cold-start' },
  } as unknown as AuthenticatedRequest;

  const res = {} as any;

  try {
    authMiddleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(req.user, undefined);
    assert.equal(loggedErrors.length, 0, 'Must not throw or log Database not initialized during cold start');
  } finally {
    logger.error = originalError;
  }
});
