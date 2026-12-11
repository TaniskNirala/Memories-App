/**
 * Live Photo / Android Motion Photo extraction utilities.
 *
 * Supports:
 * 1. Google / Android Motion Photo v1 (`GCamera:MicroVideoOffset` / `Camera:MicroVideoOffset`)
 * 2. Google / Android Motion Photo v2 (`GCamera:MotionPhoto` / `Camera:MotionPhoto` + `Item:Mime="video/mp4"` + `Item:Length`)
 * 3. Samsung Galaxy Motion Photo (`MotionPhoto_Data` marker immediately before MP4)
 * 4. Generic post-EOI (`FF D9`) appended ISO BMFF MP4/QuickTime video (`ftyp` box)
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { UploadedFile } from './transcode.ts';

export type MotionPhotoFormat = 'google_xmp_v1' | 'google_xmp_v2' | 'samsung' | 'eoi_mp4';

export interface MotionPhotoMatch {
  /** Byte offset in the JPEG buffer where the embedded MP4 video starts */
  videoOffset: number;
  /** Byte offset where the clean still JPEG ends (right after FF D9) */
  jpegEndOffset: number;
  /** Detected motion photo container format */
  format: MotionPhotoFormat;
}

const MAX_MOTION_PHOTO_BYTES = 100 * 1024 * 1024; // 100 MB safety ceiling
const MIN_VIDEO_BYTES = 2048; // Minimum plausible embedded MP4 clip size
const MIN_JPEG_BYTES = 64;
const SAMSUNG_MARKER = Buffer.from('MotionPhoto_Data', 'ascii');
const FTYP_BYTES = Buffer.from('ftyp', 'ascii');

/** Known ISO BMFF major brands used by MP4 / QuickTime motion photo videos (excludes image brands like heic/mif1/avif) */
const VALID_VIDEO_BRANDS = new Set([
  'mp41',
  'mp42',
  'isom',
  'iso2',
  'iso4',
  'iso5',
  'iso6',
  'avc1',
  'hvc1',
  'hev1',
  'M4V ',
  'M4VH',
  'M4VP',
  'qt  ',
  '3gp4',
  '3gp5',
  '3gp6',
  '3g2a',
  'mp71',
  'MSNV',
  'nvr1',
]);

/**
 * Checks whether `buf` starting at `offset` begins with a valid ISO BMFF `ftyp` video box.
 */
export function isValidMp4Start(buf: Buffer, offset: number): boolean {
  if (offset < MIN_JPEG_BYTES || offset + 16 > buf.length) return false;
  if (buf.length - offset < MIN_VIDEO_BYTES) return false;

  const boxSize = buf.readUInt32BE(offset);
  // Standard ftyp boxes are 16..128 bytes
  if (boxSize < 16 || boxSize > 128 || offset + boxSize > buf.length) return false;

  if (
    buf[offset + 4] !== 0x66 || // 'f'
    buf[offset + 5] !== 0x74 || // 't'
    buf[offset + 6] !== 0x79 || // 'y'
    buf[offset + 7] !== 0x70 // 'p'
  ) {
    return false;
  }

  const majorBrand = buf.subarray(offset + 8, offset + 12).toString('ascii');
  return VALID_VIDEO_BRANDS.has(majorBrand);
}

/**
 * Finds the last JPEG EOI marker (`FF D9`) strictly at or before `beforeOffset`.
 * Falls back to `beforeOffset` if none is found (e.g. truncated marker).
 */
function findJpegEndBefore(buf: Buffer, beforeOffset: number): number {
  const searchEnd = Math.min(beforeOffset, buf.length);
  for (let i = searchEnd - 2; i >= MIN_JPEG_BYTES; i--) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd9) {
      return i + 2;
    }
  }
  return beforeOffset;
}

/**
 * Pure detector: inspects a JPEG buffer for an embedded Android/Samsung Motion Photo MP4 clip.
 * Returns exact byte boundaries for clean splitting, or `null` for regular JPEGs.
 */
export function findEmbeddedMotionPhoto(buf: Buffer): MotionPhotoMatch | null {
  if (!buf || buf.length < MIN_JPEG_BYTES + MIN_VIDEO_BYTES) return null;
  // Must start with JPEG SOI (FF D8)
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;

  // Read header XMP area (first 128 KB covers virtually all JPEG APP1/XMP segments)
  const headerSlice = buf.subarray(0, Math.min(buf.length, 131072)).toString('latin1');

  // 1. Google / Android Motion Photo v1: GCamera:MicroVideoOffset or Camera:MicroVideoOffset
  const microOffsetMatch =
    headerSlice.match(/(?:GCamera|Camera):MicroVideoOffset\s*=\s*["'](\d+)["']/i) ||
    headerSlice.match(/<(?:GCamera|Camera):MicroVideoOffset>\s*(\d+)\s*<\/(?:GCamera|Camera):MicroVideoOffset>/i);
  if (microOffsetMatch) {
    const tailLen = parseInt(microOffsetMatch[1], 10);
    if (Number.isFinite(tailLen) && tailLen >= MIN_VIDEO_BYTES && tailLen < buf.length - MIN_JPEG_BYTES) {
      const videoOffset = buf.length - tailLen;
      if (isValidMp4Start(buf, videoOffset)) {
        return {
          videoOffset,
          jpegEndOffset: findJpegEndBefore(buf, videoOffset),
          format: 'google_xmp_v1',
        };
      }
    }
  }

  // 2. Google / Android Motion Photo v2: Container:Directory Item with video/mp4 + Item:Length
  if (/MotionPhoto\s*=\s*["']1["']/i.test(headerSlice) || /<[^:>]*:MotionPhoto>\s*1\s*</i.test(headerSlice)) {
    const itemBlockRe = /Item:Mime\s*=\s*["']video\/(?:mp4|quicktime)["'][^>]*?Item:Length\s*=\s*["'](\d+)["']/i;
    const itemBlockRevRe = /Item:Length\s*=\s*["'](\d+)["'][^>]*?Item:Mime\s*=\s*["']video\/(?:mp4|quicktime)["']/i;
    const v2Match = headerSlice.match(itemBlockRe) || headerSlice.match(itemBlockRevRe);
    if (v2Match) {
      const tailLen = parseInt(v2Match[1], 10);
      if (Number.isFinite(tailLen) && tailLen >= MIN_VIDEO_BYTES && tailLen < buf.length - MIN_JPEG_BYTES) {
        const videoOffset = buf.length - tailLen;
        if (isValidMp4Start(buf, videoOffset)) {
          return {
            videoOffset,
            jpegEndOffset: findJpegEndBefore(buf, videoOffset),
            format: 'google_xmp_v2',
          };
        }
      }
    }
  }

  // 3. Samsung Galaxy Motion Photo: ASCII "MotionPhoto_Data" marker followed by MP4
  const samsungIdx = buf.lastIndexOf(SAMSUNG_MARKER);
  if (samsungIdx > MIN_JPEG_BYTES) {
    const candidate = samsungIdx + SAMSUNG_MARKER.length;
    if (isValidMp4Start(buf, candidate)) {
      return {
        videoOffset: candidate,
        jpegEndOffset: findJpegEndBefore(buf, samsungIdx),
        format: 'samsung',
      };
    }
    // Some Samsung versions insert a small version header between MotionPhoto_Data and ftyp
    const ftypAfterSamsung = buf.indexOf(FTYP_BYTES, candidate);
    if (ftypAfterSamsung >= candidate + 4 && ftypAfterSamsung - candidate <= 64) {
      const videoOffset = ftypAfterSamsung - 4;
      if (isValidMp4Start(buf, videoOffset)) {
        return {
          videoOffset,
          jpegEndOffset: findJpegEndBefore(buf, samsungIdx),
          format: 'samsung',
        };
      }
    }
  }

  // 4. Generic fallback: locate `ftyp` after a valid JPEG EOI (`FF D9`)
  // Search backwards from the end so we skip any embedded EXIF thumbnails inside the JPEG header.
  let searchPos = buf.length - MIN_VIDEO_BYTES;
  while (searchPos >= MIN_JPEG_BYTES + 4) {
    const ftypIdx = buf.lastIndexOf(FTYP_BYTES, searchPos);
    if (ftypIdx < MIN_JPEG_BYTES + 4) break;
    const videoOffset = ftypIdx - 4;
    if (isValidMp4Start(buf, videoOffset)) {
      // Confirm there is a JPEG EOI (FF D9) immediately before (within 64 bytes, allowing small vendor padding)
      const eoiEnd = findJpegEndBefore(buf, videoOffset);
      if (eoiEnd < videoOffset || (videoOffset >= 2 && buf[videoOffset - 2] === 0xff && buf[videoOffset - 1] === 0xd9)) {
        if (videoOffset - eoiEnd <= 64) {
          return {
            videoOffset,
            jpegEndOffset: eoiEnd,
            format: 'eoi_mp4',
          };
        }
      }
    }
    searchPos = ftypIdx - 1;
  }

  return null;
}

/**
 * Checks a JPEG file on disk for an embedded Motion Photo MP4 video.
 * If found:
 *  - writes the extracted MP4 to `outDir`
 *  - trims the appended MP4 tail from the original JPEG in place
 *  - returns the extracted `UploadedFile` metadata for normal video processing & storage
 */
export async function extractMotionPhotoFromFile(
  mainFile: UploadedFile,
  outDir: string
): Promise<{ videoFile: UploadedFile; format: MotionPhotoFormat } | null> {
  const ext = path.extname(mainFile.originalname || mainFile.filename || '').toLowerCase();
  const isJpeg =
    mainFile.mimetype === 'image/jpeg' ||
    mainFile.mimetype === 'image/jpg' ||
    ext === '.jpg' ||
    ext === '.jpeg';

  if (!isJpeg) return null;

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(mainFile.path);
  } catch {
    return null;
  }

  if (stat.size < MIN_JPEG_BYTES + MIN_VIDEO_BYTES || stat.size > MAX_MOTION_PHOTO_BYTES) {
    return null;
  }

  const buf = await fs.promises.readFile(mainFile.path);
  const match = findEmbeddedMotionPhoto(buf);
  if (!match) return null;

  const videoBuf = buf.subarray(match.videoOffset);
  const stillJpegBuf = buf.subarray(0, match.jpegEndOffset);

  const safeOutDir = path.resolve(outDir);
  if (!fs.existsSync(safeOutDir)) {
    fs.mkdirSync(safeOutDir, { recursive: true });
  }

  const stem = path.basename(mainFile.originalname || mainFile.filename, ext).replace(/[^a-zA-Z0-9._-]/g, '_') || 'live';
  const videoFilename = `${Date.now()}_${crypto.randomUUID()}_live.mp4`;
  const videoPath = path.join(safeOutDir, videoFilename);

  await fs.promises.writeFile(videoPath, videoBuf);

  // Strip the appended MP4 tail from the still JPEG so the photo itself is lightweight
  if (stillJpegBuf.length >= MIN_JPEG_BYTES && stillJpegBuf.length < buf.length) {
    const tmpJpegPath = `${mainFile.path}.clean.tmp`;
    await fs.promises.writeFile(tmpJpegPath, stillJpegBuf);
    await fs.promises.rename(tmpJpegPath, mainFile.path);
    mainFile.size = stillJpegBuf.length;
  }

  return {
    format: match.format,
    videoFile: {
      path: videoPath,
      filename: videoFilename,
      originalname: `${stem}.mp4`,
      mimetype: 'video/mp4',
      size: videoBuf.length,
    },
  };
}
