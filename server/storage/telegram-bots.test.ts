import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTelegramBotPool,
  parseTelegramBotTokens,
  redactBotTokens,
  selectBotSlotForUpload,
} from './telegram-bots.ts';
import { parseTelegramKey } from './telegram.ts';

test('parseTelegramBotTokens merges primary and comma/newline/whitespace extra tokens with deduplication', () => {
  const tokens = parseTelegramBotTokens(
    '111:AAA',
    '222:BBB, 111:AAA\n333:CCC;  222:BBB  444:DDD'
  );
  assert.deepEqual(tokens, ['111:AAA', '222:BBB', '333:CCC', '444:DDD']);

  // Empty primary token still loads extra tokens
  const noPrimary = parseTelegramBotTokens('', '555:EEE, 666:FFF');
  assert.deepEqual(noPrimary, ['555:EEE', '666:FFF']);
});

test('selectBotSlotForUpload skips cooled-down slots, balances inFlight, and falls back to earliest cooldown', () => {
  const pool = createTelegramBotPool(['tok0', 'tok1', 'tok2']);
  const cursor = { nextIndex: 0 };

  // Round-robin when all idle
  assert.equal(selectBotSlotForUpload(pool, cursor, 1000).index, 0);
  assert.equal(selectBotSlotForUpload(pool, cursor, 1000).index, 1);
  assert.equal(selectBotSlotForUpload(pool, cursor, 1000).index, 2);

  // Cooldown skips bot 0
  pool[0].cooldownUntil = 5000;
  pool[1].inFlight = 2;
  pool[2].inFlight = 0;
  cursor.nextIndex = 0;
  assert.equal(selectBotSlotForUpload(pool, cursor, 1000).index, 2);

  // When all bots are cooled down, chooses earliest cooldownUntil
  pool[0].cooldownUntil = 9000;
  pool[1].cooldownUntil = 3000;
  pool[2].cooldownUntil = 6000;
  assert.equal(selectBotSlotForUpload(pool, cursor, 1000).index, 1);
});

test('redactBotTokens strips every pooled bot token from errors', () => {
  const pool = createTelegramBotPool(['123456:SECRET_ONE', '789012:SECRET_TWO']);
  const msg = 'Failed https://api.telegram.org/bot123456:SECRET_ONE/getMe and bot789012:SECRET_TWO/sendDocument';
  const redacted = redactBotTokens(msg, pool);
  assert.equal(redacted.includes('SECRET_ONE'), false);
  assert.equal(redacted.includes('SECRET_TWO'), false);
  assert.match(redacted, /\[REDACTED_BOT_TOKEN\]/);
});

test('parseTelegramKey handles legacy and multi-bot indexed Bot API keys cleanly', () => {
  assert.deepEqual(parseTelegramKey('tg:FILE_A/photo.jpg'), {
    lane: 'bot',
    fileId: 'FILE_A',
    msgId: undefined,
    botIndex: 0,
    fileName: 'photo.jpg',
  });

  assert.deepEqual(parseTelegramKey('tg:FILE_B@42/clip.mp4'), {
    lane: 'bot',
    fileId: 'FILE_B',
    msgId: 42,
    botIndex: 0,
    fileName: 'clip.mp4',
  });

  assert.deepEqual(parseTelegramKey('tg:FILE_C@99:2/part_001.bin'), {
    lane: 'bot',
    fileId: 'FILE_C',
    msgId: 99,
    botIndex: 2,
    fileName: 'part_001.bin',
  });

  assert.deepEqual(parseTelegramKey('tg:FILE_D:1/doc.pdf'), {
    lane: 'bot',
    fileId: 'FILE_D',
    msgId: undefined,
    botIndex: 1,
    fileName: 'doc.pdf',
  });
});
