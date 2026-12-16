/**
 * Helpers for pooling multiple Telegram Bot API tokens in the same channel
 * to multiply Bot API upload and download throughput while routing `getFile`
 * requests back to the exact bot token that owns each `file_id`.
 */

export interface TelegramBotSlot {
  index: number;
  token: string;
  cooldownUntil: number;
  uploadChain: Promise<unknown>;
  filePathCache: Map<string, { filePath: string; expiresAt: number }>;
  inFlight: number;
}

/**
 * Parses primary `botToken` + comma/whitespace/newline-separated `botTokensRaw`,
 * keeping `botToken` at index 0 for backwards compatibility with existing `tg:` keys.
 */
export function parseTelegramBotTokens(botToken?: string, botTokensRaw?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const add = (raw?: string) => {
    const t = (raw || '').trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };

  add(botToken);
  if (botTokensRaw) {
    for (const part of botTokensRaw.split(/[\s,;]+/)) {
      add(part);
    }
  }
  return out;
}

export function createTelegramBotPool(tokens: string[]): TelegramBotSlot[] {
  return tokens.map((token, index) => ({
    index,
    token,
    cooldownUntil: 0,
    uploadChain: Promise.resolve(),
    filePathCache: new Map(),
    inFlight: 0,
  }));
}

/**
 * Picks the least-loaded bot slot that is not in a 429 rate-limit cooldown,
 * rotating round-robin across ties.
 */
export function selectBotSlotForUpload(
  pool: TelegramBotSlot[],
  cursorRef: { nextIndex: number },
  now = Date.now()
): TelegramBotSlot {
  if (pool.length === 0) {
    throw new Error('Telegram bot pool is empty');
  }
  if (pool.length === 1) {
    cursorRef.nextIndex = 0;
    return pool[0];
  }

  let bestHealthy: TelegramBotSlot | null = null;
  let earliestCooldown: TelegramBotSlot = pool[0];

  for (let offset = 0; offset < pool.length; offset++) {
    const idx = (cursorRef.nextIndex + offset) % pool.length;
    const slot = pool[idx];
    if (slot.cooldownUntil < earliestCooldown.cooldownUntil) {
      earliestCooldown = slot;
    }
    if (slot.cooldownUntil <= now) {
      if (!bestHealthy || slot.inFlight < bestHealthy.inFlight) {
        bestHealthy = slot;
      }
    }
  }

  const chosen = bestHealthy || earliestCooldown;
  cursorRef.nextIndex = (chosen.index + 1) % pool.length;
  return chosen;
}

/**
 * Redacts all configured bot tokens from an error or log string.
 */
export function redactBotTokens(message: string, pool: Pick<TelegramBotSlot, 'token'>[]): string {
  let out = message;
  for (const slot of pool) {
    if (slot.token) {
      out = out.split(slot.token).join('[REDACTED_BOT_TOKEN]');
    }
  }
  return out;
}
