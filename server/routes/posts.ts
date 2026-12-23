import {
  safeExtension,
  safeExtensionForUpload,
  isAllowedUploadMime,
  isAllowedMediaName,
  isAllowedImageUploadMime,
  isDangerousExtension,
  isDocumentMime,
  isDocumentName,
  isPdfMime,
  isPdfName,
  isHtmlMime,
  isHtmlName,
  mimeFromName,
  normalizeMimeType,
} from '../security/media.ts';
import { makeWebCompatible, generateServerThumbnail, type UploadedFile } from '../media/transcode.ts';
import { extractMotionPhotoFromFile } from '../media/livePhoto.ts';
import { convertImageToJpeg } from '../media/heic.ts';
import express, { Router, Response } from 'express';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import { queryOne, queryAll, run } from '../db.ts';
import { AuthenticatedRequest, requireApproved, requireAdmin } from '../middleware/auth.ts';
import { getStorageAdapter, getStorageCapabilities, isCloudStorageBackend, isTelegramKey } from '../storage/index.ts';
import { syncStorageToDatabase } from '../storage/sync.ts';
import { isDeleteProtected } from '../config.ts';
import { avatarUrlFor } from '../security/avatars.ts';
import { logger, errMessage } from '../logger.ts';
import { canUserViewPost } from '../security/postAccess.ts';
import { getPostCommentCountsForGroup } from '../security/commentAccess.ts';
import { uploadProgressClients, emitStageProgress, emitUploadProgress, emitUploadDone } from '../uploadProgress.ts';
import {
  uploadSessionManager,
  MAX_CHUNK_SIZE,
  type UploadSessionResult,
} from '../uploadSessions.ts';
import { computeFileSha256 } from '../security/fileHash.ts';
import { MB, GB } from '../limits.ts';
import {
  TransferError,
  deleteUnreferencedStorageObjects,
  listTransferTargetsForUser,
  transferPostItems,
} from '../posts/transferItems.ts';
import type { Row } from '../rows.ts';

// Multer disk storage setup for reliable multipart file uploads
const uploadsBaseDir = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsBaseDir)) {
  fs.mkdirSync(uploadsBaseDir, { recursive: true });
}

const diskStorage = multer.diskStorage({
  destination: (req, _file, cb) => {
    const userId = (req as AuthenticatedRequest).user?.id || 'anon';
    const userDir = path.join(uploadsBaseDir, 'posts', userId);
    if (!fs.existsSync(userDir)) {
      fs.mkdirSync(userDir, { recursive: true });
    }
    cb(null, userDir);
  },
  filename: (_req, file, cb) => {
    const ext = safeExtensionForUpload(file.originalname, file.mimetype, '.jpg');
    if (file.fieldname === 'thumb') {
      cb(null, `${Date.now()}_${crypto.randomUUID()}_thumb${ext}`);
    } else {
      cb(null, `${Date.now()}_${crypto.randomUUID()}${ext}`);
    }
  },
});

const upload = multer({
  storage: diskStorage,
  limits: { fileSize: 10 * GB, files: 2 }, // actual active per-file cap enforced via storage capabilities
  // Photos, videos, audio, PDFs, and HTML files. SVG, XHTML, scripts and executables are refused.
  fileFilter: (_req, file, cb) => {
    const rawMime = normalizeMimeType(file.mimetype);
    if (isDangerousExtension(file.originalname || '', rawMime)) {
      return cb(null, false);
    }
    // Some phones/PCs send HEIC, MKV, MOV etc. as "application/octet-stream" or with no type.
    // Trust the (allow-listed) extension in that case so the file isn't silently dropped.
    const byExt = mimeFromName(file.originalname);
    if (byExt && (!rawMime || rawMime === 'application/octet-stream' || !isAllowedUploadMime(rawMime))) {
      file.mimetype = byExt;
    } else if (rawMime) {
      file.mimetype = rawMime;
    }
    const ext = path.extname(file.originalname || '');
    const extOk = !ext || isAllowedMediaName(file.originalname) || isAllowedUploadMime(file.mimetype);
    cb(null, extOk && isAllowedUploadMime(file.mimetype));
  },
});

// Optional per-user storage quota (MB). 0 disables it. Default 200 GB.
const USER_QUOTA_BYTES = (() => {
  const mb = Number(process.env.USER_STORAGE_QUOTA_MB ?? 204800);
  return Number.isFinite(mb) && mb > 0 ? mb * MB : 0;
})();

function checkUserStorageQuota(userId: string, additionalBytes: number): boolean {
  if (USER_QUOTA_BYTES <= 0) return true;
  const used = queryOne<{ total: number }>(
    'SELECT COALESCE(SUM(pf.file_size), 0) AS total FROM post_files pf JOIN posts p ON p.id = pf.post_id WHERE p.owner_id = ?',
    [userId]
  );
  return (used?.total || 0) + additionalBytes <= USER_QUOTA_BYTES;
}

/**
 * Shared post-upload pipeline: format conversion -> thumbnail -> SHA-256 -> cloud storage sync.
 * Used by both direct multipart uploads (`/upload-file`) and async resumable session completion.
 */
async function finalizeUploadedMediaFile(params: {
  userId: string;
  mainFile: UploadedFile;
  thumbFile?: UploadedFile;
  widthHint?: number;
  heightHint?: number;
  onConvertingProgress?: (pct: number, label: string) => void;
  onCloudProgress?: (pct: number) => void;
}): Promise<UploadSessionResult> {
  const { userId, mainFile, thumbFile, widthHint, heightHint, onConvertingProgress, onCloudProgress } = params;
  const caps = getStorageCapabilities();

  const isDocFile = isDocumentMime(mainFile.mimetype) || isDocumentName(mainFile.originalname || mainFile.filename);

  // Detect & extract embedded Android/Samsung Motion Photo video before image transcoding
  let extractedLiveVideoFile: UploadedFile | undefined;
  if (!isDocFile && !mainFile.mimetype.startsWith('video/') && !mainFile.mimetype.startsWith('audio/')) {
    try {
      const extracted = await extractMotionPhotoFromFile(mainFile, path.dirname(mainFile.path));
      if (extracted) {
        extractedLiveVideoFile = extracted.videoFile;
        onConvertingProgress?.(20, 'Extracting Live Photo motion clip…');
        await makeWebCompatible(extractedLiveVideoFile, {
          onProgress: (pct) => onConvertingProgress?.(Math.min(75, Math.round(20 + pct * 0.55)), 'Optimizing Live Photo motion clip…'),
        });
      }
    } catch (liveErr) {
      logger.warn('Live Photo motion extraction skipped:', errMessage(liveErr));
      if (extractedLiveVideoFile?.path) {
        fs.unlink(extractedLiveVideoFile.path, () => {});
        extractedLiveVideoFile = undefined;
      }
    }
  }

  const compatInfo = isDocFile
    ? { converted: false }
    : await makeWebCompatible(mainFile, {
        onProgress: onConvertingProgress,
      });

  let activeThumbFile: UploadedFile | undefined = isDocFile ? undefined : thumbFile;
  if (isDocFile && thumbFile?.path) {
    fs.unlink(thumbFile.path, () => {});
  }
  if (activeThumbFile) {
    await makeWebCompatible(activeThumbFile);
  }

  // Generate a real JPEG thumbnail on the server whenever the browser couldn't decode the file
  if (
    !isDocFile &&
    !activeThumbFile &&
    (mainFile.mimetype.startsWith('video/') ||
      (mainFile.mimetype.startsWith('image/') && (compatInfo.converted || mainFile.size >= 250 * 1024)))
  ) {
    onConvertingProgress?.(95, 'Generating thumbnail preview…');
    const generated = await generateServerThumbnail(
      mainFile.path,
      mainFile.mimetype.startsWith('video/'),
      path.dirname(mainFile.path)
    );
    if (generated) {
      activeThumbFile = generated.file;
    }
  }

  let mainStorageKey = `posts/${userId}/${mainFile.filename}`;
  let thumbStorageKey = activeThumbFile ? `posts/${userId}/${activeThumbFile.filename}` : mainStorageKey;
  let liveVideoStorageKey: string | undefined = extractedLiveVideoFile
    ? `posts/${userId}/${extractedLiveVideoFile.filename}`
    : undefined;

  // Compute SHA-256 checksum via stream (safe for multi-GB videos)
  const checksum = await computeFileSha256(mainFile.path);

  const storage = getStorageAdapter();
  const isCloud = isCloudStorageBackend();

  if (isCloud && storage.putObject) {
    try {
      const isLargeFile = mainFile.size > 15 * MB;
      const fileBuf = isLargeFile ? Buffer.alloc(0) : fs.readFileSync(mainFile.path);

      const mainUploadPromise = storage
        .putObject(mainStorageKey, fileBuf, mainFile.mimetype, {
          filePath: mainFile.path,
          fileName: mainFile.originalname || mainFile.filename,
          fileSize: mainFile.size,
          onProgress: onCloudProgress,
        })
        .then((returnedMainKey) => {
          if (typeof returnedMainKey === 'string' && returnedMainKey.length > 0) {
            mainStorageKey = returnedMainKey;
          }
        });

      const thumbIsImage = Boolean(activeThumbFile && activeThumbFile.mimetype.startsWith('image/'));
      const shouldUploadThumb =
        thumbIsImage &&
        (caps.backend !== 'telegram' || mainFile.size >= 250 * 1024 || mainFile.mimetype.startsWith('video'));

      const thumbUploadPromise =
        activeThumbFile && shouldUploadThumb
          ? (() => {
              const thumbBuf = fs.readFileSync(activeThumbFile.path);
              return storage
                .putObject(thumbStorageKey, thumbBuf, activeThumbFile.mimetype, {
                  filePath: activeThumbFile.path,
                  fileName: activeThumbFile.originalname || activeThumbFile.filename,
                  fileSize: activeThumbFile.size,
                })
                .then((returnedThumbKey) => {
                  if (typeof returnedThumbKey === 'string' && returnedThumbKey.length > 0) {
                    thumbStorageKey = returnedThumbKey;
                  }
                });
            })()
          : Promise.resolve();

      const liveUploadPromise =
        extractedLiveVideoFile && liveVideoStorageKey
          ? (() => {
              const isLargeLive = extractedLiveVideoFile.size > 15 * MB;
              const liveBuf =
                isLargeLive && caps.backend === 'telegram' ? Buffer.alloc(0) : fs.readFileSync(extractedLiveVideoFile.path);
              return storage
                .putObject(liveVideoStorageKey, liveBuf, extractedLiveVideoFile.mimetype, {
                  filePath: extractedLiveVideoFile.path,
                  fileName: extractedLiveVideoFile.originalname || extractedLiveVideoFile.filename,
                  fileSize: extractedLiveVideoFile.size,
                })
                .then((returnedLiveKey) => {
                  if (typeof returnedLiveKey === 'string' && returnedLiveKey.length > 0) {
                    liveVideoStorageKey = returnedLiveKey;
                  }
                });
            })()
          : Promise.resolve();

      await Promise.all([mainUploadPromise, thumbUploadPromise, liveUploadPromise]);

      if (!shouldUploadThumb) {
        thumbStorageKey = mainStorageKey;
      }

      if (isTelegramKey(mainStorageKey)) {
        fs.unlink(mainFile.path, () => {});
        if (activeThumbFile) fs.unlink(activeThumbFile.path, () => {});
        if (extractedLiveVideoFile && liveVideoStorageKey && isTelegramKey(liveVideoStorageKey)) {
          fs.unlink(extractedLiveVideoFile.path, () => {});
        }
      }
    } catch (cloudErr) {
      if (caps.backend === 'telegram') {
        fs.unlink(mainFile.path, () => {});
        if (activeThumbFile) fs.unlink(activeThumbFile.path, () => {});
        if (extractedLiveVideoFile) fs.unlink(extractedLiveVideoFile.path, () => {});
        throw new Error(errMessage(cloudErr) || 'Failed to upload file to Telegram storage');
      }
      logger.error('⚠️ Cloud storage sync warning (file safely saved on disk):', errMessage(cloudErr));
    }
  }

  const fileType: UploadSessionResult['fileType'] = mainFile.mimetype.startsWith('video')
    ? 'video'
    : mainFile.mimetype.startsWith('audio')
      ? 'audio'
      : isPdfMime(mainFile.mimetype) || isPdfName(mainFile.originalname || mainFile.filename)
        ? 'pdf'
        : isHtmlMime(mainFile.mimetype) || isHtmlName(mainFile.originalname || mainFile.filename)
          ? 'html'
          : 'photo';

  const width = compatInfo.width || widthHint || (isDocFile ? 800 : 1200);
  const height = compatInfo.height || heightHint || (isDocFile ? 1000 : 800);

  return {
    success: true,
    storageKey: mainStorageKey,
    thumbKey: thumbStorageKey,
    ...(liveVideoStorageKey ? { liveVideoKey: liveVideoStorageKey } : {}),
    fileType,
    mimeType: mainFile.mimetype,
    fileSize: mainFile.size,
    width,
    height,
    checksum,
    converted: compatInfo.converted || Boolean(liveVideoStorageKey),
  };
}

/** Validates that a client-supplied optional liveVideoKey is safely owned by the uploader (or an admin). */
function sanitizeLiveVideoKey(raw: unknown, userId: string, isAdmin: boolean): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes('..') || trimmed.includes('\\')) return null;
  if (isAdmin) return trimmed;
  if (trimmed.startsWith(`posts/${userId}/`)) return trimmed;
  if (/^tgmsg:\d+\/[^/]+$/.test(trimmed)) return trimmed;
  if (/^tgparts:[A-Za-z0-9_-]{6,64}\/[^/]+$/.test(trimmed)) return trimmed;
  return null;
}

const previewUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * MB, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '');
    const extOk = !ext || isAllowedMediaName(file.originalname);
    const byExt = mimeFromName(file.originalname);
    if (byExt && (!file.mimetype || file.mimetype === 'application/octet-stream' || !isAllowedImageUploadMime(file.mimetype))) {
      file.mimetype = byExt;
    }
    cb(null, extOk && isAllowedImageUploadMime(file.mimetype));
  },
});

export const postsRouter = Router();
postsRouter.use(requireApproved);

// Expose active storage capabilities (max file size, dual-lane status) for upload validation
postsRouter.get('/storage-capabilities', (_req: AuthenticatedRequest, res) => {
  res.json(getStorageCapabilities());
});

// --- Resumable Chunked Upload Session Endpoints (mobile / screen-off / large video resilient) ---

postsRouter.post('/upload-sessions', (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;
    const { fileName, mimeType, fileSize, chunkSize, width, height } = req.body || {};

    const cleanName = path.basename(String(fileName || '').trim());
    const sizeNum = Math.floor(Number(fileSize));
    if (!cleanName || !Number.isFinite(sizeNum) || sizeNum <= 0) {
      return res.status(400).json({ error: 'Valid fileName and fileSize are required' });
    }

    let resolvedMime = normalizeMimeType(mimeType);
    if (isDangerousExtension(cleanName, resolvedMime)) {
      return res.status(415).json({ error: 'File type not allowed. Only photos, videos, audio, PDFs, and HTML files are supported.' });
    }
    const byExt = mimeFromName(cleanName);
    if (byExt && (!resolvedMime || resolvedMime === 'application/octet-stream' || !isAllowedUploadMime(resolvedMime))) {
      resolvedMime = byExt;
    }
    if (!isAllowedUploadMime(resolvedMime)) {
      return res.status(415).json({ error: 'File type not allowed. Only photos, videos, audio, PDFs, and HTML files are supported.' });
    }

    const caps = getStorageCapabilities();
    if (sizeNum > caps.maxFileSizeBytes) {
      return res.status(413).json({
        error: `File exceeds the active ${caps.maxFileSizeLabel} limit (${caps.mode}).`,
      });
    }

    if (!checkUserStorageQuota(userId, sizeNum)) {
      return res.status(413).json({ error: 'Storage quota reached for your account.' });
    }

    const session = uploadSessionManager.createSession({
      userId,
      fileName: cleanName,
      mimeType: resolvedMime,
      fileSize: sizeNum,
      chunkSize: Number(chunkSize) || undefined,
      width: Number(width) || undefined,
      height: Number(height) || undefined,
    });

    res.status(201).json({
      sessionId: session.id,
      chunkSize: session.chunkSize,
      totalChunks: session.totalChunks,
      receivedChunks: session.receivedChunks,
      receivedBytes: 0,
      status: session.status,
    });
  } catch (err) {
    logger.warn('Create upload session error:', errMessage(err) || err);
    res.status(400).json({ error: errMessage(err) || 'Could not start upload session' });
  }
});

postsRouter.get('/upload-sessions/:sessionId/status', (req: AuthenticatedRequest, res) => {
  const session = uploadSessionManager.getSession(req.params.sessionId, req.user!.id);
  if (!session) {
    return res.status(404).json({ error: 'Upload session not found' });
  }
  res.json({
    sessionId: session.id,
    status: session.status,
    stagePct: session.stagePct,
    stageLabel: session.stageLabel,
    receivedChunks: session.receivedChunks,
    receivedBytes: uploadSessionManager.getReceivedBytes(session),
    totalChunks: session.totalChunks,
    fileSize: session.fileSize,
    chunkSize: session.chunkSize,
    result: session.result,
    error: session.error,
  });
});

postsRouter.put(
  '/upload-sessions/:sessionId/chunks/:chunkIndex',
  express.raw({ type: '*/*', limit: `${Math.ceil(MAX_CHUNK_SIZE / MB)}mb` }),
  async (req: AuthenticatedRequest, res) => {
    try {
      const chunkIndex = parseInt(String(req.params.chunkIndex || ''), 10);
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
        return res.status(400).json({ error: 'Invalid chunk index' });
      }
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (buf.length === 0) {
        return res.status(400).json({ error: 'Empty chunk payload' });
      }

      const session = await uploadSessionManager.writeChunkBufferAsync(
        req.params.sessionId,
        req.user!.id,
        chunkIndex,
        buf
      );

      res.json({
        sessionId: session.id,
        chunkIndex,
        receivedChunks: session.receivedChunks,
        receivedBytes: uploadSessionManager.getReceivedBytes(session),
        totalChunks: session.totalChunks,
      });
    } catch (err) {
      const msg = errMessage(err) || 'Chunk upload failed';
      const status = msg.includes('not found') ? 404 : 400;
      res.status(status).json({ error: msg });
    }
  }
);

postsRouter.post(
  '/upload-sessions/:sessionId/thumb',
  express.raw({ type: '*/*', limit: '5mb' }),
  (req: AuthenticatedRequest, res) => {
    try {
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (buf.length === 0) {
        return res.status(400).json({ error: 'Empty thumbnail payload' });
      }
      const extHint = typeof req.query.ext === 'string' ? req.query.ext : '.jpg';
      uploadSessionManager.writeThumbBuffer(req.params.sessionId, req.user!.id, buf, `thumb${extHint}`);
      res.json({ success: true });
    } catch (err) {
      const msg = errMessage(err) || 'Thumbnail upload failed';
      const status = msg.includes('not found') ? 404 : 400;
      res.status(status).json({ error: msg });
    }
  }
);

postsRouter.post('/upload-sessions/:sessionId/complete', async (req: AuthenticatedRequest, res) => {
  const userId = req.user!.id;
  const session = uploadSessionManager.getSession(req.params.sessionId, userId);
  if (!session) {
    return res.status(404).json({ error: 'Upload session not found' });
  }

  if (session.status === 'done' && session.result) {
    return res.json({
      sessionId: session.id,
      status: 'done',
      stagePct: 100,
      result: session.result,
    });
  }

  if (session.status === 'assembling' || session.status === 'converting' || session.status === 'cloud') {
    await uploadSessionManager.waitForFinalization(session.id, 600);
    const latest = uploadSessionManager.getSession(session.id, userId) || session;
    if (latest.status === 'done' && latest.result) {
      return res.json({
        sessionId: latest.id,
        status: 'done',
        stagePct: 100,
        result: latest.result,
      });
    }
    if (latest.status === 'error') {
      return res.status(500).json({
        error: latest.error || 'File processing failed',
        sessionId: latest.id,
        status: 'error',
      });
    }
    return res.status(202).json({
      sessionId: latest.id,
      status: latest.status,
      stagePct: latest.stagePct,
      stageLabel: latest.stageLabel,
    });
  }

  const missing = uploadSessionManager.getMissingChunks(session);
  if (missing.length > 0) {
    return res.status(409).json({
      error: `Upload incomplete (${missing.length} chunk(s) missing)`,
      missingChunks: missing,
      receivedChunks: session.receivedChunks,
    });
  }

  uploadSessionManager.updateProgress(session.id, 'assembling', 5, 'Assembling file…');

  // Run assembly, media conversion, and cloud storage upload asynchronously on the server
  // so turning off the phone screen or hitting a reverse-proxy timeout can never abort completion.
  uploadSessionManager.startFinalization(session.id, async () => {
    const userDir = path.join(uploadsBaseDir, 'posts', userId);
    if (!fs.existsSync(userDir)) {
      fs.mkdirSync(userDir, { recursive: true });
    }
    const ext = safeExtensionForUpload(session.fileName, session.mimeType, '.mp4');
    const filename = `${Date.now()}_${crypto.randomUUID()}${ext}`;
    const assembledPath = path.join(userDir, filename);

    let thumbFile: UploadedFile | undefined;
    try {
      const { size } = await uploadSessionManager.assembleToFile(
        session.id,
        userId,
        assembledPath,
        (pct) => uploadSessionManager.updateProgress(session.id, 'assembling', pct, 'Assembling file…')
      );

      const caps = getStorageCapabilities();
      if (size > caps.maxFileSizeBytes) {
        fs.unlink(assembledPath, () => {});
        throw new Error(`File exceeds the active ${caps.maxFileSizeLabel} limit (${caps.mode}).`);
      }
      if (!checkUserStorageQuota(userId, size)) {
        fs.unlink(assembledPath, () => {});
        throw new Error('Storage quota reached for your account.');
      }

      if (session.hasThumb) {
        const srcThumb = uploadSessionManager.getThumbPath(session.id, session.thumbExt || '.jpg');
        if (fs.existsSync(srcThumb)) {
          const thumbExt = safeExtension(`thumb${session.thumbExt || '.jpg'}`, '.jpg');
          const thumbFilename = `${Date.now()}_${crypto.randomUUID()}_thumb${thumbExt}`;
          const destThumb = path.join(userDir, thumbFilename);
          fs.copyFileSync(srcThumb, destThumb);
          fs.rm(srcThumb, { force: true }, () => {});
          thumbFile = {
            path: destThumb,
            filename: thumbFilename,
            originalname: thumbFilename,
            mimetype: mimeFromName(thumbFilename) || 'image/jpeg',
            size: fs.statSync(destThumb).size,
          };
        }
      }

      const mainFile: UploadedFile = {
        path: assembledPath,
        filename,
        originalname: session.fileName,
        mimetype: session.mimeType,
        size,
      };

      const result = await finalizeUploadedMediaFile({
        userId,
        mainFile,
        thumbFile,
        widthHint: session.width,
        heightHint: session.height,
        onConvertingProgress: (pct, label) =>
          uploadSessionManager.updateProgress(session.id, 'converting', pct, label),
        onCloudProgress: (pct) =>
          uploadSessionManager.updateProgress(session.id, 'cloud', pct, 'Saving to storage…'),
      });

      uploadSessionManager.markDone(session.id, result);
    } catch (err) {
      logger.error('Async upload session finalization error:', err);
      fs.unlink(assembledPath, () => {});
      if (thumbFile) fs.unlink(thumbFile.path, () => {});
      uploadSessionManager.markError(session.id, errMessage(err) || 'File processing failed');
    }
  });

  await uploadSessionManager.waitForFinalization(session.id, 600);
  const latest = uploadSessionManager.getSession(session.id, userId) || session;
  if (latest.status === 'done' && latest.result) {
    return res.json({
      sessionId: latest.id,
      status: 'done',
      stagePct: 100,
      result: latest.result,
    });
  }
  if (latest.status === 'error') {
    return res.status(500).json({
      error: latest.error || 'File processing failed',
      sessionId: latest.id,
      status: 'error',
    });
  }

  return res.status(202).json({
    sessionId: latest.id,
    status: latest.status,
    stagePct: latest.stagePct,
    stageLabel: latest.stageLabel || 'Assembling file…',
  });
});

postsRouter.delete('/upload-sessions/:sessionId', (req: AuthenticatedRequest, res) => {
  const deleted = uploadSessionManager.deleteSession(req.params.sessionId, req.user!.id);
  if (!deleted) {
    return res.status(404).json({ error: 'Upload session not found' });
  }
  res.json({ success: true });
});

// Convert a non-web photo (HEIC, HEIF, TIFF, RAW, BMP, PSD…) into a small JPEG preview for the upload queue
postsRouter.post('/preview-media', previewUpload.single('file'), async (req: AuthenticatedRequest, res) => {
  const file = req.file;
  if (!file || !file.buffer?.length) {
    return res.status(400).json({ error: 'No valid image received' });
  }
  try {
    const extHint = path.extname(file.originalname || '').toLowerCase() || undefined;
    const jpeg = await convertImageToJpeg(file.buffer, { extHint, quality: 0.82, maxDim: 800 });
    if (!jpeg) {
      return res.status(422).json({ error: 'Could not generate preview for this image' });
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Length', String(jpeg.length));
    res.setHeader('Cache-Control', 'no-store');
    return res.send(jpeg);
  } catch (err) {
    logger.warn('Preview generation failed:', errMessage(err) || err);
    return res.status(500).json({ error: 'Preview generation failed' });
  }
});

// SSE endpoint streaming server -> Telegram upload progress (Phase 2: 30-100% on client)
postsRouter.get('/upload-progress/:uploadId', (req: AuthenticatedRequest, res) => {
  const uploadId = String(req.params.uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (!uploadId) {
    return res.status(400).json({ error: 'Invalid uploadId' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  uploadProgressClients.set(uploadId, res);
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      try {
        res.write(':heartbeat\n\n');
      } catch {
        // client disconnected; heartbeat is optional
      }
    }
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeat);
    uploadProgressClients.delete(uploadId);
  });
});

// Direct multipart file upload endpoint (streamed directly to disk via multer)
postsRouter.post(
  '/upload-file',
  upload.fields([
    { name: 'file', maxCount: 1 },
    { name: 'thumb', maxCount: 1 },
  ]),
  async (req: AuthenticatedRequest, res) => {
    const uploadId = typeof req.query.uploadId === 'string' ? req.query.uploadId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) : null;
    const files = req.files as { [fieldname: string]: Express.Multer.File[] };
    const mainFile = files?.file?.[0];
    const thumbFile = files?.thumb?.[0];

    try {
      if (!mainFile) {
        if (thumbFile) fs.unlink(thumbFile.path, () => {});
        return res.status(400).json({ error: 'No valid file received. Only photos, videos, audio, PDFs, and HTML files are allowed.' });
      }

      if (!checkUserStorageQuota(req.user!.id, mainFile.size)) {
        fs.unlink(mainFile.path, () => {});
        if (thumbFile) fs.unlink(thumbFile.path, () => {});
        return res.status(413).json({ error: 'Storage quota reached for your account.' });
      }

      const caps = getStorageCapabilities();
      if (mainFile.size > caps.maxFileSizeBytes) {
        fs.unlink(mainFile.path, () => {});
        if (thumbFile) fs.unlink(thumbFile.path, () => {});
        return res.status(413).json({
          error: `File exceeds the active ${caps.maxFileSizeLabel} limit (${caps.mode}).`,
        });
      }

      const result = await finalizeUploadedMediaFile({
        userId: req.user!.id,
        mainFile,
        thumbFile,
        widthHint: parseInt(req.body.width, 10) || 1200,
        heightHint: parseInt(req.body.height, 10) || 800,
        onConvertingProgress: (pct, label) => emitStageProgress(uploadId, 'converting', pct, label),
        onCloudProgress: (pct) => emitUploadProgress(uploadId, pct),
      });

      emitUploadDone(uploadId);
      res.json(result);
    } catch (err) {
      if (uploadId) uploadProgressClients.delete(uploadId);
      logger.error('File upload error:', err);
      res.status(500).json({ error: 'File upload failed' });
    }
  }
);

// Generate signed upload URLs for browser direct upload
const handleSignedUploadUrls = async (req: AuthenticatedRequest, res: Response) => {
  const { files } = req.body || {};
  if (!Array.isArray(files) || files.length === 0 || files.length > 50) {
    return res.status(400).json({ error: 'Files array required (max 50 files)' });
  }
  for (const f of files) {
    const nm = String(f?.fileName || f?.filename || '');
    if (path.extname(nm) && !isAllowedMediaName(nm)) {
      return res.status(415).json({ error: 'File type not allowed' });
    }
  }

  const storage = getStorageAdapter();
  const userId = req.user!.id;
  const results: Array<Record<string, unknown>> = [];

  for (const f of files) {
    const ext = safeExtension(f.fileName || f.filename, '.jpg').slice(1);
    const uuid = crypto.randomUUID();
    const mainStorageKey = `posts/${userId}/${Date.now()}_${uuid}.${ext}`;
    const thumbStorageKey = `posts/${userId}/${Date.now()}_${uuid}_thumb.jpg`;

    const mainUpload = await storage.getSignedUploadUrl(mainStorageKey, f.mimeType || f.contentType || 'application/octet-stream');
    const thumbUpload = await storage.getSignedUploadUrl(thumbStorageKey, f.thumbContentType || 'image/jpeg');

    results.push({
      fileName: f.fileName || f.filename,
      mainUploadUrl: mainUpload.uploadUrl,
      mainStorageKey,
      mainMethod: mainUpload.method,
      mainHeaders: mainUpload.headers,
      thumbUploadUrl: thumbUpload.uploadUrl,
      thumbStorageKey,
      thumbMethod: thumbUpload.method,
      thumbHeaders: thumbUpload.headers,
    });
  }

  res.json({ uploads: results });
};

postsRouter.post('/signed-upload-urls', handleSignedUploadUrls);
postsRouter.post('/presign-upload', handleSignedUploadUrls);

// Sync past uploads from cloud storage into feed
postsRouter.post('/sync-storage', async (_req: AuthenticatedRequest, res) => {
  try {
    const result = await syncStorageToDatabase();
    res.json({ success: true, ...result });
  } catch (err) {
    logger.error('posts.ts error:', err);
    res.status(500).json({ error: 'Failed to sync storage' });
  }
});

// Create post after files have been uploaded directly to storage
postsRouter.post('/', async (req: AuthenticatedRequest, res) => {
  const { caption, takenAt, uploadedAt, dateBasis, groupIds, files, albumId } = req.body;
  const userId = req.user!.id;

  if (!Array.isArray(files) || files.length === 0) {
    return res.status(400).json({ error: 'Post must have at least one file' });
  }

  const postId = crypto.randomUUID();
  const now = new Date().toISOString();
  const postTakenAt = takenAt || now;
  const postUploadedAt = uploadedAt || now;
  const postDateBasis = dateBasis === 'uploaded_at' ? 'uploaded_at' : 'taken_at';

  run(
    `INSERT INTO posts (id, owner_id, caption, taken_at, uploaded_at, date_basis, is_standalone, deleted_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    [
      postId,
      userId,
      caption?.trim() || null,
      postTakenAt,
      postUploadedAt,
      postDateBasis,
      albumId ? 0 : 1,
      now,
    ]
  );

  // Insert files
  const isAdmin = req.user!.role === 'admin';
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const fileId = crypto.randomUUID();
    const liveVideoKey = sanitizeLiveVideoKey(f.liveVideoKey, userId, isAdmin);
    run(
      `INSERT INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type, width, height, checksum, live_video_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        fileId,
        postId,
        f.storageKey,
        f.fileType || 'photo',
        i,
        f.thumbKey || f.storageKey,
        f.fileSize || 0,
        f.mimeType || 'image/jpeg',
        f.width || null,
        f.height || null,
        f.checksum || null,
        liveVideoKey,
      ]
    );
  }

  // If associated with an album, link it
  if (albumId) {
    const existingCount = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM album_items WHERE album_id = ?', [albumId]);
    run('INSERT INTO album_items (album_id, post_id, position, added_at) VALUES (?, ?, ?, ?)', [
      albumId,
      postId,
      existingCount?.count || 0,
      now,
    ]);
  }

  // Share into user-selected groups (placements)
  const targetGroups = Array.isArray(groupIds) ? [...groupIds] : [];

  for (const gId of targetGroups) {
    // Verify user is in group or admin
    const member = queryOne('SELECT user_id FROM group_members WHERE group_id = ? AND user_id = ?', [gId, userId]);
    const grp = queryOne<Row>('SELECT id, is_everyone FROM groups WHERE id = ?', [gId]);
    if (member || req.user!.role === 'admin' || grp?.is_everyone === 1) {
      const placementId = crypto.randomUUID();
      run(
        `INSERT OR IGNORE INTO item_groups (id, item_type, item_id, group_id, added_by, is_reference, reference_status, added_at)
         VALUES (?, 'post', ?, ?, ?, 0, 'approved', ?)`,
        [placementId, postId, gId, userId, now]
      );
    }
  }

  res.status(201).json({ success: true, postId });
});

// List posts editable by the current user as Move/Copy destinations
postsRouter.get('/transfer-targets', async (req: AuthenticatedRequest, res) => {
  try {
    const excludePostId =
      typeof req.query.excludePostId === 'string' && req.query.excludePostId.trim()
        ? req.query.excludePostId.trim()
        : undefined;
    const targets = await listTransferTargetsForUser({
      userId: req.user!.id,
      userRole: req.user!.role,
      excludePostId,
      storage: getStorageAdapter(),
    });
    res.json({ targets });
  } catch (err) {
    logger.error('Failed to list transfer target posts:', err);
    res.status(500).json({ error: 'Failed to load destination posts' });
  }
});

// Get post detail with signed view URLs
postsRouter.get('/:id', async (req: AuthenticatedRequest, res) => {
  const postId = req.params.id;
  const userId = req.user!.id;
  const userRole = req.user!.role;

  const access = canUserViewPost(userId, userRole, postId);

  if (access.isLockedReference && access.post) {
    const owner = queryOne<Row>('SELECT username, display_name FROM users WHERE id = ?', [access.post.owner_id]);
    return res.json({
      isLocked: true,
      lockedReason: access.lockedReason,
      ownerUsername: owner?.username,
      ownerDisplayName: owner?.display_name,
      postId,
    });
  }

  if (!access.canView || !access.post) {
    return res.status(404).json({ error: 'Post not found or access denied' });
  }

  const post = access.post;
  const storage = getStorageAdapter();

  const rawFiles = queryAll<Row>('SELECT * FROM post_files WHERE post_id = ? ORDER BY position ASC', [postId]);
  const filesWithUrls = await Promise.all(
    rawFiles.map(async (f) => ({
      id: f.id,
      storageKey: f.storage_key,
      fileType: f.file_type,
      position: f.position,
      fileSize: f.file_size,
      mimeType: f.mime_type,
      width: f.width,
      height: f.height,
      viewUrl: await storage.getSignedViewUrl(f.storage_key),
      thumbUrl: await storage.getSignedViewUrl(f.thumb_key),
      liveVideoKey: f.live_video_key || undefined,
      liveVideoUrl: f.live_video_key ? await storage.getSignedViewUrl(f.live_video_key) : undefined,
      tgDeleted: Boolean(f.tg_deleted_at),
      tgDeletedAt: f.tg_deleted_at || null,
    }))
  );

  const owner = queryOne<Row>('SELECT id, username, display_name, avatar_color, avatar_url FROM users WHERE id = ?', [post.owner_id]);
  if (!owner) {
    // Should not happen (owner_id is a foreign key) but never crash the whole request if the account row is gone
    return res.status(404).json({ error: 'The owner of this post no longer exists' });
  }

  // Direct placements for this post, falling back to parent album/event placements
  // when a post belongs to a collection without its own item_groups rows.
  let placements = queryAll<Row>(
    userRole === 'admin' || access.isOwner
      ? `SELECT ig.*, g.name as group_name
         FROM item_groups ig
         JOIN groups g ON ig.group_id = g.id
         WHERE ig.item_type = 'post' AND ig.item_id = ?`
      : `SELECT ig.*, g.name as group_name
         FROM item_groups ig
         JOIN groups g ON ig.group_id = g.id
         JOIN group_members gm ON ig.group_id = gm.group_id AND gm.user_id = ?
         WHERE ig.item_type = 'post' AND ig.item_id = ?`,
    userRole === 'admin' || access.isOwner ? [postId] : [userId, postId]
  );

  if (placements.length === 0) {
    placements = queryAll<Row>(
      userRole === 'admin' || access.isOwner
        ? `SELECT DISTINCT ig.id, ig.group_id, g.name as group_name, ig.is_reference, ig.reference_status
           FROM album_items ai
           JOIN albums a ON ai.album_id = a.id
           JOIN item_groups ig ON ig.item_type = 'album' AND ig.item_id = a.id
           JOIN groups g ON ig.group_id = g.id
           WHERE ai.post_id = ? AND (a.status = 'approved' OR a.creator_id = ? OR ? = 'admin')`
        : `SELECT DISTINCT ig.id, ig.group_id, g.name as group_name, ig.is_reference, ig.reference_status
           FROM album_items ai
           JOIN albums a ON ai.album_id = a.id
           JOIN item_groups ig ON ig.item_type = 'album' AND ig.item_id = a.id
           JOIN groups g ON ig.group_id = g.id
           JOIN group_members gm ON ig.group_id = gm.group_id AND gm.user_id = ?
           WHERE ai.post_id = ? AND a.status = 'approved'`,
      userRole === 'admin' || access.isOwner ? [postId, userId, userRole] : [userId, postId]
    );
  }

  const formattedPlacements = placements.map((p) => ({
    id: p.id,
    groupId: p.group_id,
    groupName: p.group_name,
    isReference: Boolean(p.is_reference),
    referenceStatus: p.reference_status,
  }));

  const requestedGroupId = typeof req.query.groupId === 'string' && req.query.groupId ? req.query.groupId : undefined;
  const activeGroupId =
    (requestedGroupId &&
      (userRole === 'admin' ||
        Boolean(queryOne('SELECT user_id FROM group_members WHERE group_id = ? AND user_id = ?', [requestedGroupId, userId])))
      ? requestedGroupId
      : undefined) ||
    formattedPlacements[0]?.groupId;

  const commentCounts = getPostCommentCountsForGroup(
    postId,
    rawFiles.map((f) => String(f.id)),
    activeGroupId ? String(activeGroupId) : undefined
  );
  const filesWithCommentCounts = filesWithUrls.map((f) => ({
    ...f,
    commentsCount: commentCounts.fileCounts[String(f.id)] || 0,
  }));

  res.json({
    post: {
      id: post.id,
      caption: post.caption,
      takenAt: post.taken_at,
      uploadedAt: post.uploaded_at,
      dateBasis: post.date_basis,
      isStandalone: Boolean(post.is_standalone),
      deletedAt: post.deleted_at,
      visibilityOverride: post.visibility_override,
      createdAt: post.created_at,
      isOwner: access.isOwner,
      canEdit: access.isOwner || userRole === 'admin',
      owner: {
        id: owner.id,
        username: owner.username,
        displayName: owner.display_name,
        avatarColor: owner.avatar_color,
        avatarUrl: avatarUrlFor(owner.avatar_url),
      },
      files: filesWithCommentCounts,
      placements: formattedPlacements,
      activeGroupId,
      commentsCount: commentCounts.totalCommentsCount,
      memoryCommentsCount: commentCounts.memoryCommentsCount,
    },
  });
});

// Update post caption / date basis
postsRouter.patch('/:id', (req: AuthenticatedRequest, res) => {
  const postId = req.params.id;
  const userId = req.user!.id;
  const isAdmin = req.user!.role === 'admin';
  const { caption, takenAt, dateBasis } = req.body;

  const post = queryOne<Row>('SELECT * FROM posts WHERE id = ?', [postId]);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  if (!isAdmin && post.owner_id !== userId) {
    return res.status(403).json({ error: 'Only the author or an admin can edit this post' });
  }

  run(
    'UPDATE posts SET caption = ?, taken_at = COALESCE(?, taken_at), date_basis = COALESCE(?, date_basis) WHERE id = ?',
    [caption !== undefined ? caption : post.caption, takenAt || null, dateBasis || null, postId]
  );

  res.json({ success: true });
});

// Delete post: Protected in preview to preserve live memories; active on Render
postsRouter.delete('/:id', async (req: AuthenticatedRequest, res) => {
  if (isDeleteProtected()) {
    return res.status(403).json({
      error: 'Deletion is protected in this AI Studio preview to safeguard live memories. Delete is fully available on your Render deployment.',
    });
  }

  const postId = req.params.id;
  const userId = req.user!.id;
  const isAdmin = req.user!.role === 'admin';

  const post = queryOne<Row>('SELECT * FROM posts WHERE id = ?', [postId]);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  if (!isAdmin && post.owner_id !== userId) {
    return res.status(403).json({ error: 'Only the author or an admin can delete this post' });
  }

  const permanent = req.query.permanent === 'true' || req.body?.permanent === true;
  if (permanent) {
    const files = queryAll<Row>('SELECT * FROM post_files WHERE post_id = ?', [postId]);
    const storage = getStorageAdapter();
    try {
      await deleteUnreferencedStorageObjects(
        storage,
        files,
        files.map((f) => String(f.id))
      );
    } catch (err) {
      logger.warn('Could not delete a storage object (it may remain as an orphan):', err);
    }
    run("DELETE FROM item_groups WHERE item_type = 'post' AND item_id = ?", [postId]);
    run('DELETE FROM album_items WHERE post_id = ?', [postId]);
    run("DELETE FROM comments WHERE target_type = 'file' AND target_id IN (SELECT id FROM post_files WHERE post_id = ?)", [postId]);
    run("DELETE FROM reactions WHERE target_type = 'file' AND target_id IN (SELECT id FROM post_files WHERE post_id = ?)", [postId]);
    run('DELETE FROM post_files WHERE post_id = ?', [postId]);
    run("DELETE FROM comments WHERE target_type = 'post' AND target_id = ?", [postId]);
    run("DELETE FROM reactions WHERE target_type = 'post' AND target_id = ?", [postId]);
    run('DELETE FROM posts WHERE id = ?', [postId]);
  } else {
    run('UPDATE posts SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), postId]);
  }

  res.json({ success: true, message: permanent ? 'Post permanently deleted' : 'Moved to trash' });
});

// Update edited photo/file (crop/rotate)
postsRouter.put(
  '/:id/files/:fileId',
  upload.fields([
    { name: 'file', maxCount: 1 },
    { name: 'thumb', maxCount: 1 },
  ]),
  async (req: AuthenticatedRequest, res) => {
    try {
      const postId = req.params.id;
      const fileId = req.params.fileId;
      const userId = req.user!.id;
      const isAdmin = req.user!.role === 'admin';

      const post = queryOne<Row>('SELECT * FROM posts WHERE id = ?', [postId]);
      if (!post) return res.status(404).json({ error: 'Post not found' });
      if (!isAdmin && post.owner_id !== userId) {
        return res.status(403).json({ error: 'Only the author or an admin can edit photos in this post' });
      }

      const fileRecord = queryOne<Row>('SELECT * FROM post_files WHERE id = ? AND post_id = ?', [fileId, postId]);
      if (!fileRecord) return res.status(404).json({ error: 'Photo not found in this post' });

      const files = req.files as { [fieldname: string]: Express.Multer.File[] };
      const mainFile = files?.file?.[0];
      const thumbFile = files?.thumb?.[0];

      if (!mainFile) {
        return res.status(400).json({ error: 'No edited photo received' });
      }

      let mainStorageKey = `posts/${userId}/${mainFile.filename}`;
      let thumbStorageKey = thumbFile ? `posts/${userId}/${thumbFile.filename}` : mainStorageKey;

      const storage = getStorageAdapter();
      const caps = getStorageCapabilities();
      if (isCloudStorageBackend() && storage.putObject) {
        try {
          const fileBuf = fs.readFileSync(mainFile.path);
          const returnedMainKey = await storage.putObject(mainStorageKey, fileBuf, mainFile.mimetype, {
            filePath: mainFile.path,
            fileName: mainFile.originalname || mainFile.filename,
            fileSize: mainFile.size,
          });
          if (typeof returnedMainKey === 'string' && returnedMainKey.length > 0) {
            mainStorageKey = returnedMainKey;
          }

          if (thumbFile && (caps.backend !== 'telegram' || mainFile.size >= 250 * 1024)) {
            const thumbBuf = fs.readFileSync(thumbFile.path);
            const returnedThumbKey = await storage.putObject(thumbStorageKey, thumbBuf, thumbFile.mimetype, {
              filePath: thumbFile.path,
              fileName: thumbFile.originalname || thumbFile.filename,
              fileSize: thumbFile.size,
            });
            if (typeof returnedThumbKey === 'string' && returnedThumbKey.length > 0) {
              thumbStorageKey = returnedThumbKey;
            }
          } else {
            thumbStorageKey = mainStorageKey;
          }

          if (isTelegramKey(mainStorageKey)) {
            fs.unlink(mainFile.path, () => {});
            if (thumbFile) fs.unlink(thumbFile.path, () => {});
          }
        } catch (cloudErr) {
          if (caps.backend === 'telegram') {
            fs.unlink(mainFile.path, () => {});
            if (thumbFile) fs.unlink(thumbFile.path, () => {});
            throw new Error(errMessage(cloudErr) || 'Failed to upload edited photo to Telegram');
          }
          logger.error('Cloud storage sync warning:', errMessage(cloudErr));
        }
      }

      // Delete old file from storage adapter only if no copied item still references it
      await deleteUnreferencedStorageObjects(storage, [fileRecord], [fileId]).catch(() => {});

      const width = parseInt(req.body.width, 10) || 1200;
      const height = parseInt(req.body.height, 10) || 800;

      run(
        `UPDATE post_files
         SET storage_key = ?, thumb_key = ?, mime_type = ?, file_size = ?, width = ?, height = ?
         WHERE id = ? AND post_id = ?`,
        [mainStorageKey, thumbStorageKey, mainFile.mimetype, mainFile.size, width, height, fileId, postId]
      );

      const viewUrl = await storage.getSignedViewUrl(mainStorageKey, 86400);
      const thumbUrl = await storage.getSignedViewUrl(thumbStorageKey, 86400);

      res.json({
        success: true,
        updatedFile: {
          id: fileId,
          storageKey: mainStorageKey,
          thumbKey: thumbStorageKey,
          fileType: 'photo',
          mimeType: mainFile.mimetype,
          fileSize: mainFile.size,
          width,
          height,
          viewUrl,
          thumbUrl,
        },
      });
    } catch (err) {
      logger.error('Photo update error:', err);
      res.status(500).json({ error: 'Failed to update photo' });
    }
  }
);

// Add more photos to an existing post / album
postsRouter.post('/:id/files', async (req: AuthenticatedRequest, res) => {
  try {
    const postId = req.params.id;
    const userId = req.user!.id;
    const isAdmin = req.user!.role === 'admin';

    const post = queryOne<Row>('SELECT * FROM posts WHERE id = ?', [postId]);
    if (!post) return res.status(404).json({ error: 'Post/Album not found' });
    if (!isAdmin && post.owner_id !== userId) {
      return res.status(403).json({ error: 'Only the author or an admin can add photos to this album' });
    }

    const { files } = req.body;
    if (!Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'At least one file is required' });
    }

    const maxPosRow = queryOne<{ maxPos: number }>(
      'SELECT COALESCE(MAX(position), -1) as maxPos FROM post_files WHERE post_id = ?',
      [postId]
    );
    let startPos = (maxPosRow?.maxPos ?? -1) + 1;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const fileId = crypto.randomUUID();
      const liveVideoKey = sanitizeLiveVideoKey(f.liveVideoKey, userId, isAdmin);
      run(
        `INSERT INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type, width, height, live_video_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          fileId,
          postId,
          f.storageKey,
          f.fileType || 'photo',
          startPos + i,
          f.thumbKey || f.storageKey,
          f.fileSize || 0,
          f.mimeType || 'image/jpeg',
          f.width || null,
          f.height || null,
          liveVideoKey,
        ]
      );
    }

    // Fetch all current files with fresh signed URLs
    const allFiles = queryAll<Row>('SELECT * FROM post_files WHERE post_id = ? ORDER BY position ASC', [postId]);
    const storage = getStorageAdapter();
    const filesWithUrls = await Promise.all(
      allFiles.map(async (f) => ({
        id: f.id,
        storageKey: f.storage_key,
        thumbKey: f.thumb_key,
        fileType: f.file_type,
        fileSize: f.file_size,
        mimeType: f.mime_type,
        width: f.width,
        height: f.height,
        viewUrl: await storage.getSignedViewUrl(f.storage_key, 86400),
        thumbUrl: await storage.getSignedViewUrl(f.thumb_key || f.storage_key, 86400),
        liveVideoKey: f.live_video_key || undefined,
        liveVideoUrl: f.live_video_key ? await storage.getSignedViewUrl(f.live_video_key, 86400) : undefined,
        tgDeleted: Boolean(f.tg_deleted_at),
        tgDeletedAt: f.tg_deleted_at || null,
      }))
    );

    res.json({
      success: true,
      files: filesWithUrls,
      message: `${files.length} photo(s) added to album`,
    });
  } catch (err) {
    logger.error('Failed to add photos to post:', err);
    res.status(500).json({ error: 'Failed to add photos' });
  }
});

// Move or copy one or more items from this post to another existing post or a newly created post
postsRouter.post('/:id/transfer-items', async (req: AuthenticatedRequest, res) => {
  try {
    const { action, fileIds, targetPostId, createNewPost } = req.body || {};
    const result = await transferPostItems({
      sourcePostId: req.params.id,
      userId: req.user!.id,
      userRole: req.user!.role,
      action,
      fileIds,
      targetPostId,
      createNewPost,
      storage: getStorageAdapter(),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof TransferError) {
      return res.status(err.status).json({ error: err.message });
    }
    logger.error('Transfer items error:', err);
    res.status(500).json({ error: 'Failed to move or copy items' });
  }
});

// Delete single photo/file from a multi-photo post: Protected in preview; active on Render
postsRouter.delete('/:id/files/:fileId', async (req: AuthenticatedRequest, res) => {
  if (isDeleteProtected()) {
    return res.status(403).json({
      error: 'Deletion is protected in this AI Studio preview to safeguard live memories. Delete is fully available on your Render deployment.',
    });
  }

  const postId = req.params.id;
  const fileId = req.params.fileId;
  const userId = req.user!.id;
  const isAdmin = req.user!.role === 'admin';

  const post = queryOne<Row>('SELECT * FROM posts WHERE id = ?', [postId]);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  if (!isAdmin && post.owner_id !== userId) {
    return res.status(403).json({ error: 'Permission denied' });
  }

  const fileRecord = queryOne<Row>('SELECT * FROM post_files WHERE id = ? AND post_id = ?', [fileId, postId]);
  if (!fileRecord) return res.status(404).json({ error: 'Photo not found in this post' });

  const totalFiles = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM post_files WHERE post_id = ?', [postId]);
  if ((totalFiles?.count || 0) <= 1) {
    return res.status(400).json({ error: 'Cannot delete the only photo from a post; delete the whole post instead' });
  }

  const storage = getStorageAdapter();
  try {
    await deleteUnreferencedStorageObjects(storage, [fileRecord], [fileId]);
  } catch (err) {
    logger.warn('Could not delete a storage object (it may remain as an orphan):', err);
  }

  run("DELETE FROM comments WHERE target_type = 'file' AND target_id = ?", [fileId]);
  run("DELETE FROM reactions WHERE target_type = 'file' AND target_id = ?", [fileId]);
  run('DELETE FROM post_files WHERE id = ?', [fileId]);
  res.json({ success: true, message: 'Photo deleted' });
});

// Restore post from trash
postsRouter.post('/:id/restore', (req: AuthenticatedRequest, res) => {
  const postId = req.params.id;
  const userId = req.user!.id;
  const isAdmin = req.user!.role === 'admin';

  const post = queryOne<Row>('SELECT * FROM posts WHERE id = ?', [postId]);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  if (!isAdmin && post.owner_id !== userId) {
    return res.status(403).json({ error: 'Permission denied' });
  }

  // If this post is the backing post of an active converted event, keep is_standalone = 0
  // so restoring it never creates a duplicate memory card on the timeline.
  const activeConvertedEvent = queryOne<Row>(
    `SELECT a.id
     FROM album_items ai
     JOIN albums a ON a.id = ai.album_id
     WHERE ai.post_id = ? AND a.is_event = 1 AND a.deleted_at IS NULL AND a.created_at = ai.added_at
     LIMIT 1`,
    [postId]
  );

  if (activeConvertedEvent) {
    run('UPDATE posts SET deleted_at = NULL, is_standalone = 0 WHERE id = ?', [postId]);
  } else {
    run('UPDATE posts SET deleted_at = NULL WHERE id = ?', [postId]);
  }
  res.json({ success: true, message: 'Post restored' });
});

// List items in trash for current user (posts + albums/events)
postsRouter.get('/trash/list', async (req: AuthenticatedRequest, res) => {
  const userId = req.user!.id;
  const isAdmin = req.user!.role === 'admin';
  const storage = getStorageAdapter();

  const postSql = isAdmin
    ? 'SELECT * FROM posts WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC'
    : 'SELECT * FROM posts WHERE deleted_at IS NOT NULL AND owner_id = ? ORDER BY deleted_at DESC';

  const trashedPosts = queryAll<Row>(postSql, isAdmin ? [] : [userId]);

  const albumSql = isAdmin
    ? 'SELECT * FROM albums WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC'
    : 'SELECT * FROM albums WHERE deleted_at IS NOT NULL AND creator_id = ? ORDER BY deleted_at DESC';

  const trashedAlbums = queryAll<Row>(albumSql, isAdmin ? [] : [userId]);

  const formattedPosts = await Promise.all(
    trashedPosts.map(async (p) => {
      const firstFile = queryOne<Row>(
        'SELECT thumb_key, storage_key FROM post_files WHERE post_id = ? ORDER BY position ASC LIMIT 1',
        [p.id]
      );
      const thumbUrl = firstFile
        ? await storage.getSignedViewUrl(firstFile.thumb_key || firstFile.storage_key)
        : undefined;
      return {
        ...p,
        itemType: 'post' as const,
        files: thumbUrl ? [{ thumbUrl }] : [],
      };
    })
  );

  const formattedAlbums = await Promise.all(
    trashedAlbums.map(async (alb) => {
      const firstFile = queryOne<Row>(
        `SELECT pf.thumb_key, pf.storage_key
         FROM album_items ai
         JOIN posts p ON ai.post_id = p.id
         JOIN post_files pf ON pf.post_id = p.id
         WHERE ai.album_id = ?
         ORDER BY ai.position ASC, pf.position ASC LIMIT 1`,
        [alb.id]
      );
      const thumbUrl = firstFile
        ? await storage.getSignedViewUrl(firstFile.thumb_key || firstFile.storage_key)
        : undefined;
      return {
        id: alb.id,
        itemType: 'album' as const,
        isEvent: Boolean(alb.is_event),
        caption: alb.title,
        deleted_at: String(alb.deleted_at || ''),
        files: thumbUrl ? [{ thumbUrl }] : [],
      };
    })
  );

  const trash = [...formattedPosts, ...formattedAlbums].sort(
    (a, b) => new Date(String(b.deleted_at || '')).getTime() - new Date(String(a.deleted_at || '')).getTime()
  );

  res.json({ trash });
});

// Admin visibility override
// "Admins can override the visibility of any item; every override is written to an audit log and the owner is notified."
postsRouter.post('/:id/override-visibility', requireAdmin, (req: AuthenticatedRequest, res) => {
  const postId = req.params.id;
  const adminId = req.user!.id;
  const { override } = req.body; // 'public_all', 'hidden', or null

  const post = queryOne<Row>('SELECT * FROM posts WHERE id = ?', [postId]);
  if (!post) return res.status(404).json({ error: 'Post not found' });

  const validOverrides = ['public_all', 'hidden', null];
  if (!validOverrides.includes(override)) {
    return res.status(400).json({ error: 'Invalid override state' });
  }

  const now = new Date().toISOString();
  run('UPDATE posts SET visibility_override = ? WHERE id = ?', [override, postId]);

  // Log in audit log
  run(
    'INSERT INTO audit_log (id, actor_id, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [
      crypto.randomUUID(),
      adminId,
      'admin_visibility_override',
      'post',
      postId,
      `Admin set visibility override to "${override}"`,
      now,
    ]
  );

  // Notify owner
  if (post.owner_id !== adminId) {
    run(
      'INSERT INTO notifications (id, user_id, type, title, body, link, read, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
      [
        crypto.randomUUID(),
        post.owner_id,
        'admin_override',
        'Post visibility updated by Admin',
        `An administrator updated the visibility of your post to: ${override || 'standard group permissions'}.`,
        `/post/${postId}`,
        now,
      ]
    );
  }

  res.json({ success: true, visibilityOverride: override });
});

// Update post caption explicitly (when user chooses to apply a caption or suggestion)
postsRouter.post('/:id/caption', async (req: AuthenticatedRequest, res) => {
  const postId = req.params.id;
  const { caption } = req.body;
  const userId = req.user!.id;
  const isAdmin = req.user!.role === 'admin';

  const post = queryOne<Row>('SELECT * FROM posts WHERE id = ?', [postId]);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  if (!isAdmin && post.owner_id !== userId) {
    return res.status(403).json({ error: 'Permission denied to edit caption' });
  }

  run('UPDATE posts SET caption = ? WHERE id = ?', [caption || null, postId]);
  res.json({ success: true, caption });
});

// Convert a post (or multi-photo album post) into an Event collection
postsRouter.post('/:id/convert-to-event', async (req: AuthenticatedRequest, res) => {
  const postId = req.params.id;
  const userId = req.user!.id;
  const isAdmin = req.user!.role === 'admin';
  const { title, eventDate, eventPlace, description } = req.body;

  const post = queryOne<Row>('SELECT * FROM posts WHERE id = ?', [postId]);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  if (!isAdmin && post.owner_id !== userId) {
    return res.status(403).json({ error: 'Only the author or an admin can convert this memory' });
  }
  if (post.deleted_at) {
    return res.status(400).json({ error: 'Cannot convert a trashed memory. Restore it first.' });
  }

  // Idempotency: if this post was already promoted into an active Event, ensure is_standalone = 0
  // and return the existing Event rather than creating a second duplicate Event.
  const existingConverted = queryOne<Row>(
    `SELECT a.*
     FROM album_items ai
     JOIN albums a ON a.id = ai.album_id
     WHERE ai.post_id = ? AND a.is_event = 1 AND a.deleted_at IS NULL AND a.created_at = ai.added_at
     LIMIT 1`,
    [postId]
  );
  if (existingConverted) {
    if (post.is_standalone) {
      run('UPDATE posts SET is_standalone = 0 WHERE id = ?', [postId]);
    }
    return res.json({
      success: true,
      alreadyConverted: true,
      message: 'Memory is already an Event',
      albumId: existingConverted.id,
      title: existingConverted.title,
      eventDate: existingConverted.event_date,
      eventPlace: existingConverted.event_place,
    });
  }

  const now = new Date().toISOString();
  const albumId = crypto.randomUUID();
  const albumTitle = title?.trim() || post.caption?.trim() || 'Event Memory';
  const dateToUse = eventDate || (post.taken_at ? post.taken_at.slice(0, 10) : now.slice(0, 10));
  const placeToUse = eventPlace ? eventPlace.trim() : null;

  // Create album as an event
  run(
    `INSERT INTO albums (id, title, description, creator_id, is_event, event_date, event_place, status, created_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, 'approved', ?)`,
    [albumId, albumTitle, description?.trim() || post.caption || null, userId, dateToUse, placeToUse, now]
  );

  // Link post into album_items and mark the post non-standalone so it does not duplicate on the timeline
  run(
    `INSERT INTO album_items (album_id, post_id, position, added_at)
     VALUES (?, ?, 0, ?)`,
    [albumId, postId, now]
  );
  run('UPDATE posts SET is_standalone = 0 WHERE id = ?', [postId]);

  // Migrate post-level comments and reactions onto the new event album so discussion carries over
  run("UPDATE comments SET target_type = 'album', target_id = ? WHERE target_type = 'post' AND target_id = ?", [
    albumId,
    postId,
  ]);
  run("UPDATE reactions SET target_type = 'album', target_id = ? WHERE target_type = 'post' AND target_id = ?", [
    albumId,
    postId,
  ]);

  // Copy placements from item_groups
  const postPlacements = queryAll<Row>("SELECT group_id FROM item_groups WHERE item_type = 'post' AND item_id = ?", [postId]);
  for (const pl of postPlacements) {
    const plId = crypto.randomUUID();
    run(
      `INSERT INTO item_groups (id, item_type, item_id, group_id, added_by, is_reference, reference_status, added_at)
       VALUES (?, 'album', ?, ?, ?, 0, 'approved', ?)`,
      [plId, albumId, pl.group_id, userId, now]
    );
  }

  // Also auto-attend creator (event_attendance schema: event_id, user_id, tagged_by, created_at)
  run(
    `INSERT OR IGNORE INTO event_attendance (event_id, user_id, tagged_by, created_at)
     VALUES (?, ?, NULL, ?)`,
    [albumId, userId, now]
  );

  res.status(201).json({
    success: true,
    message: 'Memory converted to Event successfully',
    albumId,
    title: albumTitle,
    eventDate: dateToUse,
    eventPlace: placeToUse,
  });
});

// Check if files to be uploaded are duplicates of existing photos
postsRouter.post('/check-duplicates', async (req: AuthenticatedRequest, res) => {
  const { files } = req.body;
  const userId = req.user!.id;

  if (!Array.isArray(files) || files.length === 0) {
    return res.json({ duplicates: [] });
  }

  const duplicates: any[] = [];
  const storage = getStorageAdapter();

  for (const f of files) {
    let match: any = null;

    if (f.checksum) {
      match = queryOne<Row>(
        `SELECT pf.*, p.caption, p.taken_at, p.id as post_id, p.owner_id
         FROM post_files pf
         JOIN posts p ON pf.post_id = p.id
         WHERE pf.checksum = ? AND p.deleted_at IS NULL
         LIMIT 1`,
        [f.checksum]
      );
    }

    if (!match && f.size && f.size > 0) {
      match = queryOne<Row>(
        `SELECT pf.*, p.caption, p.taken_at, p.id as post_id, p.owner_id
         FROM post_files pf
         JOIN posts p ON pf.post_id = p.id
         WHERE pf.file_size = ? AND p.deleted_at IS NULL
         LIMIT 1`,
        [f.size]
      );
    }

    if (match) {
      duplicates.push({
        fileName: f.name || f.fileName,
        fileSize: f.size,
        checksum: f.checksum,
        existingPostId: match.post_id,
        existingCaption: match.caption,
        existingTakenAt: match.taken_at,
        existingThumbUrl: await storage.getSignedViewUrl(match.thumb_key || match.storage_key),
        isOwnMemory: match.owner_id === userId,
      });
    }
  }

  res.json({ duplicates });
});

// List duplicate photos across library
postsRouter.get('/duplicates/list', async (req: AuthenticatedRequest, res) => {
  const userId = req.user!.id;
  const isAdmin = req.user!.role === 'admin';
  const storage = getStorageAdapter();

  // Retrieve match_keys user explicitly chose to keep both
  const ignoredRows = queryAll<{ match_key: string }>(
    'SELECT match_key FROM ignored_duplicates WHERE user_id = ?',
    [userId]
  );
  const ignoredSet = new Set(ignoredRows.map((r) => r.match_key));

  // Find all file_sizes or checksums that have 2+ photos in active posts
  const duplicateSets = queryAll<Row>(
    `SELECT file_size, width, height, COUNT(*) as count
     FROM post_files pf
     JOIN posts p ON pf.post_id = p.id
     WHERE p.deleted_at IS NULL AND pf.file_size > 0
     ${isAdmin ? '' : 'AND p.owner_id = ?'}
     GROUP BY file_size, width, height
     HAVING COUNT(*) > 1
     ORDER BY count DESC, file_size DESC`,
    isAdmin ? [] : [userId]
  );

  const duplicateGroups: any[] = [];

  for (const set of duplicateSets) {
    const matchKey = `${set.file_size}_${set.width}_${set.height}`;
    if (ignoredSet.has(matchKey)) {
      continue;
    }

    const rawFiles = queryAll<Row>(
      `SELECT pf.id as file_id, pf.post_id, pf.storage_key, pf.thumb_key, pf.file_size,
              pf.width, pf.height, pf.checksum, pf.position, pf.tg_deleted_at,
              p.caption, p.taken_at, p.uploaded_at, p.owner_id,
              u.username as owner_username, u.display_name as owner_display_name
       FROM post_files pf
       JOIN posts p ON pf.post_id = p.id
       JOIN users u ON p.owner_id = u.id
       WHERE pf.file_size = ? AND (pf.width = ? OR (pf.width IS NULL AND ? IS NULL)) AND (pf.height = ? OR (pf.height IS NULL AND ? IS NULL)) AND p.deleted_at IS NULL
       ${isAdmin ? '' : 'AND p.owner_id = ?'}
       ORDER BY p.taken_at ASC`,
      isAdmin ? [set.file_size, set.width, set.width, set.height, set.height] : [set.file_size, set.width, set.width, set.height, set.height, userId]
    );

    if (rawFiles.length > 1) {
      const filesWithUrls = await Promise.all(
        rawFiles.map(async (rf) => {
          const placements = queryAll<Row>(
            `SELECT g.id, g.name FROM item_groups ig JOIN groups g ON ig.group_id = g.id WHERE ig.item_type = 'post' AND ig.item_id = ?`,
            [rf.post_id]
          );

          return {
            fileId: rf.file_id,
            postId: rf.post_id,
            caption: rf.caption,
            takenAt: rf.taken_at,
            uploadedAt: rf.uploaded_at,
            fileSize: rf.file_size,
            width: rf.width,
            height: rf.height,
            isOwner: rf.owner_id === userId,
            ownerName: rf.owner_display_name,
            viewUrl: await storage.getSignedViewUrl(rf.storage_key),
            thumbUrl: await storage.getSignedViewUrl(rf.thumb_key || rf.storage_key),
            tgDeleted: Boolean(rf.tg_deleted_at),
            placements: placements.map((p) => ({ id: p.id, name: p.name })),
          };
        })
      );

      duplicateGroups.push({
        matchKey,
        fileSize: set.file_size,
        fileCount: rawFiles.length,
        wastedBytes: (rawFiles.length - 1) * set.file_size,
        files: filesWithUrls,
      });
    }
  }

  res.json({ duplicateGroups });
});

// Option to keep both/all images in duplicate finder (dismisses the duplicate alert)
postsRouter.post('/duplicates/keep-both', async (req: AuthenticatedRequest, res) => {
  const { matchKey } = req.body;
  const userId = req.user!.id;

  if (!matchKey) {
    return res.status(400).json({ error: 'matchKey is required' });
  }

  const now = new Date().toISOString();
  try {
    run(
      `INSERT OR IGNORE INTO ignored_duplicates (id, user_id, match_key, created_at)
       VALUES (?, ?, ?, ?)`,
      [crypto.randomUUID(), userId, matchKey, now]
    );
  } catch (err) {
    logger.warn("Could not store the 'keep both' choice:", err);
  }

  res.json({
    success: true,
    message: 'Both images kept in your memory vault',
    matchKey,
  });
});

// Resolve duplicate photos: Protected in preview; active on Render
postsRouter.post('/duplicates/resolve', async (req: AuthenticatedRequest, res) => {
  if (isDeleteProtected()) {
    return res.status(403).json({
      error: 'Deletion is protected in this AI Studio preview to safeguard live memories. Delete is fully available on your Render deployment.',
    });
  }

  const { fileId, postId } = req.body;
  const userId = req.user!.id;
  const isAdmin = req.user!.role === 'admin';

  const post = queryOne<Row>('SELECT * FROM posts WHERE id = ?', [postId]);
  if (!post) return res.status(404).json({ error: 'Post not found' });
  if (!isAdmin && post.owner_id !== userId) {
    return res.status(403).json({ error: 'Permission denied' });
  }

  const fileRecord = queryOne<Row>('SELECT * FROM post_files WHERE id = ? AND post_id = ?', [fileId, postId]);
  if (!fileRecord) return res.status(404).json({ error: 'Photo not found' });

  const totalFiles = queryOne<{ count: number }>('SELECT COUNT(*) as count FROM post_files WHERE post_id = ?', [postId]);
  const storage = getStorageAdapter();

  try {
    await deleteUnreferencedStorageObjects(storage, [fileRecord], [fileId]);
  } catch (err) {
    logger.warn('Could not delete a storage object (it may remain as an orphan):', err);
  }

  if ((totalFiles?.count || 0) <= 1) {
    run("DELETE FROM item_groups WHERE item_type = 'post' AND item_id = ?", [postId]);
    run('DELETE FROM album_items WHERE post_id = ?', [postId]);
    run("DELETE FROM comments WHERE target_type = 'file' AND target_id IN (SELECT id FROM post_files WHERE post_id = ?)", [postId]);
    run("DELETE FROM reactions WHERE target_type = 'file' AND target_id IN (SELECT id FROM post_files WHERE post_id = ?)", [postId]);
    run('DELETE FROM post_files WHERE post_id = ?', [postId]);
    run("DELETE FROM comments WHERE target_type = 'post' AND target_id = ?", [postId]);
    run("DELETE FROM reactions WHERE target_type = 'post' AND target_id = ?", [postId]);
    run('DELETE FROM posts WHERE id = ?', [postId]);
  } else {
    run("DELETE FROM comments WHERE target_type = 'file' AND target_id = ?", [fileId]);
    run("DELETE FROM reactions WHERE target_type = 'file' AND target_id = ?", [fileId]);
    run('DELETE FROM post_files WHERE id = ?', [fileId]);
  }

  res.json({ success: true, message: 'Duplicate photo resolved' });
});
