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
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.3gp': 'video/3gpp',
  '.3g2': 'video/3gpp2',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.f4v': 'video/x-f4v',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.mpe': 'video/mpeg',
  '.ts': 'video/mp2t',
  '.mts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.ogv': 'video/ogg',
  '.vob': 'video/dvd',
  '.asf': 'video/x-ms-asf',
  '.divx': 'video/x-divx',
  '.rmvb': 'video/vnd.rn-realvideo',
  '.hevc': 'video/hevc',
  '.h265': 'video/hevc',

  // Audio formats
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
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
};

/** Only these extensions may be uploaded or served from the uploads area. No html/svg/js. */
export const ALLOWED_MEDIA_EXTENSIONS = new Set(Object.keys(MIME_BY_EXT));

export function isAllowedMediaName(name: string): boolean {
  return ALLOWED_MEDIA_EXTENSIONS.has(path.extname(name || '').toLowerCase());
}

/** Returns a safe, allow-listed extension (with dot) or the fallback. */
export function safeExtension(name: string | undefined, fallback = '.jpg'): string {
  const ext = path.extname(String(name || '')).toLowerCase();
  return ALLOWED_MEDIA_EXTENSIONS.has(ext) ? ext : fallback;
}

/** MIME type from a file name's extension, or undefined. */
export function mimeFromName(name: string | undefined): string | undefined {
  return MIME_BY_EXT[path.extname(String(name || '')).toLowerCase()];
}

export function isAllowedUploadMime(mime: string | undefined): boolean {
  const m = String(mime || '').toLowerCase();
  if (m === 'image/svg+xml' || m.includes('svg') || m.includes('html') || m.includes('javascript')) return false;
  return m.startsWith('image/') || m.startsWith('video/') || m.startsWith('audio/');
}

export function isAllowedImageUploadMime(mime: string | undefined): boolean {
  const m = String(mime || '').toLowerCase();
  if (m === 'image/svg+xml' || m.includes('svg') || m.includes('html') || m.includes('javascript')) return false;
  return m.startsWith('image/');
}
