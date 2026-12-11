import type { ServerResponse } from 'http';

// Active SSE upload & conversion progress listeners keyed by uploadId
export const uploadProgressClients = new Map<string, ServerResponse>();

export type UploadStage = 'server' | 'converting' | 'cloud' | 'done';

export interface UploadProgressEvent {
  stage: UploadStage;
  pct: number;
  label?: string;
}

export function emitStageProgress(
  uploadId: string | null,
  stage: UploadStage,
  pct: number,
  label?: string
): void {
  if (!uploadId) return;
  const clientRes = uploadProgressClients.get(uploadId);
  if (clientRes && !clientRes.writableEnded) {
    try {
      const payload: UploadProgressEvent = {
        stage,
        pct: Math.min(100, Math.max(0, Math.round(pct))),
        ...(label ? { label } : {}),
      };
      clientRes.write(`event: stage\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      // client disconnected; progress updates are optional
    }
  }
}

export function emitUploadProgress(uploadId: string | null, pct: number): void {
  if (!uploadId) return;
  const clientRes = uploadProgressClients.get(uploadId);
  if (clientRes && !clientRes.writableEnded) {
    try {
      const clamped = Math.min(100, Math.max(0, Math.round(pct)));
      clientRes.write(`data: ${clamped}\n\n`);
      clientRes.write(`event: stage\ndata: ${JSON.stringify({ stage: 'cloud', pct: clamped, label: 'Saving to storage...' })}\n\n`);
    } catch {
      // client disconnected; progress updates are optional
    }
  }
}

export function emitUploadDone(uploadId: string | null): void {
  if (!uploadId) return;
  const clientRes = uploadProgressClients.get(uploadId);
  if (clientRes && !clientRes.writableEnded) {
    try {
      clientRes.write(`event: done\ndata: 100\n\n`);
      clientRes.end();
    } catch {
      // client disconnected; progress updates are optional
    }
  }
  uploadProgressClients.delete(uploadId);
}
