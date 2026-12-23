/**
 * Client-side Live Photo & Android Motion Photo detection and pairing utilities.
 *
 * - Pairs Apple iOS Live Photo photo+video pairs (`IMG_1234.HEIC` + `IMG_1234.MOV`, etc.)
 *   into a single Live Photo upload item while leaving standalone videos untouched.
 * - Detects single-file Android / Samsung Motion Photo JPEGs so we preserve the original
 *   file bytes (never stripping the embedded MP4 via canvas resize) and display a LIVE badge.
 */

export interface LivePhotoFileLike {
  name: string;
  type: string;
  size: number;
}

export interface PairedMediaEntry<T extends LivePhotoFileLike = File> {
  file: T;
  liveVideoFile?: T;
}

const MAX_LIVE_COMPANION_VIDEO_BYTES = 35 * 1024 * 1024; // 35 MB ceiling for short ~3s Live Photo clips
const MAX_MOTION_PHOTO_SCAN_BYTES = 100 * 1024 * 1024;
const MIN_MOTION_PHOTO_BYTES = 4096;

const STILL_IMAGE_EXTS = new Set([
  'jpg',
  'jpeg',
  'heic',
  'heif',
  'hif',
  'png',
  'webp',
  'avif',
  'dng',
  'tif',
  'tiff',
]);

const LIVE_VIDEO_EXTS = new Set(['mov', 'mp4', 'm4v', 'qt']);

const VALID_MP4_BRANDS = new Set([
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
  'mp71',
]);

function fileExt(name: string): string {
  const m = /\.([^./\\]+)$/.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

function fileStem(name: string): string {
  return (name || '').replace(/\.[^./\\]+$/, '').toLowerCase().trim();
}

function isStillCandidate(f: LivePhotoFileLike): boolean {
  const ext = fileExt(f.name);
  if (ext === 'gif' || ext === 'svg') return false;
  if (STILL_IMAGE_EXTS.has(ext)) return true;
  return Boolean(f.type && f.type.startsWith('image/') && !f.type.includes('gif') && !f.type.includes('svg'));
}

function isLiveVideoCandidate(f: LivePhotoFileLike): boolean {
  if (f.size <= 0 || f.size > MAX_LIVE_COMPANION_VIDEO_BYTES) return false;
  const ext = fileExt(f.name);
  if (LIVE_VIDEO_EXTS.has(ext)) return true;
  return f.type === 'video/quicktime' || f.type === 'video/mp4' || f.type === 'video/x-m4v';
}

/**
 * Automatically pairs Apple iOS Live Photo still+video pairs that share the same
 * filename stem (case-insensitive, e.g. `IMG_1234.HEIC` + `IMG_1234.MOV`).
 *
 * Preserves the original selection order of remaining files.
 */
export function pairLivePhotoFiles<T extends LivePhotoFileLike>(files: readonly T[]): PairedMediaEntry<T>[] {
  if (!files || files.length === 0) return [];

  // Map stem -> first available still image index & first available short video index
  const stillByStem = new Map<string, number[]>();
  const videoByStem = new Map<string, number[]>();

  files.forEach((f, idx) => {
    const stem = fileStem(f.name);
    if (!stem) return;
    if (isStillCandidate(f)) {
      const list = stillByStem.get(stem) || [];
      list.push(idx);
      stillByStem.set(stem, list);
    } else if (isLiveVideoCandidate(f)) {
      const list = videoByStem.get(stem) || [];
      list.push(idx);
      videoByStem.set(stem, list);
    }
  });

  // Pair 1-to-1 per stem
  const pairedStillToVideo = new Map<number, number>();
  const consumedVideoIndices = new Set<number>();

  for (const [stem, stillIndices] of stillByStem.entries()) {
    const vidIndices = videoByStem.get(stem);
    if (!vidIndices || vidIndices.length === 0) continue;
    const pairCount = Math.min(stillIndices.length, vidIndices.length);
    for (let i = 0; i < pairCount; i++) {
      pairedStillToVideo.set(stillIndices[i], vidIndices[i]);
      consumedVideoIndices.add(vidIndices[i]);
    }
  }

  // Emit entries in original order, placing paired Live Photo at the earlier index of photo/video
  const emittedStillIndices = new Set<number>();
  const videoToStill = new Map<number, number>();
  pairedStillToVideo.forEach((vIdx, sIdx) => videoToStill.set(vIdx, sIdx));

  const result: PairedMediaEntry<T>[] = [];
  for (let i = 0; i < files.length; i++) {
    if (consumedVideoIndices.has(i)) {
      const sIdx = videoToStill.get(i)!;
      if (!emittedStillIndices.has(sIdx)) {
        emittedStillIndices.add(sIdx);
        result.push({ file: files[sIdx], liveVideoFile: files[i] });
      }
      continue;
    }

    if (pairedStillToVideo.has(i)) {
      if (!emittedStillIndices.has(i)) {
        emittedStillIndices.add(i);
        const vIdx = pairedStillToVideo.get(i)!;
        result.push({ file: files[i], liveVideoFile: files[vIdx] });
      }
      continue;
    }

    result.push({ file: files[i] });
  }

  return result;
}

function bytesToLatin1(bytes: Uint8Array): string {
  let out = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return out;
}

function findAscii(haystack: Uint8Array, needle: string, fromIndex = 0): number {
  const nLen = needle.length;
  if (nLen === 0 || haystack.length < nLen) return -1;
  const first = needle.charCodeAt(0);
  let pos = Math.max(0, fromIndex);
  const limit = haystack.length - nLen;
  while (pos <= limit) {
    const idx = haystack.indexOf(first, pos);
    if (idx === -1 || idx > limit) return -1;
    let matched = true;
    for (let j = 1; j < nLen; j++) {
      if (haystack[idx + j] !== needle.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) return idx;
    pos = idx + 1;
  }
  return -1;
}

function hasValidMp4At(bytes: Uint8Array, offset: number): boolean {
  if (offset < 0 || offset + 16 > bytes.length) return false;
  const boxSize =
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3];
  if (boxSize < 16 || boxSize > 128 || offset + boxSize > bytes.length) return false;
  if (
    bytes[offset + 4] !== 0x66 ||
    bytes[offset + 5] !== 0x74 ||
    bytes[offset + 6] !== 0x79 ||
    bytes[offset + 7] !== 0x70
  ) {
    return false;
  }
  const brand = String.fromCharCode(bytes[offset + 8], bytes[offset + 9], bytes[offset + 10], bytes[offset + 11]);
  return VALID_MP4_BRANDS.has(brand);
}

/**
 * Pure byte-level Motion Photo signature detector (works in browser & Node tests).
 * Checks JPEG SOI + Google/Android XMP headers, Samsung `MotionPhoto_Data`,
 * or a post-EOI (`FF D9`) appended ISO BMFF `ftyp` video box.
 */
export function hasMotionPhotoSignature(headerBytes: Uint8Array, fullOrTailBytes?: Uint8Array): boolean {
  if (!headerBytes || headerBytes.length < 16) return false;
  // Must be a JPEG (FF D8)
  if (headerBytes[0] !== 0xff || headerBytes[1] !== 0xd8) return false;

  const headerText = bytesToLatin1(headerBytes.subarray(0, Math.min(headerBytes.length, 65536)));
  if (
    /(?:GCamera|Camera):MicroVideo(?:Offset)?\s*=/i.test(headerText) ||
    /<(?:GCamera|Camera):MicroVideo(?:Offset)?>/i.test(headerText) ||
    /(?:GCamera|Camera):MotionPhoto\s*=\s*["']1["']/i.test(headerText) ||
    /<(?:GCamera|Camera):MotionPhoto>\s*1\s*</i.test(headerText) ||
    headerText.includes('MotionPhoto_Data')
  ) {
    return true;
  }

  const scanBuf = fullOrTailBytes && fullOrTailBytes.length > 0 ? fullOrTailBytes : headerBytes;
  if (findAscii(scanBuf, 'MotionPhoto_Data') !== -1) {
    return true;
  }

  // Scan for `ftyp` after a JPEG EOI (`FF D9`)
  let pos = 0;
  while (pos < scanBuf.length - 16) {
    const ftypIdx = findAscii(scanBuf, 'ftyp', pos);
    if (ftypIdx === -1) break;
    const boxStart = ftypIdx - 4;
    if (boxStart >= 2 && hasValidMp4At(scanBuf, boxStart)) {
      // Confirm an EOI (FF D9) appears within 64 bytes before the MP4 header
      const lookbackStart = Math.max(0, boxStart - 64);
      for (let i = boxStart - 2; i >= lookbackStart; i--) {
        if (scanBuf[i] === 0xff && scanBuf[i + 1] === 0xd9) {
          return true;
        }
      }
    }
    pos = ftypIdx + 4;
  }

  return false;
}

/**
 * Fast async browser check to determine whether a JPEG File contains an embedded
 * Android / Samsung Motion Photo video clip.
 */
export async function detectMotionPhotoFile(file: File): Promise<boolean> {
  try {
    const ext = fileExt(file.name);
    const isJpeg =
      file.type === 'image/jpeg' ||
      file.type === 'image/jpg' ||
      ext === 'jpg' ||
      ext === 'jpeg';
    if (!isJpeg) return false;
    if (file.size < MIN_MOTION_PHOTO_BYTES || file.size > MAX_MOTION_PHOTO_SCAN_BYTES) return false;

    const headLen = Math.min(file.size, 65536);
    const headBuf = new Uint8Array(await file.slice(0, headLen).arrayBuffer());
    if (hasMotionPhotoSignature(headBuf)) {
      return true;
    }

    // For Samsung or vendor Motion Photos without XMP headers, inspect up to the last 16 MB
    const tailWindow = 16 * 1024 * 1024;
    const tailStart = Math.max(0, file.size - tailWindow);
    const tailBuf = new Uint8Array(await file.slice(tailStart).arrayBuffer());
    return hasMotionPhotoSignature(headBuf, tailBuf);
  } catch {
    return false;
  }
}

/**
 * Returns true if a post file / media item has a companion Live Photo motion video.
 */
export function isLivePhotoMedia(
  media?: { liveVideoUrl?: string | null; liveVideoKey?: string | null; fileType?: string } | null
): boolean {
  if (!media) return false;
  if (media.fileType === 'video' || media.fileType === 'audio' || media.fileType === 'pdf' || media.fileType === 'html') {
    return false;
  }
  return Boolean(media.liveVideoUrl || media.liveVideoKey);
}
