/**
 * Resumable chunked upload session manager.
 *
 * Why this exists:
 * - Mobile browsers suspend sockets when the screen turns off or the user switches apps.
 * - Sending files in 2–4 MB chunks lets uploads pause and resume from the exact next chunk
 *   with zero lost progress, and allows parallel chunk streams for much faster video uploads.
 * - Finalization (chunk assembly + media conversion + cloud storage sync) runs asynchronously
 *   on the server so proxy timeouts (Render's 100s limit) and screen-off disconnects can NEVER
 *   abort an already-uploaded video.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { safeExtension } from './security/media.ts';
import { MB } from './limits.ts';

export const MIN_CHUNK_SIZE = 256 * 1024; // 256 KB
export const DEFAULT_CHUNK_SIZE = 4 * MB; // 4 MB
export const MAX_CHUNK_SIZE = 10 * MB; // 10 MB hard ceiling per chunk PUT
export const MAX_CHUNKS_PER_SESSION = 4096; // supports up to ~16–32 GB depending on chunk size
export const MAX_ACTIVE_SESSIONS_PER_USER = 64;
export const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours for incomplete sessions
export const COMPLETED_SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours for completed status lookups

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type UploadSessionStatus =
  | 'uploading'
  | 'assembling'
  | 'converting'
  | 'cloud'
  | 'done'
  | 'error';

export interface UploadSessionResult {
  success: true;
  storageKey: string;
  thumbKey: string;
  liveVideoKey?: string;
  fileType: 'photo' | 'video' | 'audio' | 'pdf' | 'html';
  mimeType: string;
  fileSize: number;
  width: number;
  height: number;
  checksum: string;
  converted: boolean;
}

export interface UploadSessionMeta {
  id: string;
  userId: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  chunkSize: number;
  totalChunks: number;
  width: number;
  height: number;
  receivedChunks: number[];
  hasThumb: boolean;
  thumbExt?: string;
  status: UploadSessionStatus;
  stagePct: number;
  stageLabel?: string;
  error?: string;
  result?: UploadSessionResult;
  createdAt: number;
  updatedAt: number;
}

export class UploadSessionManager {
  private readonly baseDir: string;
  private readonly sessions = new Map<string, UploadSessionMeta>();
  private readonly activeFinalizations = new Map<string, Promise<void>>();
  private readonly metaFlushTimers = new Map<string, NodeJS.Timeout>();
  private reaperTimer: NodeJS.Timeout | null = null;

  constructor(baseDir?: string) {
    this.baseDir = path.resolve(baseDir || path.join(process.cwd(), 'uploads', '.upload-sessions'));
    if (!fs.existsSync(this.baseDir)) {
      fs.mkdirSync(this.baseDir, { recursive: true });
    }
  }

  public startReaper(intervalMs = 30 * 60 * 1000): void {
    if (this.reaperTimer) return;
    this.reaperTimer = setInterval(() => {
      try {
        this.pruneExpiredSessions();
      } catch {
        // best-effort cleanup
      }
    }, intervalMs);
    this.reaperTimer.unref?.();
  }

  public stopReaper(): void {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
  }

  private assertValidSessionId(sessionId: string): string {
    const clean = String(sessionId || '').trim();
    if (!UUID_RE.test(clean)) {
      throw new Error('Invalid upload session ID');
    }
    return clean;
  }

  private getSessionDir(sessionId: string): string {
    const cleanId = this.assertValidSessionId(sessionId);
    const dir = path.resolve(this.baseDir, cleanId);
    if (!dir.startsWith(this.baseDir + path.sep)) {
      throw new Error('Invalid upload session path');
    }
    return dir;
  }

  private getMetaPath(sessionId: string): string {
    return path.join(this.getSessionDir(sessionId), 'meta.json');
  }

  public getChunkPath(sessionId: string, chunkIndex: number): string {
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= MAX_CHUNKS_PER_SESSION) {
      throw new Error('Invalid chunk index');
    }
    const dir = this.getSessionDir(sessionId);
    const p = path.resolve(dir, `chunk_${String(chunkIndex).padStart(5, '0')}.part`);
    if (!p.startsWith(dir + path.sep)) {
      throw new Error('Invalid chunk path');
    }
    return p;
  }

  public getThumbPath(sessionId: string, ext = '.jpg'): string {
    const safeExt = safeExtension(`thumb${ext}`, '.jpg');
    const dir = this.getSessionDir(sessionId);
    const p = path.resolve(dir, `thumb${safeExt}`);
    if (!p.startsWith(dir + path.sep)) {
      throw new Error('Invalid thumbnail path');
    }
    return p;
  }

  private persistMeta(meta: UploadSessionMeta): void {
    const pendingTimer = this.metaFlushTimers.get(meta.id);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.metaFlushTimers.delete(meta.id);
    }
    const dir = this.getSessionDir(meta.id);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const metaPath = this.getMetaPath(meta.id);
    const tmpPath = `${metaPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(meta));
    fs.renameSync(tmpPath, metaPath);
  }

  private schedulePersistMeta(meta: UploadSessionMeta): void {
    if (this.metaFlushTimers.has(meta.id)) return;
    const timer = setTimeout(() => {
      this.metaFlushTimers.delete(meta.id);
      if (!this.sessions.has(meta.id)) return;
      const dir = this.getSessionDir(meta.id);
      const metaPath = this.getMetaPath(meta.id);
      const tmpPath = `${metaPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      void fs.promises
        .mkdir(dir, { recursive: true })
        .then(() => fs.promises.writeFile(tmpPath, JSON.stringify(meta)))
        .then(() => fs.promises.rename(tmpPath, metaPath))
        .catch(() => {
          fs.promises.rm(tmpPath, { force: true }).catch(() => {});
        });
    }, 350);
    timer.unref?.();
    this.metaFlushTimers.set(meta.id, timer);
  }

  private loadMetaFromDisk(sessionId: string): UploadSessionMeta | null {
    try {
      const metaPath = this.getMetaPath(sessionId);
      if (!fs.existsSync(metaPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as UploadSessionMeta;
      if (!parsed || parsed.id !== sessionId || !parsed.userId) return null;

      // Sync receivedChunks against actual .part files on disk so a mid-write crash stays accurate
      if (parsed.status === 'uploading') {
        const dir = this.getSessionDir(sessionId);
        const onDisk: number[] = [];
        for (let i = 0; i < parsed.totalChunks; i++) {
          const p = path.join(dir, `chunk_${String(i).padStart(5, '0')}.part`);
          if (fs.existsSync(p)) onDisk.push(i);
        }
        parsed.receivedChunks = onDisk;
      }

      this.sessions.set(sessionId, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  public countActiveSessionsForUser(userId: string): number {
    let count = 0;
    const now = Date.now();
    for (const meta of this.sessions.values()) {
      if (meta.userId === userId && meta.status !== 'done' && meta.status !== 'error') {
        if (now - meta.updatedAt < SESSION_TTL_MS) count++;
      }
    }
    return count;
  }

  public createSession(params: {
    userId: string;
    fileName: string;
    mimeType: string;
    fileSize: number;
    chunkSize?: number;
    width?: number;
    height?: number;
  }): UploadSessionMeta {
    const fileSize = Math.floor(Number(params.fileSize));
    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      throw new Error('Invalid file size');
    }

    const requestedChunk = Number(params.chunkSize) || DEFAULT_CHUNK_SIZE;
    const chunkSize = Math.min(MAX_CHUNK_SIZE, Math.max(MIN_CHUNK_SIZE, Math.floor(requestedChunk)));
    const totalChunks = Math.ceil(fileSize / chunkSize);
    if (totalChunks < 1 || totalChunks > MAX_CHUNKS_PER_SESSION) {
      throw new Error('Chunk count out of supported range');
    }

    if (this.countActiveSessionsForUser(params.userId) >= MAX_ACTIVE_SESSIONS_PER_USER) {
      this.pruneExpiredSessions();
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    const meta: UploadSessionMeta = {
      id,
      userId: params.userId,
      fileName: path.basename(params.fileName || 'upload.bin').slice(0, 200),
      mimeType: params.mimeType || 'application/octet-stream',
      fileSize,
      chunkSize,
      totalChunks,
      width: Number.isFinite(params.width) && (params.width || 0) > 0 ? Math.floor(params.width!) : 1200,
      height: Number.isFinite(params.height) && (params.height || 0) > 0 ? Math.floor(params.height!) : 800,
      receivedChunks: [],
      hasThumb: false,
      status: 'uploading',
      stagePct: 0,
      createdAt: now,
      updatedAt: now,
    };

    const dir = this.getSessionDir(id);
    fs.mkdirSync(dir, { recursive: true });
    this.sessions.set(id, meta);
    this.persistMeta(meta);
    return meta;
  }

  public getSession(sessionId: string, userId: string): UploadSessionMeta | null {
    try {
      const cleanId = this.assertValidSessionId(sessionId);
      const cached = this.sessions.get(cleanId) || this.loadMetaFromDisk(cleanId);
      if (!cached || cached.userId !== userId) return null;
      return cached;
    } catch {
      return null;
    }
  }

  public expectedChunkBytes(meta: UploadSessionMeta, chunkIndex: number): number {
    if (chunkIndex < 0 || chunkIndex >= meta.totalChunks) return 0;
    if (chunkIndex < meta.totalChunks - 1) return meta.chunkSize;
    const remainder = meta.fileSize - chunkIndex * meta.chunkSize;
    return remainder > 0 ? remainder : meta.chunkSize;
  }

  public async writeChunkBufferAsync(
    sessionId: string,
    userId: string,
    chunkIndex: number,
    data: Buffer
  ): Promise<UploadSessionMeta> {
    const meta = this.getSession(sessionId, userId);
    if (!meta) throw new Error('Upload session not found');
    if (meta.status !== 'uploading') {
      throw new Error(`Cannot upload chunks while session is ${meta.status}`);
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
      throw new Error('Chunk index out of range');
    }

    const expected = this.expectedChunkBytes(meta, chunkIndex);
    if (data.length !== expected) {
      throw new Error(`Chunk ${chunkIndex} size mismatch (expected ${expected} bytes, got ${data.length})`);
    }

    const target = this.getChunkPath(meta.id, chunkIndex);
    const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmp, data);
    await fs.promises.rename(tmp, target);

    if (!meta.receivedChunks.includes(chunkIndex)) {
      meta.receivedChunks.push(chunkIndex);
      meta.receivedChunks.sort((a, b) => a - b);
    }
    meta.updatedAt = Date.now();
    // Since loadMetaFromDisk scans `.part` files on disk, coalescing meta.json writes keeps chunk I/O fast & non-blocking
    this.schedulePersistMeta(meta);
    return meta;
  }

  public writeChunkBuffer(
    sessionId: string,
    userId: string,
    chunkIndex: number,
    data: Buffer
  ): UploadSessionMeta {
    const meta = this.getSession(sessionId, userId);
    if (!meta) throw new Error('Upload session not found');
    if (meta.status !== 'uploading') {
      throw new Error(`Cannot upload chunks while session is ${meta.status}`);
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
      throw new Error('Chunk index out of range');
    }

    const expected = this.expectedChunkBytes(meta, chunkIndex);
    if (data.length !== expected) {
      throw new Error(`Chunk ${chunkIndex} size mismatch (expected ${expected} bytes, got ${data.length})`);
    }

    const target = this.getChunkPath(meta.id, chunkIndex);
    const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);

    if (!meta.receivedChunks.includes(chunkIndex)) {
      meta.receivedChunks.push(chunkIndex);
      meta.receivedChunks.sort((a, b) => a - b);
    }
    meta.updatedAt = Date.now();
    this.persistMeta(meta);
    return meta;
  }

  public writeThumbBuffer(
    sessionId: string,
    userId: string,
    data: Buffer,
    originalName = 'thumb.jpg'
  ): UploadSessionMeta {
    const meta = this.getSession(sessionId, userId);
    if (!meta) throw new Error('Upload session not found');
    if (data.length === 0 || data.length > 5 * MB) {
      throw new Error('Thumbnail size out of range');
    }
    const ext = safeExtension(originalName, '.jpg');
    const target = this.getThumbPath(meta.id, ext);
    fs.writeFileSync(target, data);
    meta.hasThumb = true;
    meta.thumbExt = ext;
    meta.updatedAt = Date.now();
    this.persistMeta(meta);
    return meta;
  }

  public getMissingChunks(meta: UploadSessionMeta): number[] {
    const missing: number[] = [];
    for (let i = 0; i < meta.totalChunks; i++) {
      if (!fs.existsSync(this.getChunkPath(meta.id, i))) {
        missing.push(i);
      }
    }
    return missing;
  }

  public getReceivedBytes(meta: UploadSessionMeta): number {
    let total = 0;
    for (const idx of meta.receivedChunks) {
      total += this.expectedChunkBytes(meta, idx);
    }
    return Math.min(meta.fileSize, total);
  }

  /**
   * Streams all chunk `.part` files sequentially into `destFilePath` (zero full-file RAM buffering)
   * and deletes the `.part` chunks immediately once assembled to keep ephemeral disk usage low.
   */
  public async assembleToFile(
    sessionId: string,
    userId: string,
    destFilePath: string,
    onProgress?: (pct: number) => void
  ): Promise<{ size: number }> {
    const meta = this.getSession(sessionId, userId);
    if (!meta) throw new Error('Upload session not found');

    const missing = this.getMissingChunks(meta);
    if (missing.length > 0) {
      throw new Error(`Missing ${missing.length} chunk(s): first missing #${missing[0]}`);
    }

    const destDir = path.dirname(destFilePath);
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }

    let writtenBytes = 0;
    const outStream = fs.createWriteStream(destFilePath);

    try {
      for (let i = 0; i < meta.totalChunks; i++) {
        const chunkPath = this.getChunkPath(meta.id, i);
        await new Promise<void>((resolve, reject) => {
          const readStream = fs.createReadStream(chunkPath, { highWaterMark: 256 * 1024 });
          readStream.on('data', (chunk) => {
            writtenBytes += chunk.length;
          });
          readStream.on('error', reject);
          outStream.once('error', reject);
          readStream.on('end', () => {
            outStream.off('error', reject);
            resolve();
          });
          readStream.pipe(outStream, { end: false });
        });
        if (onProgress) {
          onProgress(Math.min(100, Math.round(((i + 1) / meta.totalChunks) * 100)));
        }
      }

      await new Promise<void>((resolve, reject) => {
        outStream.once('finish', resolve);
        outStream.once('error', reject);
        outStream.end();
      });
    } catch (err) {
      try {
        outStream.destroy();
      } catch {}
      fs.rm(destFilePath, { force: true }, () => {});
      throw err;
    }

    if (writtenBytes !== meta.fileSize) {
      fs.rm(destFilePath, { force: true }, () => {});
      throw new Error(`Assembled file size mismatch (expected ${meta.fileSize}, got ${writtenBytes})`);
    }

    // Free chunk files immediately now that the assembled file exists on disk
    for (let i = 0; i < meta.totalChunks; i++) {
      try {
        fs.rmSync(this.getChunkPath(meta.id, i), { force: true });
      } catch {
        // ignore cleanup race
      }
    }

    return { size: writtenBytes };
  }

  public updateProgress(
    sessionId: string,
    status: UploadSessionStatus,
    stagePct: number,
    stageLabel?: string
  ): void {
    const meta = this.sessions.get(sessionId);
    if (!meta) return;
    meta.status = status;
    meta.stagePct = Math.min(100, Math.max(0, Math.round(stagePct)));
    if (stageLabel !== undefined) meta.stageLabel = stageLabel;
    meta.updatedAt = Date.now();
    this.persistMeta(meta);
  }

  public markDone(sessionId: string, result: UploadSessionResult): void {
    const meta = this.sessions.get(sessionId);
    if (!meta) return;
    meta.status = 'done';
    meta.stagePct = 100;
    meta.stageLabel = 'Done';
    meta.error = undefined;
    meta.result = result;
    meta.updatedAt = Date.now();
    this.persistMeta(meta);
  }

  public markError(sessionId: string, errorMessage: string): void {
    const meta = this.sessions.get(sessionId);
    if (!meta) return;
    meta.status = 'error';
    meta.error = errorMessage;
    meta.updatedAt = Date.now();
    this.persistMeta(meta);
  }

  /**
   * Starts the background finalization worker once per session (idempotent if client retries `/complete`).
   */
  public startFinalization(sessionId: string, worker: () => Promise<void>): boolean {
    if (this.activeFinalizations.has(sessionId)) {
      return false;
    }
    const task = worker().finally(() => {
      this.activeFinalizations.delete(sessionId);
    });
    this.activeFinalizations.set(sessionId, task);
    return true;
  }

  /**
   * Waits up to `timeoutMs` for an active finalization task so quick photo/clip uploads
   * return 200 `{ status: 'done', result }` right from `/complete` with zero status-polling round trips.
   */
  public async waitForFinalization(sessionId: string, timeoutMs = 600): Promise<void> {
    const task = this.activeFinalizations.get(sessionId);
    if (!task) return;
    await Promise.race([
      task.catch(() => {}),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        t.unref?.();
      }),
    ]);
  }

  public deleteSession(sessionId: string, userId: string): boolean {
    const meta = this.getSession(sessionId, userId);
    if (!meta) return false;
    const pendingTimer = this.metaFlushTimers.get(meta.id);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.metaFlushTimers.delete(meta.id);
    }
    this.sessions.delete(meta.id);
    try {
      const dir = this.getSessionDir(meta.id);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
    return true;
  }

  public pruneExpiredSessions(now = Date.now()): number {
    let removed = 0;
    try {
      if (!fs.existsSync(this.baseDir)) return 0;
      const entries = fs.readdirSync(this.baseDir);
      for (const entry of entries) {
        if (!UUID_RE.test(entry)) continue;
        if (this.activeFinalizations.has(entry)) continue;
        const dir = path.resolve(this.baseDir, entry);
        if (!dir.startsWith(this.baseDir + path.sep)) continue;
        const meta = this.sessions.get(entry) || this.loadMetaFromDisk(entry);
        const age = meta ? now - meta.updatedAt : now - (fs.statSync(dir).mtimeMs || 0);
        const ttl = meta?.status === 'done' || meta?.status === 'error' ? COMPLETED_SESSION_TTL_MS : SESSION_TTL_MS;
        if (age > ttl) {
          this.sessions.delete(entry);
          fs.rmSync(dir, { recursive: true, force: true });
          removed++;
        }
      }
    } catch {
      // ignore reaper errors
    }
    return removed;
  }
}

export const uploadSessionManager = new UploadSessionManager();
uploadSessionManager.startReaper();
