import { apiFetch } from '../context/AuthContext.tsx';
import { createUploadAbortError } from './uploadQueue.ts';

export interface StorageCapabilitiesResponse {
  backend: 'telegram' | 's3' | 'local';
  mode: string;
  maxFileSizeBytes: number;
  maxFileSizeLabel: string;
  botApiEnabled: boolean;
  mtprotoEnabled: boolean;
  mtprotoMode: 'embedded' | 'external' | 'none';
  customBotApiUrl: boolean;
  b2FallbackEnabled: boolean;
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

/**
 * Multi-Phase Upload & Conversion Runner:
 * - Phase 1 (0–35%): Browser -> Nest Server transfer via XMLHttpRequest upload progress
 * - Phase 2 (35–75%): Server-side format conversion (HEIC/TIFF/RAW/HEVC/MKV/AVI/AMR…) via live SSE `stage` events
 * - Phase 3 (75–100%): Storage write / Telegram MTProto / Bot API sync via SSE
 * Supports live cancellation via `signal?: AbortSignal` (`xhr.abort()` + SSE cleanup).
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
  const { onProgress, useTwoPhaseSse = true, expectConversion = false, signal } = options;

  if (signal?.aborted) {
    throw createUploadAbortError();
  }

  const uploadId = useTwoPhaseSse
    ? `${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`
    : null;

  const sseAbort = new AbortController();

  // Open authenticated SSE progress listener before sending upload so conversion & cloud events are never missed
  if (uploadId && onProgress) {
    (async () => {
      try {
        const sseRes = await apiFetch(
          `/api/posts/upload-progress/${uploadId}`,
          { signal: sseAbort.signal },
          0
        );
        if (!sseRes.ok || !sseRes.body) return;

        const reader = sseRes.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = 'message';

        while (true) {
          if (signal?.aborted) break;
          const { done, value } = await reader.read();
          if (done || signal?.aborted) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const rawLine of lines) {
            if (signal?.aborted) break;
            const line = rawLine.trim();
            if (!line) {
              currentEvent = 'message';
              continue;
            }
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
              continue;
            }
            if (line.startsWith('data:')) {
              const payload = line.slice(5).trim();
              if (currentEvent === 'stage') {
                try {
                  const evt = JSON.parse(payload) as { stage?: string; pct?: number; label?: string };
                  const stagePct = typeof evt.pct === 'number' ? evt.pct : 0;
                  if (evt.stage === 'converting') {
                    const overall = 35 + Math.round(stagePct * 0.4);
                    onProgress(Math.min(75, overall), 'converting', {
                      pct: Math.min(75, overall),
                      phase: 'converting',
                      stagePct,
                      label: evt.label || 'Converting file for web…',
                    });
                  } else if (evt.stage === 'cloud') {
                    const overall = 75 + Math.round(stagePct * 0.24);
                    onProgress(Math.min(99, overall), 'cloud', {
                      pct: Math.min(99, overall),
                      phase: 'cloud',
                      stagePct,
                      label: evt.label || 'Saving to storage…',
                    });
                  }
                } catch {
                  // ignore malformed SSE JSON
                }
              } else if (currentEvent === 'message') {
                const tgPct = parseInt(payload, 10);
                if (!Number.isNaN(tgPct)) {
                  const overall = 75 + Math.round(tgPct * 0.24);
                  onProgress(Math.min(99, overall), 'cloud', {
                    pct: Math.min(99, overall),
                    phase: 'cloud',
                    stagePct: tgPct,
                    label: 'Saving to storage…',
                  });
                }
              }
            }
          }
        }
      } catch {
        // Stream aborted cleanly on completion or cancellation
      }
    })();
  }

  let onExternalAbort: (() => void) | null = null;
  try {
    const url = uploadId ? `/api/posts/upload-file?uploadId=${encodeURIComponent(uploadId)}` : '/api/posts/upload-file';

    const data = await new Promise<any>((resolve, reject) => {
      if (signal?.aborted) {
        reject(createUploadAbortError());
        return;
      }

      const xhr = new XMLHttpRequest();
      let settled = false;

      const finishResolve = (val: any) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      onExternalAbort = () => {
        sseAbort.abort();
        try {
          xhr.abort();
        } catch {
          // ignore if already finished
        }
        finishReject(createUploadAbortError());
      };

      if (signal) {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      xhr.open('POST', url);
      xhr.withCredentials = true;

      if (onProgress) {
        const uploadWeight = useTwoPhaseSse ? 35 : 90;
        xhr.upload.onprogress = (e) => {
          if (signal?.aborted) return;
          if (e.lengthComputable && e.total > 0) {
            const pct = Math.round((e.loaded / e.total) * uploadWeight);
            const clamped = Math.min(uploadWeight, pct);
            onProgress(clamped, 'server', {
              pct: clamped,
              phase: 'server',
              stagePct: Math.round((e.loaded / e.total) * 100),
              label: 'Uploading file…',
            });
          }
        };
        xhr.upload.onload = () => {
          if (signal?.aborted) return;
          if (expectConversion) {
            onProgress(36, 'converting', {
              pct: 36,
              phase: 'converting',
              stagePct: 5,
              label: 'Converting file for web…',
            });
          }
        };
      }

      xhr.onload = () => {
        if (signal?.aborted) {
          finishReject(createUploadAbortError());
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          if (onProgress) {
            onProgress(100, 'cloud', { pct: 100, phase: 'cloud', stagePct: 100, label: 'Done' });
          }
          try {
            finishResolve(JSON.parse(xhr.responseText));
          } catch {
            finishReject(new Error('Invalid JSON response from upload server'));
          }
        } else {
          try {
            const errJson = JSON.parse(xhr.responseText);
            finishReject(new Error(errJson.error || `Upload failed (${xhr.status})`));
          } catch {
            finishReject(new Error(`Upload failed (${xhr.status})`));
          }
        }
      };

      xhr.onabort = () => finishReject(createUploadAbortError());
      xhr.onerror = () => {
        if (signal?.aborted) {
          finishReject(createUploadAbortError());
        } else {
          finishReject(new Error('Network error during file upload'));
        }
      };
      xhr.send(formData);
    });

    return data;
  } finally {
    if (signal && onExternalAbort) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    sseAbort.abort();
  }
}
