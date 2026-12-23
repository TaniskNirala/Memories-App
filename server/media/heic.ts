/**
 * Universal server-side media format detection, image conversion, and disk-cached serving.
 *
 * Handles:
 *  - HEIC / HEIF / HIF / HEVC still photos (8-bit and 10-bit HDR, Apple & Samsung)
 *  - Camera RAW (DNG, CR2, CR3, NEF, ARW, ORF, RW2, RAF), TIFF, BMP, PSD, JP2, JXL
 *  - Already-uploaded files whose raw HEIC/TIFF bytes were mistakenly saved under a `.jpg` name
 *  - Multi-engine pipeline: ImageMagick (`convert`/`magick`) -> FFmpeg (`ffmpeg-static`/system) -> `heic-convert` (JS fallback)
 *  - Disk-cached on-the-fly conversion for images, videos (H.264/AAC MP4 with HTTP 206 Range), and audio (MP3/M4A)
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import type { Request, Response } from 'express';
import { logger, errMessage } from '../logger.ts';
import { resolveDownloadDisposition } from '../security/http.ts';

const HEIC_EXT_RE = /\.(heic|heif|hif|heics|heifs)$/i;
const NON_WEB_IMAGE_EXT_RE = /\.(heic|heif|hif|heics|heifs|tif|tiff|bmp|dng|cr2|cr3|nef|arw|orf|rw2|raf|srw|pef|psd|jp2|j2k|jxl|tga|ppm|pgm|pbm)$/i;
const IMAGE_EXT_RE = /\.(jpe?g|jfif|jpe|png|webp|gif|avif|ico|heic|heif|hif|heics|heifs|tif|tiff|bmp|dng|cr2|cr3|nef|arw|orf|rw2|raf|srw|pef|psd|jp2|j2k|jxl|tga|ppm|pgm|pbm)$/i;
const NON_WEB_VIDEO_EXT_RE = /\.(mkv|avi|wmv|flv|f4v|3gp|3gpp|3g2|mpg|mpeg|mpe|m2v|ts|mts|m2ts|ogv|ogm|vob|asf|divx|rmvb|hevc|h265|qt|mod|tod|mp4v)$/i;
const VIDEO_EXT_RE = /\.(mp4|m4v|mov|qt|webm|mkv|avi|wmv|flv|f4v|3gp|3gpp|3g2|mpg|mpeg|mpe|m2v|ts|mts|m2ts|ogv|ogm|vob|asf|divx|rmvb|hevc|h265|mod|tod|mp4v)$/i;
const NON_WEB_AUDIO_EXT_RE = /\.(amr|wma|aiff|aif|caf|mka)$/i;
const AUDIO_EXT_RE = /\.(mp3|m4a|m4b|aac|wav|ogg|oga|opus|flac|amr|wma|aiff|aif|caf|alac|mka)$/i;

const CACHE_DIR = path.resolve(process.cwd(), 'uploads', 'media-cache');
const LEGACY_HEIC_CACHE_DIR = path.resolve(process.cwd(), 'uploads', 'heic-cache');

const HEIF_IMAGE_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs']);
const HEIF_STRICT_STILL_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevm', 'hevs']);
const HEIF_CONTAINER_BRANDS = new Set(['mif1', 'msf1', 'miaf']);
const VIDEO_MAJOR_BRANDS = new Set([
  'mp41', 'mp42', 'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6',
  'qt  ', 'm4v ', 'm4vh', 'm4vp', 'avc1', 'hvc1', 'hev1',
  '3gp4', '3gp5', '3gp6', '3gp7', '3g2a', '3g2b', '3g2c',
  'mp71', 'msnv', 'nvr1', 'f4v ', 'dash', 'cmfc', 'dbvy', 'dby1',
]);
const AVIF_BRANDS = new Set(['avif', 'avis']);
const AUDIO_FTYP_BRANDS = new Set(['m4a ', 'm4b ', 'mp4a']);

export type DetectedMediaFormat =
  | 'jpeg'
  | 'png'
  | 'gif'
  | 'webp'
  | 'avif'
  | 'heic'
  | 'tiff'
  | 'bmp'
  | 'psd'
  | 'jp2'
  | 'jxl'
  | 'ico'
  | 'video'
  | 'audio'
  | 'unknown';

export function isHeicName(name: string | undefined): boolean {
  return HEIC_EXT_RE.test(String(name || ''));
}

export function isNonWebImageName(name: string | undefined): boolean {
  return NON_WEB_IMAGE_EXT_RE.test(String(name || ''));
}

export function isImageName(name: string | undefined): boolean {
  return IMAGE_EXT_RE.test(String(name || ''));
}

export function isNonWebVideoName(name: string | undefined): boolean {
  return NON_WEB_VIDEO_EXT_RE.test(String(name || ''));
}

export function isVideoName(name: string | undefined): boolean {
  return VIDEO_EXT_RE.test(String(name || ''));
}

export function isNonWebAudioName(name: string | undefined): boolean {
  return NON_WEB_AUDIO_EXT_RE.test(String(name || ''));
}

export function isAudioName(name: string | undefined): boolean {
  return AUDIO_EXT_RE.test(String(name || ''));
}

/** Parses an ISO-BMFF `ftyp` box and returns the major brand + all compatible 4CC brands (lowercased). */
function readFtypBrands(buf: Buffer): { major: string; all: string[] } | null {
  if (buf.length < 12 || buf.toString('ascii', 4, 8) !== 'ftyp') return null;
  const declaredSize = buf.readUInt32BE(0);
  const boxEnd = declaredSize >= 12 ? Math.min(declaredSize, buf.length, 128) : Math.min(buf.length, 64);
  const major = buf.toString('ascii', 8, 12).toLowerCase();
  const all: string[] = [major];
  for (let off = 16; off + 4 <= boxEnd; off += 4) {
    all.push(buf.toString('ascii', off, off + 4).toLowerCase());
  }
  return { major, all };
}

/**
 * Returns true if the buffer is a HEIC / HEIF still image (checking both the ftyp major brand
 * AND compatible brands, while avoiding false positives on AVIF or regular MP4/MOV/HEVC videos).
 *
 * Note: Android/iOS/action-cam HEVC videos frequently use a video major brand (`mp42`, `isom`, `qt  `,
 * `3gp5`, etc.) while listing `hevc`/`hevx` in their compatible brands. Those MUST be treated as
 * video, never as HEIC still images.
 */
export function isHeicBuffer(buf: Buffer): boolean {
  const ftyp = readFtypBrands(buf);
  if (!ftyp) return false;
  if (HEIF_IMAGE_BRANDS.has(ftyp.major)) return true;
  if (VIDEO_MAJOR_BRANDS.has(ftyp.major)) {
    // Only treat as HEIC if an unambiguous HEIF still-image brand is also declared
    return ftyp.all.some((b) => HEIF_STRICT_STILL_BRANDS.has(b));
  }
  if (HEIF_CONTAINER_BRANDS.has(ftyp.major)) {
    return !ftyp.all.some((b) => AVIF_BRANDS.has(b));
  }
  if (ftyp.all.some((b) => HEIF_STRICT_STILL_BRANDS.has(b))) return true;
  return false;
}

/** Detects actual binary format from magic bytes (first 64 bytes is sufficient). */
export function detectBufferFormat(buf: Buffer): DetectedMediaFormat {
  if (!buf || buf.length < 4) return 'unknown';

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }

  // GIF: GIF87a / GIF89a
  if (buf.length >= 6) {
    const hdr6 = buf.toString('ascii', 0, 6);
    if (hdr6 === 'GIF87a' || hdr6 === 'GIF89a') return 'gif';
  }

  // RIFF containers: WebP, AVI, WAV
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF') {
    const kind = buf.toString('ascii', 8, 12);
    if (kind === 'WEBP') return 'webp';
    if (kind === 'AVI ') return 'video';
    if (kind === 'WAVE') return 'audio';
  }

  // ISO-BMFF containers (ftyp): HEIC/HEIF, AVIF, CR3, MP4/MOV/3GP, M4A
  const ftyp = readFtypBrands(buf);
  if (ftyp) {
    if (HEIF_IMAGE_BRANDS.has(ftyp.major)) return 'heic';
    if (ftyp.all.some((b) => AVIF_BRANDS.has(b))) return 'avif';
    if (HEIF_CONTAINER_BRANDS.has(ftyp.major)) return 'heic';
    if (ftyp.major === 'crx ' || ftyp.all.includes('crx ')) return 'tiff'; // Canon CR3 RAW
    if (AUDIO_FTYP_BRANDS.has(ftyp.major)) return 'audio';
    if (VIDEO_MAJOR_BRANDS.has(ftyp.major)) {
      // Never misclassify HEVC videos (`mp42`/`isom`/`qt  ` + compatible brand `hevc`) as HEIC stills
      if (ftyp.all.some((b) => HEIF_STRICT_STILL_BRANDS.has(b))) return 'heic';
      return 'video';
    }
    if (ftyp.all.some((b) => HEIF_STRICT_STILL_BRANDS.has(b))) return 'heic';
    return 'video';
  }

  // TIFF / BigTIFF / DNG / CR2 / NEF / ARW / ORF / RW2
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && (buf[2] === 0x2a || buf[2] === 0x2b || buf[2] === 0x55) && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && (buf[3] === 0x2a || buf[3] === 0x2b)) ||
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x52 && buf[3] === 0x4f) // Olympus ORF
  ) {
    return 'tiff';
  }

  // Fuji RAF RAW
  if (buf.length >= 15 && buf.toString('ascii', 0, 15) === 'FUJIFILMCCD-RAW') return 'tiff';

  // Photoshop PSD
  if (buf.toString('ascii', 0, 4) === '8BPS') return 'psd';

  // JPEG 2000
  if (
    (buf.length >= 12 &&
      buf[0] === 0x00 &&
      buf[1] === 0x00 &&
      buf[2] === 0x00 &&
      buf[3] === 0x0c &&
      buf[4] === 0x6a &&
      buf[5] === 0x50 &&
      buf[6] === 0x20 &&
      buf[7] === 0x20) ||
    (buf[0] === 0xff && buf[1] === 0x4f && buf[2] === 0xff && buf[3] === 0x51)
  ) {
    return 'jp2';
  }

  // JPEG XL
  if (
    (buf[0] === 0xff && buf[1] === 0x0a) ||
    (buf.length >= 12 &&
      buf[0] === 0x00 &&
      buf[1] === 0x00 &&
      buf[2] === 0x00 &&
      buf[3] === 0x0c &&
      buf[4] === 0x4a &&
      buf[5] === 0x58 &&
      buf[6] === 0x4c &&
      buf[7] === 0x20)
  ) {
    return 'jxl';
  }

  // BMP: 'BM' + plausible DIB header size at offset 14
  if (buf.length >= 18 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const dib = buf.readUInt32LE(14);
    if ([12, 40, 52, 56, 108, 124].includes(dib)) return 'bmp';
  }

  // ICO: 00 00 01 00
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return 'ico';

  // Video containers: Matroska/WebM (EBML), FLV, ASF/WMV, MPEG-PS, Ogg
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video';
  if (buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x56 && buf[3] === 0x01) return 'video';
  if (buf[0] === 0x30 && buf[1] === 0x26 && buf[2] === 0xb2 && buf[3] === 0x75) return 'video';
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0xba) return 'video';

  // Audio containers: FLAC, Ogg, MP3/ID3, AMR, AIFF, CAF
  if (buf.toString('ascii', 0, 4) === 'fLaC') return 'audio';
  if (buf.toString('ascii', 0, 4) === 'OggS') return 'audio';
  if (buf.toString('ascii', 0, 3) === 'ID3') return 'audio';
  if (buf.length >= 5 && buf.toString('ascii', 0, 5) === '#!AMR') return 'audio';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'FORM' && buf.toString('ascii', 8, 12) === 'AIFF') return 'audio';
  if (buf.toString('ascii', 0, 4) === 'caff') return 'audio';

  return 'unknown';
}

const ALWAYS_CONVERT_IMAGE_FORMATS = new Set<DetectedMediaFormat>(['heic', 'tiff', 'bmp', 'psd', 'jp2', 'jxl']);
const WEB_SAFE_IMAGE_FORMATS = new Set<DetectedMediaFormat>(['jpeg', 'png', 'gif', 'webp']);

/**
 * Decides whether a file's bytes need server-side conversion to sRGB JPEG before sending to a browser.
 * Inspects magic bytes FIRST so HEIC/TIFF bytes mistakenly saved under a `.jpg` filename are caught!
 */
export function needsImageConversion(buf: Buffer, fileName?: string, forceCompat = false): boolean {
  if (isVideoName(fileName) || isAudioName(fileName)) return false;
  const fmt = detectBufferFormat(buf);
  if (ALWAYS_CONVERT_IMAGE_FORMATS.has(fmt)) return true;
  if (fmt === 'video' || fmt === 'audio') return false;
  if (forceCompat) return true;
  if (WEB_SAFE_IMAGE_FORMATS.has(fmt)) return false;
  if (fmt === 'avif') return false; // Modern browsers support AVIF; ?compat=1 handles older ones
  return isNonWebImageName(fileName);
}

/** Reads the first `len` bytes of a file on disk without loading the whole file. */
export function readFileHeader(filePath: string, len = 64): Buffer | null {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Lightweight pure-JS JPEG dimension reader (parses SOF markers). */
export function extractJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) break;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) return { width, height };
    }
    offset += segLen;
  }
  return null;
}

// ---------------------------------------------------------------------------
// External converter binary discovery (cached once per process)
// ---------------------------------------------------------------------------

function runOk(bin: string, args: string[], timeoutMs = 10000): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const p = spawn(bin, args, { stdio: 'ignore' });
      const timer = setTimeout(() => {
        try {
          p.kill('SIGKILL');
        } catch {}
        resolve(false);
      }, timeoutMs);
      p.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      p.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    } catch {
      resolve(false);
    }
  });
}

function runWithStderr(bin: string, args: string[], timeoutMs = 90000): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    try {
      const p = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let tail = '';
      const timer = setTimeout(() => {
        try {
          p.kill('SIGKILL');
        } catch {}
        resolve({ ok: false, stderr: 'Process timed out' });
      }, timeoutMs);
      p.stderr.on('data', (d) => {
        tail = (tail + d.toString()).slice(-2000);
      });
      p.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, stderr: err.message });
      });
      p.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, stderr: tail });
      });
    } catch (err) {
      resolve({ ok: false, stderr: errMessage(err) || 'spawn failed' });
    }
  });
}

let ffmpegPathPromise: Promise<string | null> | null = null;
export function getFfmpegBin(): Promise<string | null> {
  ffmpegPathPromise ??= (async () => {
    const candidates: string[] = [];
    if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
    try {
      const mod: any = await import('ffmpeg-static' as string);
      const p = mod?.default ?? mod;
      if (typeof p === 'string') candidates.push(p);
    } catch {
      // optional dependency not installed
    }
    candidates.push('ffmpeg');
    for (const c of candidates) {
      if (await runOk(c, ['-version'])) return c;
    }
    return null;
  })();
  return ffmpegPathPromise;
}

let imageMagickPromise: Promise<string | null> | null = null;
export function getImageMagickBin(): Promise<string | null> {
  imageMagickPromise ??= (async () => {
    const candidates = [process.env.IMAGEMAGICK_PATH, 'magick', 'convert'].filter((c): c is string => Boolean(c));
    for (const c of candidates) {
      if (await runOk(c, ['-version'])) return c;
    }
    return null;
  })();
  return imageMagickPromise;
}

// Serialize heavy image decodes so a grid requesting 20 HEICs at once never OOMs a small server.
let chain: Promise<unknown> = Promise.resolve();
function queued<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

let heicConvertPromise: Promise<any> | null = null;
function getHeicConvert() {
  heicConvertPromise ??= import('heic-convert' as string).then((m: any) => m.default || m);
  return heicConvertPromise;
}

function extForFormat(fmt: DetectedMediaFormat, extHint?: string): string {
  switch (fmt) {
    case 'heic':
      return '.heic';
    case 'tiff':
      return extHint && /^\.[a-z0-9]{2,5}$/i.test(extHint) && extHint.toLowerCase() !== '.jpg' ? extHint.toLowerCase() : '.tif';
    case 'bmp':
      return '.bmp';
    case 'psd':
      return '.psd';
    case 'jp2':
      return '.jp2';
    case 'jxl':
      return '.jxl';
    case 'avif':
      return '.avif';
    case 'webp':
      return '.webp';
    case 'png':
      return '.png';
    case 'gif':
      return '.gif';
    case 'jpeg':
      return '.jpg';
    default:
      return extHint && /^\.[a-z0-9]{2,5}$/i.test(extHint) ? extHint.toLowerCase() : '.bin';
  }
}

function isValidJpeg(buf: Buffer | null | undefined): buf is Buffer {
  return Boolean(buf && buf.length >= 16 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff);
}

/**
 * Multi-engine conversion of ANY supported image buffer (HEIC/HEIF/HIF/10-bit HDR, TIFF, RAW/DNG,
 * BMP, PSD, JP2, JXL, AVIF, CMYK JPEG, etc.) into a baseline sRGB JPEG.
 */
export function convertImageToJpeg(
  input: Buffer,
  opts: { extHint?: string; quality?: number; maxDim?: number } = {}
): Promise<Buffer | null> {
  const quality = Math.max(0.5, Math.min(0.98, opts.quality ?? 0.88));
  const maxDim = opts.maxDim;

  return queued(async () => {
    if (!input || input.length < 4) return null;
    const fmt = detectBufferFormat(input);
    const inExt = extForFormat(fmt, opts.extHint);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-img-'));
    const tmpIn = path.join(tmpDir, `in${inExt}`);
    const tmpOut = path.join(tmpDir, 'out.jpg');

    try {
      fs.writeFileSync(tmpIn, input);

      // Engine 1: ImageMagick (best for Apple/Samsung 8-bit & 10-bit HEIC grids, EXIF auto-orient,
      // Display-P3 -> sRGB, RAW/DNG/CR2/CR3/NEF/ARW, PSD, JP2, TIFF)
      const magick = await getImageMagickBin();
      if (magick) {
        const imArgs = [
          `${tmpIn}[0]`,
          '-auto-orient',
          '-colorspace',
          'sRGB',
          ...(maxDim ? ['-resize', `${maxDim}x${maxDim}>`] : []),
          '-strip',
          '-quality',
          String(Math.round(quality * 100)),
          `jpeg:${tmpOut}`,
        ];
        const imRes = await runWithStderr(magick, imArgs, 45000);
        if (imRes.ok && fs.existsSync(tmpOut)) {
          const out = fs.readFileSync(tmpOut);
          if (isValidJpeg(out)) return out;
        }
        fs.rmSync(tmpOut, { force: true });
      }

      // Engine 2: FFmpeg (7.0.2 via ffmpeg-static or system ffmpeg — handles HEIC, HEVC, TIFF, BMP, AVIF, WebP, JXL, JPEG)
      const ffmpeg = await getFfmpegBin();
      if (ffmpeg) {
        const vf = maxDim
          ? `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`
          : undefined;
        const ffArgs = [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          tmpIn,
          '-frames:v',
          '1',
          ...(vf ? ['-vf', vf] : []),
          '-pix_fmt',
          'yuvj420p',
          '-q:v',
          '2',
          tmpOut,
        ];
        const ffRes = await runWithStderr(ffmpeg, ffArgs, 45000);
        if (ffRes.ok && fs.existsSync(tmpOut)) {
          const out = fs.readFileSync(tmpOut);
          if (isValidJpeg(out)) return out;
        }
        fs.rmSync(tmpOut, { force: true });
      }

      // Engine 3: Pure-JS `heic-convert` fallback for HEIC/HEIF when no native binary decoded it
      if (fmt === 'heic' || isHeicBuffer(input)) {
        try {
          const convert = await getHeicConvert();
          const out = Buffer.from(await convert({ buffer: input, format: 'JPEG', quality }));
          if (isValidJpeg(out)) return out;
        } catch (err) {
          logger.warn('heic-convert fallback failed:', errMessage(err) || err);
        }
      }

      logger.warn(`Image conversion failed for format=${fmt} extHint=${opts.extHint || 'none'}`);
      return null;
    } catch (err) {
      logger.warn('Image conversion error:', errMessage(err) || err);
      return null;
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  });
}

/** Backwards-compatible alias for converting HEIC/HEIF (or any supported image) bytes to JPEG. */
export function heicToJpeg(input: Buffer, quality = 0.88): Promise<Buffer | null> {
  return convertImageToJpeg(input, { extHint: '.heic', quality });
}

// ---------------------------------------------------------------------------
// HTTP 206 Range streaming helper
// ---------------------------------------------------------------------------

export function streamFileWithRanges(
  filePath: string,
  mimeType: string,
  req: Request,
  res: Response,
  cacheControl = 'private, max-age=31536000, immutable'
): void {
  const stat = fs.statSync(filePath);
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Disposition', resolveDownloadDisposition(req, path.basename(filePath)).header);
  res.setHeader('Cache-Control', cacheControl);

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (m && (m[1] !== '' || m[2] !== '')) {
      let start = 0;
      let end = stat.size - 1;
      if (m[1] === '') {
        start = Math.max(0, stat.size - parseInt(m[2], 10));
      } else {
        start = parseInt(m[1], 10);
        if (m[2] !== '') end = Math.min(parseInt(m[2], 10), stat.size - 1);
      }
      if (start < stat.size && start <= end) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
        res.setHeader('Content-Length', String(end - start + 1));
        if (req.method === 'HEAD') {
          res.end();
        } else {
          fs.createReadStream(filePath, { start, end }).pipe(res);
        }
        return;
      }
      res.setHeader('Content-Range', `bytes */${stat.size}`);
      res.status(416).end();
      return;
    }
  }

  res.setHeader('Content-Length', String(stat.size));
  if (req.method === 'HEAD') {
    res.end();
  } else {
    fs.createReadStream(filePath).pipe(res);
  }
}

// ---------------------------------------------------------------------------
// On-the-fly disk-cached serving for Images, Videos, and Audio
// ---------------------------------------------------------------------------

const inFlight = new Map<string, Promise<string | null>>();

function getCachedImagePath(hash: string): string | null {
  const primary = path.join(CACHE_DIR, `${hash}.jpg`);
  if (fs.existsSync(primary)) return primary;
  const legacy = path.join(LEGACY_HEIC_CACHE_DIR, `${hash}.jpg`);
  if (fs.existsSync(legacy)) return legacy;
  return null;
}

/**
 * Serves any stored image as a browser-compatible sRGB JPEG, caching the converted file on disk.
 * Works for HEIC, HEIF, HIF, TIFF, RAW/DNG, BMP, PSD, JP2, JXL, and even raw HEIC bytes saved
 * under a `.jpg` filename.
 */
export async function serveImageAsJpeg(
  storageKey: string,
  load: () => Promise<Buffer | null>,
  req: Request,
  res: Response,
  opts: { forceCompat?: boolean; fileName?: string; prefetchedBytes?: Buffer } = {}
): Promise<boolean> {
  const hash = crypto.createHash('sha1').update(storageKey).digest('hex');
  const existing = getCachedImagePath(hash);

  let servedPath = existing;
  if (!servedPath) {
    const cachePath = path.join(CACHE_DIR, `${hash}.jpg`);
    let job = inFlight.get(`img:${hash}`);
    if (!job) {
      job = (async () => {
        const original = opts.prefetchedBytes ?? (await load());
        if (!original || original.length < 4) return null;
        if (!needsImageConversion(original, opts.fileName || storageKey, opts.forceCompat)) {
          return null;
        }
        const extHint = path.extname(opts.fileName || storageKey).toLowerCase() || undefined;
        const jpeg = await convertImageToJpeg(original, { extHint });
        if (!jpeg) return null;
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, jpeg);
        fs.renameSync(tmp, cachePath);
        return cachePath;
      })().finally(() => inFlight.delete(`img:${hash}`));
      inFlight.set(`img:${hash}`, job);
    }
    servedPath = await job;
    if (!servedPath) return false;
  }

  streamFileWithRanges(servedPath, 'image/jpeg', req, res, 'private, max-age=31536000, immutable');
  return true;
}

/** Backwards-compatible alias for serveImageAsJpeg. */
export function serveHeicAsJpeg(
  storageKey: string,
  load: () => Promise<Buffer | null>,
  req: Request,
  res: Response
): Promise<boolean> {
  return serveImageAsJpeg(storageKey, load, req, res);
}

/**
 * Transcodes an already-stored video (e.g., HEVC .mov/.mp4, .mkv, .avi, .wmv, .flv, .3gp)
 * into a browser-compatible H.264/AAC MP4 with `+faststart`, caches it on disk, and streams
 * with full HTTP 206 Range support.
 */
export async function serveVideoAsMp4(
  storageKey: string,
  loadSource: () => Promise<{ filePath?: string; bytes?: Buffer } | null>,
  req: Request,
  res: Response
): Promise<boolean> {
  const hash = crypto.createHash('sha1').update(storageKey).digest('hex');
  const cachePath = path.join(CACHE_DIR, `${hash}.mp4`);

  if (!fs.existsSync(cachePath)) {
    let job = inFlight.get(`vid:${hash}`);
    if (!job) {
      job = queued(async () => {
        const ffmpeg = await getFfmpegBin();
        if (!ffmpeg) return null;
        const src = await loadSource();
        if (!src) return null;

        let tempInputDir: string | null = null;
        let inputPath = src.filePath;
        try {
          if (!inputPath && src.bytes) {
            tempInputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-vid-'));
            const ext = path.extname(storageKey).toLowerCase() || '.bin';
            const safeExt = /^\.[a-z0-9]{1,6}$/.test(ext) ? ext : '.bin';
            inputPath = path.join(tempInputDir, `in${safeExt}`);
            fs.writeFileSync(inputPath, src.bytes);
          }
          if (!inputPath || !fs.existsSync(inputPath)) return null;

          fs.mkdirSync(CACHE_DIR, { recursive: true });
          const tmpOut = path.join(CACHE_DIR, `${hash}.${process.pid}.${Date.now()}.tmp.mp4`);
          const threads = String(Math.max(1, Math.min(4, Number(process.env.FFMPEG_THREADS) || 2)));
          const safeScale =
            "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2";
          const baseArgs = [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            inputPath,
            '-map',
            '0:v:0?',
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-crf',
            '23',
            '-threads',
            threads,
            '-vf',
            safeScale,
            '-pix_fmt',
            'yuv420p',
            '-max_muxing_queue_size',
            '1024',
          ];
          const argsWithAudio = [
            ...baseArgs,
            '-map',
            '0:a:0?',
            '-c:a',
            'aac',
            '-b:a',
            '160k',
            '-ac',
            '2',
            '-ar',
            '48000',
            '-movflags',
            '+faststart',
            tmpOut,
          ];
          let resRun = await runWithStderr(ffmpeg, argsWithAudio, 240000);
          if (!resRun.ok || !fs.existsSync(tmpOut) || fs.statSync(tmpOut).size < 100) {
            fs.rmSync(tmpOut, { force: true });
            // Retry without audio track in case the source had a corrupted/unsupported audio stream
            const argsVideoOnly = [...baseArgs, '-an', '-movflags', '+faststart', tmpOut];
            resRun = await runWithStderr(ffmpeg, argsVideoOnly, 240000);
          }
          if (!resRun.ok || !fs.existsSync(tmpOut) || fs.statSync(tmpOut).size < 100) {
            logger.warn(`On-the-fly video transcode failed for ${storageKey}:`, resRun.stderr);
            fs.rmSync(tmpOut, { force: true });
            return null;
          }
          fs.renameSync(tmpOut, cachePath);
          return cachePath;
        } finally {
          if (tempInputDir) {
            try {
              fs.rmSync(tempInputDir, { recursive: true, force: true });
            } catch {}
          }
        }
      }).finally(() => inFlight.delete(`vid:${hash}`));
      inFlight.set(`vid:${hash}`, job);
    }
    if (!(await job)) return false;
  }

  streamFileWithRanges(cachePath, 'video/mp4', req, res, 'private, max-age=31536000, immutable');
  return true;
}

/**
 * Transcodes an already-stored non-web audio file (e.g., .amr, .wma, .aiff, .caf)
 * into MP3, caches it on disk, and streams with HTTP 206 Range support.
 */
export async function serveAudioAsMp3(
  storageKey: string,
  loadSource: () => Promise<{ filePath?: string; bytes?: Buffer } | null>,
  req: Request,
  res: Response
): Promise<boolean> {
  const hash = crypto.createHash('sha1').update(storageKey).digest('hex');
  const cachePath = path.join(CACHE_DIR, `${hash}.mp3`);

  if (!fs.existsSync(cachePath)) {
    let job = inFlight.get(`aud:${hash}`);
    if (!job) {
      job = queued(async () => {
        const ffmpeg = await getFfmpegBin();
        if (!ffmpeg) return null;
        const src = await loadSource();
        if (!src) return null;

        let tempInputDir: string | null = null;
        let inputPath = src.filePath;
        try {
          if (!inputPath && src.bytes) {
            tempInputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nest-aud-'));
            const ext = path.extname(storageKey).toLowerCase() || '.bin';
            const safeExt = /^\.[a-z0-9]{1,6}$/.test(ext) ? ext : '.bin';
            inputPath = path.join(tempInputDir, `in${safeExt}`);
            fs.writeFileSync(inputPath, src.bytes);
          }
          if (!inputPath || !fs.existsSync(inputPath)) return null;

          fs.mkdirSync(CACHE_DIR, { recursive: true });
          const tmpOut = path.join(CACHE_DIR, `${hash}.${process.pid}.${Date.now()}.tmp.mp3`);
          const args = [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            inputPath,
            '-vn',
            '-c:a',
            'libmp3lame',
            '-b:a',
            '192k',
            tmpOut,
          ];
          const resRun = await runWithStderr(ffmpeg, args, 120000);
          if (!resRun.ok || !fs.existsSync(tmpOut)) {
            logger.warn(`On-the-fly audio transcode failed for ${storageKey}:`, resRun.stderr);
            fs.rmSync(tmpOut, { force: true });
            return null;
          }
          fs.renameSync(tmpOut, cachePath);
          return cachePath;
        } finally {
          if (tempInputDir) {
            try {
              fs.rmSync(tempInputDir, { recursive: true, force: true });
            } catch {}
          }
        }
      }).finally(() => inFlight.delete(`aud:${hash}`));
      inFlight.set(`aud:${hash}`, job);
    }
    if (!(await job)) return false;
  }

  streamFileWithRanges(cachePath, 'audio/mpeg', req, res, 'private, max-age=31536000, immutable');
  return true;
}

/** Checks if a cached converted image already exists for a storage key (zero I/O overhead check). */
export function hasCachedImage(storageKey: string): boolean {
  const hash = crypto.createHash('sha1').update(storageKey).digest('hex');
  return getCachedImagePath(hash) !== null;
}
