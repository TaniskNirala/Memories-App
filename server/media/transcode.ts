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
  isVideoName,
  needsImageConversion,
  readFileHeader,
} from './heic.ts';
import { isDocumentMime, isDocumentName } from '../security/media.ts';

const MP4_WEB_VIDEO_CODECS = new Set(['h264']);
const MP4_WEB_AUDIO_CODECS = new Set(['aac', 'mp3']);
const WEBM_WEB_VIDEO_CODECS = new Set(['vp8', 'vp9', 'av1']);
const WEBM_WEB_AUDIO_CODECS = new Set(['opus', 'vorbis']);

export interface MediaProbeInfo {
  video?: string;
  audio?: string;
  pixFmt?: string;
  width?: number;
  height?: number;
  durationSec?: number;
  rotation?: number;
}

function parseTimestampSec(ts: string): number {
  const parts = ts.split(':').map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return 0;
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

/** Splits a comma-separated ffmpeg stream description without splitting inside parentheses. */
function splitTopLevelCommas(line: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(line.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(line.slice(start).trim());
  return parts;
}

/**
 * Pure parser for `ffmpeg -hide_banner -i <file>` stderr output.
 * - Ignores embedded cover-art streams (`attached pic`, `timed_thumbnails`)
 * - Handles commas inside parenthesized codec profiles / HDR color metadata
 * - Extracts rotation metadata (`rotate : 90` or `displaymatrix: rotation of -90.00 degrees`)
 *   and returns display-oriented `width` and `height`.
 */
export function parseFfmpegProbeOutput(stderr: string): MediaProbeInfo {
  if (!stderr) return {};

  const durMatch = /Duration:\s*(\d{2}:\d{2}:\d{2}(?:\.\d+)?)/i.exec(stderr);
  const durationSec = durMatch ? parseTimestampSec(durMatch[1]) : undefined;

  // Find the first real video stream (skip attached cover-art pictures)
  const videoStreamRegex = /Stream #[^\n]*Video:\s*([^\n]+)/gi;
  let vLine: string | undefined;
  let m: RegExpExecArray | null;
  while ((m = videoStreamRegex.exec(stderr)) !== null) {
    const candidate = m[1];
    if (/\(attached pic\)|\(timed_thumbnails\)/i.test(candidate)) continue;
    vLine = candidate;
    break;
  }

  const aLine = /Stream #[^\n]*Audio:\s*([^\n]+)/i.exec(stderr)?.[1];
  const video = vLine ? /^([a-z0-9_]+)/i.exec(vLine)?.[1]?.toLowerCase() : undefined;
  const audio = aLine ? /^([a-z0-9_]+)/i.exec(aLine)?.[1]?.toLowerCase() : undefined;

  let pixFmt: string | undefined;
  let width: number | undefined;
  let height: number | undefined;

  if (vLine) {
    const parts = splitTopLevelCommas(vLine);
    if (parts[1]) {
      const candidatePix = parts[1].split(/[\s(]/)[0]?.toLowerCase();
      if (candidatePix && candidatePix !== 'none') {
        pixFmt = candidatePix;
      }
    }
    for (const part of parts.slice(1)) {
      const dimMatch = /^(\d{2,5})x(\d{2,5})(?:\b|\s|\[)/i.exec(part);
      if (dimMatch) {
        width = parseInt(dimMatch[1], 10);
        height = parseInt(dimMatch[2], 10);
        break;
      }
    }
    if (!width || !height) {
      const fallbackDim = /\b(\d{2,5})x(\d{2,5})\b/.exec(vLine);
      if (fallbackDim) {
        width = parseInt(fallbackDim[1], 10);
        height = parseInt(fallbackDim[2], 10);
      }
    }
  }

  let rotation: number | undefined;
  const dmMatch = /displaymatrix:\s*rotation of\s*(-?\d+(?:\.\d+)?)\s*degrees/i.exec(stderr);
  if (dmMatch) {
    rotation = Math.round(parseFloat(dmMatch[1]));
  } else {
    const rotMatch = /\brotate\s*:\s*(-?\d+)/i.exec(stderr);
    if (rotMatch) {
      rotation = parseInt(rotMatch[1], 10);
    }
  }

  if (width && height && rotation !== undefined && Math.abs(rotation) % 180 === 90) {
    const tmp = width;
    width = height;
    height = tmp;
  }

  return { video, audio, pixFmt, width, height, durationSec, rotation };
}

/** Reads codec names, pixel format, duration, and display resolution from `ffmpeg -i` output (no ffprobe needed). */
export function probeMedia(ffmpeg: string, file: string): Promise<MediaProbeInfo> {
  return new Promise((resolve) => {
    try {
      const p = spawn(ffmpeg, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => (err += d.toString()));
      p.on('error', () => resolve({}));
      p.on('close', () => resolve(parseFfmpegProbeOutput(err)));
    } catch {
      resolve({});
    }
  });
}

export interface VideoTranscodePlanOptions {
  inputPath: string;
  outputPath: string;
  info: MediaProbeInfo;
  mode: 'remux' | 'reencode' | 'reencode-no-audio';
  threads?: number;
  maxDimension?: number;
}

/**
 * Pure builder for safe, browser-universal FFmpeg MP4 arguments.
 * - `remux`: stream-copies 8-bit yuv420p H.264 video (and AAC audio if present) into faststart MP4
 * - `reencode`: re-encodes video to 8-bit H.264 (`yuv420p`) with even-dimension + <=1920px cap
 *   and stereo 48 kHz AAC audio (safe for odd-dimension screen recordings, 10-bit HDR HEVC, 4K,
 *   multi-channel audio, and 512 MB cloud containers)
 * - `reencode-no-audio`: fallback when the source audio track is corrupted or unsupported
 */
export function buildVideoTranscodeArgs(opts: VideoTranscodePlanOptions): string[] {
  const { inputPath, outputPath, info, mode, maxDimension = 1920 } = opts;
  const threads = String(Math.max(1, Math.min(4, opts.threads ?? (Number(process.env.FFMPEG_THREADS) || 2))));
  const args = ['-y', '-hide_banner', '-loglevel', 'info', '-i', inputPath, '-map', '0:v:0?'];

  if (mode !== 'reencode-no-audio' && info.audio) {
    args.push('-map', '0:a:0?');
  }

  if (mode === 'remux') {
    args.push('-c:v', 'copy');
  } else {
    // Cap huge >1080p re-encodes cleanly and ALWAYS round to even width/height (libx264 + yuv420p requires even dims)
    const scaleFilter = `scale='min(${maxDimension},iw)':'min(${maxDimension},ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`;
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '23',
      '-threads',
      threads,
      '-vf',
      scaleFilter,
      '-pix_fmt',
      'yuv420p'
    );
  }

  if (mode === 'reencode-no-audio' || !info.audio) {
    args.push('-an');
  } else if (mode === 'remux' && info.audio === 'aac') {
    args.push('-c:a', 'copy');
  } else {
    args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-ar', '48000');
  }

  args.push('-max_muxing_queue_size', '1024', '-movflags', '+faststart', outputPath);
  return args;
}

/** Returns true if a video file is already universally playable in browsers without conversion. */
export function isAlreadyWebPlayableVideo(ext: string, info: MediaProbeInfo): boolean {
  const lowerExt = ext.toLowerCase();
  const isTenBitOrOddPixFmt = Boolean(info.pixFmt && !/^yuvj?420p$/i.test(info.pixFmt));
  if (isTenBitOrOddPixFmt) return false;

  if (lowerExt === '.mp4') {
    const videoOk = !info.video || MP4_WEB_VIDEO_CODECS.has(info.video);
    const audioOk = !info.audio || MP4_WEB_AUDIO_CODECS.has(info.audio);
    return videoOk && audioOk;
  }

  if (lowerExt === '.webm') {
    const videoOk = !info.video || WEBM_WEB_VIDEO_CODECS.has(info.video);
    const audioOk = !info.audio || WEBM_WEB_AUDIO_CODECS.has(info.audio);
    return videoOk && audioOk;
  }

  return false;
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
  const baseOriginal = (file.originalname || 'file').replace(/\.[^.]+$/, '') || 'file';
  file.originalname = baseOriginal + newExt;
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
  if (isDocumentMime(file.mimetype) || isDocumentName(file.originalname || file.filename)) {
    return { converted: false };
  }
  const ext = path.extname(file.filename || file.originalname || '').toLowerCase();
  const header = readFileHeader(file.path, 64);
  const detected = header ? detectBufferFormat(header) : 'unknown';

  const looksLikeVideo =
    file.mimetype.startsWith('video/') ||
    detected === 'video' ||
    isVideoName(file.originalname || file.filename);
  const looksLikeAudio =
    file.mimetype.startsWith('audio/') ||
    detected === 'audio' ||
    isNonWebAudioName(file.originalname || file.filename);

  // 1. Check magic bytes FIRST for images that need conversion (even if saved as `.jpg`!)
  //    Never route a video/audio file into the still-image converter!
  const imageNeedsConvert =
    !looksLikeVideo &&
    !looksLikeAudio &&
    ((header && needsImageConversion(header, file.originalname || file.filename, false)) ||
      (file.mimetype.startsWith('image/') && isNonWebImageName(file.originalname || file.filename)));

  if (imageNeedsConvert) {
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
  if (detected === 'jpeg' && !looksLikeVideo) {
    try {
      const headChunk = readFileHeader(file.path, 65536);
      const dims = headChunk ? extractJpegDimensions(headChunk) : null;
      return { converted: false, width: dims?.width, height: dims?.height };
    } catch {
      return { converted: false };
    }
  }

  // 2. Non-web audio → MP3
  if (looksLikeAudio && isNonWebAudioName(file.originalname || file.filename)) {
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
  if (!looksLikeVideo) return { converted: false };

  const ffmpeg = await getFfmpegBin();
  if (!ffmpeg) return { converted: false };

  const info = await probeMedia(ffmpeg, file.path);
  if (isAlreadyWebPlayableVideo(ext, info)) {
    return { converted: false, width: info.width, height: info.height };
  }

  const label = `Converting ${(info.video || ext.replace(/^\./, '') || 'video').toUpperCase()} video to MP4…`;
  opts.onProgress?.(5, label);

  const base = file.path.replace(/\.[^.]+$/, '');
  const out = `${base}_web.mp4`;
  const isTenBitOrOddPixFmt = Boolean(info.pixFmt && !/^yuvj?420p$/i.test(info.pixFmt));
  const hasOddDims = Boolean((info.width && info.width % 2 !== 0) || (info.height && info.height % 2 !== 0));
  const canTryFastRemux = info.video === 'h264' && !isTenBitOrOddPixFmt && !hasOddDims;

  const modes: Array<'remux' | 'reencode' | 'reencode-no-audio'> = [];
  if (canTryFastRemux) modes.push('remux');
  modes.push('reencode');
  if (info.audio) modes.push('reencode-no-audio');

  const started = Date.now();
  for (const mode of modes) {
    fs.rmSync(out, { force: true });
    const args = buildVideoTranscodeArgs({
      inputPath: file.path,
      outputPath: out,
      info,
      mode,
    });
    const ok = await runFfmpeg(ffmpeg, args, {
      timeoutMs: mode === 'remux' ? 90000 : 360000,
      durationSec: info.durationSec,
      onProgress: (pct) => opts.onProgress?.(pct, label),
    });

    if (ok && fs.existsSync(out) && fs.statSync(out).size > 256) {
      const outInfo = await probeMedia(ffmpeg, out);
      swapInto(file, out, '.mp4', 'video/mp4');
      opts.onProgress?.(100, 'Converted video to MP4');
      logger.info(
        `🎞️ Converted ${ext || detected} (${info.video || 'none'}/${info.pixFmt || '?'}/${info.audio || 'none'}) via ${mode} → mp4 in ${Math.round((Date.now() - started) / 1000)}s`
      );
      return {
        converted: true,
        width: outInfo.width || info.width,
        height: outInfo.height || info.height,
      };
    }

    logger.warn(`Video transcode pass "${mode}" failed for ${file.originalname}; trying fallback if available.`);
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
      const threads = String(Math.max(1, Math.min(4, Number(process.env.FFMPEG_THREADS) || 2)));
      // Convert to yuvj420p so 10-bit HDR / YUV422 / YUV444 sources encode cleanly to JPEG
      const vf = `scale='min(960,iw)':'min(960,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuvj420p`;
      // Try 1 second in first (avoids black title frame), fall back to frame 0 for very short clips
      let ok = await runFfmpeg(
        ffmpeg,
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          '00:00:01',
          '-i',
          sourcePath,
          '-map',
          '0:v:0',
          '-threads',
          threads,
          '-frames:v',
          '1',
          '-vf',
          vf,
          '-q:v',
          '3',
          thumbPath,
        ],
        { timeoutMs: 30000 }
      );
      if (!ok || !fs.existsSync(thumbPath) || fs.statSync(thumbPath).size < 100) {
        fs.rmSync(thumbPath, { force: true });
        ok = await runFfmpeg(
          ffmpeg,
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            sourcePath,
            '-map',
            '0:v:0',
            '-threads',
            threads,
            '-frames:v',
            '1',
            '-vf',
            vf,
            '-q:v',
            '3',
            thumbPath,
          ],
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
