/** Shared byte-size constants so limits read as `25 * MB` instead of `25 * 1024 * 1024`. */
export const KB = 1024;
export const MB = 1024 * KB;
export const GB = 1024 * MB;

/** Default per-file limit for Local Disk and S3 / Backblaze B2 / R2 storage (up from 500 MB). */
export const DEFAULT_LOCAL_OR_S3_MAX_FILE_BYTES = 5 * GB;
/** Telegram MTProto standard max document size (4 GB only if Telegram Premium / custom override). */
export const TELEGRAM_MTPROTO_DEFAULT_MAX_BYTES = 2 * GB;
/** Telegram MTProto ceiling (Telegram Premium supports up to 4 GB). */
export const TELEGRAM_MTPROTO_PREMIUM_MAX_BYTES = 4 * GB;
/** Official Telegram Bot API getFile ceiling without MTProto or a custom Bot API server. */
export const TELEGRAM_BOT_API_MAX_BYTES = 20 * MB;

export function formatUploadLimitLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes >= GB) {
    const gb = bytes / GB;
    return Number.isInteger(gb) ? `${gb} GB` : `${Number(gb.toFixed(1))} GB`;
  }
  const mb = Math.max(1, Math.round(bytes / MB));
  return `${mb} MB`;
}

export function resolveMaxUploadLimit(params: {
  backend: 'local' | 's3' | 'telegram';
  envMaxMb?: string | number;
  mtprotoEnabled?: boolean;
  customBotApiUrl?: boolean;
  telegramPremium?: boolean;
  b2FallbackEnabled?: boolean;
  splitEnabled?: boolean;
}): { maxFileSizeBytes: number; maxFileSizeLabel: string } {
  const parsedEnvMb =
    params.envMaxMb !== undefined && params.envMaxMb !== ''
      ? Number(params.envMaxMb)
      : NaN;

  let defaultBytes = DEFAULT_LOCAL_OR_S3_MAX_FILE_BYTES;
  let hardCapBytes = Number.POSITIVE_INFINITY;

  if (params.backend === 'telegram') {
    if (params.splitEnabled || params.b2FallbackEnabled) {
      // With Telegram file splitting active (or B2 fallback), accept full multi-GB uploads natively
      defaultBytes = DEFAULT_LOCAL_OR_S3_MAX_FILE_BYTES;
      hardCapBytes = Number.POSITIVE_INFINITY;
    } else if (params.mtprotoEnabled || params.customBotApiUrl) {
      defaultBytes = params.telegramPremium
        ? TELEGRAM_MTPROTO_PREMIUM_MAX_BYTES
        : TELEGRAM_MTPROTO_DEFAULT_MAX_BYTES;
      hardCapBytes = TELEGRAM_MTPROTO_PREMIUM_MAX_BYTES;
    } else {
      defaultBytes = TELEGRAM_BOT_API_MAX_BYTES;
      hardCapBytes = TELEGRAM_BOT_API_MAX_BYTES;
    }
  }

  let resolvedBytes = defaultBytes;
  if (Number.isFinite(parsedEnvMb) && parsedEnvMb > 0) {
    resolvedBytes = Math.min(Math.floor(parsedEnvMb * MB), hardCapBytes);
  }

  return {
    maxFileSizeBytes: resolvedBytes,
    maxFileSizeLabel: formatUploadLimitLabel(resolvedBytes),
  };
}

