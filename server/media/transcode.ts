/**
 * Server-side conversion of media that browsers cannot play or show.
 *
 *  - Videos in MKV / AVI / WMV / FLV / 3GP / MPEG-TS containers, or encoded with HEVC/H.265
 *    (iPhone .mov) or other non-web codecs, are converted to MP4 (H.264 + AAC).
 *    When the video is already H.264 it is only re-packaged (seconds, no quality loss).
 *  - Any HEIC/HEIF/TIFF photo that slipped past the browser converter becomes JPEG.
 *
 * Uses `ffmpeg-static` if installed, else an `ffmpeg` on PATH (or FFMPEG_PATH).
 * If neither exists, files are stored unchanged — uploads never fail because of this.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { logger } from '../logger.ts';
import { heicToJpeg, isHeicBuffer } from './heic.ts';

const WEB_VIDEO_CODECS = new Set(['h264', 'vp8', 'vp9', 'av1']);
const WEB_AUDIO_CODECS = new Set(['aac', 'mp3', 'opus', 'vorbis']);
const WEB_VIDEO_CONTAINERS = new Set(['.mp4', '.m4v', '.webm', '.mov']);
const NON_WEB_IMAGES = new Set(['.heic', '.heif', '.tif', '.tiff']);

let ffmpegPathPromise: Promise<string | null> | null = null;

function runOk(bin: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const p = spawn(bin, args, { stdio: 'ignore' });
      p.on('error', () => resolve(false));
      p.on('close', (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

function getFfmpeg(): Promise<string | null> {
  ffmpegPathPromise ??= (async () => {
    const candidates: string[] = [];
    if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
    try {
      // Optional dependency: `npm i ffmpeg-static`
      const mod: any = await import('ffmpeg-static' as string);
      const p = mod?.default ?? mod;
      if (typeof p === 'string') candidates.push(p);
    } catch {
      // not installed
    }
    candidates.push('ffmpeg');
    for (const c of candidates) {
      if (await runOk(c, ['-version'])) return c;
    }
    logger.warn('⚠️ ffmpeg not found: MKV/AVI/HEVC videos will be stored as-is and may not play in every browser.');
    return null;
  })();
  return ffmpegPathPromise;
}

/** Reads codec names from `ffmpeg -i` output (no ffprobe needed). */
function probe(ffmpeg: string, file: string): Promise<{ video?: string; audio?: string }> {
  return new Promise((resolve) => {
    const p = spawn(ffmpeg, ['-hide_banner', '-i', file]);
    let err = '';
    p.stderr.on('data', (d) => (err += d.toString()));
    p.on('error', () => resolve({}));
    p.on('close', () => {
      const v = /Stream #[^\n]*Video:\s*([a-z0-9_]+)/i.exec(err);
      const a = /Stream #[^\n]*Audio:\s*([a-z0-9_]+)/i.exec(err);
      resolve({ video: v?.[1]?.toLowerCase(), audio: a?.[1]?.toLowerCase() });
    });
  });
}

function run(ffmpeg: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const p = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let tail = '';
    p.stderr.on('data', (d) => (tail = (tail + d.toString()).slice(-2000)));
    p.on('error', () => resolve(false));
    p.on('close', (code) => {
      if (code !== 0) logger.warn('ffmpeg conversion failed:', tail);
      resolve(code === 0);
    });
  });
}

type UploadedFile = {
  path: string;
  filename: string;
  originalname: string;
  mimetype: string;
  size: number;
};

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

/** Converts the uploaded file in place (updating path/name/mimetype/size) when needed. */
export async function makeWebCompatible(file: UploadedFile): Promise<void> {
  if (process.env.DISABLE_MEDIA_CONVERSION === '1') return;
  const ext = path.extname(file.filename || file.originalname || '').toLowerCase();
  const isVideo = file.mimetype.startsWith('video/');
  const isOddImage = file.mimetype.startsWith('image/') && NON_WEB_IMAGES.has(ext);
  if (!isVideo && !isOddImage) return;

  // HEIC/HEIF photos → JPEG (pure JavaScript, works without ffmpeg)
  if (isOddImage && (ext === '.heic' || ext === '.heif')) {
    try {
      const original = fs.readFileSync(file.path);
      if (isHeicBuffer(original)) {
        const jpeg = await heicToJpeg(original);
        if (jpeg) {
          const out = `${file.path.replace(/\.[^.]+$/, '')}_web.jpg`;
          fs.writeFileSync(out, jpeg);
          swapInto(file, out, '.jpg', 'image/jpeg');
          return;
        }
      }
    } catch (err) {
      logger.warn('HEIC upload conversion failed, storing original:', err);
    }
  }

  const ffmpeg = await getFfmpeg();
  if (!ffmpeg) return;

  const base = file.path.replace(/\.[^.]+$/, '');

  if (isOddImage) {
    const out = `${base}_web.jpg`;
    if (await run(ffmpeg, ['-y', '-hide_banner', '-i', file.path, '-frames:v', '1', '-q:v', '2', out])) {
      swapInto(file, out, '.jpg', 'image/jpeg');
    } else {
      fs.rm(out, { force: true }, () => {});
    }
    return;
  }

  const { video, audio } = await probe(ffmpeg, file.path);
  const videoOk = !video || WEB_VIDEO_CODECS.has(video);
  const audioOk = !audio || WEB_AUDIO_CODECS.has(audio);
  const containerOk = WEB_VIDEO_CONTAINERS.has(ext);
  // .mov is only fine in Chrome/Firefox when it holds H.264 (not HEVC) — handled by videoOk.
  if (videoOk && audioOk && containerOk) return;

  const out = `${base}_web.mp4`;
  const args = ['-y', '-hide_banner', '-i', file.path, '-map', '0:v:0?', '-map', '0:a:0?'];
  if (video === 'h264') args.push('-c:v', 'copy');
  else args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p');
  if (audio === 'aac') args.push('-c:a', 'copy');
  else args.push('-c:a', 'aac', '-b:a', '160k');
  args.push('-movflags', '+faststart', out);

  const started = Date.now();
  if (await run(ffmpeg, args)) {
    swapInto(file, out, '.mp4', 'video/mp4');
    logger.info(`🎞️ Converted ${ext} (${video}/${audio}) → mp4 in ${Math.round((Date.now() - started) / 1000)}s`);
  } else {
    fs.rm(out, { force: true }, () => {});
  }
}
