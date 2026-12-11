/**
 * Server-side conversion of media that browsers cannot play or show.
 *
 *  - Photos in HEIC / HEIF / HIF / TIFF / BMP / RAW (DNG, CR2, CR3, NEF, ARW, ORF, RW2, RAF) /
 *    PSD / JP2 / JXL — INCLUDING files whose raw bytes were mistakenly given a `.jpg` filename —
 *    are detected via magic bytes and converted to baseline sRGB JPEG.
 *  - Videos in MKV / AVI / WMV / FLV / 3GP / MPEG-TS / MOV containers, or encoded with HEVC/H.265,
 *    10-bit pixel formats, or non-web audio/video codecs, are remuxed or converted to MP4 (H.264 8-bit + AAC + faststart).
 *  - Audio in non-web formats (AMR, WMA, AIFF, CAF, MKA) is converted to MP3.
 *  - Generates server-side JPEG thumbnails for photos and videos whenever the browser could not decode them.
 */
import crypto from 'crypto';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { logger, errMessage } from '../logger.ts';
import {
  convertImageToJpeg,
  detectBufferFormat,
  extractJpegDimensions,
  getFfmpegBin,
  isNonWebAudioName,
  isNonWebImageName,
  isNonWebVideoName,
  needsImageConversion,
  readFileHeader,
} from './heic.ts';

const WEB_VIDEO_CODECS = new Set(['h264', 'vp8', 'vp9', 'av1']);
const WEB_AUDIO_CODECS = new Set(['aac', 'mp3', 'opus', 'vorbis']);
const WEB_VIDEO_CONTAINERS = new Set(['.mp4', '.m4v', '.webm']);

export interface MediaProbeInfo {
  video?: string;
  audio?: string;
  pixFmt?: string;
  width?: number;
  height?: number;
  durationSec?: number;
}

function parseTimestampSec(ts: string): number {
  const parts = ts.split(':').map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return 0;
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

/** Reads codec names, pixel format, duration, and resolution from `ffmpeg -i` output (no ffprobe needed). */
export function probeMedia(ffmpeg: string, file: string): Promise<MediaProbeInfo> {
  return new Promise((resolve) => {
    try {
      const p = spawn(ffmpeg, ['-hide_banner', '-i', file]);
      let err = '';
      p.stderr.on('data', (d) => (err += d.toString()));
      p.on('error', () => resolve({}));
      p.on('close', () => {
        const vLine = /Stream #[^\n]*Video:\s*([^\n]+)/i.exec(err)?.[1];
        const aLine = /Stream #[^\n]*Audio:\s*([^\n]+)/i.exec(err)?.[1];
        const durMatch = /Duration:\s*(\d{2}:\d{2}:\d{2}(?:\.\d+)?)/i.exec(err);
        const durationSec = durMatch ? parseTimestampSec(durMatch[1]) : undefined;
        const video = vLine ? /^([a-z0-9_]+)/i.exec(vLine)?.[1]?.toLowerCase() : undefined;
        const audio = aLine ? /^([a-z0-9_]+)/i.exec(aLine)?.[1]?.toLowerCase() : undefined;
        let pixFmt: string | undefined;
        let width: number | undefined;
        let height: number | undefined;
        if (vLine) {
          const parts = vLine.split(',').map((s) => s.trim());
          if (parts[1]) {
            pixFmt = parts[1].split(/[\s(]/)[0]?.toLowerCase();
          }
          const dimMatch = /\b(\d{2,5})x(\d{2,5})\b/.exec(vLine);
          if (dimMatch) {
            width = parseInt(dimMatch[1], 10);
            height = parseInt(dimMatch[2], 10);
          }
        }
        resolve({ video, audio, pixFmt, width, height, durationSec });
      });
    } catch {
      resolve({});
    }
  });
}

function runFfmpeg(
  ffmpeg: string,
  args: string[],
  opts: { timeoutMs?: number; durationSec?: number; onProgress?: (pct: number) => void } = {}
): Promise<boolean> {
  const { timeoutMs = 180000, durationSec, onProgress } = opts;
  return new Promise((resolve) => {
    try {
      const p = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let tail = '';
      let lastPct = -1;
      const timer = setTimeout(() => {
        try {
          p.kill('SIGKILL');
        } catch {}
        logger.warn('ffmpeg conversion timed out');
        resolve(false);
      }, timeoutMs);
      p.stderr.on('data', (d) => {
        const chunk = d.toString();
        tail = (tail + chunk).slice(-2000);
        if (onProgress && durationSec && durationSec > 0) {
          const timeMatch = /time=(\d{2}:\d{2}:\d{2}(?:\.\d+)?)/.exec(chunk);
          if (timeMatch) {
            const cur = parseTimestampSec(timeMatch[1]);
            const pct = Math.min(99, Math.max(1, Math.round((cur / durationSec) * 100)));
            if (pct !== lastPct) {
              lastPct = pct;
              onProgress(pct);
            }
          }
        }
      });
      p.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      p.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) logger.warn('ffmpeg conversion failed:', tail);
        resolve(code === 0);
      });
    } catch {
      resolve(false);
    }
  });
}

export type UploadedFile = {
  path: string;
  filename: string;
  originalname: string;
  mimetype: string;
  size: number;
};

export interface CompatResult {
  converted: boolean;
  width?: number;
  height?: number;
}

export interface MakeWebCompatibleOptions {
  onProgress?: (pct: number, label: string) => void;
}

function swapInto(file: UploadedFile, outPath: string, newExt: string, mime: string) {
  try {
    fs.unlinkSync(file.path);
  } catch {
    // original already gone
  }
  file.path = outPath;
  file.filename = path.basename(outPath);
  file.originalname = (file.originalname || 'file').replace(/\.[^.]+$/, '') + newExt;
  file.mimetype = mime;
  file.size = fs.statSync(outPath).size;
}

/**
 * Converts the uploaded file in place (updating path/name/mimetype/size) when needed so every
 * uploaded photo, video, or audio file is universally viewable/playable across all browsers.
 */
export async function makeWebCompatible(
  file: UploadedFile,
  opts: MakeWebCompatibleOptions = {}
): Promise<CompatResult> {
  if (process.env.DISABLE_MEDIA_CONVERSION === '1') return { converted: false };
  const ext = path.extname(file.filename || file.originalname || '').toLowerCase();
  const header = readFileHeader(file.path, 64);
  const detected = header ? detectBufferFormat(header) : 'unknown';

  // 1. Check magic bytes FIRST for images that need conversion (even if saved as `.jpg`!)
  const imageNeedsConvert =
    (header && needsImageConversion(header, file.originalname || file.filename, false)) ||
    (file.mimetype.startsWith('image/') && isNonWebImageName(file.originalname || file.filename));

  if (imageNeedsConvert && detected !== 'video' && detected !== 'audio') {
    const formatLabel = (detected !== 'unknown' ? detected : ext.replace(/^\./, '') || 'image').toUpperCase();
    const label = `Converting ${formatLabel} image for web…`;
    opts.onProgress?.(15, label);
    let tickPct = 20;
    const ticker = opts.onProgress
      ? setInterval(() => {
          tickPct = Math.min(88, tickPct + 12);
          opts.onProgress?.(tickPct, label);
        }, 350)
      : null;
    try {
      const original = fs.readFileSync(file.path);
      const jpeg = await convertImageToJpeg(original, { extHint: ext || undefined, quality: 0.9 });
      if (jpeg) {
        const base = file.path.replace(/\.[^.]+$/, '');
        const out = `${base}_web.jpg`;
        fs.writeFileSync(out, jpeg);
        const dims = extractJpegDimensions(jpeg);
        swapInto(file, out, '.jpg', 'image/jpeg');
        opts.onProgress?.(100, `Converted ${formatLabel} to JPEG`);
        logger.info(`🖼️ Converted ${ext || detected} image → JPEG (${file.size} bytes)`);
        return { converted: true, width: dims?.width, height: dims?.height };
      }
    } catch (err) {
      logger.warn('Image upload conversion failed, storing original:', errMessage(err) || err);
    } finally {
      if (ticker) clearInterval(ticker);
    }
    return { converted: false };
  }

  // Extract dimensions if it's already a JPEG
  if (detected === 'jpeg') {
    try {
      const headChunk = readFileHeader(file.path, 65536);
      const dims = headChunk ? extractJpegDimensions(headChunk) : null;
      return { converted: false, width: dims?.width, height: dims?.height };
    } catch {
      return { converted: false };
    }
  }

  // 2. Non-web audio → MP3
  const isAudio =
    file.mimetype.startsWith('audio/') || detected === 'audio' || isNonWebAudioName(file.originalname || file.filename);
  if (isAudio && isNonWebAudioName(file.originalname || file.filename)) {
    const ffmpeg = await getFfmpegBin();
    if (!ffmpeg) return { converted: false };
    const info = await probeMedia(ffmpeg, file.path);
    const label = `Converting ${ext.replace(/^\./, '').toUpperCase() || 'audio'} to MP3…`;
    opts.onProgress?.(10, label);
    const base = file.path.replace(/\.[^.]+$/, '');
    const out = `${base}_web.mp3`;
    if (
      await runFfmpeg(
        ffmpeg,
        ['-y', '-hide_banner', '-loglevel', 'info', '-i', file.path, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', out],
        {
          durationSec: info.durationSec,
          onProgress: (pct) => opts.onProgress?.(pct, label),
        }
      )
    ) {
      swapInto(file, out, '.mp3', 'audio/mpeg');
      opts.onProgress?.(100, 'Converted audio to MP3');
      logger.info(`🎵 Converted ${ext} audio → mp3`);
      return { converted: true };
    }
    fs.rm(out, { force: true }, () => {});
    return { converted: false };
  }

  // 3. Videos → universally playable 8-bit H.264 + AAC MP4 with +faststart
  const isVideo =
    file.mimetype.startsWith('video/') || detected === 'video' || isNonWebVideoName(file.originalname || file.filename);
  if (!isVideo) return { converted: false };

  const ffmpeg = await getFfmpegBin();
  if (!ffmpeg) return { converted: false };

  const info = await probeMedia(ffmpeg, file.path);
  const isTenBitOrOddPixFmt = Boolean(info.pixFmt && !/^yuvj?420p$/i.test(info.pixFmt));
  const videoOk = !info.video || (WEB_VIDEO_CODECS.has(info.video) && !isTenBitOrOddPixFmt);
  const audioOk = !info.audio || WEB_AUDIO_CODECS.has(info.audio);
  const containerOk = WEB_VIDEO_CONTAINERS.has(ext);

  if (videoOk && audioOk && containerOk) {
    return { converted: false, width: info.width, height: info.height };
  }

  const label = `Converting ${(info.video || ext.replace(/^\./, '') || 'video').toUpperCase()} video to MP4…`;
  opts.onProgress?.(5, label);

  const base = file.path.replace(/\.[^.]+$/, '');
  const out = `${base}_web.mp4`;
  const args = ['-y', '-hide_banner', '-loglevel', 'info', '-i', file.path, '-map', '0:v:0?', '-map', '0:a:0?'];

  // Fast copy only when already 8-bit yuv420p H.264
  if (info.video === 'h264' && !isTenBitOrOddPixFmt) {
    args.push('-c:v', 'copy');
  } else {
    // ultrafast is 3-5x faster than veryfast on low-vCPU cloud instances while keeping crisp visual quality
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '23',
      '-threads',
      '0',
      '-profile:v',
      'high',
      '-level:v',
      '4.1',
      '-pix_fmt',
      'yuv420p'
    );
  }

  if (info.audio === 'aac' || !info.audio) {
    if (info.audio === 'aac') args.push('-c:a', 'copy');
  } else {
    args.push('-c:a', 'aac', '-b:a', '160k');
  }

  args.push('-movflags', '+faststart', out);

  const started = Date.now();
  if (
    await runFfmpeg(ffmpeg, args, {
      timeoutMs: 300000,
      durationSec: info.durationSec,
      onProgress: (pct) => opts.onProgress?.(pct, label),
    })
  ) {
    swapInto(file, out, '.mp4', 'video/mp4');
    opts.onProgress?.(100, 'Converted video to MP4');
    logger.info(
      `🎞️ Converted ${ext || detected} (${info.video || 'none'}/${info.pixFmt || '?'}/${info.audio || 'none'}) → mp4 in ${Math.round((Date.now() - started) / 1000)}s`
    );
    return { converted: true, width: info.width, height: info.height };
  }

  fs.rm(out, { force: true }, () => {});
  return { converted: false, width: info.width, height: info.height };
}

/**
 * Generates a crisp <=960px sRGB JPEG thumbnail on the server (used when the browser could not
 * decode an uploaded photo like HEIC/TIFF/RAW or an uploaded video like HEVC/MKV/AVI).
 */
export async function generateServerThumbnail(
  sourcePath: string,
  isVideo: boolean,
  outputDir: string
): Promise<{ file: UploadedFile; width?: number; height?: number } | null> {
  try {
    if (!fs.existsSync(sourcePath)) return null;
    fs.mkdirSync(outputDir, { recursive: true });
    const thumbFilename = `${Date.now()}_${crypto.randomUUID()}_thumb.jpg`;
    const thumbPath = path.join(outputDir, thumbFilename);

    if (isVideo) {
      const ffmpeg = await getFfmpegBin();
      if (!ffmpeg) return null;
      const vf = `scale='min(960,iw)':'min(960,ih)':force_original_aspect_ratio=decrease`;
      // Try 1 second in first (avoids black title frame), fall back to frame 0 for very short clips
      let ok = await runFfmpeg(
        ffmpeg,
        ['-y', '-hide_banner', '-loglevel', 'error', '-ss', '00:00:01', '-i', sourcePath, '-frames:v', '1', '-vf', vf, '-q:v', '3', thumbPath],
        { timeoutMs: 30000 }
      );
      if (!ok || !fs.existsSync(thumbPath) || fs.statSync(thumbPath).size < 100) {
        fs.rmSync(thumbPath, { force: true });
        ok = await runFfmpeg(
          ffmpeg,
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', sourcePath, '-frames:v', '1', '-vf', vf, '-q:v', '3', thumbPath],
          { timeoutMs: 30000 }
        );
      }
      if (!ok || !fs.existsSync(thumbPath) || fs.statSync(thumbPath).size < 100) {
        fs.rmSync(thumbPath, { force: true });
        return null;
      }
      const stat = fs.statSync(thumbPath);
      const dims = extractJpegDimensions(fs.readFileSync(thumbPath));
      return {
        file: {
          path: thumbPath,
          filename: thumbFilename,
          originalname: thumbFilename,
          mimetype: 'image/jpeg',
          size: stat.size,
        },
        width: dims?.width,
        height: dims?.height,
      };
    }

    // Photo thumbnail
    const buf = fs.readFileSync(sourcePath);
    const jpeg = await convertImageToJpeg(buf, {
      extHint: path.extname(sourcePath).toLowerCase() || undefined,
      quality: 0.84,
      maxDim: 960,
    });
    if (!jpeg) return null;
    fs.writeFileSync(thumbPath, jpeg);
    const dims = extractJpegDimensions(jpeg);
    return {
      file: {
        path: thumbPath,
        filename: thumbFilename,
        originalname: thumbFilename,
        mimetype: 'image/jpeg',
        size: jpeg.length,
      },
      width: dims?.width,
      height: dims?.height,
    };
  } catch (err) {
    logger.warn('Server thumbnail generation failed:', errMessage(err) || err);
    return null;
  }
}
