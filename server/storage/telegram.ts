import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { PassThrough, Readable } from 'stream';
import type { Request, Response } from 'express';
import {
  StorageAdapter,
  SignedUploadUrlResult,
  PutObjectOptions,
  StorageCapabilities,
  StorageConnectionTestResult,
  TelegramExistence,
} from './types.ts';
import {
  TelegramMtprotoClient,
  resolveMimeType,
  sanitizeFileName,
  parseTelegramServerUrl,
} from './telegram-mtproto.ts';
import { needsImageConversion, readFileHeader, serveImageAsJpeg } from '../media/heic.ts';
import { resolveDownloadDisposition } from '../security/http.ts';
import { isDocumentName } from '../security/media.ts';
import { resolveMaxUploadLimit } from '../limits.ts';
import {
  SplitManifestStore,
  TelegramSplitManifest,
  TelegramSplitPart,
  TelegramSplitPlan,
  chooseTelegramSplitPlan,
  computeSplitSlices,
  copyFileByteRangeToTemp,
  formatTelegramSplitKey,
  generateManifestId,
  isTelegramSplitKey,
  parseTelegramSplitKey,
  readFileByteRange,
  resolveHttpRangeHeader,
} from './telegram-split.ts';
import { DbSplitManifestStore } from './telegram-split-store.ts';
import {
  TelegramBotSlot,
  createTelegramBotPool,
  parseTelegramBotTokens,
  redactBotTokens,
  selectBotSlotForUpload,
} from './telegram-bots.ts';
import { formatNetworkError, telegramFetch } from './telegram-http.ts';

const OFFICIAL_BOT_API_BASE = 'https://api.telegram.org';
const BOT_API_LANE_THRESHOLD = 15 * 1024 * 1024; // 15 MB (NotaForge dual-lane split, safely below 20 MB getFile limit)
const OFFICIAL_BOT_API_MAX = 20 * 1024 * 1024; // 20 MB official Telegram getFile ceiling
const FILE_PATH_CACHE_TTL_MS = 45 * 60 * 1000; // 45 mins (Telegram file_path stays valid ~1 hour)
const LOCAL_CACHE_MAX_SIZE = 15 * 1024 * 1024; // Cache images/files <= 15 MB on local disk

export interface TelegramStorageConfig {
  botToken?: string;
  botTokens?: string[];
  botTokensRaw?: string;
  chatId?: string;
  botApiBaseUrl?: string;
  apiId?: number;
  apiHash?: string;
  session?: string;
  mtprotoServerUrl?: string;
  cacheDir?: string;
  manifestStore?: SplitManifestStore;
  splitEnabled?: boolean;
}

export function isTelegramKey(storageKey: string): boolean {
  const k = (storageKey || '').trim().replace(/^\/+/, '');
  return k.startsWith('tg:') || k.startsWith('tgmsg:') || isTelegramSplitKey(k);
}

export function parseTelegramKey(
  storageKey: string
):
  | { lane: 'bot'; fileId: string; msgId?: number; botIndex: number; fileName: string }
  | { lane: 'mtproto'; msgId: number; fileName: string }
  | { lane: 'split'; manifestId: string; fileName: string }
  | null {
  const clean = (storageKey || '').trim().replace(/^\/+/, '');
  if (clean.startsWith('tg:')) {
    const rest = clean.slice(3);
    const slashIdx = rest.indexOf('/');
    const idPart = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    const fileName = slashIdx >= 0 ? rest.slice(slashIdx + 1) : 'file.bin';
    // Supported Bot API keys:
    //   tg:<file_id>@<message_id>:<bot_index>/<name>
    //   tg:<file_id>@<message_id>/<name>          (bot_index defaults to 0)
    //   tg:<file_id>:<bot_index>/<name>
    //   tg:<file_id>/<name>                       (legacy, bot_index = 0)
    const atIdx = idPart.indexOf('@');
    let fileId = '';
    let msgId: number | undefined;
    let botIndex = 0;

    if (atIdx >= 0) {
      fileId = idPart.slice(0, atIdx);
      const afterAt = idPart.slice(atIdx + 1);
      const colonIdx = afterAt.indexOf(':');
      const msgStr = colonIdx >= 0 ? afterAt.slice(0, colonIdx) : afterAt;
      const msgNum = parseInt(msgStr, 10);
      if (Number.isFinite(msgNum) && msgNum > 0) msgId = msgNum;
      if (colonIdx >= 0) {
        const botNum = parseInt(afterAt.slice(colonIdx + 1), 10);
        if (Number.isFinite(botNum) && botNum >= 0) botIndex = botNum;
      }
    } else {
      const colonIdx = idPart.indexOf(':');
      if (colonIdx >= 0) {
        fileId = idPart.slice(0, colonIdx);
        const botNum = parseInt(idPart.slice(colonIdx + 1), 10);
        if (Number.isFinite(botNum) && botNum >= 0) botIndex = botNum;
      } else {
        fileId = idPart;
      }
    }

    if (!fileId) return null;
    return {
      lane: 'bot',
      fileId,
      msgId,
      botIndex,
      fileName: sanitizeFileName(fileName),
    };
  }
  if (clean.startsWith('tgmsg:')) {
    const rest = clean.slice(6);
    const slashIdx = rest.indexOf('/');
    const msgIdStr = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    const msgId = parseInt(msgIdStr, 10);
    const fileName = slashIdx >= 0 ? rest.slice(slashIdx + 1) : 'file.bin';
    if (!msgId || Number.isNaN(msgId)) return null;
    return { lane: 'mtproto', msgId, fileName: sanitizeFileName(fileName) };
  }
  const splitParsed = parseTelegramSplitKey(clean);
  if (splitParsed) {
    return {
      lane: 'split',
      manifestId: splitParsed.manifestId,
      fileName: splitParsed.fileName,
    };
  }
  return null;
}

/**
 * NotaForge Dual-Lane + Multi-Bot + Multi-Part Split Telegram Storage Adapter:
 * - Lane 1 (Bot API): Fast uncompressed `sendDocument` for files <= 15 MB with multi-bot pooling, 429 retry queue & Range forwarding.
 * - Lane 2 (MTProto): GramJS (embedded or external NotaForge server) for files > 15 MB with 8-worker uploads & HTTP 206 streaming.
 * - Auto-Split (`tgparts:`): Large files are automatically split into Telegram-safe parts, uploaded in parallel across pooled bots
 *   or MTProto workers, and rejoined on-the-fly with HTTP 206 Byte-Range seeking + parallel lookahead prefetching.
 * - Archive-on-Delete: Deleting in Nest clears local cache while keeping Telegram channel messages intact as a permanent backup archive.
 */
export class TelegramStorageAdapter implements StorageAdapter {
  private readonly bots: TelegramBotSlot[];
  private readonly botCursor = { nextIndex: 0 };
  private readonly chatId: string;
  private readonly botApiBase: string;
  private readonly isCustomBotApi: boolean;
  private readonly cacheDir: string;
  private readonly mtproto: TelegramMtprotoClient;
  private readonly manifestStore: SplitManifestStore;
  private readonly splitEnabledOverride?: boolean;

  constructor(config: TelegramStorageConfig) {
    const combinedExtraTokens = [
      ...(config.botTokens || []),
      ...(config.botTokensRaw ? [config.botTokensRaw] : []),
    ].join('\n');
    const tokens = parseTelegramBotTokens(config.botToken, combinedExtraTokens);
    this.bots = createTelegramBotPool(tokens);
    this.chatId = (config.chatId || '').trim();

    const parsedBase = parseTelegramServerUrl(config.botApiBaseUrl);
    this.botApiBase = parsedBase || OFFICIAL_BOT_API_BASE;
    this.isCustomBotApi = Boolean(parsedBase && parsedBase !== OFFICIAL_BOT_API_BASE);

    this.cacheDir = path.resolve(config.cacheDir || path.join(process.cwd(), 'uploads', 'tg-cache'));
    if (!fs.existsSync(this.cacheDir)) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    }

    this.manifestStore = config.manifestStore || new DbSplitManifestStore();
    this.splitEnabledOverride = config.splitEnabled;

    this.mtproto = new TelegramMtprotoClient({
      apiId: config.apiId,
      apiHash: config.apiHash,
      session: config.session,
      chatId: this.chatId,
      externalServerUrl: config.mtprotoServerUrl,
    });
  }

  public getBotCount(): number {
    return this.bots.length;
  }

  private getBotSlot(botIndex = 0): TelegramBotSlot | undefined {
    if (!Number.isInteger(botIndex) || botIndex < 0 || botIndex >= this.bots.length) {
      return undefined;
    }
    return this.bots[botIndex];
  }

  public hasBotApi(): boolean {
    return this.bots.length > 0 && Boolean(this.chatId);
  }

  public hasMtproto(): boolean {
    return this.mtproto.isEnabled();
  }

  public isSplittingEnabled(): boolean {
    if (this.splitEnabledOverride !== undefined) return this.splitEnabledOverride;
    return process.env.TELEGRAM_SPLIT_ENABLED !== 'false';
  }

  private redactSecret(msg: string): string {
    return redactBotTokens(msg, this.bots);
  }

  /**
   * Computes a deterministic, strictly confined local disk cache path for a Telegram key.
   */
  public getLocalCachePath(storageKey: string): string {
    const parsed = parseTelegramKey(storageKey);
    const ext = parsed ? path.extname(parsed.fileName).toLowerCase() : '.bin';
    const safeExt = /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : '.bin';
    const hash = crypto.createHash('sha256').update(storageKey).digest('hex');
    const resolved = path.resolve(this.cacheDir, `${hash}${safeExt}`);
    if (!resolved.startsWith(this.cacheDir + path.sep)) {
      throw new Error('Invalid Telegram cache path');
    }
    return resolved;
  }

  public saveToLocalCache(storageKey: string, data: Buffer): void {
    try {
      if (data.length > LOCAL_CACHE_MAX_SIZE) return;
      const target = this.getLocalCachePath(storageKey);
      fs.writeFileSync(target, data);
    } catch {}
  }

  public copyFileToLocalCache(storageKey: string, sourceFilePath: string, fileSize?: number): void {
    try {
      if (fileSize !== undefined && fileSize > LOCAL_CACHE_MAX_SIZE) return;
      if (!fs.existsSync(sourceFilePath)) return;
      const stat = fs.statSync(sourceFilePath);
      if (stat.size > LOCAL_CACHE_MAX_SIZE) return;
      const target = this.getLocalCachePath(storageKey);
      fs.copyFileSync(sourceFilePath, target);
    } catch {}
  }

  public getCapabilities(): StorageCapabilities {
    const botApiEnabled = this.hasBotApi();
    const botCount = this.bots.length;
    const mtprotoEnabled = this.hasMtproto();
    const mtprotoMode = this.mtproto.getMode();
    const splitEnabled = this.isSplittingEnabled() && (botApiEnabled || mtprotoEnabled);

    let mode = 'Telegram Cloud';
    if (botApiEnabled && mtprotoEnabled) {
      mode =
        botCount > 1
          ? `Telegram Dual-Lane (${botCount} Bots + MTProto)`
          : 'Telegram Dual-Lane (Bot API + MTProto)';
    } else if (mtprotoEnabled) {
      mode =
        mtprotoMode === 'external'
          ? 'Telegram MTProto (External Server)'
          : 'Telegram MTProto (Embedded)';
    } else if (botApiEnabled) {
      if (this.isCustomBotApi) {
        mode =
          botCount > 1
            ? `Telegram Bot API (Custom Server • ${botCount} Bots)`
            : 'Telegram Bot API (Custom Server)';
      } else {
        mode = botCount > 1 ? `Telegram Bot API (${botCount} Bots Pooled)` : 'Telegram Bot API';
      }
    }

    const { maxFileSizeBytes, maxFileSizeLabel } = resolveMaxUploadLimit({
      backend: 'telegram',
      envMaxMb: process.env.MAX_UPLOAD_FILE_SIZE_MB,
      mtprotoEnabled,
      customBotApiUrl: this.isCustomBotApi,
      telegramPremium: process.env.TELEGRAM_PREMIUM === 'true',
      splitEnabled,
    });

    return {
      backend: 'telegram',
      mode,
      maxFileSizeBytes,
      maxFileSizeLabel,
      botApiEnabled,
      botCount,
      mtprotoEnabled,
      mtprotoMode,
      customBotApiUrl: this.isCustomBotApi,
      b2FallbackEnabled: false,
      splitUploadsEnabled: splitEnabled,
      archiveOnDelete: true,
      mtprotoConnected: mtprotoEnabled ? this.mtproto.isConnected() : undefined,
      channelTitle: this.mtproto.getChannelTitle(),
    };
  }

  async getSignedUploadUrl(
    storageKey: string,
    contentType: string
  ): Promise<SignedUploadUrlResult> {
    // Uploads always go through Nest's authenticated multipart endpoint so credentials stay server-side
    return {
      uploadUrl: '/api/posts/upload-file',
      method: 'POST',
      headers: { 'Content-Type': contentType },
      storageKey,
    };
  }

  async getSignedViewUrl(storageKey: string): Promise<string> {
    // Always proxy through server so Telegram bot tokens and MTProto sessions never reach browsers.
    // Use clean path URLs ending with the real filename for HTML5 <video> players on Chrome, Safari, iOS, and Android.
    const parsed = parseTelegramKey(storageKey);
    if (parsed && parsed.lane === 'mtproto') {
      return `/api/storage/file/${parsed.msgId}/${encodeURIComponent(parsed.fileName)}`;
    }
    if (parsed && parsed.lane === 'split') {
      return `/api/storage/split/${encodeURIComponent(parsed.manifestId)}/${encodeURIComponent(parsed.fileName)}`;
    }
    return `/api/storage/view?key=${encodeURIComponent(storageKey)}`;
  }

  /**
   * Detects media whose Telegram message was deleted from the channel.
   * Expands split `tgparts:` manifests so deletion of any part flags the whole file cleanly.
   */
  async checkTelegramExistence(storageKeys: string[]): Promise<Record<string, TelegramExistence>> {
    const out: Record<string, TelegramExistence> = {};
    const mtprotoKeys = new Map<number, string[]>();
    const botChecks: { key: string; msgId: number; botIndex: number; fileName: string }[] = [];
    const splitManifests = new Map<string, string[]>(); // parentSplitKey -> [partKey...]

    const enqueueLeafKey = (key: string) => {
      out[key] = 'unknown';
      const parsed = parseTelegramKey(key);
      if (!parsed || parsed.lane === 'split') return;
      if (parsed.lane === 'mtproto') {
        const list = mtprotoKeys.get(parsed.msgId) || [];
        list.push(key);
        mtprotoKeys.set(parsed.msgId, list);
      } else if (parsed.msgId) {
        botChecks.push({
          key,
          msgId: parsed.msgId,
          botIndex: parsed.botIndex,
          fileName: parsed.fileName,
        });
      }
    };

    for (const key of storageKeys) {
      out[key] = 'unknown';
      const parsed = parseTelegramKey(key);
      if (!parsed) continue;
      if (parsed.lane === 'split') {
        const manifest = this.manifestStore.get(parsed.manifestId);
        if (!manifest || manifest.parts.length === 0) continue;
        const partKeys = manifest.parts.map((p) => p.storageKey);
        splitManifests.set(key, partKeys);
        for (const pk of partKeys) enqueueLeafKey(pk);
      } else {
        enqueueLeafKey(key);
      }
    }

    if (mtprotoKeys.size > 0) {
      const res = await this.mtproto.checkMessagesExist([...mtprotoKeys.keys()]);
      if (res) {
        for (const [msgId, keys] of mtprotoKeys) {
          if (!res.has(msgId)) continue;
          for (const k of keys) out[k] = res.get(msgId) ? 'exists' : 'deleted';
        }
      }
    }

    if (botChecks.length > 0 && this.hasBotApi()) {
      for (const check of botChecks) {
        const slot = this.getBotSlot(check.botIndex) || this.bots[0];
        if (!slot) continue;
        try {
          const res = await telegramFetch(
            `${this.botApiBase}/bot${slot.token}/editMessageCaption`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: this.chatId,
                message_id: check.msgId,
                caption: check.fileName,
              }),
            },
            { attempts: 2, timeoutMs: 10_000 }
          );
          const json: any = await res.json().catch(() => ({}));
          if (res.status === 429 || json?.error_code === 429) {
            const retryAfterSec = Number(json?.parameters?.retry_after) || 3;
            slot.cooldownUntil = Math.max(slot.cooldownUntil, Date.now() + (retryAfterSec + 0.5) * 1000);
            break; // back off; try again next cycle
          }
          if (json?.ok) {
            out[check.key] = 'exists';
            continue;
          }
          const desc = String(json?.description || '').toLowerCase();
          if (desc.includes('message is not modified')) {
            out[check.key] = 'exists';
          } else if (desc.includes('message to edit not found') || desc.includes('message_id_invalid')) {
            out[check.key] = 'deleted';
          }
        } catch {
          // network hiccup => unknown
        }
        await new Promise((r) => setTimeout(r, 250)); // gentle pacing
      }
    }

    for (const [splitKey, partKeys] of splitManifests) {
      const states = partKeys.map((pk) => out[pk] || 'unknown');
      if (states.some((s) => s === 'deleted')) {
        out[splitKey] = 'deleted';
      } else if (states.every((s) => s === 'exists')) {
        out[splitKey] = 'exists';
      } else {
        out[splitKey] = 'unknown';
      }
    }

    return out;
  }

  /**
   * Archive-on-delete: clears local cache copy while intentionally keeping the Telegram channel message intact.
   */
  async deleteObject(storageKey: string): Promise<void> {
    if (!isTelegramKey(storageKey)) return;
    try {
      const cached = this.getLocalCachePath(storageKey);
      if (fs.existsSync(cached)) {
        fs.unlinkSync(cached);
      }
    } catch {}
    console.log(`🗄️ [Telegram Archive] Removed app reference for ${storageKey}; original document kept archived in Telegram channel.`);
  }

  /**
   * Splits a file into Telegram-safe parts, uploads them (concurrently for MTProto, rate-paced for Bot API),
   * saves the durable split manifest, and returns `tgparts:<manifestId>/<safeName>`.
   */
  private async putSplitObject(
    plan: TelegramSplitPlan,
    safeName: string,
    contentType: string,
    fileSize: number,
    data: Buffer,
    filePath: string | undefined,
    onProgress?: (pct: number) => void
  ): Promise<string> {
    if (!this.hasBotApi() && !this.hasMtproto()) {
      throw new Error('Telegram storage is not configured.');
    }

    const totalParts = plan.parts.length;
    const partProgress = new Float64Array(totalParts);
    const reportOverallProgress = () => {
      if (!onProgress || fileSize <= 0) return;
      let weighted = 0;
      for (let i = 0; i < totalParts; i++) {
        weighted += partProgress[i] * plan.parts[i].size;
      }
      const pct = Math.min(99, Math.max(1, Math.round((weighted / fileSize) * 100)));
      onProgress(pct);
    };

    const uploadedParts: TelegramSplitPart[] = new Array(totalParts);
    const mime = resolveMimeType(contentType, safeName);

    if (plan.lane === 'bot') {
      // Distribute parts concurrently across all pooled bot tokens (each bot has its own serialized 429 queue)
      const botConcurrency = Math.min(Math.max(1, this.bots.length), totalParts, 6);
      let cursor = 0;

      await Promise.all(
        Array.from({ length: botConcurrency }, async () => {
          while (true) {
            const idx = cursor++;
            if (idx >= totalParts) break;
            const part = plan.parts[idx];
            const partBuf =
              filePath && fs.existsSync(filePath)
                ? await readFileByteRange(filePath, part.offset, part.size)
                : data.subarray(part.offset, part.offset + part.size);

            const partKey = await this.enqueueBotUpload(
              partBuf,
              part.partName,
              'application/octet-stream',
              (pct) => {
                partProgress[idx] = pct / 100;
                reportOverallProgress();
              }
            );

            partProgress[idx] = 1;
            reportOverallProgress();
            uploadedParts[idx] = {
              index: part.index,
              storageKey: partKey,
              size: part.size,
              offset: part.offset,
            };
          }
        })
      );
    } else {
      // MTProto lane (embedded or external): ensure source exists on disk so we slice without RAM spikes
      let tempFullSource: string | null = null;
      let sourcePath = filePath;
      if (!sourcePath || !fs.existsSync(sourcePath)) {
        tempFullSource = path.join(this.cacheDir, `tmp_src_${Date.now()}_${crypto.randomUUID()}_${safeName}`);
        fs.writeFileSync(tempFullSource, data);
        sourcePath = tempFullSource;
      }

      const concurrency = totalParts >= 2 ? 2 : 1;
      const workersPerPart = concurrency > 1 ? 4 : 8;
      let cursor = 0;

      const uploadOnePart = async (idx: number) => {
        const part = plan.parts[idx];
        const partTmp = path.join(this.cacheDir, `tmp_part_${Date.now()}_${crypto.randomUUID()}_${part.partName}`);
        try {
          await copyFileByteRangeToTemp(sourcePath!, partTmp, part.offset, part.size);
          let lastErr: unknown;
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              const res = await this.mtproto.uploadFile(
                partTmp,
                part.partName,
                part.size,
                (pct) => {
                  partProgress[idx] = pct / 100;
                  reportOverallProgress();
                },
                { workers: workersPerPart }
              );
              partProgress[idx] = 1;
              reportOverallProgress();
              uploadedParts[idx] = {
                index: part.index,
                storageKey: res.storageKey,
                size: part.size,
                offset: part.offset,
              };
              lastErr = null;
              break;
            } catch (err) {
              lastErr = err;
              if (attempt < 3) {
                await new Promise((r) => setTimeout(r, 1000 * attempt));
              }
            }
          }
          if (lastErr) throw lastErr;
        } finally {
          fs.unlink(partTmp, () => {});
        }
      };

      try {
        await Promise.all(
          Array.from({ length: concurrency }, async () => {
            while (true) {
              const nextIdx = cursor++;
              if (nextIdx >= totalParts) break;
              await uploadOnePart(nextIdx);
            }
          })
        );
      } finally {
        if (tempFullSource) {
          fs.unlink(tempFullSource, () => {});
        }
      }
    }

    const manifestId = generateManifestId();
    const manifest: TelegramSplitManifest = {
      id: manifestId,
      fileName: safeName,
      contentType: mime,
      totalSize: fileSize,
      parts: uploadedParts,
      createdAt: new Date().toISOString(),
    };
    this.manifestStore.save(manifest);

    if (fileSize <= LOCAL_CACHE_MAX_SIZE && filePath && fs.existsSync(filePath)) {
      this.copyFileToLocalCache(formatTelegramSplitKey(manifestId, safeName), filePath, fileSize);
    }
    if (onProgress) onProgress(100);

    return formatTelegramSplitKey(manifestId, safeName);
  }

  /**
   * Uploads an uncompressed Document to Telegram via the optimal lane,
   * automatically splitting large files into fast parallel-resilient parts when needed:
   * - Bot API only: <= 15 MB single sendDocument; > 15 MB auto-split into 15 MB parts (`tgparts:`)
   * - MTProto: <= threshold single message (`tgmsg:`); larger files auto-split into 48–192 MB parts (`tgparts:`)
   */
  async putObject(
    storageKey: string,
    data: Buffer,
    contentType: string,
    options?: PutObjectOptions
  ): Promise<string> {
    const safeName = sanitizeFileName(options?.fileName || path.basename(storageKey));
    const fileSize = options?.fileSize ?? data.length;
    const filePath = options?.filePath;

    const mtprotoEnabled = this.hasMtproto();
    const botApiEnabled = this.hasBotApi();
    if (!mtprotoEnabled && !botApiEnabled) {
      throw new Error(
        'Telegram storage is not configured. Set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID or MTProto credentials (TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_SESSION, TELEGRAM_CHAT_ID).'
      );
    }

    const multiBotPreferred =
      botApiEnabled &&
      this.bots.length >= 2 &&
      this.isSplittingEnabled() &&
      process.env.TELEGRAM_PREFER_MTPROTO !== 'true';

    const useMtproto =
      mtprotoEnabled &&
      (!botApiEnabled ||
        (!this.isCustomBotApi && !multiBotPreferred && fileSize > BOT_API_LANE_THRESHOLD));

    const lane = useMtproto
      ? this.mtproto.getMode() === 'external'
        ? 'mtproto-external'
        : 'mtproto-embedded'
      : 'bot';

    const splitPlan = chooseTelegramSplitPlan({
      fileSize,
      fileName: safeName,
      lane,
      telegramPremium: process.env.TELEGRAM_PREMIUM === 'true',
      customBotApiUrl: this.isCustomBotApi,
      splitEnabled: this.isSplittingEnabled(),
      envThresholdMb: process.env.TELEGRAM_SPLIT_THRESHOLD_MB,
      envPartMb: process.env.TELEGRAM_SPLIT_PART_MB,
    });

    if (splitPlan.shouldSplit) {
      return this.putSplitObject(
        splitPlan,
        safeName,
        contentType,
        fileSize,
        data,
        filePath,
        options?.onProgress
      );
    }

    if (useMtproto) {
      let tempPathToClean: string | null = null;
      let targetDiskPath = filePath;
      if (!targetDiskPath || !fs.existsSync(targetDiskPath)) {
        tempPathToClean = path.join(this.cacheDir, `tmp_${Date.now()}_${crypto.randomUUID()}_${safeName}`);
        fs.writeFileSync(tempPathToClean, data);
        targetDiskPath = tempPathToClean;
      }

      try {
        const result = await this.mtproto.uploadFile(targetDiskPath, safeName, fileSize, options?.onProgress);
        if (fileSize <= LOCAL_CACHE_MAX_SIZE) {
          this.copyFileToLocalCache(result.storageKey, targetDiskPath, fileSize);
        }
        return result.storageKey;
      } finally {
        if (tempPathToClean) {
          fs.unlink(tempPathToClean, () => {});
        }
      }
    }

    if (!this.isCustomBotApi && fileSize > OFFICIAL_BOT_API_MAX) {
      throw new Error(
        `File "${safeName}" (${(fileSize / (1024 * 1024)).toFixed(1)} MB) exceeds Telegram Bot API's 20 MB download limit. Enable TELEGRAM_SPLIT_ENABLED=true or configure MTProto.`
      );
    }

    const bufferToSend = data.length > 0 ? data : filePath ? fs.readFileSync(filePath) : Buffer.alloc(0);
    const finalKey = await this.enqueueBotUpload(bufferToSend, safeName, contentType, options?.onProgress);
    this.saveToLocalCache(finalKey, bufferToSend);
    return finalKey;
  }

  /**
   * Dispatches a Bot API `sendDocument` upload onto the least-loaded healthy bot slot,
   * serializing per-bot bursts while allowing N bots to upload concurrently.
   */
  private enqueueBotUpload(
    data: Buffer,
    fileName: string,
    contentType: string,
    onProgress?: (pct: number) => void
  ): Promise<string> {
    const slot = selectBotSlotForUpload(this.bots, this.botCursor);
    slot.inFlight += 1;

    const task = slot.uploadChain.then(async () => {
      try {
        const waitMs = slot.cooldownUntil - Date.now();
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        return await this.sendDocumentViaBotApi(slot, data, fileName, contentType, onProgress);
      } finally {
        slot.inFlight = Math.max(0, slot.inFlight - 1);
      }
    });

    // Ensure chain continues even if one upload fails
    slot.uploadChain = task.catch(() => {});
    return task;
  }

  private async sendDocumentViaBotApi(
    slot: TelegramBotSlot,
    data: Buffer,
    fileName: string,
    contentType: string,
    onProgress?: (pct: number) => void
  ): Promise<string> {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (onProgress) onProgress(attempt === 1 ? 35 : 50);

        const formData = new FormData();
        formData.append('chat_id', this.chatId);
        formData.append('disable_content_type_detection', 'true');
        formData.append('caption', fileName);
        formData.append('document', new Blob([new Uint8Array(data)], { type: contentType || 'application/octet-stream' }), fileName);

        const res = await telegramFetch(
          `${this.botApiBase}/bot${slot.token}/sendDocument`,
          {
            method: 'POST',
            body: formData,
          },
          { attempts: 1, timeoutMs: 120_000 }
        );

        const json: any = await res.json().catch(() => ({}));

        if (res.status === 429 || json?.error_code === 429) {
          const retryAfterSec = Number(json?.parameters?.retry_after) || 3;
          const cooldownMs = (retryAfterSec + 0.5) * 1000;
          slot.cooldownUntil = Math.max(slot.cooldownUntil, Date.now() + cooldownMs);
          console.warn(
            `⏳ [Telegram Bot #${slot.index + 1}] Rate limit hit; waiting ${retryAfterSec}s before retry (${attempt}/${maxAttempts})...`
          );
          await new Promise((r) => setTimeout(r, cooldownMs));
          continue;
        }

        if (!res.ok || !json?.ok) {
          const desc = this.redactSecret(json?.description || `HTTP ${res.status}`);
          throw new Error(`Telegram sendDocument failed (Bot #${slot.index + 1}): ${desc}`);
        }

        const doc = json.result?.document || json.result?.video || json.result?.audio || json.result?.photo?.slice(-1)?.[0];
        const fileId: string | undefined = doc?.file_id;
        if (!fileId) {
          throw new Error('Telegram sendDocument succeeded but did not return a file_id');
        }

        if (onProgress) onProgress(100);
        const messageId = Number(json.result?.message_id);
        const botSuffix = slot.index > 0 ? `:${slot.index}` : '';
        return Number.isFinite(messageId) && messageId > 0
          ? `tg:${fileId}@${messageId}${botSuffix}/${fileName}`
          : `tg:${fileId}${botSuffix}/${fileName}`;
      } catch (err: any) {
        if (attempt >= maxAttempts) {
          throw new Error(this.redactSecret(err?.message || String(err)));
        }
        await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }

    throw new Error('Telegram upload failed after retries');
  }

  private async resolveBotFilePath(
    fileId: string,
    botIndex = 0,
    forceRefresh = false
  ): Promise<{ slot: TelegramBotSlot; filePath: string } | null> {
    const slot = this.getBotSlot(botIndex);
    if (!slot) return null;

    if (!forceRefresh) {
      const cached = slot.filePathCache.get(fileId);
      if (cached && Date.now() < cached.expiresAt) {
        return { slot, filePath: cached.filePath };
      }
    }

    try {
      const res = await telegramFetch(
        `${this.botApiBase}/bot${slot.token}/getFile?file_id=${encodeURIComponent(fileId)}`,
        {},
        { attempts: 3, timeoutMs: 15_000 }
      );
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok || !json?.result?.file_path) {
        console.warn(
          `⚠️ [Telegram Bot #${slot.index + 1}] getFile failed:`,
          this.redactSecret(json?.description || `HTTP ${res.status}`)
        );
        return null;
      }

      const filePath = String(json.result.file_path);
      slot.filePathCache.set(fileId, {
        filePath,
        expiresAt: Date.now() + FILE_PATH_CACHE_TTL_MS,
      });
      return { slot, filePath };
    } catch (err) {
      console.warn(
        `⚠️ [Telegram Bot #${slot.index + 1}] getFile network error:`,
        this.redactSecret(formatNetworkError(err))
      );
      return null;
    }
  }

  /**
   * Downloads an exact byte range [localStart, localEnd] from a single Bot API part into a Buffer
   * (used for zero-latency parallel lookahead prefetching across pooled bots).
   */
  private async fetchBotPartSliceBuffer(
    fileId: string,
    botIndex: number,
    localStart: number,
    localEnd: number,
    msgId?: number
  ): Promise<Buffer | null> {
    const expectedLen = localEnd - localStart + 1;
    let resolved = await this.resolveBotFilePath(fileId, botIndex);

    if (resolved) {
      if (this.isCustomBotApi && path.isAbsolute(resolved.filePath) && fs.existsSync(resolved.filePath)) {
        return readFileByteRange(resolved.filePath, localStart, expectedLen);
      }

      const doFetch = async (slot: TelegramBotSlot, tgPath: string) => {
        const url = `${this.botApiBase}/file/bot${slot.token}/${tgPath.replace(/^\/+/, '')}`;
        return telegramFetch(
          url,
          { headers: { Range: `bytes=${localStart}-${localEnd}` } },
          { attempts: 3, timeoutMs: 20_000 }
        );
      };

      try {
        let res = await doFetch(resolved.slot, resolved.filePath);
        if (res.status === 404) {
          resolved = await this.resolveBotFilePath(fileId, botIndex, true);
          if (resolved) {
            res = await doFetch(resolved.slot, resolved.filePath);
          }
        }
        if (res.ok || res.status === 206) {
          const full = Buffer.from(await res.arrayBuffer());
          if (res.status === 206) {
            return full.length > expectedLen ? full.subarray(0, expectedLen) : full;
          }
          return full.subarray(localStart, localStart + expectedLen);
        }
      } catch (err) {
        console.warn(
          `⚠️ [Telegram Bot #${(resolved?.slot.index ?? botIndex) + 1}] Part prefetch fetch failed (${this.redactSecret(formatNetworkError(err))})${msgId && this.hasMtproto() ? '; falling back to MTProto' : ''}`
        );
      }
    }

    // Fallback to MTProto via msgId if the owning bot token was removed or Bot API HTTP failed
    if (msgId && this.hasMtproto()) {
      const chunks: Buffer[] = [];
      const ok = await this.mtproto.streamMessageSlice(
        msgId,
        'part.bin',
        localStart,
        localEnd,
        async (chunk) => {
          chunks.push(chunk);
        },
        () => false
      );
      if (ok && chunks.length > 0) {
        return Buffer.concat(chunks);
      }
    }

    return null;
  }

  /**
   * Streams an exact byte range [localStart, localEnd] from a Bot API part directly into `onChunk`.
   */
  private async streamBotPartSlice(
    fileId: string,
    botIndex: number,
    localStart: number,
    localEnd: number,
    onChunk: (buf: Buffer) => Promise<void>,
    isClosed: () => boolean,
    msgId?: number
  ): Promise<boolean> {
    const expectedLen = localEnd - localStart + 1;
    let resolved = await this.resolveBotFilePath(fileId, botIndex);
    let sent = 0;

    if (resolved) {
      if (this.isCustomBotApi && path.isAbsolute(resolved.filePath) && fs.existsSync(resolved.filePath)) {
        const localFile = resolved.filePath;
        await new Promise<void>((resolve, reject) => {
          const rs = fs.createReadStream(localFile, { start: localStart, end: localEnd });
          let settled = false;
          const done = (err?: Error) => {
            if (settled) return;
            settled = true;
            if (err) reject(err);
            else resolve();
          };
          rs.on('data', (chunk: string | Buffer) => {
            if (isClosed()) {
              rs.destroy();
              done();
              return;
            }
            rs.pause();
            onChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
              .then(() => {
                if (!isClosed()) rs.resume();
              })
              .catch(done);
          });
          rs.on('end', () => done());
          rs.on('error', done);
        });
        return true;
      }

      const doFetch = async (slot: TelegramBotSlot, tgPath: string) => {
        const url = `${this.botApiBase}/file/bot${slot.token}/${tgPath.replace(/^\/+/, '')}`;
        return telegramFetch(
          url,
          { headers: { Range: `bytes=${localStart}-${localEnd}` } },
          { attempts: 3, timeoutMs: 20_000 }
        );
      };

      try {
        let res = await doFetch(resolved.slot, resolved.filePath);
        if (res.status === 404) {
          resolved = await this.resolveBotFilePath(fileId, botIndex, true);
          if (resolved) {
            res = await doFetch(resolved.slot, resolved.filePath);
          }
        }
        if ((res.ok || res.status === 206) && res.body) {
          const reader = res.body.getReader();
          let toSkip = res.status === 200 ? localStart : 0;

          try {
            while (!isClosed() && sent < expectedLen) {
              const { done, value } = await reader.read();
              if (done) break;
              let buf = Buffer.from(value);
              if (toSkip > 0) {
                const drop = Math.min(toSkip, buf.length);
                toSkip -= drop;
                buf = buf.subarray(drop);
              }
              if (buf.length === 0) continue;
              const remaining = expectedLen - sent;
              if (buf.length > remaining) buf = buf.subarray(0, remaining);
              await onChunk(buf);
              sent += buf.length;
            }
          } finally {
            if (isClosed() || sent >= expectedLen) {
              reader.cancel().catch(() => {});
            }
          }
          if (sent >= expectedLen || expectedLen === 0 || isClosed()) {
            return sent > 0 || expectedLen === 0;
          }
        }
      } catch (err) {
        console.warn(
          `⚠️ [Telegram Bot #${(resolved?.slot.index ?? botIndex) + 1}] Part stream failed (${this.redactSecret(formatNetworkError(err))})${msgId && this.hasMtproto() ? '; falling back to MTProto' : ''}`
        );
      }
    }

    if (!isClosed() && sent < expectedLen && msgId && this.hasMtproto()) {
      return this.mtproto.streamMessageSlice(msgId, 'part.bin', localStart + sent, localEnd, onChunk, isClosed);
    }

    return sent > 0 && sent >= expectedLen;
  }

  /**
   * Streams a local file with full HTTP 206 Partial Content Range support.
   */
  private streamLocalFileWithRange(
    diskPath: string,
    fileName: string,
    req: Request,
    res: Response
  ): boolean {
    if (!fs.existsSync(diskPath)) return false;
    const stat = fs.statSync(diskPath);
    const fileSize = stat.size;
    const mimeType = resolveMimeType(null, fileName);

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', resolveDownloadDisposition(req, sanitizeFileName(fileName)).header);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Accept-Ranges', 'bytes');

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!m || (m[1] === '' && m[2] === '')) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        res.status(416).end();
        return true;
      }
      let start = 0;
      let end = fileSize - 1;
      if (m[1] === '') {
        start = Math.max(0, fileSize - parseInt(m[2], 10));
      } else {
        start = parseInt(m[1], 10);
        if (m[2] !== '') end = Math.min(parseInt(m[2], 10), fileSize - 1);
      }
      if (start >= fileSize || start > end) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        res.status(416).end();
        return true;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', String(end - start + 1));
      if (req.method === 'HEAD') {
        res.end();
        return true;
      }
      fs.createReadStream(diskPath, { start, end }).pipe(res);
      return true;
    }

    res.status(200);
    res.setHeader('Content-Length', String(fileSize));
    if (req.method === 'HEAD') {
      res.end();
      return true;
    }
    fs.createReadStream(diskPath).pipe(res);
    return true;
  }

  /**
   * Streams a split Telegram manifest (`tgparts:<id>/<name>`) with zero concatenation delay:
   * maps requested Range bytes onto only the overlapping parts and prefetches the next part while streaming.
   */
  private async streamSplitToResponse(
    storageKey: string,
    manifestId: string,
    fileName: string,
    req: Request,
    res: Response
  ): Promise<boolean> {
    const manifest = this.manifestStore.get(manifestId);
    if (!manifest || manifest.parts.length === 0) return false;

    const totalSize = manifest.totalSize;
    const resolution = resolveHttpRangeHeader(req.headers.range, totalSize);
    if (resolution.status === 416) {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      res.status(416).end();
      return true;
    }

    const effectiveName = fileName || manifest.fileName;
    const mimeType = resolveMimeType(manifest.contentType, effectiveName);
    const contentLength = resolution.end - resolution.start + 1;

    res.status(resolution.status);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', resolveDownloadDisposition(req, sanitizeFileName(effectiveName)).header);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Accept-Ranges', 'bytes');
    if (resolution.status === 206) {
      res.setHeader('Content-Range', `bytes ${resolution.start}-${resolution.end}/${totalSize}`);
    }
    res.setHeader('Content-Length', String(contentLength));

    if (req.method === 'HEAD') {
      res.end();
      return true;
    }

    const slices = computeSplitSlices(manifest.parts, resolution.start, resolution.end);
    if (slices.length === 0) {
      res.end();
      return true;
    }

    let closed = false;
    res.on('close', () => {
      closed = true;
    });
    const isClosed = () => closed;

    const shouldCache =
      resolution.status === 200 && totalSize > 0 && totalSize <= LOCAL_CACHE_MAX_SIZE;
    let cacheChunks: Buffer[] | null = shouldCache ? [] : null;
    let cachedBytes = 0;

    const writeChunk = async (buf: Buffer) => {
      if (closed || buf.length === 0) return;
      cachedBytes += buf.length;
      if (cacheChunks) {
        if (cachedBytes <= LOCAL_CACHE_MAX_SIZE) {
          cacheChunks.push(buf);
        } else {
          cacheChunks = null;
        }
      }
      const ok = res.write(buf);
      if (!ok && !closed) {
        await new Promise<void>((resolve) => {
          const doneWait = () => {
            res.off('drain', doneWait);
            res.off('close', doneWait);
            resolve();
          };
          res.once('drain', doneWait);
          res.once('close', doneWait);
        });
      }
    };

    // Parallel lookahead prefetch window across pooled Bot API tokens
    const prefetchWindow = Math.min(Math.max(1, this.bots.length), 4);
    const prefetched = new Map<number, Promise<Buffer | null>>();

    const schedulePrefetch = (sliceIdx: number) => {
      if (sliceIdx >= slices.length || closed || prefetched.has(sliceIdx)) return;
      const s = slices[sliceIdx];
      const parsedPart = parseTelegramKey(s.part.storageKey);
      if (parsedPart?.lane === 'bot' && s.length <= 20 * 1024 * 1024) {
        prefetched.set(
          sliceIdx,
          this.fetchBotPartSliceBuffer(
            parsedPart.fileId,
            parsedPart.botIndex,
            s.localStart,
            s.localEnd,
            parsedPart.msgId
          ).catch(() => null)
        );
      }
    };

    try {
      for (let i = 0; i < slices.length && !closed; i++) {
        const slice = slices[i];
        const parsedPart = parseTelegramKey(slice.part.storageKey);
        if (!parsedPart) {
          throw new Error(`Invalid Telegram split part key: ${slice.part.storageKey}`);
        }

        // Pull current prefetch if scheduled, then fill lookahead window
        const activePrefetch = prefetched.get(i);
        prefetched.delete(i);
        for (let k = i + 1; k <= Math.min(slices.length - 1, i + prefetchWindow); k++) {
          schedulePrefetch(k);
        }

        if (parsedPart.lane === 'mtproto') {
          const ok = await this.mtproto.streamMessageSlice(
            parsedPart.msgId,
            parsedPart.fileName,
            slice.localStart,
            slice.localEnd,
            writeChunk,
            isClosed
          );
          if (!ok && !closed) {
            throw new Error(`Failed to stream Telegram MTProto part ${parsedPart.msgId}`);
          }
        } else if (parsedPart.lane === 'bot') {
          if (activePrefetch) {
            const prefBuf = await activePrefetch;
            if (prefBuf && !closed) {
              await writeChunk(prefBuf);
              continue;
            }
          }
          const ok = await this.streamBotPartSlice(
            parsedPart.fileId,
            parsedPart.botIndex,
            slice.localStart,
            slice.localEnd,
            writeChunk,
            isClosed,
            parsedPart.msgId
          );
          if (!ok && !closed) {
            throw new Error(`Failed to stream Telegram Bot API part ${parsedPart.fileId}`);
          }
        }
      }

      if (cacheChunks && !closed && cachedBytes === totalSize) {
        this.saveToLocalCache(storageKey, Buffer.concat(cacheChunks));
      }
    } finally {
      if (!closed) res.end();
    }

    return true;
  }

  /**
   * Streams any Telegram key (`tg:`, `tgmsg:`, or `tgparts:`) directly to an Express response
   * with full Range/206 support and local caching.
   */
  async streamToResponse(storageKey: string, req: Request, res: Response): Promise<boolean> {
    const parsed = parseTelegramKey(storageKey);
    if (!parsed) return false;

    const allowConvert = req.query.raw !== '1';
    const forceCompat = req.query.compat === '1';

    // 1. Check local disk cache first for instant repeat delivery
    try {
      const cachePath = this.getLocalCachePath(storageKey);
      if (fs.existsSync(cachePath)) {
        if (allowConvert) {
          const hdr = readFileHeader(cachePath, 64);
          if (hdr && needsImageConversion(hdr, parsed.fileName, forceCompat)) {
            const converted = await serveImageAsJpeg(
              storageKey,
              async () => fs.readFileSync(cachePath),
              req,
              res,
              { forceCompat, fileName: parsed.fileName }
            );
            if (converted) return true;
          }
        }
        return this.streamLocalFileWithRange(cachePath, parsed.fileName, req, res);
      }
    } catch {}

    // 2. Multi-part split lane (`tgparts:<manifestId>/<fileName>`)
    if (parsed.lane === 'split') {
      return this.streamSplitToResponse(storageKey, parsed.manifestId, parsed.fileName, req, res);
    }

    // 3. MTProto lane (`tgmsg:<msgId>/<fileName>`)
    if (parsed.lane === 'mtproto') {
      return this.mtproto.streamToResponse(parsed.msgId, parsed.fileName, req, res);
    }

    // 4. Bot API lane (`tg:<fileId>[:botIdx]/<fileName>`)
    let resolved = await this.resolveBotFilePath(parsed.fileId, parsed.botIndex);
    if (!resolved) {
      if (parsed.msgId && this.hasMtproto()) {
        return this.mtproto.streamToResponse(parsed.msgId, parsed.fileName, req, res);
      }
      return false;
    }

    // Support co-located self-hosted Local Bot API Server (`--local` returns an absolute path on disk)
    if (this.isCustomBotApi && path.isAbsolute(resolved.filePath) && fs.existsSync(resolved.filePath)) {
      const localFile = resolved.filePath;
      if (allowConvert) {
        const hdr = readFileHeader(localFile, 64);
        if (hdr && needsImageConversion(hdr, parsed.fileName, forceCompat)) {
          const converted = await serveImageAsJpeg(
            storageKey,
            async () => fs.readFileSync(localFile),
            req,
            res,
            { forceCompat, fileName: parsed.fileName }
          );
          if (converted) return true;
        }
      }
      return this.streamLocalFileWithRange(localFile, parsed.fileName, req, res);
    }

    const fetchUpstream = async (slot: TelegramBotSlot, tgFilePath: string) => {
      const normalizedPath = tgFilePath.replace(/^\/+/, '');
      const downloadUrl = `${this.botApiBase}/file/bot${slot.token}/${normalizedPath}`;
      const rawRange = req.headers.range?.trim();
      const safeRange = rawRange && /^bytes=\d*-\d*$/.test(rawRange) ? rawRange : undefined;
      return telegramFetch(
        downloadUrl,
        safeRange ? { headers: { Range: safeRange } } : {},
        { attempts: 3, timeoutMs: 20_000 }
      );
    };

    let fileRes: globalThis.Response;
    try {
      fileRes = await fetchUpstream(resolved.slot, resolved.filePath);
      if (fileRes.status === 404) {
        // Cached file_path may have expired (>1h); refresh once and retry
        resolved = await this.resolveBotFilePath(parsed.fileId, parsed.botIndex, true);
        if (!resolved) {
          if (parsed.msgId && this.hasMtproto()) {
            return this.mtproto.streamToResponse(parsed.msgId, parsed.fileName, req, res);
          }
          return false;
        }
        fileRes = await fetchUpstream(resolved.slot, resolved.filePath);
      }
    } catch (err) {
      console.warn(
        `⚠️ [Telegram Bot #${(resolved?.slot.index ?? parsed.botIndex) + 1}] File stream fetch failed (${this.redactSecret(formatNetworkError(err))})${parsed.msgId && this.hasMtproto() ? '; falling back to MTProto' : ''}`
      );
      if (parsed.msgId && this.hasMtproto()) {
        return this.mtproto.streamToResponse(parsed.msgId, parsed.fileName, req, res);
      }
      return false;
    }

    if (!fileRes.ok && fileRes.status !== 206) {
      if (parsed.msgId && this.hasMtproto()) {
        return this.mtproto.streamToResponse(parsed.msgId, parsed.fileName, req, res);
      }
      console.warn('⚠️ [Telegram Bot API] File download failed with status:', fileRes.status);
      return false;
    }

    const contentType = resolveMimeType(fileRes.headers.get('content-type'), parsed.fileName);
    const contentLengthHeader = fileRes.headers.get('content-length');
    const contentLength = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;

    if (req.method === 'HEAD' || !fileRes.body) {
      res.status(fileRes.status);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', resolveDownloadDisposition(req, parsed.fileName).header);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Accept-Ranges', fileRes.headers.get('accept-ranges') || 'bytes');
      if (contentLengthHeader) res.setHeader('Content-Length', contentLengthHeader);
      const contentRange = fileRes.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      res.end();
      return true;
    }

    const reader = fileRes.body.getReader();
    let closed = false;
    res.on('close', () => {
      closed = true;
      reader.cancel().catch(() => {});
    });

    // Peek the first chunk BEFORE writing headers so HEIC/TIFF/RAW bytes saved under a `.jpg`
    // filename can be converted on the fly on the very first request.
    let firstBuf: Buffer | null = null;
    try {
      const firstRead = await reader.read();
      if (!firstRead.done && firstRead.value) {
        firstBuf = Buffer.from(firstRead.value);
      }
    } catch (err) {
      if (!closed && parsed.msgId && this.hasMtproto()) {
        console.warn(
          `⚠️ [Telegram Bot #${resolved.slot.index + 1}] Initial chunk read failed (${this.redactSecret(formatNetworkError(err))}); falling back to MTProto`
        );
        return this.mtproto.streamToResponse(parsed.msgId, parsed.fileName, req, res);
      }
      return false;
    }

    if (
      allowConvert &&
      firstBuf &&
      !isDocumentName(parsed.fileName) &&
      fileRes.status === 200 &&
      !req.headers.range &&
      (!contentLength || contentLength <= LOCAL_CACHE_MAX_SIZE) &&
      needsImageConversion(firstBuf, parsed.fileName, forceCompat)
    ) {
      const chunks: Buffer[] = [firstBuf];
      let total = firstBuf.length;
      try {
        while (!closed) {
          const { done, value } = await reader.read();
          if (done) break;
          const b = Buffer.from(value);
          chunks.push(b);
          total += b.length;
        }
      } catch {
        return false;
      }
      if (closed) return true;
      const fullBuf = Buffer.concat(chunks, total);
      if (fullBuf.length <= LOCAL_CACHE_MAX_SIZE) {
        this.saveToLocalCache(storageKey, fullBuf);
      }
      const served = await serveImageAsJpeg(storageKey, async () => fullBuf, req, res, {
        prefetchedBytes: fullBuf,
        forceCompat,
        fileName: parsed.fileName,
      });
      if (served) return true;
      // If conversion unexpectedly failed, send the original bytes so we don't hang
      res.status(200);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', String(fullBuf.length));
      res.setHeader('Content-Disposition', resolveDownloadDisposition(req, parsed.fileName).header);
      res.end(fullBuf);
      return true;
    }

    res.status(fileRes.status);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', resolveDownloadDisposition(req, parsed.fileName).header);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Accept-Ranges', fileRes.headers.get('accept-ranges') || 'bytes');
    if (contentLengthHeader) res.setHeader('Content-Length', contentLengthHeader);
    const contentRange = fileRes.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    // Cache full non-range responses <= 15 MB to local disk while streaming to browser
    const shouldCache = fileRes.status === 200 && !req.headers.range && (!contentLength || contentLength <= LOCAL_CACHE_MAX_SIZE);
    let cacheChunks: Buffer[] | null = shouldCache ? [] : null;
    let totalBytes = 0;

    const writeChunk = async (buf: Buffer) => {
      totalBytes += buf.length;
      if (cacheChunks) {
        if (totalBytes <= LOCAL_CACHE_MAX_SIZE) {
          cacheChunks.push(buf);
        } else {
          cacheChunks = null;
        }
      }
      const ok = res.write(buf);
      if (!ok && !closed) {
        await new Promise<void>((resolve) => {
          const doneWait = () => {
            res.off('drain', doneWait);
            res.off('close', doneWait);
            resolve();
          };
          res.once('drain', doneWait);
          res.once('close', doneWait);
        });
      }
    };

    try {
      if (firstBuf && !closed) {
        await writeChunk(firstBuf);
      }
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        await writeChunk(Buffer.from(value));
      }

      if (cacheChunks && !closed && totalBytes > 0) {
        this.saveToLocalCache(storageKey, Buffer.concat(cacheChunks));
      }
    } finally {
      if (!closed) res.end();
    }

    return true;
  }

  async getObject(storageKey: string): Promise<{ data: Buffer; contentType: string } | null> {
    const parsed = parseTelegramKey(storageKey);
    if (!parsed) return null;

    // 1. Check local cache
    try {
      const cachePath = this.getLocalCachePath(storageKey);
      if (fs.existsSync(cachePath)) {
        return {
          data: fs.readFileSync(cachePath),
          contentType: resolveMimeType(null, parsed.fileName),
        };
      }
    } catch {}

    // 2. Multi-part split lane (parallel part download + fast buffer reassembly)
    if (parsed.lane === 'split') {
      const manifest = this.manifestStore.get(parsed.manifestId);
      if (!manifest || manifest.parts.length === 0) return null;
      const buffers: Buffer[] = new Array(manifest.parts.length);
      let cursor = 0;
      const concurrency = Math.min(Math.max(4, this.bots.length), manifest.parts.length);
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (true) {
            const idx = cursor++;
            if (idx >= manifest.parts.length) break;
            const part = manifest.parts[idx];
            const obj = await this.getObject(part.storageKey);
            if (!obj) {
              throw new Error(`Missing split Telegram part ${part.index + 1}`);
            }
            buffers[idx] = obj.data;
          }
        })
      );
      const joined = Buffer.concat(buffers, manifest.totalSize);
      this.saveToLocalCache(storageKey, joined);
      return {
        data: joined,
        contentType: resolveMimeType(manifest.contentType, parsed.fileName),
      };
    }

    // 3. MTProto lane
    if (parsed.lane === 'mtproto') {
      const obj = await this.mtproto.downloadToBuffer(parsed.msgId, parsed.fileName);
      if (obj) this.saveToLocalCache(storageKey, obj.data);
      return obj;
    }

    // 4. Bot API lane
    let resolved = await this.resolveBotFilePath(parsed.fileId, parsed.botIndex);
    if (!resolved) {
      if (parsed.msgId && this.hasMtproto()) {
        const obj = await this.mtproto.downloadToBuffer(parsed.msgId, parsed.fileName);
        if (obj) this.saveToLocalCache(storageKey, obj.data);
        return obj;
      }
      return null;
    }

    if (this.isCustomBotApi && path.isAbsolute(resolved.filePath) && fs.existsSync(resolved.filePath)) {
      const data = fs.readFileSync(resolved.filePath);
      return { data, contentType: resolveMimeType(null, parsed.fileName) };
    }

    const downloadFromBot = async (slot: TelegramBotSlot, tgPath: string) =>
      telegramFetch(
        `${this.botApiBase}/file/bot${slot.token}/${tgPath.replace(/^\/+/, '')}`,
        {},
        { attempts: 3, timeoutMs: 20_000 }
      );

    try {
      let res = await downloadFromBot(resolved.slot, resolved.filePath);
      if (res.status === 404) {
        resolved = await this.resolveBotFilePath(parsed.fileId, parsed.botIndex, true);
        if (resolved) {
          res = await downloadFromBot(resolved.slot, resolved.filePath);
        }
      }
      if (res.ok) {
        const data = Buffer.from(await res.arrayBuffer());
        this.saveToLocalCache(storageKey, data);
        return {
          data,
          contentType: resolveMimeType(res.headers.get('content-type'), parsed.fileName),
        };
      }
    } catch (err) {
      console.warn(
        `⚠️ [Telegram Bot #${resolved?.slot.index !== undefined ? resolved.slot.index + 1 : 1}] getObject download failed (${this.redactSecret(formatNetworkError(err))})${parsed.msgId && this.hasMtproto() ? '; falling back to MTProto' : ''}`
      );
    }

    if (parsed.msgId && this.hasMtproto()) {
      const obj = await this.mtproto.downloadToBuffer(parsed.msgId, parsed.fileName);
      if (obj) this.saveToLocalCache(storageKey, obj.data);
      return obj;
    }
    return null;
  }

  async getObjectStream(
    storageKey: string
  ): Promise<{ stream: Readable; contentType: string; contentLength?: number; resolvedKey: string } | null> {
    const parsed = parseTelegramKey(storageKey);
    if (parsed?.lane === 'split') {
      const manifest = this.manifestStore.get(parsed.manifestId);
      if (!manifest || manifest.parts.length === 0) return null;

      const pass = new PassThrough();
      let closed = false;
      pass.on('close', () => {
        closed = true;
      });
      const writeChunk = async (buf: Buffer) => {
        if (closed || buf.length === 0) return;
        const ok = pass.write(buf);
        if (!ok && !closed) {
          await new Promise<void>((resolve) => {
            const doneWait = () => {
              pass.off('drain', doneWait);
              pass.off('close', doneWait);
              resolve();
            };
            pass.once('drain', doneWait);
            pass.once('close', doneWait);
          });
        }
      };

      void (async () => {
        try {
          for (const part of manifest.parts) {
            if (closed) break;
            const partParsed = parseTelegramKey(part.storageKey);
            if (!partParsed) continue;
            if (partParsed.lane === 'bot') {
              const ok = await this.streamBotPartSlice(
                partParsed.fileId,
                partParsed.botIndex,
                0,
                part.size - 1,
                writeChunk,
                () => closed,
                partParsed.msgId
              );
              if (!ok && !closed) {
                throw new Error(`Failed to fetch Bot API part ${part.index + 1}`);
              }
            } else if (partParsed.lane === 'mtproto') {
              const ok = await this.mtproto.streamMessageSlice(
                partParsed.msgId,
                partParsed.fileName,
                0,
                part.size - 1,
                writeChunk,
                () => closed
              );
              if (!ok && !closed) {
                throw new Error(`Failed to fetch MTProto part ${part.index + 1}`);
              }
            }
          }
          if (!closed) pass.end();
        } catch (err) {
          pass.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      })();

      return {
        stream: pass,
        contentType: resolveMimeType(manifest.contentType, parsed.fileName),
        contentLength: manifest.totalSize,
        resolvedKey: storageKey,
      };
    }

    const obj = await this.getObject(storageKey);
    if (!obj) return null;
    return {
      stream: Readable.from(obj.data),
      contentType: obj.contentType,
      contentLength: obj.data.length,
      resolvedKey: storageKey,
    };
  }

  async purgeAllObjects(): Promise<{ deleted: number; note?: string }> {
    // Archive-on-delete: never purge messages from the Telegram channel
    let clearedCache = 0;
    try {
      if (fs.existsSync(this.cacheDir)) {
        for (const f of fs.readdirSync(this.cacheDir)) {
          const full = path.resolve(this.cacheDir, f);
          if (full.startsWith(this.cacheDir + path.sep) && fs.statSync(full).isFile()) {
            fs.unlinkSync(full);
            clearedCache++;
          }
        }
      }
    } catch {}
    return {
      deleted: clearedCache,
      note: 'Telegram channel messages are preserved as a permanent backup archive; only local disk cache was cleared.',
    };
  }

  async testConnection(): Promise<StorageConnectionTestResult> {
    const lanes: StorageConnectionTestResult['lanes'] = {};
    let anyEnabled = false;
    let allEnabledOk = true;

    if (this.hasBotApi()) {
      anyEnabled = true;
      const botChecks = await Promise.all(
        this.bots.map(async (slot) => {
          try {
            const meRes = await telegramFetch(
              `${this.botApiBase}/bot${slot.token}/getMe`,
              {},
              { attempts: 2, timeoutMs: 8000 }
            );
            const meJson: any = await meRes.json().catch(() => ({}));
            if (!meRes.ok || !meJson?.ok) {
              throw new Error(this.redactSecret(meJson?.description || `getMe failed (HTTP ${meRes.status})`));
            }

            const chatRes = await telegramFetch(
              `${this.botApiBase}/bot${slot.token}/getChat?chat_id=${encodeURIComponent(this.chatId)}`,
              {},
              { attempts: 2, timeoutMs: 8000 }
            );
            const chatJson: any = await chatRes.json().catch(() => ({}));
            if (!chatRes.ok || !chatJson?.ok) {
              throw new Error(this.redactSecret(chatJson?.description || `getChat failed (HTTP ${chatRes.status})`));
            }

            return {
              ok: true as const,
              index: slot.index,
              username: meJson.result?.username ? `@${meJson.result.username}` : `Bot #${slot.index + 1}`,
              channelTitle: String(chatJson.result?.title || chatJson.result?.username || this.chatId),
            };
          } catch (err: any) {
            return {
              ok: false as const,
              index: slot.index,
              error: `Bot #${slot.index + 1}: ${this.redactSecret(err?.message || 'Bot API check failed')}`,
            };
          }
        })
      );

      const okBots = botChecks.filter((b): b is Extract<typeof b, { ok: true }> => b.ok);
      const failedBots = botChecks.filter((b): b is Extract<typeof b, { ok: false }> => !b.ok);
      const allBotsOk = failedBots.length === 0;
      if (!allBotsOk) allEnabledOk = false;

      lanes.botApi = {
        enabled: true,
        ok: allBotsOk,
        botCount: this.bots.length,
        botUsername:
          okBots.length > 0
            ? okBots.map((b) => b.username).join(', ')
            : undefined,
        channelTitle: okBots[0]?.channelTitle,
        customServer: this.isCustomBotApi,
        error: failedBots.length > 0 ? failedBots.map((b) => b.error).join('; ') : undefined,
      };
    }

    if (this.hasMtproto()) {
      anyEnabled = true;
      const mtTest = await this.mtproto.testConnection();
      lanes.mtproto = mtTest;
      if (!mtTest.ok) allEnabledOk = false;
    }

    const ok = anyEnabled && allEnabledOk;
    let summary = 'Telegram storage is not configured yet.';
    if (anyEnabled) {
      if (ok) {
        const parts: string[] = [];
        if (lanes.botApi?.ok) {
          const countLabel =
            (lanes.botApi.botCount || 1) > 1 ? `${lanes.botApi.botCount} Bots: ` : '';
          parts.push(`Bot API (${countLabel}${lanes.botApi.botUsername})`);
        }
        if (lanes.mtproto?.ok) parts.push(`MTProto (${lanes.mtproto.channelTitle || lanes.mtproto.mode})`);
        summary = `Connected to Telegram Cloud via ${parts.join(' + ')}.`;
      } else {
        const errors: string[] = [];
        if (lanes.botApi && !lanes.botApi.ok) errors.push(`Bot API: ${lanes.botApi.error}`);
        if (lanes.mtproto && !lanes.mtproto.ok) errors.push(`MTProto: ${lanes.mtproto.error}`);
        summary = `Telegram connection issue — ${errors.join('; ')}`;
      }
    }

    return { ok, summary, lanes };
  }

  async disconnect(): Promise<void> {
    await this.mtproto.disconnect();
  }
}
