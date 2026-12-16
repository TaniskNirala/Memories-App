import { apiFetch } from '../context/AuthContext.tsx';
import { createUploadAbortError, isUploadAbortError } from './uploadQueue.ts';
import {
  clearSavedSessionId,
  getFileFingerprint,
  loadSavedSessionId,
  runResumableChunkedUpload,
  saveSessionId,
  UploadHttpError,
  UploadStallError,
  type FileLike,
  type ResumableUploadTransport,
  type UploadSessionStatusResponse,
} from './resumableUpload.ts';

export interface StorageCapabilitiesResponse {
  backend: 'telegram' | 's3' | 'local';
  mode: string;
  maxFileSizeBytes: number;
  maxFileSizeLabel: string;
  botApiEnabled: boolean;
  botCount?: number;
  mtprotoEnabled: boolean;
  mtprotoMode: 'embedded' | 'external' | 'none';
  customBotApiUrl: boolean;
  b2FallbackEnabled: boolean;
  splitUploadsEnabled?: boolean;
  archiveOnDelete: boolean;
  mtprotoConnected?: boolean;
  channelTitle?: string | null;
}

export type UploadProgressPhase = 'server' | 'converting' | 'cloud';

export interface UploadProgressInfo {
  pct: number;
  phase: UploadProgressPhase;
  stagePct?: number;
  label?: string;
}

export async function fetchStorageCapabilities(): Promise<StorageCapabilitiesResponse | null> {
  try {
    const res = await apiFetch('/api/posts/storage-capabilities');
    if (res.ok) {
      return await res.json();
    }
  } catch {}
  return null;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createUploadAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createUploadAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForBrowserResume(signal?: AbortSignal, maxWaitMs = 15_000): Promise<void> {
  if (signal?.aborted) return Promise.reject(createUploadAbortError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', checkReady);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', checkReady);
        window.removeEventListener('focus', checkReady);
        window.removeEventListener('pageshow', checkReady);
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createUploadAbortError());
    };
    const checkReady = () => {
      const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
      const online = typeof navigator === 'undefined' || navigator.onLine !== false;
      if (visible && online) {
        done();
      }
    };

    const timer = setTimeout(done, maxWaitMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', checkReady);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', checkReady);
      window.addEventListener('focus', checkReady);
      window.addEventListener('pageshow', checkReady);
    }
    // Small tick in case browser already recovered
    setTimeout(checkReady, 200);
  });
}

/**
 * Browser XHR transport with a foreground-aware per-chunk stall watchdog:
 * If zero bytes move for `stallTimeoutMs` (default 22s) while the page is visible, aborts the
 * hung socket and throws `UploadStallError` so the resumable engine reconnects on a fresh stream.
 * While backgrounded (`visibilityState === 'hidden'`), browser timer throttling is ignored so
 * healthy background transfers are never aborted by a spurious watchdog fire.
 */
function putBinaryWithStallWatchdog(
  url: string,
  blob: Blob,
  options: {
    signal?: AbortSignal;
    stallTimeoutMs: number;
    onProgress?: (loadedBytes: number) => void;
  }
): Promise<any> {
  const { signal, stallTimeoutMs, onProgress } = options;
  if (signal?.aborted) return Promise.reject(createUploadAbortError());

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    let lastActivity = Date.now();
    let lastLoaded = 0;

    const onVisibilityChange = () => {
      // Give a fresh stall window whenever switching back to the app/tab
      lastActivity = Date.now();
    };

    const cleanup = () => {
      clearInterval(watchdog);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      signal?.removeEventListener('abort', onExternalAbort);
    };

    const finishResolve = (val: any) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onExternalAbort = () => {
      try {
        xhr.abort();
      } catch {}
      finishReject(createUploadAbortError());
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    // Stall watchdog catches half-open TCP sockets & stuck 1% mobile uploads without killing background tabs
    const watchdog = setInterval(() => {
      if (settled) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        lastActivity = Date.now();
        return;
      }
      if (Date.now() - lastActivity >= stallTimeoutMs) {
        try {
          xhr.abort();
        } catch {}
        finishReject(new UploadStallError('Connection stalled — retrying chunk…'));
      }
    }, 3_000);

    signal?.addEventListener('abort', onExternalAbort, { once: true });

    xhr.open('PUT', url);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

    xhr.upload.onprogress = (e) => {
      if (settled) return;
      if (e.loaded > lastLoaded) {
        lastLoaded = e.loaded;
        lastActivity = Date.now();
      }
      onProgress?.(e.loaded);
    };

    xhr.upload.onload = () => {
      lastActivity = Date.now();
    };

    xhr.onload = () => {
      if (signal?.aborted) {
        finishReject(createUploadAbortError());
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          finishResolve(xhr.responseText ? JSON.parse(xhr.responseText) : {});
        } catch {
          finishResolve({});
        }
      } else {
        let msg = `Upload failed (${xhr.status})`;
        try {
          const j = JSON.parse(xhr.responseText);
          if (j?.error) msg = j.error;
        } catch {}
        finishReject(new UploadHttpError(msg, xhr.status));
      }
    };

    xhr.onabort = () => {
      if (signal?.aborted) {
        finishReject(createUploadAbortError());
      } else {
        finishReject(new UploadStallError('Chunk upload interrupted'));
      }
    };

    xhr.onerror = () => {
      if (signal?.aborted) {
        finishReject(createUploadAbortError());
      } else {
        finishReject(new UploadHttpError('Network error during chunk upload', 0, true));
      }
    };

    xhr.send(blob);
  });
}

function createBrowserResumableTransport(): ResumableUploadTransport {
  return {
    async createSession(params) {
      const res = await apiFetch(
        '/api/posts/upload-sessions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: params.fileName,
            mimeType: params.mimeType,
            fileSize: params.fileSize,
            chunkSize: params.chunkSize,
            width: params.width,
            height: params.height,
          }),
          signal: params.signal,
        },
        0
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new UploadHttpError(data.error || `Failed to start upload (${res.status})`, res.status);
      }
      return data;
    },

    async getStatus(sessionId, signal) {
      const res = await apiFetch(
        `/api/posts/upload-sessions/${encodeURIComponent(sessionId)}/status`,
        { method: 'GET', signal },
        0
      );
      if (res.status === 404) return null;
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new UploadHttpError(data.error || `Status check failed (${res.status})`, res.status);
      }
      return data as UploadSessionStatusResponse;
    },

    async uploadChunk({ sessionId, chunkIndex, blob, signal, stallTimeoutMs, onChunkProgress }) {
      const url = `/api/posts/upload-sessions/${encodeURIComponent(sessionId)}/chunks/${chunkIndex}`;
      return putBinaryWithStallWatchdog(url, blob, {
        signal,
        stallTimeoutMs,
        onProgress: onChunkProgress,
      });
    },

    async uploadThumb({ sessionId, thumbBlob, signal }) {
      const ext = thumbBlob.type === 'image/png' ? '.png' : thumbBlob.type === 'image/webp' ? '.webp' : '.jpg';
      const res = await apiFetch(
        `/api/posts/upload-sessions/${encodeURIComponent(sessionId)}/thumb?ext=${encodeURIComponent(ext)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: thumbBlob,
          signal,
        },
        0
      );
      if (!res.ok && res.status !== 404) {
        throw new UploadHttpError(`Thumbnail upload failed (${res.status})`, res.status);
      }
    },

    async completeSession(sessionId, signal) {
      const res = await apiFetch(
        `/api/posts/upload-sessions/${encodeURIComponent(sessionId)}/complete`,
        { method: 'POST', signal },
        0
      );
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && Array.isArray(data.missingChunks) && data.missingChunks.length > 0) {
        return { status: 'incomplete', missingChunks: data.missingChunks };
      }
      if (!res.ok) {
        throw new UploadHttpError(data.error || `Finalization failed (${res.status})`, res.status);
      }
      return data;
    },

    isDocumentHidden() {
      return typeof document !== 'undefined' && document.visibilityState === 'hidden';
    },

    isOnline() {
      return typeof navigator === 'undefined' || navigator.onLine !== false;
    },

    waitForForegroundOrOnline: waitForBrowserResume,
    sleep: sleepAbortable,
    now: () => Date.now(),
  };
}

/**
 * Resumable parallel-chunk upload entry point used for all photos, videos, and audio.
 * - Survives screen lock, app switching, and flaky mobile networks with automatic pause & resume
 * - Detects stalled sockets so uploads never freeze at 1%
 * - Streams large videos in parallel chunks + async background server conversion/storage
 * - Persists session ID by file fingerprint so manual Retry picks up from the last received chunk
 */
export async function uploadResumableMedia(
  file: Blob,
  options: {
    fileName: string;
    mimeType?: string;
    lastModified?: number;
    thumbBlob?: Blob;
    width?: number;
    height?: number;
    expectConversion?: boolean;
    onProgress?: (pct: number, phase: UploadProgressPhase, info?: UploadProgressInfo) => void;
    signal?: AbortSignal;
  }
): Promise<any> {
  const {
    fileName,
    mimeType,
    lastModified,
    thumbBlob,
    width,
    height,
    expectConversion = false,
    onProgress,
    signal,
  } = options;

  const fileLike: FileLike = {
    name: fileName,
    size: file.size,
    type: mimeType || file.type || 'application/octet-stream',
    lastModified: lastModified ?? ((file as File).lastModified || 0),
    slice: (start, end) => file.slice(start, end),
  };

  const fingerprint = getFileFingerprint(fileLike);
  const savedSessionId = loadSavedSessionId(fingerprint);
  const transport = createBrowserResumableTransport();

  try {
    const result = await runResumableChunkedUpload(fileLike, transport, {
      thumbBlob,
      width,
      height,
      expectConversion,
      existingSessionId: savedSessionId,
      onSessionId: (sid) => saveSessionId(fingerprint, sid),
      onProgress,
      signal,
    });
    clearSavedSessionId(fingerprint);
    return result;
  } catch (err) {
    if (isUploadAbortError(err)) {
      // Keep savedSessionId on cancel so tapping Retry immediately resumes from uploaded chunks!
      throw err;
    }
    if (err instanceof UploadHttpError && err.status === 404) {
      // Session expired or vanished on server; clear cached ID so next Retry starts fresh
      clearSavedSessionId(fingerprint);
    }
    throw err;
  }
}

/**
 * Legacy FormData upload wrapper (kept for backwards compatibility; now routes through
 * `uploadResumableMedia` whenever a File/Blob is present in FormData so every caller
 * automatically gets chunked resume, stall recovery, and background finalization).
 */
export async function uploadFileWithProgress(
  formData: FormData,
  options: {
    onProgress?: (pct: number, phase: UploadProgressPhase, info?: UploadProgressInfo) => void;
    useTwoPhaseSse?: boolean;
    expectConversion?: boolean;
    signal?: AbortSignal;
  } = {}
): Promise<any> {
  const fileEntry = formData.get('file');
  if (fileEntry instanceof Blob) {
    const thumbEntry = formData.get('thumb');
    const widthVal = parseInt(String(formData.get('width') || ''), 10) || undefined;
    const heightVal = parseInt(String(formData.get('height') || ''), 10) || undefined;
    const fileName = (fileEntry as File).name || 'upload.bin';

    return uploadResumableMedia(fileEntry, {
      fileName,
      mimeType: fileEntry.type || 'application/octet-stream',
      lastModified: (fileEntry as File).lastModified,
      thumbBlob: thumbEntry instanceof Blob ? thumbEntry : undefined,
      width: widthVal,
      height: heightVal,
      expectConversion: options.expectConversion,
      onProgress: options.onProgress,
      signal: options.signal,
    });
  }

  throw new Error('No valid file provided for upload');
}
