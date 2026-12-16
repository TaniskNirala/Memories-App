import fs from 'fs';
import crypto from 'crypto';
import { MB, GB, TELEGRAM_BOT_API_MAX_BYTES, TELEGRAM_MTPROTO_DEFAULT_MAX_BYTES, TELEGRAM_MTPROTO_PREMIUM_MAX_BYTES } from '../limits.ts';
import { sanitizeFileName } from './telegram-mtproto.ts';

export type TelegramUploadLane = 'bot' | 'mtproto-embedded' | 'mtproto-external';

export interface TelegramSplitPart {
  index: number;
  storageKey: string;
  size: number;
  offset: number;
}

export interface TelegramSplitManifest {
  id: string;
  fileName: string;
  contentType: string;
  totalSize: number;
  parts: TelegramSplitPart[];
  createdAt: string;
}

export interface SplitManifestStore {
  save(manifest: TelegramSplitManifest): void;
  get(id: string): TelegramSplitManifest | null;
  delete?(id: string): void;
}

export interface TelegramSplitPlanPart {
  index: number;
  offset: number;
  size: number;
  partName: string;
}

export interface TelegramSplitPlan {
  shouldSplit: boolean;
  lane: TelegramUploadLane;
  partSizeBytes: number;
  parts: TelegramSplitPlanPart[];
}

export interface ByteSlicePlan {
  partIndex: number;
  part: TelegramSplitPart;
  localStart: number;
  localEnd: number;
  length: number;
}

export type HttpRangeResolution =
  | { status: 200; start: number; end: number }
  | { status: 206; start: number; end: number }
  | { status: 416 };

export const BOT_SPLIT_THRESHOLD_BYTES = 15 * MB;
export const BOT_SPLIT_PART_BYTES = 15 * MB; // Safely below Telegram Bot API's 20 MB getFile ceiling
export const EXTERNAL_MTPROTO_SPLIT_THRESHOLD_BYTES = 64 * MB;
export const EXTERNAL_MTPROTO_SPLIT_PART_BYTES = 48 * MB; // Avoids OOM/timeouts on external MTProto relay
export const EMBEDDED_MTPROTO_SPLIT_THRESHOLD_BYTES = 100 * MB;
export const EMBEDDED_MTPROTO_SMALL_PART_BYTES = 64 * MB;
export const EMBEDDED_MTPROTO_LARGE_PART_BYTES = 192 * MB;
export const EMBEDDED_MTPROTO_LARGE_FILE_CUTOFF_BYTES = 1 * GB;
export const MAX_TELEGRAM_SPLIT_PARTS = 512;
export const SPLIT_OPEN_RANGE_CAP_BYTES = 16 * MB;

export function isTelegramSplitKey(storageKey: string): boolean {
  return (storageKey || '').trim().replace(/^\/+/, '').startsWith('tgparts:');
}

export function parseTelegramSplitKey(storageKey: string): { manifestId: string; fileName: string } | null {
  const clean = (storageKey || '').trim().replace(/^\/+/, '');
  if (!clean.startsWith('tgparts:')) return null;
  const rest = clean.slice('tgparts:'.length);
  const slashIdx = rest.indexOf('/');
  const manifestId = (slashIdx >= 0 ? rest.slice(0, slashIdx) : rest).trim();
  const rawName = slashIdx >= 0 ? rest.slice(slashIdx + 1) : 'file.bin';
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(manifestId)) return null;
  return {
    manifestId,
    fileName: sanitizeFileName(rawName),
  };
}

export function formatTelegramSplitKey(manifestId: string, fileName: string): string {
  return `tgparts:${manifestId}/${sanitizeFileName(fileName)}`;
}

export function generateManifestId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 20);
}

/**
 * Decides whether a file should be split for Telegram upload and computes exact byte ranges per part.
 */
export function chooseTelegramSplitPlan(params: {
  fileSize: number;
  fileName: string;
  lane: TelegramUploadLane;
  telegramPremium?: boolean;
  customBotApiUrl?: boolean;
  splitEnabled?: boolean;
  envThresholdMb?: string | number;
  envPartMb?: string | number;
}): TelegramSplitPlan {
  const { fileSize, fileName, lane } = params;
  const splitEnabled = params.splitEnabled !== false;
  const safeName = sanitizeFileName(fileName);

  if (!Number.isFinite(fileSize) || fileSize <= 0 || !splitEnabled) {
    return { shouldSplit: false, lane, partSizeBytes: 0, parts: [] };
  }

  let defaultThreshold = EMBEDDED_MTPROTO_SPLIT_THRESHOLD_BYTES;
  let defaultPart =
    fileSize > EMBEDDED_MTPROTO_LARGE_FILE_CUTOFF_BYTES
      ? EMBEDDED_MTPROTO_LARGE_PART_BYTES
      : EMBEDDED_MTPROTO_SMALL_PART_BYTES;
  let hardMaxPart = params.telegramPremium
    ? TELEGRAM_MTPROTO_PREMIUM_MAX_BYTES - 64 * MB
    : TELEGRAM_MTPROTO_DEFAULT_MAX_BYTES - 48 * MB;

  if (lane === 'bot' && !params.customBotApiUrl) {
    defaultThreshold = BOT_SPLIT_THRESHOLD_BYTES;
    defaultPart = BOT_SPLIT_PART_BYTES;
    hardMaxPart = TELEGRAM_BOT_API_MAX_BYTES - 1 * MB;
  } else if (lane === 'mtproto-external') {
    defaultThreshold = EXTERNAL_MTPROTO_SPLIT_THRESHOLD_BYTES;
    defaultPart = EXTERNAL_MTPROTO_SPLIT_PART_BYTES;
    hardMaxPart = 192 * MB;
  }

  const parsedThresholdMb =
    params.envThresholdMb !== undefined && params.envThresholdMb !== '' ? Number(params.envThresholdMb) : NaN;
  const thresholdBytes =
    Number.isFinite(parsedThresholdMb) && parsedThresholdMb > 0
      ? Math.min(Math.floor(parsedThresholdMb * MB), hardMaxPart)
      : defaultThreshold;

  const parsedPartMb =
    params.envPartMb !== undefined && params.envPartMb !== '' ? Number(params.envPartMb) : NaN;
  let partSizeBytes =
    Number.isFinite(parsedPartMb) && parsedPartMb > 0
      ? Math.min(Math.max(1 * MB, Math.floor(parsedPartMb * MB)), hardMaxPart)
      : defaultPart;

  if (fileSize <= thresholdBytes && fileSize <= hardMaxPart) {
    return { shouldSplit: false, lane, partSizeBytes: 0, parts: [] };
  }

  // Ensure total part count stays within MAX_TELEGRAM_SPLIT_PARTS whenever lane ceiling allows
  const minPartForCount = Math.ceil(fileSize / MAX_TELEGRAM_SPLIT_PARTS);
  if (minPartForCount > partSizeBytes) {
    if (minPartForCount > hardMaxPart) {
      partSizeBytes = hardMaxPart;
    } else {
      partSizeBytes = minPartForCount;
    }
  }

  const parts: TelegramSplitPlanPart[] = [];
  let offset = 0;
  let index = 0;
  while (offset < fileSize) {
    const remaining = fileSize - offset;
    const size = Math.min(partSizeBytes, remaining);
    const padIndex = String(index + 1).padStart(3, '0');
    parts.push({
      index,
      offset,
      size,
      partName: `${safeName}.part${padIndex}`,
    });
    offset += size;
    index++;
  }

  if (parts.length <= 1) {
    return { shouldSplit: false, lane, partSizeBytes: 0, parts: [] };
  }

  return {
    shouldSplit: true,
    lane,
    partSizeBytes,
    parts,
  };
}

/**
 * Parses an HTTP `Range` header for a virtual rejoined file of `totalSize` bytes.
 */
export function resolveHttpRangeHeader(
  rangeHeader: string | undefined,
  totalSize: number,
  openRangeCapBytes = SPLIT_OPEN_RANGE_CAP_BYTES
): HttpRangeResolution {
  if (!Number.isFinite(totalSize) || totalSize <= 0) {
    return { status: 416 };
  }
  if (!rangeHeader || !rangeHeader.trim()) {
    return { status: 200, start: 0, end: totalSize - 1 };
  }

  const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!m || (m[1] === '' && m[2] === '')) {
    return { status: 416 };
  }

  let start = 0;
  let end = totalSize - 1;
  if (m[1] === '') {
    const suffix = parseInt(m[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { status: 416 };
    start = Math.max(0, totalSize - suffix);
  } else {
    start = parseInt(m[1], 10);
    if (m[2] !== '') {
      end = Math.min(parseInt(m[2], 10), totalSize - 1);
    } else if (openRangeCapBytes > 0) {
      end = Math.min(totalSize - 1, start + openRangeCapBytes - 1);
    }
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || start > end) {
    return { status: 416 };
  }

  return { status: 206, start, end };
}

/**
 * Maps a global byte range [rangeStart, rangeEnd] onto only the overlapping split part(s).
 */
export function computeSplitSlices(
  parts: TelegramSplitPart[],
  rangeStart: number,
  rangeEnd: number
): ByteSlicePlan[] {
  if (parts.length === 0 || rangeEnd < rangeStart) return [];

  const slices: ByteSlicePlan[] = [];
  for (const part of parts) {
    const partStart = part.offset;
    const partEnd = part.offset + part.size - 1;
    if (partEnd < rangeStart) continue;
    if (partStart > rangeEnd) break;

    const overlapStart = Math.max(rangeStart, partStart);
    const overlapEnd = Math.min(rangeEnd, partEnd);
    slices.push({
      partIndex: part.index,
      part,
      localStart: overlapStart - partStart,
      localEnd: overlapEnd - partStart,
      length: overlapEnd - overlapStart + 1,
    });
  }
  return slices;
}

/** Reads an exact byte slice from a disk file without loading the entire file into RAM. */
export async function readFileByteRange(filePath: string, offset: number, length: number): Promise<Buffer> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await handle.read(buf, totalRead, length - totalRead, offset + totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    await handle.close();
  }
}

/** Streams a byte range from a source disk file to a new temporary part file using bounded memory. */
export async function copyFileByteRangeToTemp(
  srcPath: string,
  destPath: string,
  offset: number,
  length: number
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const readStream = fs.createReadStream(srcPath, {
      start: offset,
      end: offset + length - 1,
      highWaterMark: 1024 * 1024,
    });
    const writeStream = fs.createWriteStream(destPath, { highWaterMark: 1024 * 1024 });
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      readStream.destroy();
      writeStream.destroy();
      fs.rm(destPath, { force: true }, () => {});
      reject(err);
    };
    readStream.on('error', fail);
    writeStream.on('error', fail);
    writeStream.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    readStream.pipe(writeStream);
  });
}

/** Lightweight in-memory fallback + optional DB-backed split manifest store. */
export class InMemorySplitManifestStore implements SplitManifestStore {
  private readonly map = new Map<string, TelegramSplitManifest>();

  save(manifest: TelegramSplitManifest): void {
    this.map.set(manifest.id, manifest);
  }

  get(id: string): TelegramSplitManifest | null {
    return this.map.get(id) || null;
  }

  delete(id: string): void {
    this.map.delete(id);
  }
}
