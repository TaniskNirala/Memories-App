import test from 'node:test';
import assert from 'node:assert/strict';
import { deduplicateIds, normalizeTransferDate } from '../server/posts/transferItems.ts';

test('deduplicateIds trims, filters empty entries, and preserves first-seen order', () => {
  assert.deepEqual(deduplicateIds([' a ', 'b', 'a', '', '  ', 'c', 'b']), ['a', 'b', 'c']);
  assert.deepEqual(deduplicateIds(null), []);
  assert.deepEqual(deduplicateIds([123, null, 'only-str']), ['only-str']);
});

test('normalizeTransferDate handles date-only strings, ISO timestamps, and invalid fallbacks', () => {
  const fallback = '2026-01-02T03:04:05.000Z';
  assert.equal(normalizeTransferDate('2026-08-07', fallback), '2026-08-07T12:00:00.000Z');
  assert.equal(normalizeTransferDate('2026-08-07T18:30:00.000Z', fallback), '2026-08-07T18:30:00.000Z');
  assert.equal(normalizeTransferDate('not-a-date', fallback), fallback);
  assert.equal(normalizeTransferDate('', fallback), fallback);
  assert.equal(normalizeTransferDate(undefined, fallback), fallback);
});
