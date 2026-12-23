import 'dotenv/config';
import { configureIpv4PreferredNetwork } from './server/storage/telegram-http.ts';
configureIpv4PreferredNetwork();
import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'path';
import fs from 'fs';
import { PassThrough } from 'stream';
import { fileURLToPath } from 'url';
import { getDb, queryOne } from './server/db.ts';
import { clearLoginAttempts } from './server/middleware/auth.ts';
import { flushNeonWrites, closeNeon, getWriteStats } from './server/neon.ts';
import { seedDatabase } from './server/seed.ts';
import { authMiddleware } from './server/middleware/auth.ts';
import { LocalDiskStorageAdapter } from './server/storage/local.ts';
import { getStorageAdapter, getStorageCapabilities, isTelegramKey } from './server/storage/index.ts';
import { repairPostFileKeys } from './server/storage/sync.ts';
import { startTelegramDeletionWatcher, stopTelegramDeletionWatcher } from './server/storage/tg-deletion-sync.ts';
import {
  isDeleteProtected,
  isMainEntrypoint,
  resolveServerHost,
  resolveServerPort,
  shouldServeStaticDist,
} from './server/config.ts';
import {
  corsMiddleware,
  securityHeaders,
  setContentHeadersForMedia,
  isInteractiveHtmlRequest,
  resolveDownloadDisposition,
} from './server/security/http.ts';
import { MIME_BY_EXT, isAllowedMediaName, isDocumentName } from './server/security/media.ts';
import {
  hasCachedImage,
  isAudioName,
  isNonWebAudioName,
  isNonWebImageName,
  isNonWebVideoName,
  isVideoName,
  needsImageConversion,
  readFileHeader,
  serveAudioAsMp3,
  serveImageAsJpeg,
  serveVideoAsMp4,
  streamFileWithRanges,
} from './server/media/heic.ts';
import { canAccessStorageKey, canAccessTelegramMessage, normaliseKey } from './server/security/mediaAccess.ts';

// Routers
import { authRouter } from './server/routes/auth.ts';
import { groupsRouter } from './server/routes/groups.ts';
import { postsRouter } from './server/routes/posts.ts';
import { albumsRouter } from './server/routes/albums.ts';
import { placementsRouter } from './server/routes/placements.ts';
import { commentsRouter } from './server/routes/comments.ts';
import { reactionsRouter } from './server/routes/reactions.ts';
import { feedRouter } from './server/routes/feed.ts';
import { adminRouter, reportsRouter } from './server/routes/admin.ts';
import { notificationsRouter } from './server/routes/notifications.ts';
import { aiRouter } from './server/routes/ai.ts';
import { logger, errMessage } from './server/logger.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface CreateAppOptions {
  /** When true, builds Express immediately so the HTTP port binds before Neon DB hydration finishes. */
  deferDbInit?: boolean;
  /** Optional shared DB readiness promise supplied by startServer(). */
  dbReadyPromise?: Promise<unknown>;
}

export async function createApp(options: CreateAppOptions = {}) {
  let dbReady = false;
  let dbInitError: unknown = null;

  const readyPromise: Promise<unknown> = options.dbReadyPromise
    ? options.dbReadyPromise
    : getDb().then((db) => {
        // Prune old login attempts on boot. Must run AFTER the database is initialised
        // (recent failures are kept so a restart cannot reset rate limits).
        clearLoginAttempts();
        void repairPostFileKeys().catch((e) => logger.warn('Storage key repair notice:', e));
        return db;
      });

  readyPromise.then(
    () => {
      dbReady = true;
    },
    (err) => {
      dbInitError = err;
    }
  );

  if (!options.deferDbInit) {
    await readyPromise;
  }

  const app = express();

  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY) {
    app.set('trust proxy', /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY);
  } else if (process.env.NODE_ENV === 'production' || process.env.RENDER) {
    app.set('trust proxy', 1); // typical single reverse proxy (Render, Fly, Railway, ...)
  }

  // Security headers + strict CORS (same-origin or ALLOWED_ORIGINS / APP_URL only)
  app.use(securityHeaders);
  app.use(corsMiddleware);

  // Health check responds immediately even while Neon DB hydration is still completing on cold boot
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', ready: dbReady, timestamp: new Date().toISOString() });
  });

  // Ensure API and protected media routes wait for DB hydration before touching SQLite
  app.use(['/api', '/uploads'], async (_req, res, next) => {
    if (dbReady) return next();
    if (dbInitError) {
      return res.status(503).json({ error: 'Service is starting up. Please retry in a moment.' });
    }
    try {
      await readyPromise;
      return next();
    } catch {
      return res.status(503).json({ error: 'Database unavailable. Please retry in a moment.' });
    }
  });

  app.use(cookieParser());

  // Durability guarantee: for every write request (POST/PUT/PATCH/DELETE) the response is only
  // sent after all queued database writes have been committed to Neon. When the browser sees
  // "success", the data is already permanently stored.
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    if (req.path.startsWith('/api/posts/upload-sessions/')) return next();
    const originalEnd = res.end.bind(res) as (...args: any[]) => any;
    const failedBefore = getWriteStats().failedWrites;
    (res as any).end = (...args: any[]) => {
      flushNeonWrites()
        .catch(() => {})
        .finally(() => {
          // If a write made during this request could not be stored in Neon (even after retries),
          // do NOT report success: the change would be lost on the next restart. Tell the client instead.
          // (Only possible while headers are still unsent, i.e. normal JSON responses, not streams.)
          if (!res.headersSent && res.statusCode < 400 && getWriteStats().failedWrites > failedBefore) {
            logger.error(`❌ [Neon] ${req.method} ${req.originalUrl} answered 500: a database write failed`);
            res.statusCode = 500;
            res.removeHeader('Content-Length');
            res.removeHeader('ETag');
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            return originalEnd(
              JSON.stringify({ error: 'Your change could not be saved to the database. Please try again.' })
            );
          }
          originalEnd(...args);
        });
      return res;
    };
    next();
  });
  // Session & user parser runs BEFORE body parsing so large bodies are only accepted from signed-in users
  app.use(authMiddleware as any);

  // Image-bearing AI requests (base64 payloads) are allowed to be larger, but only for signed-in users
  app.use('/api/ai', (req, res, next) => {
    if ((req as any).user) return express.json({ limit: '25mb' })(req, res, next);
    next();
  });
  // Everything else: small JSON/form bodies only (file uploads use multipart/raw routes)
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // --- Local Disk Storage Direct Adapter Endpoints ---
  const localStorageAdapter = new LocalDiskStorageAdapter();

  // Media access guard. A request may proceed when either:
  //  - it carries a valid session AND that user is allowed to see this specific file
  //    (owner, admin, or a viewer of a post that contains it), or
  //  - it carries an unexpired HMAC view token that was issued by the server for this exact key.
  const requireMediaAccess = (opts: { key?: (req: express.Request) => string | undefined; msgId?: (req: express.Request) => string | undefined }) =>
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const u = (req as any).user as { id: string; role: string; status: string } | undefined;
      const key = opts.key?.(req);
      const msgId = opts.msgId?.(req);

      if (u && u.status !== 'suspended') {
        const ok = msgId ? canAccessTelegramMessage(u, msgId) : key ? canAccessStorageKey(u, key) : false;
        if (ok) return next();
        if (u.role === 'pending') {
          return res.status(401).json({ error: 'Authentication required' });
        }
        return res.status(403).json({ error: 'You do not have access to this file' });
      }

      const { token, expires } = req.query as { token?: string; expires?: string };
      if (key && token && expires) {
        const exp = parseInt(String(expires), 10);
        if (!Number.isNaN(exp) && localStorageAdapter.verifyToken(key, exp, 'view', String(token))) {
          return next();
        }
      }
      return res.status(401).json({ error: 'Authentication required' });
    };

  // Browser direct upload endpoint (verifies HMAC signature and streams to disk)
  app.put('/api/storage/upload', async (req, res) => {
    try {
      const { key, token, expires } = req.query as { key?: string; token?: string; expires?: string };
      if (!key || !token || !expires) {
        return res.status(400).json({ error: 'Missing key, token, or expires parameter' });
      }

      const expNumber = parseInt(expires, 10);
      const isValid = localStorageAdapter.verifyToken(key, expNumber, 'upload', token);
      if (!isValid) {
        return res.status(403).json({ error: 'Invalid or expired upload authorization token' });
      }
      if (!isAllowedMediaName(key)) {
        return res.status(415).json({ error: 'File type not allowed' });
      }

      const caps = getStorageCapabilities();
      const contentLenHeader = Number(req.headers['content-length'] || 0);
      if (Number.isFinite(contentLenHeader) && contentLenHeader > caps.maxFileSizeBytes) {
        return res.status(413).json({
          error: `File exceeds the active ${caps.maxFileSizeLabel} limit (${caps.mode}).`,
        });
      }

      const targetPath = localStorageAdapter.getFilePathForWrite(key);
      const tmpPath = `${targetPath}.${Date.now()}.tmp`;

      await new Promise<void>((resolve, reject) => {
        const writeStream = fs.createWriteStream(tmpPath);
        let received = 0;
        let settled = false;

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          writeStream.destroy();
          fs.rm(tmpPath, { force: true }, () => {});
          reject(err);
        };

        req.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > caps.maxFileSizeBytes) {
            const limitErr = Object.assign(
              new Error(`File exceeds the active ${caps.maxFileSizeLabel} limit (${caps.mode}).`),
              { statusCode: 413 }
            );
            req.unpipe(writeStream);
            fail(limitErr);
          }
        });

        req.pipe(writeStream);
        writeStream.on('finish', () => {
          if (settled) return;
          settled = true;
          try {
            fs.renameSync(tmpPath, targetPath);
            resolve();
          } catch (e) {
            fs.rm(tmpPath, { force: true }, () => {});
            reject(e);
          }
        });
        writeStream.on('error', fail);
        req.on('error', fail);
        req.on('aborted', () => fail(new Error('Upload aborted')));
      });

      res.json({ success: true, key });
    } catch (err: any) {
      if (err?.statusCode === 413) {
        return res.status(413).json({ error: err.message });
      }
      logger.error('Storage upload error:', err);
      res.status(500).json({ error: 'Upload write failed' });
    }
  });

  /** Loads a stored file's bytes from whichever backend holds it (used for on-the-fly conversion). */
  const loadStoredBytes = async (key: string, diskPath?: string): Promise<Buffer | null> => {
    if (diskPath && fs.existsSync(diskPath)) {
      try {
        return fs.readFileSync(diskPath);
      } catch {
        // fall through
      }
    }
    try {
      const storage = getStorageAdapter();
      if (storage.getObject) {
        const obj = await storage.getObject(key);
        if (obj?.data?.length) return obj.data;
      }
    } catch (err) {
      logger.warn('Could not load stored file for conversion:', errMessage(err) || err);
    }
    try {
      const p = localStorageAdapter.getFilePath(key);
      if (fs.existsSync(p)) return fs.readFileSync(p);
    } catch {
      // not on disk
    }
    return null;
  };

  /** Resolves either a local file path or in-memory bytes for on-the-fly video/audio transcoding. */
  const loadStoredSource = async (
    key: string,
    diskPath?: string
  ): Promise<{ filePath?: string; bytes?: Buffer } | null> => {
    if (diskPath && fs.existsSync(diskPath)) return { filePath: diskPath };
    try {
      const p = localStorageAdapter.getFilePath(key);
      if (fs.existsSync(p)) return { filePath: p };
    } catch {
      // not on disk
    }
    const bytes = await loadStoredBytes(key);
    return bytes ? { bytes } : null;
  };

  /**
   * Transparently serves a browser-compatible JPEG / MP4 / MP3 whenever a stored file
   * is in a non-web format (HEIC, HEIF, TIFF, RAW, BMP, MKV, AVI, HEVC, AMR, WMA…)
   * or when the client explicitly asks for `?compat=1`.
   */
  const maybeServeConverted = async (
    storageKey: string,
    req: express.Request,
    res: express.Response,
    diskPath?: string
  ): Promise<boolean> => {
    if (req.query.raw === '1') return false;
    const forceCompat = req.query.compat === '1';
    const nameHint = diskPath || storageKey;
    if (isDocumentName(nameHint) || isDocumentName(storageKey)) return false;

    if (isNonWebVideoName(nameHint) || (forceCompat && isVideoName(nameHint))) {
      return serveVideoAsMp4(storageKey, () => loadStoredSource(storageKey, diskPath), req, res);
    }
    if (isNonWebAudioName(nameHint) || (forceCompat && isAudioName(nameHint))) {
      return serveAudioAsMp3(storageKey, () => loadStoredSource(storageKey, diskPath), req, res);
    }
    if (
      hasCachedImage(storageKey) &&
      !isVideoName(nameHint) &&
      !isAudioName(nameHint)
    ) {
      return serveImageAsJpeg(storageKey, () => loadStoredBytes(storageKey, diskPath), req, res, {
        forceCompat,
        fileName: nameHint,
      });
    }
    if (
      isNonWebImageName(nameHint) ||
      (forceCompat && !isVideoName(nameHint) && !isAudioName(nameHint))
    ) {
      return serveImageAsJpeg(storageKey, () => loadStoredBytes(storageKey, diskPath), req, res, {
        forceCompat,
        fileName: nameHint,
      });
    }
    if (diskPath && fs.existsSync(diskPath)) {
      const hdr = readFileHeader(diskPath, 64);
      if (hdr && needsImageConversion(hdr, diskPath, forceCompat)) {
        return serveImageAsJpeg(storageKey, async () => fs.readFileSync(diskPath), req, res, {
          forceCompat,
          fileName: diskPath,
        });
      }
    }
    return false;
  };

  // Uploads directory: per-file authorization, media extensions only, never rendered as a page
  const decodeUploadKey = (req: express.Request) => {
    try {
      return decodeURIComponent(req.path).replace(/^[/\\]+/, '');
    } catch {
      return '';
    }
  };
  app.use(
    '/uploads',
    (req, res, next) => {
      if (!isAllowedMediaName(decodeUploadKey(req))) return res.status(404).end();
      next();
    },
    requireMediaAccess({ key: decodeUploadKey }),
    async (req, res, next) => {
      try {
        const key = decodeUploadKey(req);
        if (key && req.query.raw !== '1') {
          let diskPath: string | undefined;
          try {
            const p = localStorageAdapter.getFilePath(key);
            if (fs.existsSync(p)) diskPath = p;
          } catch {
            // ignore
          }
          if (diskPath) {
            setContentHeadersForMedia(res, diskPath, { interactiveHtml: isInteractiveHtmlRequest(req) });
            if (await maybeServeConverted(key, req, res, diskPath)) return;
          }
        }
      } catch (err) {
        logger.warn('Uploads compat middleware notice:', errMessage(err) || err);
      }
      next();
    },
    express.static(path.resolve(process.cwd(), 'uploads'), {
      dotfiles: 'deny',
      index: false,
      redirect: false,
      setHeaders: (res, filePath) => {
        // Always send the correct type (express's built-in table misses avif/heic/mkv/3gp…,
        // and with nosniff a wrong type stops the browser from showing the file).
        const knownMime = MIME_BY_EXT[path.extname(filePath).toLowerCase()];
        if (knownMime) res.setHeader('Content-Type', knownMime);
        res.setHeader('Cache-Control', 'private, max-age=3600');
        const reqObj = (res as any).req as express.Request | undefined;
        setContentHeadersForMedia(res, filePath, {
          interactiveHtml: reqObj ? isInteractiveHtmlRequest(reqObj) : false,
        });
        res.setHeader(
          'Content-Disposition',
          reqObj ? resolveDownloadDisposition(reqObj, path.basename(filePath)).header : 'inline'
        );
      },
    })
  );

  // NotaForge-style direct Telegram MTProto media streaming endpoint (clean filename path for HTML5 <video> seeking)
  const handleDirectTelegramFile = async (req: express.Request, res: express.Response) => {
    try {
      const msgId = parseInt(String(req.params.msgId || ''), 10);
      if (!msgId || Number.isNaN(msgId) || msgId <= 0) {
        return res.status(400).json({ error: 'Invalid Telegram message ID' });
      }
      const rawName = String(req.params.fileName || req.query.name || `media_${msgId}.bin`);
      const storageKey = `tgmsg:${msgId}/${rawName}`;

      setContentHeadersForMedia(res, rawName, { interactiveHtml: isInteractiveHtmlRequest(req) });

      // Convert non-web images, videos, and audio on the fly (cached on disk)
      if (await maybeServeConverted(storageKey, req, res)) return;

      const storage = getStorageAdapter();
      if (storage.streamToResponse) {
        const handled = await storage.streamToResponse(storageKey, req, res);
        if (handled) return;
      }
      if (!res.headersSent) {
        res.status(404).json({ error: 'Telegram media not found' });
      }
    } catch (err) {
      logger.error('Direct Telegram media stream error:', errMessage(err) || err);
      if (!res.headersSent) {
        res.status(502).json({ error: 'Failed to stream media' });
      }
    }
  };
  app.get('/api/storage/file/:msgId/:fileName', requireMediaAccess({ msgId: (req) => req.params.msgId }), handleDirectTelegramFile);
  app.get('/api/storage/file/:msgId', requireMediaAccess({ msgId: (req) => req.params.msgId }), handleDirectTelegramFile);

  // Direct split Telegram streaming endpoint (clean filename URL for HTML5 <video> seeking & instant virtual rejoin)
  const handleSplitTelegramFile = async (req: express.Request, res: express.Response) => {
    try {
      const manifestId = String(req.params.manifestId || '').trim();
      if (!/^[A-Za-z0-9_-]{6,64}$/.test(manifestId)) {
        return res.status(400).json({ error: 'Invalid Telegram split manifest ID' });
      }
      const rawName = String(req.params.fileName || req.query.name || 'media.bin');
      const storageKey = `tgparts:${manifestId}/${rawName}`;

      setContentHeadersForMedia(res, rawName, { interactiveHtml: isInteractiveHtmlRequest(req) });

      if (await maybeServeConverted(storageKey, req, res)) return;

      const storage = getStorageAdapter();
      if (storage.streamToResponse) {
        const handled = await storage.streamToResponse(storageKey, req, res);
        if (handled) return;
      }
      if (!res.headersSent) {
        res.status(404).json({ error: 'Split Telegram media not found' });
      }
    } catch (err) {
      logger.error('Split Telegram media stream error:', errMessage(err) || err);
      if (!res.headersSent) {
        res.status(502).json({ error: 'Failed to stream split media' });
      }
    }
  };
  app.get(
    '/api/storage/split/:manifestId/:fileName',
    requireMediaAccess({ key: (req) => `tgparts:${req.params.manifestId}/${req.params.fileName}` }),
    handleSplitTelegramFile
  );
  app.get(
    '/api/storage/split/:manifestId',
    requireMediaAccess({ key: (req) => `tgparts:${req.params.manifestId}/file.bin` }),
    handleSplitTelegramFile
  );

  // Universal media view endpoint (streams from Telegram, local disk, or cloud S3/Backblaze B2)
  app.get('/api/storage/view', requireMediaAccess({ key: (req) => (typeof req.query.key === 'string' ? req.query.key : undefined) }), async (req, res) => {
    try {
      const rawKey = req.query.key as string;
      if (!rawKey) {
        return res.status(400).json({ error: 'Missing key parameter' });
      }

      // Normalize key (resolve encoded slashes and strip redundant uploads prefix)
      const cleanKey = normaliseKey(rawKey);
      if (!cleanKey || cleanKey.includes('..')) {
        return res.status(400).json({ error: 'Invalid key' });
      }

      // Apply safe headers based on file type (PDF omits sandbox; HTML defaults strictly locked, ?sandbox=1 allows isolated scripts)
      setContentHeadersForMedia(res, cleanKey, { interactiveHtml: isInteractiveHtmlRequest(req) });

      // Serve already-cached or clearly non-web formats (HEIC, TIFF, RAW, MKV, AVI, AMR…) or `?compat=1`
      if (await maybeServeConverted(cleanKey, req, res)) return;

      // 0. Route Telegram keys (tg:<file_id>/... and tgmsg:<msg_id>/...) with full HTTP 206 Range support
      const storage = getStorageAdapter();
      if (isTelegramKey(cleanKey)) {
        if (storage.streamToResponse) {
          const handled = await storage.streamToResponse(cleanKey, req, res);
          if (handled) return;
        }
        // If this Telegram key is a user avatar and failed to stream, 404 so UI falls back to initials
        if (queryOne<{ id: string }>('SELECT id FROM users WHERE avatar_url = ?', [cleanKey])) {
          res.setHeader('Cache-Control', 'no-store');
          return res.status(404).json({ error: 'Not found' });
        }
      }

      // 1. Try local disk paths
      let targetPath: string;
      try {
        targetPath = localStorageAdapter.getFilePath(cleanKey);
      } catch {
        return res.status(400).json({ error: 'Invalid key' });
      }
      
      // If requested file does not exist, check fallback variants (thumb <-> full res)
      if (!fs.existsSync(targetPath)) {
        if (cleanKey.includes('_thumb')) {
          const altKey = cleanKey.replace(/_thumb\.[a-zA-Z0-9]+$/, (ext) => ext.replace('_thumb', ''));
          const altPath = localStorageAdapter.getFilePath(altKey);
          if (fs.existsSync(altPath)) {
            targetPath = altPath;
          }
        } else {
          // Full resolution requested but maybe only thumb exists
          const ext = path.extname(cleanKey);
          const base = cleanKey.slice(0, cleanKey.length - ext.length);
          const thumbKey = `${base}_thumb${ext}`;
          const thumbPath = localStorageAdapter.getFilePath(thumbKey);
          if (fs.existsSync(thumbPath)) {
            targetPath = thumbPath;
          }
        }
      }

      // If still not found, look for the *same* upload under a different extension/thumb suffix
      // (names are `<timestamp>_<uuid>[_thumb].<ext>`); never match a different file.
      if (!fs.existsSync(targetPath)) {
        const parts = cleanKey.split('/');
        const fileName = parts[parts.length - 1] || '';
        const stem = fileName.split('_').slice(0, 2).join('_').replace(/\.[^.]+$/, '');

        if (parts.length === 3 && parts[0] === 'posts' && /^[A-Za-z0-9-]+$/.test(parts[1]) && /^\d{10,}_[A-Za-z0-9-]{8,}$/.test(stem)) {
          const userDir = path.resolve(process.cwd(), 'uploads', 'posts', parts[1]);
          if (fs.existsSync(userDir)) {
            const matched = fs.readdirSync(userDir).find((f) => f.startsWith(stem) && isAllowedMediaName(f));
            if (matched) {
              targetPath = path.join(userDir, matched);
            }
          }
        }
      }

      if (fs.existsSync(targetPath)) {
        // Inspect magic bytes on disk before streaming raw — catches HEIC/TIFF/RAW saved under `.jpg`!
        if (await maybeServeConverted(cleanKey, req, res, targetPath)) return;

        const ext = path.extname(targetPath).toLowerCase();
        const mimeType = MIME_BY_EXT[ext] || 'application/octet-stream';
        streamFileWithRanges(targetPath, mimeType, req, res, 'private, max-age=86400');
        return;
      }

      // 2. Try S3 / Backblaze B2 storage adapter via streaming pipe
      if (storage.getObjectStream) {
        const streamObj = await storage.getObjectStream(cleanKey);
        if (streamObj && streamObj.stream) {
          const allowConvert = req.query.raw !== '1' && !req.headers.range && req.method !== 'HEAD';
          const forceCompat = req.query.compat === '1';

          // Peek the first chunk before sending headers so HEIC/TIFF/RAW saved under `.jpg` in S3 converts transparently
          const iterator = streamObj.stream[Symbol.asyncIterator]();
          const first = await iterator.next();
          const firstBuf = !first.done && first.value ? (Buffer.isBuffer(first.value) ? first.value : Buffer.from(first.value)) : null;

          if (
            allowConvert &&
            firstBuf &&
            !isDocumentName(cleanKey) &&
            needsImageConversion(firstBuf, cleanKey, forceCompat)
          ) {
            const chunks: Buffer[] = [firstBuf];
            for await (const restChunk of { [Symbol.asyncIterator]: () => iterator }) {
              chunks.push(Buffer.isBuffer(restChunk) ? restChunk : Buffer.from(restChunk));
            }
            const fullBuf = Buffer.concat(chunks);
            try {
              const dir = path.dirname(targetPath);
              if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
              fs.writeFileSync(targetPath, fullBuf);
            } catch {}
            if (
              await serveImageAsJpeg(cleanKey, async () => fullBuf, req, res, {
                prefetchedBytes: fullBuf,
                forceCompat,
                fileName: cleanKey,
              })
            ) {
              return;
            }
            res.setHeader('Content-Type', streamObj.contentType || 'image/jpeg');
            res.setHeader('Content-Length', String(fullBuf.length));
            res.setHeader('Content-Disposition', resolveDownloadDisposition(req, path.basename(cleanKey)).header);
            return res.send(fullBuf);
          }

          res.setHeader('Content-Type', streamObj.contentType || MIME_BY_EXT[path.extname(cleanKey).toLowerCase()] || 'application/octet-stream');
          res.setHeader('Content-Disposition', resolveDownloadDisposition(req, path.basename(cleanKey)).header);
          if (streamObj.contentLength) {
            res.setHeader('Content-Length', streamObj.contentLength);
          }
          res.setHeader('Cache-Control', 'private, max-age=86400, immutable');

          const passForDisk = new PassThrough();
          const passForRes = new PassThrough();
          try {
            const dir = path.dirname(targetPath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const diskWrite = fs.createWriteStream(targetPath);
            diskWrite.on('error', (err) => logger.warn('Disk cache write notice:', err.message));
            passForDisk.pipe(diskWrite);
          } catch {
            // best-effort disk cache
          }

          passForRes.pipe(res);
          if (firstBuf) {
            passForDisk.write(firstBuf);
            passForRes.write(firstBuf);
          }
          (async () => {
            try {
              for await (const chunk of { [Symbol.asyncIterator]: () => iterator }) {
                const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                passForDisk.write(b);
                if (!passForRes.write(b)) {
                  await new Promise<void>((r) => passForRes.once('drain', r));
                }
              }
            } finally {
              passForDisk.end();
              passForRes.end();
            }
          })().catch((err) => {
            logger.warn('S3 stream pump warning:', errMessage(err) || err);
            passForDisk.end();
            passForRes.end();
          });
          return;
        }
      } else if (storage.getObject) {
        const obj = await storage.getObject(cleanKey);
        if (obj && obj.data) {
          try {
            const dir = path.dirname(targetPath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(targetPath, obj.data);
          } catch {
            // best-effort disk cache; the response is still sent to the client
          }

          if (
            req.query.raw !== '1' &&
            !isDocumentName(cleanKey) &&
            needsImageConversion(obj.data, cleanKey, req.query.compat === '1')
          ) {
            if (
              await serveImageAsJpeg(cleanKey, async () => obj.data, req, res, {
                prefetchedBytes: obj.data,
                forceCompat: req.query.compat === '1',
                fileName: cleanKey,
              })
            ) {
              return;
            }
          }

          res.setHeader('Content-Type', obj.contentType || MIME_BY_EXT[path.extname(cleanKey).toLowerCase()] || 'application/octet-stream');
          res.setHeader('Content-Disposition', resolveDownloadDisposition(req, path.basename(cleanKey)).header);
          res.setHeader('Content-Length', obj.data.length);
          res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
          return res.send(obj.data);
        }
      }

      // Profile photos never get the generic placeholder: a missing avatar must
      // read as "gone" (404) so the UI can fall back to the colour initials.
      if (cleanKey.startsWith('avatars/')) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(404).json({ error: 'Not found' });
      }

      // 3. Fallback graceful SVG placeholder to avoid ugly broken image icon
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', 'no-cache');
      return res.send(
        `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">
          <defs>
            <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stop-color="#1e1e2f"/>
              <stop offset="100%" stop-color="#2a2a42"/>
            </linearGradient>
          </defs>
          <rect width="100%" height="100%" fill="url(#bg)"/>
          <circle cx="400" cy="270" r="45" fill="#f59e0b" opacity="0.2"/>
          <path d="M370 295 L400 245 L430 295 Z" fill="#f59e0b" opacity="0.8"/>
          <circle cx="430" cy="245" r="9" fill="#f43f5e" opacity="0.8"/>
        </svg>`
      );
    } catch (err) {
      logger.error('Storage view error:', err);
      res.status(500).send('Failed to stream media');
    }
  });

  // --- API Routes ---
  app.use('/api/auth', authRouter);
  app.use('/api/groups', groupsRouter);
  app.use('/api/posts', postsRouter);
  app.use('/api/albums', albumsRouter);
  app.use('/api/placements', placementsRouter);
  app.use('/api/comments', commentsRouter);
  app.use('/api/reactions', reactionsRouter);
  app.use('/api/feed', feedRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/reports', reportsRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/ai', aiRouter);

  // App configuration & environment capability flags
  app.get('/api/config', (_req, res) => {
    const userCount = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM users')?.count || 0;
    res.json({
      isDeleteProtected: isDeleteProtected(),
      isRender: Boolean(process.env.RENDER),
      needsSetup: userCount === 0,
    });
  });

  return app;
}

async function startServer() {
  const PORT = resolveServerPort();
  const HOST = resolveServerHost();

  // Start database initialization in parallel with HTTP port binding so Render's port scanner
  // sees an open port immediately instead of timing out during Neon cold starts / table hydration.
  const dbInitPromise = getDb().then((db) => {
    clearLoginAttempts();
    void repairPostFileKeys().catch((e) => logger.warn('Storage key repair notice:', e));
    startTelegramDeletionWatcher();
    return db;
  });

  const app = await createApp({ deferDbInit: true, dbReadyPromise: dbInitPromise });

  const distDir = path.resolve(__dirname, 'dist');
  const distIndexHtml = path.join(distDir, 'index.html');
  const hasDist = fs.existsSync(distIndexHtml);

  if (shouldServeStaticDist(hasDist)) {
    logger.info('Serving production static build from dist/');
    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (base === 'sw.js' || base === 'registerSW.js' || base === 'manifest.webmanifest') {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.sendFile(distIndexHtml);
    });
  } else {
    // Evict any stale dev service worker registered by older builds so the preview always loads fresh UI
    app.get(['/dev-sw.js', '/sw.js'], (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.send(
        `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
    await self.registration.unregister();
    const clients = await self.clients.matchAll({ type: 'window' });
    for (const c of clients) c.navigate(c.url);
  })());
});`
      );
    });

    // Mount Vite middleware in development mode
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, HOST, () => {
    logger.info(`Nest server listening on http://${HOST}:${PORT}`);
  });

  // If database boot fails fatally (e.g. unreachable Neon in production), log clearly and exit cleanly
  dbInitPromise.catch((err) => {
    logger.error('Fatal database initialization error:', err);
    const forceExit = setTimeout(() => process.exit(1), 2000);
    forceExit.unref?.();
    server.close(() => process.exit(1));
  });

  const gracefulShutdown = async () => {
    stopTelegramDeletionWatcher();
    try {
      await closeNeon(); // flush any pending database writes to Neon before exiting
    } catch {
      // shutting down: nothing more can be done if closing Neon fails
    }
    try {
      await getStorageAdapter().disconnect?.();
    } catch {
      // shutting down: ignore storage disconnect errors
    }
    server.close(() => process.exit(0));
  };
  process.once('SIGTERM', gracefulShutdown);
  process.once('SIGINT', gracefulShutdown);
}

// Only start when executed directly as main script (symlink-safe)
const isMainModule = isMainEntrypoint(import.meta.url, process.argv[1]);

if (isMainModule && process.env.NODE_ENV !== 'test') {
  startServer().catch((err) => {
    logger.error('Fatal server boot error:', err);
    process.exit(1);
  });
}
