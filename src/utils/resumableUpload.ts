/**
 * Mobile-resilient, resumable parallel-chunk upload engine + Screen Wake Lock + session cache.
 *
 * Pure state-machine logic (`runResumableChunkedUpload`) accepts an injectable `ResumableUploadTransport`
 * so every resume, screen-off pause, network-drop retry, and stall-recovery path is unit-testable.
 */
import { createUploadAbortError, isUploadAbortError, type UploadedFileMeta } from './uploadQueue.ts';
import type { UploadProgressInfo, UploadProgressPhase } from './uploadWithProgress.ts';

const MB = 1024 * 1024;
const SESSION_STORE_KEY = 'nest_resumable_upload_sessions_v1';
const COMPLETED_STORE_KEY = 'nest_completed_upload_cache_v1';
const SESSION_CACHE_TTL_MS = 5 * 60 * 60 * 1000; // 5 hours
const COMPLETED_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export const DEFAULT_CHUNK_STALL_TIMEOUT_MS = 22_000; // abort a stuck chunk if 0 bytes move for 22s
export const DEFAULT_MAX_CHUNK_RETRIES = 6;
export const DEFAULT_POLL_INTERVAL_MS = 1_100;

export interface UploadSessionStatusResponse {
  sessionId: string;
  status: 'uploading' | 'assembling' | 'converting' | 'cloud' | 'done' | 'error';
  stagePct?: number;
  stageLabel?: string;
  receivedChunks: number[];
  receivedBytes?: number;
  totalChunks: number;
  fileSize?: number;
  chunkSize?: number;
  result?: any;
  error?: string;
}

export interface ResumableUploadTransport {
  createSession(params: {
    fileName: string;
    mimeType: string;
    fileSize: number;
    chunkSize: number;
    width?: number;
    height?: number;
    signal?: AbortSignal;
  }): Promise<{
    sessionId: string;
    chunkSize: number;
    totalChunks: number;
    receivedChunks: number[];
  }>;
  getStatus(sessionId: string, signal?: AbortSignal): Promise<UploadSessionStatusResponse | null>;
  uploadChunk(params: {
    sessionId: string;
    chunkIndex: number;
    blob: Blob;
    signal?: AbortSignal;
    stallTimeoutMs: number;
    onChunkProgress: (loadedBytes: number) => void;
  }): Promise<{ receivedChunks: number[]; receivedBytes: number }>;
  uploadThumb?(params: {
    sessionId: string;
    thumbBlob: Blob;
    signal?: AbortSignal;
  }): Promise<void>;
  completeSession(
    sessionId: string,
    signal?: AbortSignal
  ): Promise<{
    status: string;
    result?: any;
    missingChunks?: number[];
  }>;
  isDocumentHidden(): boolean;
  isOnline(): boolean;
  waitForForegroundOrOnline(signal?: AbortSignal, maxWaitMs?: number): Promise<void>;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  now(): number;
}

export interface FileLike {
  name: string;
  size: number;
  type: string;
  lastModified?: number;
  slice(start?: number, end?: number): Blob;
}

export class UploadHttpError extends Error {
  public readonly status: number;
  public readonly retryable: boolean;
  public readonly missingChunks?: number[];

  constructor(message: string, status: number, retryable?: boolean, missingChunks?: number[]) {
    super(message);
    this.name = 'UploadHttpError';
    this.status = status;
    this.retryable =
      retryable ??
      (status === 0 || status === 408 || status === 425 || status === 429 || status >= 500);
    this.missingChunks = missingChunks;
  }
}

export class UploadStallError extends Error {
  public readonly retryable = true;
  constructor(message = 'Upload stalled — reconnecting…') {
    super(message);
    this.name = 'UploadStallError';
  }
}

export function getFileFingerprint(file: { name: string; size: number; lastModified?: number }): string {
  return `${file.name}::${file.size}::${file.lastModified ?? 0}`;
}

export function chooseChunkSize(fileSize: number): number {
  if (fileSize <= 8 * MB) return 8 * MB;
  if (fileSize <= 64 * MB) return 4 * MB;
  if (fileSize < 512 * MB) return 6 * MB;
  return 8 * MB;
}

export function chooseChunkConcurrency(totalChunks: number, fileSize: number): number {
  if (totalChunks <= 1) return 1;
  if (totalChunks <= 3 || fileSize < 16 * MB) return Math.min(totalChunks, 3);
  return 4;
}

export function computePollDelayMs(pollAttempt: number, isDocumentHidden: boolean, baseIntervalMs = DEFAULT_POLL_INTERVAL_MS): number {
  if (isDocumentHidden) return Math.max(baseIntervalMs, 1_500);
  if (pollAttempt <= 0) return Math.min(300, baseIntervalMs);
  if (pollAttempt === 1) return Math.min(550, baseIntervalMs);
  return baseIntervalMs;
}

export function computeChunkPlan(
  fileSize: number,
  chunkSize: number,
  receivedChunks: readonly number[]
): { totalChunks: number; missingIndices: number[]; completedBytes: number } {
  const totalChunks = Math.max(1, Math.ceil(fileSize / chunkSize));
  const receivedSet = new Set(receivedChunks.filter((i) => Number.isInteger(i) && i >= 0 && i < totalChunks));
  const missingIndices: number[] = [];
  let completedBytes = 0;

  for (let i = 0; i < totalChunks; i++) {
    const start = i * chunkSize;
    const end = Math.min(fileSize, start + chunkSize);
    const len = Math.max(0, end - start);
    if (receivedSet.has(i)) {
      completedBytes += len;
    } else {
      missingIndices.push(i);
    }
  }

  return { totalChunks, missingIndices, completedBytes };
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * MB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${(bytes / (1024 * MB)).toFixed(2)} GB`;
}

export function formatTransferProgress(
  uploadedBytes: number,
  totalBytes: number,
  bytesPerSec?: number
): string {
  const clamped = Math.min(totalBytes, Math.max(0, uploadedBytes));
  const base = `${formatBytesCompact(clamped)} / ${formatBytesCompact(totalBytes)}`;
  if (bytesPerSec && Number.isFinite(bytesPerSec) && bytesPerSec >= 1024) {
    return `${base} · ${formatBytesCompact(bytesPerSec)}/s`;
  }
  return base;
}

export function isRetryableUploadError(err: unknown): boolean {
  if (isUploadAbortError(err)) return false;
  if (err instanceof UploadStallError) return true;
  if (err instanceof UploadHttpError) return err.retryable;
  if (err instanceof TypeError) return true; // fetch network error
  const msg = String((err as { message?: string } | null)?.message || '').toLowerCase();
  return (
    msg.includes('network') ||
    msg.includes('timeout') ||
    msg.includes('stalled') ||
    msg.includes('failed to fetch') ||
    msg.includes('load failed') ||
    msg.includes('connection')
  );
}

export function mapOverallProgressPct(
  phase: 'server' | 'assembling' | 'converting' | 'cloud' | 'done',
  stagePct: number,
  expectConversion: boolean
): number {
  const clamped = Math.min(100, Math.max(0, stagePct));
  if (phase === 'done') return 100;
  const uploadCap = expectConversion ? 65 : 78;
  if (phase === 'server') {
    return Math.max(1, Math.min(uploadCap, Math.round((clamped / 100) * uploadCap)));
  }
  if (phase === 'assembling') {
    return Math.min(uploadCap + 5, uploadCap + Math.round((clamped / 100) * 5));
  }
  if (phase === 'converting') {
    const start = uploadCap + 5;
    const span = 88 - start;
    return Math.min(88, start + Math.round((clamped / 100) * Math.max(5, span)));
  }
  // cloud
  return Math.min(99, 88 + Math.round((clamped / 100) * 11));
}

// --- Persistent session & completed-upload cache (survives retries & mobile tab reloads) ---

function readJsonStorage<T>(key: string): Record<string, T> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeJsonStorage<T>(key: string, data: Record<string, T>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, JSON.stringify(data));
  } catch {
    // quota or private browsing; non-fatal
  }
}

export function loadSavedSessionId(fingerprint: string): string | null {
  const store = readJsonStorage<{ sessionId: string; ts: number }>(SESSION_STORE_KEY);
  const entry = store[fingerprint];
  if (!entry || Date.now() - entry.ts > SESSION_CACHE_TTL_MS) return null;
  return entry.sessionId || null;
}

export function saveSessionId(fingerprint: string, sessionId: string): void {
  const store = readJsonStorage<{ sessionId: string; ts: number }>(SESSION_STORE_KEY);
  const now = Date.now();
  // Prune expired entries opportunistically
  for (const [k, v] of Object.entries(store)) {
    if (!v || now - v.ts > SESSION_CACHE_TTL_MS) delete store[k];
  }
  store[fingerprint] = { sessionId, ts: now };
  writeJsonStorage(SESSION_STORE_KEY, store);
}

export function clearSavedSessionId(fingerprint: string): void {
  const store = readJsonStorage<{ sessionId: string; ts: number }>(SESSION_STORE_KEY);
  if (fingerprint in store) {
    delete store[fingerprint];
    writeJsonStorage(SESSION_STORE_KEY, store);
  }
}

export function loadSavedCompletedMeta(fingerprint: string): UploadedFileMeta | null {
  const store = readJsonStorage<{ meta: UploadedFileMeta; ts: number }>(COMPLETED_STORE_KEY);
  const entry = store[fingerprint];
  if (!entry || Date.now() - entry.ts > COMPLETED_CACHE_TTL_MS || !entry.meta?.storageKey) {
    return null;
  }
  return entry.meta;
}

export function saveCompletedMeta(fingerprint: string, meta: UploadedFileMeta): void {
  const store = readJsonStorage<{ meta: UploadedFileMeta; ts: number }>(COMPLETED_STORE_KEY);
  const now = Date.now();
  for (const [k, v] of Object.entries(store)) {
    if (!v || now - v.ts > COMPLETED_CACHE_TTL_MS) delete store[k];
  }
  store[fingerprint] = { meta, ts: now };
  writeJsonStorage(COMPLETED_STORE_KEY, store);
}

export function clearSavedCompletedMeta(fingerprint: string): void {
  const store = readJsonStorage<{ meta: UploadedFileMeta; ts: number }>(COMPLETED_STORE_KEY);
  if (fingerprint in store) {
    delete store[fingerprint];
    writeJsonStorage(COMPLETED_STORE_KEY, store);
  }
}

// --- Screen Wake Lock (prevents mobile screen auto-sleep from killing uploads) ---

export interface WakeLockHandle {
  release: () => void;
}

export function acquireUploadWakeLock(): WakeLockHandle {
  let active = true;
  let sentinel: { release?: () => Promise<void> } | null = null;

  const requestLock = async () => {
    if (!active) return;
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    try {
      const wl = (navigator as Navigator & { wakeLock?: { request: (type: 'screen') => Promise<any> } }).wakeLock;
      if (wl?.request) {
        sentinel = await wl.request('screen');
      }
    } catch {
      // Battery saver or browser policy denied wake lock; chunk auto-resume still protects uploads
    }
  };

  const onVisibilityChange = () => {
    if (active && typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void requestLock();
    }
  };

  void requestLock();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return {
    release: () => {
      active = false;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (sentinel?.release) {
        sentinel.release().catch(() => {});
        sentinel = null;
      }
    },
  };
}

// --- Core resumable upload runner (pure state machine over injectable transport) ---

export interface ResumableUploadOptions {
  thumbBlob?: Blob;
  width?: number;
  height?: number;
  expectConversion?: boolean;
  existingSessionId?: string | null;
  onSessionId?: (sessionId: string) => void;
  onProgress?: (pct: number, phase: UploadProgressPhase, info?: UploadProgressInfo) => void;
  signal?: AbortSignal;
  chunkSize?: number;
  concurrency?: number;
  stallTimeoutMs?: number;
  maxChunkRetries?: number;
  pollIntervalMs?: number;
}

export async function runResumableChunkedUpload(
  file: FileLike,
  transport: ResumableUploadTransport,
  options: ResumableUploadOptions = {}
): Promise<any> {
  const {
    thumbBlob,
    width,
    height,
    expectConversion = false,
    existingSessionId,
    onSessionId,
    onProgress,
    signal,
    stallTimeoutMs = DEFAULT_CHUNK_STALL_TIMEOUT_MS,
    maxChunkRetries = DEFAULT_MAX_CHUNK_RETRIES,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  } = options;

  const checkAborted = () => {
    if (signal?.aborted) throw createUploadAbortError();
  };
  checkAborted();

  let sessionId: string | null = existingSessionId || null;
  let chunkSize = options.chunkSize || chooseChunkSize(file.size);
  let totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
  let receivedChunks: number[] = [];
  let alreadyFinalizing = false;

  // 1. Resume existing session if still alive on server (zero lost progress across screen-off / retries!)
  if (sessionId) {
    try {
      const existing = await transport.getStatus(sessionId, signal);
      if (existing && existing.fileSize === file.size) {
        if (existing.status === 'done' && existing.result) {
          onProgress?.(100, 'cloud', { pct: 100, phase: 'cloud', stagePct: 100, label: 'Done' });
          return existing.result;
        }
        if (
          existing.status === 'assembling' ||
          existing.status === 'converting' ||
          existing.status === 'cloud'
        ) {
          alreadyFinalizing = true;
          chunkSize = existing.chunkSize || chunkSize;
          totalChunks = existing.totalChunks || totalChunks;
          receivedChunks = existing.receivedChunks || [];
        } else if (existing.status === 'uploading') {
          chunkSize = existing.chunkSize || chunkSize;
          totalChunks = existing.totalChunks || totalChunks;
          receivedChunks = existing.receivedChunks || [];
        } else {
          // Server marked session errored; start clean
          sessionId = null;
        }
      } else {
        sessionId = null;
      }
    } catch (err) {
      if (isUploadAbortError(err)) throw err;
      sessionId = null;
    }
  }

  // 2. Create fresh upload session if needed (with auto-resume if offline/backgrounded)
  if (!sessionId) {
    let createAttempt = 0;
    while (!sessionId) {
      checkAborted();
      try {
        const created = await transport.createSession({
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          fileSize: file.size,
          chunkSize,
          width,
          height,
          signal,
        });
        sessionId = created.sessionId;
        chunkSize = created.chunkSize || chunkSize;
        totalChunks = created.totalChunks || totalChunks;
        receivedChunks = created.receivedChunks || [];
        onSessionId?.(sessionId);
      } catch (err) {
        if (isUploadAbortError(err) || signal?.aborted) throw createUploadAbortError();
        if (!isRetryableUploadError(err)) throw err;

        if (!transport.isOnline()) {
          onProgress?.(1, 'server', {
            pct: 1,
            phase: 'server',
            stagePct: 0,
            label: 'Waiting for internet — will resume automatically…',
          });
          await transport.waitForForegroundOrOnline(signal, 15_000);
          continue;
        }

        if (transport.isDocumentHidden()) {
          onProgress?.(1, 'server', {
            pct: 1,
            phase: 'server',
            stagePct: 0,
            label: 'Connection interrupted while away — resuming…',
          });
          await transport.waitForForegroundOrOnline(signal, 15_000);
          continue;
        }

        createAttempt++;
        if (createAttempt > maxChunkRetries) throw err;
        await transport.sleep(Math.min(8_000, 600 * Math.pow(2, createAttempt - 1)), signal);
      }
    }
  }

  // 3. Upload chunks in parallel with per-chunk stall watchdog + background auto-pause/resume
  let thumbPromise: Promise<void> | null = null;
  let completedBytes = 0;

  const uploadChunkIndices = async (indices: number[], initialCompletedBytes: number) => {
    const completedChunkIndices = new Set<number>(
      Array.from({ length: totalChunks }, (_, idx) => idx).filter((idx) => !indices.includes(idx))
    );
    const inFlightBytes = new Map<number, number>();
    completedBytes = initialCompletedBytes;
    const speedStartTime = transport.now();
    const speedStartBytes = completedBytes;

    const emitTransferProgress = (customLabel?: string) => {
      if (!onProgress) return;
      let activeBytes = 0;
      for (const b of inFlightBytes.values()) activeBytes += b;
      const totalUploaded = Math.min(file.size, completedBytes + activeBytes);
      const rawPct = file.size > 0 ? (totalUploaded / file.size) * 100 : 100;
      const overallPct = mapOverallProgressPct('server', rawPct, expectConversion);
      const elapsedSec = Math.max(0.25, (transport.now() - speedStartTime) / 1000);
      const deltaBytes = Math.max(0, totalUploaded - speedStartBytes);
      const speed = deltaBytes / elapsedSec;

      onProgress(overallPct, 'server', {
        pct: overallPct,
        phase: 'server',
        stagePct: Math.round(rawPct),
        label:
          customLabel ||
          `Uploading · ${formatTransferProgress(totalUploaded, file.size, speed)}`,
      });
    };

    if (completedBytes > 0) {
      emitTransferProgress(`Resuming · ${formatTransferProgress(completedBytes, file.size)}`);
    } else {
      emitTransferProgress();
    }

    const pendingQueue = [...indices];
    const workerCount = options.concurrency || chooseChunkConcurrency(pendingQueue.length, file.size);
    let fatalError: unknown = null;

    const chunkWorker = async () => {
      while (!fatalError) {
        checkAborted();
        const chunkIndex = pendingQueue.shift();
        if (chunkIndex === undefined) return;
        if (completedChunkIndices.has(chunkIndex)) continue;

        const start = chunkIndex * chunkSize;
        const end = Math.min(file.size, start + chunkSize);
        const chunkLen = end - start;
        const chunkBlob = file.slice(start, end);

        let foregroundRetries = 0;
        let doneChunk = false;

        while (!doneChunk && !fatalError) {
          checkAborted();

          // Only pause before sending if the browser is genuinely offline; when switching tabs/apps while online,
          // keep streaming chunks in the background instead of halting prematurely.
          if (!transport.isOnline()) {
            inFlightBytes.delete(chunkIndex);
            emitTransferProgress(
              `Waiting for internet (${formatTransferProgress(completedBytes, file.size)})…`
            );
            await transport.waitForForegroundOrOnline(signal, 15_000);
            checkAborted();
            // Refresh server status in case this chunk actually landed right before disconnect
            try {
              const st = await transport.getStatus(sessionId!, signal);
              if (st?.receivedChunks?.includes(chunkIndex)) {
                completedChunkIndices.add(chunkIndex);
                completedBytes += chunkLen;
                doneChunk = true;
                emitTransferProgress();
                break;
              }
            } catch {
              // proceed to re-send chunk
            }
          }

          try {
            inFlightBytes.set(chunkIndex, 0);
            await transport.uploadChunk({
              sessionId: sessionId!,
              chunkIndex,
              blob: chunkBlob,
              signal,
              stallTimeoutMs,
              onChunkProgress: (loaded) => {
                inFlightBytes.set(chunkIndex, Math.min(chunkLen, loaded));
                emitTransferProgress();
              },
            });
            inFlightBytes.delete(chunkIndex);
            if (!completedChunkIndices.has(chunkIndex)) {
              completedChunkIndices.add(chunkIndex);
              completedBytes += chunkLen;
            }
            doneChunk = true;
            emitTransferProgress();
          } catch (err) {
            inFlightBytes.delete(chunkIndex);
            if (isUploadAbortError(err) || signal?.aborted) {
              throw createUploadAbortError();
            }

            if (!isRetryableUploadError(err)) {
              fatalError = err;
              throw err;
            }

            // If offline or the mobile OS actually suspended the background socket, wait cleanly without burning retries
            if (!transport.isOnline() || transport.isDocumentHidden()) {
              emitTransferProgress(
                !transport.isOnline()
                  ? `Connection paused (${formatTransferProgress(completedBytes, file.size)}) — resuming when online…`
                  : `Paused in background (${formatTransferProgress(completedBytes, file.size)}) — auto-resuming…`
              );
              await transport.waitForForegroundOrOnline(signal, 15_000);
              checkAborted();
              try {
                const st = await transport.getStatus(sessionId!, signal);
                if (st?.receivedChunks?.includes(chunkIndex)) {
                  completedChunkIndices.add(chunkIndex);
                  completedBytes += chunkLen;
                  doneChunk = true;
                  emitTransferProgress();
                  break;
                }
              } catch {
                // proceed to retry chunk
              }
              continue;
            }

            foregroundRetries++;
            if (foregroundRetries > maxChunkRetries) {
              fatalError = err;
              throw err;
            }

            const delay = Math.min(10_000, 750 * Math.pow(2, foregroundRetries - 1));
            emitTransferProgress(
              err instanceof UploadStallError
                ? `Connection stalled — reconnecting (${foregroundRetries}/${maxChunkRetries})…`
                : `Reconnecting (${foregroundRetries}/${maxChunkRetries}) · ${formatTransferProgress(completedBytes, file.size)}`
            );
            await transport.sleep(delay, signal);
          }
        }
      }
    };

    const workers = Array.from({ length: Math.min(workerCount, Math.max(1, pendingQueue.length)) }, () =>
      chunkWorker()
    );
    await Promise.all(workers);
    if (fatalError) throw fatalError;
  };

  if (!alreadyFinalizing) {
    // Start optional thumbnail upload in parallel, then await it briefly before finalizing so it never races `/complete`
    if (thumbBlob && thumbBlob.size > 0 && transport.uploadThumb) {
      thumbPromise = transport.uploadThumb({ sessionId, thumbBlob, signal }).catch(() => {});
    }

    const plan = computeChunkPlan(file.size, chunkSize, receivedChunks);
    await uploadChunkIndices(plan.missingIndices, plan.completedBytes);

    if (thumbPromise) {
      // Bound wait to 8s so a slow thumbnail upload can never block the main video from finishing
      await Promise.race([thumbPromise, transport.sleep(8_000, signal).catch(() => {})]);
    }
  }

  // 4. Trigger async server finalization (returns 202 immediately; server keeps working even if screen locks!)
  let completeAttempt = 0;
  let missingRecoveryRounds = 0;
  let immediateResult: any = null;
  while (true) {
    checkAborted();
    try {
      const comp = await transport.completeSession(sessionId, signal);
      if (comp.status === 'incomplete' && Array.isArray(comp.missingChunks) && comp.missingChunks.length > 0) {
        if (missingRecoveryRounds >= 2) {
          throw new UploadHttpError(
            `Upload incomplete (${comp.missingChunks.length} chunk(s) missing)`,
            409,
            false,
            comp.missingChunks
          );
        }
        missingRecoveryRounds++;
        const missingSet = new Set(comp.missingChunks);
        const presentIndices = Array.from({ length: totalChunks }, (_, idx) => idx).filter((idx) => !missingSet.has(idx));
        const recoveryPlan = computeChunkPlan(file.size, chunkSize, presentIndices);
        await uploadChunkIndices(recoveryPlan.missingIndices, recoveryPlan.completedBytes);
        continue;
      }
      if (comp.status === 'done' && comp.result) {
        immediateResult = comp.result;
      }
      break;
    } catch (err) {
      if (isUploadAbortError(err) || signal?.aborted) throw createUploadAbortError();
      // Auto-recover if transport threw 409 UploadHttpError with missingChunks
      if (
        err instanceof UploadHttpError &&
        err.status === 409 &&
        Array.isArray(err.missingChunks) &&
        err.missingChunks.length > 0 &&
        missingRecoveryRounds < 2
      ) {
        missingRecoveryRounds++;
        const missingSet = new Set(err.missingChunks);
        const presentIndices = Array.from({ length: totalChunks }, (_, idx) => idx).filter((idx) => !missingSet.has(idx));
        const recoveryPlan = computeChunkPlan(file.size, chunkSize, presentIndices);
        await uploadChunkIndices(recoveryPlan.missingIndices, recoveryPlan.completedBytes);
        continue;
      }
      if (!isRetryableUploadError(err)) throw err;
      if (!transport.isOnline() || transport.isDocumentHidden()) {
        onProgress?.(mapOverallProgressPct('assembling', 10, expectConversion), 'converting', {
          pct: mapOverallProgressPct('assembling', 10, expectConversion),
          phase: 'converting',
          stagePct: 10,
          label: !transport.isOnline()
            ? 'Waiting for internet to finish upload…'
            : 'Backgrounded — finishing upload automatically…',
        });
        await transport.waitForForegroundOrOnline(signal, 15_000);
        continue;
      }
      completeAttempt++;
      if (completeAttempt > maxChunkRetries) throw err;
      await transport.sleep(Math.min(8_000, 800 * Math.pow(2, completeAttempt - 1)), signal);
    }
  }

  if (immediateResult) {
    onProgress?.(100, 'cloud', { pct: 100, phase: 'cloud', stagePct: 100, label: 'Done' });
    return immediateResult;
  }

  // 5. Poll server background processing status (adaptive fast first checks + resilient to screen-off / tab switching)
  let pollErrors = 0;
  let pollAttempt = 0;
  while (true) {
    checkAborted();
    try {
      const st = await transport.getStatus(sessionId, signal);
      pollErrors = 0;

      if (!st) {
        throw new Error('Upload session expired while finalizing. Please retry.');
      }
      if (st.status === 'done' && st.result) {
        onProgress?.(100, 'cloud', { pct: 100, phase: 'cloud', stagePct: 100, label: 'Done' });
        return st.result;
      }
      if (st.status === 'error') {
        throw new Error(st.error || 'Server processing failed');
      }

      const stagePct = st.stagePct ?? 10;
      if (st.status === 'cloud') {
        const pct = mapOverallProgressPct('cloud', stagePct, expectConversion);
        onProgress?.(pct, 'cloud', {
          pct,
          phase: 'cloud',
          stagePct,
          label: st.stageLabel || 'Saving to storage…',
        });
      } else {
        const phaseKey = st.status === 'converting' ? 'converting' : 'assembling';
        const pct = mapOverallProgressPct(phaseKey, stagePct, expectConversion);
        onProgress?.(pct, 'converting', {
          pct,
          phase: 'converting',
          stagePct,
          label: st.stageLabel || (phaseKey === 'converting' ? 'Converting video for web…' : 'Finalizing file…'),
        });
      }

      const delay = computePollDelayMs(pollAttempt, transport.isDocumentHidden(), pollIntervalMs);
      pollAttempt++;
      await transport.sleep(delay, signal);
    } catch (err) {
      if (isUploadAbortError(err) || signal?.aborted) throw createUploadAbortError();
      if (!isRetryableUploadError(err)) throw err;

      if (!transport.isOnline() || transport.isDocumentHidden()) {
        await transport.waitForForegroundOrOnline(signal, 15_000);
        continue;
      }
      pollErrors++;
      if (pollErrors > 12) throw err;
      await transport.sleep(Math.min(8_000, 1000 * pollErrors), signal);
    }
  }
}
