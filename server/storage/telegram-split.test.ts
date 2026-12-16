import test from 'node:test';
import assert from 'node:assert/strict';
import { MB, GB } from '../limits.ts';
import {
  chooseTelegramSplitPlan,
  computeSplitSlices,
  formatTelegramSplitKey,
  parseTelegramSplitKey,
  resolveHttpRangeHeader,
  TelegramSplitPart,
} from './telegram-split.ts';

test('parseTelegramSplitKey and formatTelegramSplitKey roundtrip cleanly', () => {
  const key = formatTelegramSplitKey('abc123def456', 'Holiday Video (4K).mp4');
  assert.equal(key, 'tgparts:abc123def456/Holiday_Video__4K_.mp4');
  const parsed = parseTelegramSplitKey(key);
  assert.deepEqual(parsed, {
    manifestId: 'abc123def456',
    fileName: 'Holiday_Video__4K_.mp4',
  });
  assert.equal(parseTelegramSplitKey('tgparts:bad/file.mp4'), null);
  assert.equal(parseTelegramSplitKey('tgmsg:123/file.mp4'), null);
});

test('chooseTelegramSplitPlan splits Bot API > 15 MB and MTProto > threshold cleanly', () => {
  // Small Bot API photo stays single message
  const smallBot = chooseTelegramSplitPlan({
    fileSize: 8 * MB,
    fileName: 'photo.jpg',
    lane: 'bot',
  });
  assert.equal(smallBot.shouldSplit, false);

  // 40 MB video on Bot API splits into 15 + 15 + 10 MB parts
  const medBot = chooseTelegramSplitPlan({
    fileSize: 40 * MB,
    fileName: 'clip.mp4',
    lane: 'bot',
  });
  assert.equal(medBot.shouldSplit, true);
  assert.equal(medBot.parts.length, 3);
  assert.deepEqual(
    medBot.parts.map((p) => [p.offset, p.size]),
    [
      [0, 15 * MB],
      [15 * MB, 15 * MB],
      [30 * MB, 10 * MB],
    ]
  );

  // 3.5 GB video on Embedded MTProto splits into 192 MB parts (19 parts)
  const giantMtproto = chooseTelegramSplitPlan({
    fileSize: 3.5 * GB,
    fileName: 'movie.mp4',
    lane: 'mtproto-embedded',
  });
  assert.equal(giantMtproto.shouldSplit, true);
  assert.equal(giantMtproto.partSizeBytes, 192 * MB);
  const sum = giantMtproto.parts.reduce((acc, p) => acc + p.size, 0);
  assert.equal(sum, 3.5 * GB);

  // Respects splitEnabled: false
  const disabled = chooseTelegramSplitPlan({
    fileSize: 500 * MB,
    fileName: 'clip.mp4',
    lane: 'mtproto-embedded',
    splitEnabled: false,
  });
  assert.equal(disabled.shouldSplit, false);
});

test('resolveHttpRangeHeader handles 200, open-ended 206 cap, closed 206, suffix, and 416', () => {
  assert.deepEqual(resolveHttpRangeHeader(undefined, 1000, 500), { status: 200, start: 0, end: 999 });
  assert.deepEqual(resolveHttpRangeHeader('bytes=0-', 1000, 250), { status: 206, start: 0, end: 249 });
  assert.deepEqual(resolveHttpRangeHeader('bytes=100-199', 1000, 250), { status: 206, start: 100, end: 199 });
  assert.deepEqual(resolveHttpRangeHeader('bytes=-100', 1000, 250), { status: 206, start: 900, end: 999 });
  assert.deepEqual(resolveHttpRangeHeader('bytes=2000-2100', 1000, 250), { status: 416 });
  assert.deepEqual(resolveHttpRangeHeader('bytes=-', 1000, 250), { status: 416 });
});

test('computeSplitSlices maps byte range directly onto overlapping parts', () => {
  const parts: TelegramSplitPart[] = [
    { index: 0, storageKey: 'tgmsg:1/a.part001', offset: 0, size: 1000 },
    { index: 1, storageKey: 'tgmsg:2/a.part002', offset: 1000, size: 1000 },
    { index: 2, storageKey: 'tgmsg:3/a.part003', offset: 2000, size: 500 },
  ];

  // Range strictly in middle part
  const midOnly = computeSplitSlices(parts, 1200, 1499);
  assert.equal(midOnly.length, 1);
  assert.deepEqual(
    { idx: midOnly[0].partIndex, start: midOnly[0].localStart, end: midOnly[0].localEnd, len: midOnly[0].length },
    { idx: 1, start: 200, end: 499, len: 300 }
  );

  // Range spanning across all 3 parts
  const cross = computeSplitSlices(parts, 950, 2099);
  assert.equal(cross.length, 3);
  assert.deepEqual(
    cross.map((s) => [s.partIndex, s.localStart, s.localEnd, s.length]),
    [
      [0, 950, 999, 50],
      [1, 0, 999, 1000],
      [2, 0, 99, 100],
    ]
  );
});
