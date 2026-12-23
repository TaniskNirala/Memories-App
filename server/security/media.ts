import path from 'path';

/** MIME type for every extension we accept. Also used when serving, so browsers get a correct Content-Type. */
export const MIME_BY_EXT: Record<string, string> = {
  // Standard & modern web images
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.jpe': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',

  // Apple / Samsung / Camera HEIF & HEVC stills, TIFF, BMP, PSD, JPEG 2000, JPEG XL, Camera RAW
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.hif': 'image/heif',
  '.heics': 'image/heic-sequence',
  '.heifs': 'image/heif-sequence',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.dng': 'image/x-adobe-dng',
  '.cr2': 'image/x-canon-cr2',
  '.cr3': 'image/x-canon-cr3',
  '.nef': 'image/x-nikon-nef',
  '.arw': 'image/x-sony-arw',
  '.orf': 'image/x-olympus-orf',
  '.rw2': 'image/x-panasonic-rw2',
  '.raf': 'image/x-fuji-raf',
  '.srw': 'image/x-samsung-srw',
  '.pef': 'image/x-pentax-pef',
  '.psd': 'image/vnd.adobe.photoshop',
  '.jp2': 'image/jp2',
  '.j2k': 'image/jp2',
  '.jxl': 'image/jxl',
  '.tga': 'image/x-tga',
  '.ppm': 'image/x-portable-pixmap',
  '.pgm': 'image/x-portable-graymap',
  '.pbm': 'image/x-portable-bitmap',

  // Video formats (web + camera/desktop/mobile containers)
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mp4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.qt': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.3gp': 'video/3gpp',
  '.3gpp': 'video/3gpp',
  '.3g2': 'video/3gpp2',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.f4v': 'video/x-f4v',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.mpe': 'video/mpeg',
  '.m2v': 'video/mpeg',
  '.ts': 'video/mp2t',
  '.mts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.mod': 'video/mpeg',
  '.tod': 'video/mp2t',
  '.ogv': 'video/ogg',
  '.ogm': 'video/ogg',
  '.vob': 'video/dvd',
  '.asf': 'video/x-ms-asf',
  '.divx': 'video/x-divx',
  '.rmvb': 'video/vnd.rn-realvideo',
  '.hevc': 'video/hevc',
  '.h265': 'video/hevc',

  // Audio formats
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.amr': 'audio/amr',
  '.wma': 'audio/x-ms-wma',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.caf': 'audio/x-caf',
  '.alac': 'audio/mp4',
  '.mka': 'audio/x-matroska',

  // Documents (HTML is always served under a strict sandbox CSP and previewed inside sandbox="")
  '.pdf': 'application/pdf',
  '.html': 'text/html',
  '.htm': 'text/html',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'video/mp4': '.mp4',
  'video/x-m4v': '.m4v',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'video/3gpp': '.3gp',
  'video/3gpp2': '.3g2',
  'video/x-msvideo': '.avi',
  'video/avi': '.avi',
  'video/msvideo': '.avi',
  'video/x-ms-wmv': '.wmv',
  'video/x-flv': '.flv',
  'video/mpeg': '.mpeg',
  'video/mp2t': '.ts',
  'video/ogg': '.ogv',
  'video/hevc': '.hevc',
  'video/h265': '.hevc',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'audio/amr': '.amr',
  'application/pdf': '.pdf',
  'text/html': '.html',
};

/** Active / executable extensions that are ALWAYS rejected even if paired with a spoofed media MIME type. */
const DANGEROUS_EXTENSIONS = new Set([
  '.xhtml', '.shtml', '.svg', '.svgz', '.xml', '.xsl', '.xslt',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.css', '.wasm',
  '.php', '.phtml', '.jsp', '.asp', '.aspx', '.cgi', '.pl', '.py', '.rb', '.sh', '.bash',
  '.exe', '.dll', '.bat', '.cmd', '.com', '.msi', '.scr', '.vbs', '.ps1', '.jar', '.swf',
]);

/** Only these extensions may be uploaded or served from the uploads area. No svg/xhtml/js/executables. */
export const ALLOWED_MEDIA_EXTENSIONS = new Set(Object.keys(MIME_BY_EXT));

/** Strips optional MIME parameters (e.g. `video/mp4; codecs="avc1"` -> `video/mp4`). */
export function normalizeMimeType(mime: string | undefined): string {
  return String(mime || '').split(';')[0].trim().toLowerCase();
}

export function isAllowedMediaName(name: string): boolean {
  return ALLOWED_MEDIA_EXTENSIONS.has(path.extname(name || '').toLowerCase());
}

/** True if the filename ends with an active/executable extension (except `.ts` which is MPEG-TS video when video MIME). */
export function isDangerousExtension(name: string, mime?: string): boolean {
  const ext = path.extname(name || '').toLowerCase();
  if (!ext) return false;
  // MPEG-TS camera videos use `.ts`; allow `.ts` when it's a video MIME or allow-listed media
  if (ext === '.ts' && (!mime || normalizeMimeType(mime).startsWith('video/'))) return false;
  return DANGEROUS_EXTENSIONS.has(ext);
}

export function isPdfMime(mime: string | undefined): boolean {
  return normalizeMimeType(mime) === 'application/pdf';
}

export function isHtmlMime(mime: string | undefined): boolean {
  return normalizeMimeType(mime) === 'text/html';
}

export function isDocumentMime(mime: string | undefined): boolean {
  return isPdfMime(mime) || isHtmlMime(mime);
}

export function isPdfName(name: string | undefined): boolean {
  const clean = String(name || '').split('?')[0].split('#')[0];
  return path.extname(clean).toLowerCase() === '.pdf';
}

export function isHtmlName(name: string | undefined): boolean {
  const clean = String(name || '').split('?')[0].split('#')[0];
  const ext = path.extname(clean).toLowerCase();
  return ext === '.html' || ext === '.htm';
}

export function isDocumentName(name: string | undefined): boolean {
  return isPdfName(name) || isHtmlName(name);
}

/** Maps a normalized MIME type to an allow-listed media extension. */
export function extFromMime(mime: string | undefined): string | undefined {
  const m = normalizeMimeType(mime);
  if (!m) return undefined;
  if (EXT_BY_MIME[m]) return EXT_BY_MIME[m];
  if (m.startsWith('video/')) return '.mp4';
  if (m.startsWith('audio/')) return '.mp3';
  if (m.startsWith('image/') && !m.includes('svg')) return '.jpg';
  return undefined;
}

/** Returns a safe, allow-listed extension (with dot) or the fallback. */
export function safeExtension(name: string | undefined, fallback = '.jpg'): string {
  const ext = path.extname(String(name || '')).toLowerCase();
  return ALLOWED_MEDIA_EXTENSIONS.has(ext) ? ext : fallback;
}

/**
 * Resolves a safe, allow-listed extension using the filename first, then the MIME type
 * (prevents extensionless Android/iOS videos like `1000042` with `video/mp4` from becoming `.bin` or `.jpg`).
 */
export function safeExtensionForUpload(
  name: string | undefined,
  mime: string | undefined,
  fallback = '.jpg'
): string {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (ALLOWED_MEDIA_EXTENSIONS.has(ext)) return ext;
  return extFromMime(mime) || fallback;
}

/** MIME type from a file name's extension, or undefined. */
export function mimeFromName(name: string | undefined): string | undefined {
  return MIME_BY_EXT[path.extname(String(name || '')).toLowerCase()];
}

export function isAllowedUploadMime(mime: string | undefined): boolean {
  const m = normalizeMimeType(mime);
  if (m === 'image/svg+xml' || m.includes('svg') || m.includes('javascript') || m.includes('xhtml')) return false;
  return m.startsWith('image/') || m.startsWith('video/') || m.startsWith('audio/') || m === 'application/pdf' || m === 'text/html';
}

export function isAllowedImageUploadMime(mime: string | undefined): boolean {
  const m = normalizeMimeType(mime);
  if (m === 'image/svg+xml' || m.includes('svg') || m.includes('html') || m.includes('javascript')) return false;
  return m.startsWith('image/');
}
