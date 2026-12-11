import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDatabaseUrl } from './neon.ts';

test('normalizeDatabaseUrl accepts valid postgres and postgresql URLs', () => {
  assert.equal(
    normalizeDatabaseUrl('postgresql://user:pass@ep-cool-123.us-east-2.aws.neon.tech/neondb?sslmode=require'),
    'postgresql://user:pass@ep-cool-123.us-east-2.aws.neon.tech/neondb?sslmode=require'
  );
  assert.equal(
    normalizeDatabaseUrl('postgres://user:pass@localhost:5432/nest'),
    'postgres://user:pass@localhost:5432/nest'
  );
});

test('normalizeDatabaseUrl strips accidental psql prefix and surrounding quotes', () => {
  assert.equal(
    normalizeDatabaseUrl("psql 'postgresql://user:pass@ep-cool-123.aws.neon.tech/neondb?sslmode=require'"),
    'postgresql://user:pass@ep-cool-123.aws.neon.tech/neondb?sslmode=require'
  );
  assert.equal(
    normalizeDatabaseUrl('"postgres://user:pass@host.example/db"'),
    'postgres://user:pass@host.example/db'
  );
});

test('normalizeDatabaseUrl rejects empty or non-postgres placeholders', () => {
  assert.equal(normalizeDatabaseUrl(''), null);
  assert.equal(normalizeDatabaseUrl('   '), null);
  assert.equal(normalizeDatabaseUrl('""'), null);
  assert.equal(normalizeDatabaseUrl('your-neon-database-url'), null);
  assert.equal(normalizeDatabaseUrl('https://example.com'), null);
});
