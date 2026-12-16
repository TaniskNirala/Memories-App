import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LOCAL_OR_S3_MAX_FILE_BYTES,
  formatUploadLimitLabel,
  GB,
  MB,
  resolveMaxUploadLimit,
  TELEGRAM_BOT_API_MAX_BYTES,
  TELEGRAM_MTPROTO_DEFAULT_MAX_BYTES,
  TELEGRAM_MTPROTO_PREMIUM_MAX_BYTES,
} from './limits';

test('formatUploadLimitLabel formats MB and GB values cleanly', () => {
  assert.equal(formatUploadLimitLabel(20 * MB), '20 MB');
  assert.equal(formatUploadLimitLabel(500 * MB), '500 MB');
  assert.equal(formatUploadLimitLabel(2 * GB), '2 GB');
  assert.equal(formatUploadLimitLabel(5 * GB), '5 GB');
  assert.equal(formatUploadLimitLabel(1.5 * GB), '1.5 GB');
});

test('resolveMaxUploadLimit defaults Local and S3/B2 to 5 GB and honors MAX_UPLOAD_FILE_SIZE_MB', () => {
  const localDefault = resolveMaxUploadLimit({ backend: 'local' });
  assert.equal(localDefault.maxFileSizeBytes, DEFAULT_LOCAL_OR_S3_MAX_FILE_BYTES);
  assert.equal(localDefault.maxFileSizeLabel, '5 GB');

  const s3Default = resolveMaxUploadLimit({ backend: 's3' });
  assert.equal(s3Default.maxFileSizeBytes, 5 * GB);
  assert.equal(s3Default.maxFileSizeLabel, '5 GB');

  const s3Custom = resolveMaxUploadLimit({ backend: 's3', envMaxMb: '10240' });
  assert.equal(s3Custom.maxFileSizeBytes, 10 * GB);
  assert.equal(s3Custom.maxFileSizeLabel, '10 GB');
});

test('resolveMaxUploadLimit enforces Telegram protocol ceilings and B2 overflow cleanly', () => {
  const botOnly = resolveMaxUploadLimit({ backend: 'telegram', mtprotoEnabled: false, customBotApiUrl: false, envMaxMb: '5120' });
  assert.equal(botOnly.maxFileSizeBytes, TELEGRAM_BOT_API_MAX_BYTES);
  assert.equal(botOnly.maxFileSizeLabel, '20 MB');

  const mtprotoDefault = resolveMaxUploadLimit({ backend: 'telegram', mtprotoEnabled: true });
  assert.equal(mtprotoDefault.maxFileSizeBytes, TELEGRAM_MTPROTO_DEFAULT_MAX_BYTES);
  assert.equal(mtprotoDefault.maxFileSizeLabel, '2 GB');

  const mtprotoPremium = resolveMaxUploadLimit({ backend: 'telegram', mtprotoEnabled: true, telegramPremium: true });
  assert.equal(mtprotoPremium.maxFileSizeBytes, TELEGRAM_MTPROTO_PREMIUM_MAX_BYTES);
  assert.equal(mtprotoPremium.maxFileSizeLabel, '4 GB');

  const mtprotoMaxOverride = resolveMaxUploadLimit({ backend: 'telegram', mtprotoEnabled: true, envMaxMb: '8192' });
  assert.equal(mtprotoMaxOverride.maxFileSizeBytes, TELEGRAM_MTPROTO_PREMIUM_MAX_BYTES);
  assert.equal(mtprotoMaxOverride.maxFileSizeLabel, '4 GB');

  const hybridOverflow = resolveMaxUploadLimit({
    backend: 'telegram',
    mtprotoEnabled: true,
    b2FallbackEnabled: true,
  });
  assert.equal(hybridOverflow.maxFileSizeBytes, 5 * GB);
  assert.equal(hybridOverflow.maxFileSizeLabel, '5 GB');

  const botWithSplit = resolveMaxUploadLimit({
    backend: 'telegram',
    mtprotoEnabled: false,
    splitEnabled: true,
  });
  assert.equal(botWithSplit.maxFileSizeBytes, 5 * GB);
  assert.equal(botWithSplit.maxFileSizeLabel, '5 GB');
});
