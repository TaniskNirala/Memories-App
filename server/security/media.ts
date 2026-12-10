import path from 'path';

/** MIME type for every extension we accept. Also used when serving, so browsers get a correct Content-Type. */
export const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jfif': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif', '.heic': 'image/heic', '.heif': 'image/heif', '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mkv': 'video/x-matroska', '.3gp': 'video/3gpp', '.3g2': 'video/3gpp2', '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg',
  '.ts': 'video/mp2t', '.mts': 'video/mp2t', '.m2ts': 'video/mp2t', '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac', '.amr': 'audio/amr',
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
  return m.startsWith('image/') && m !== 'image/svg+xml' ? true : m.startsWith('video/') || m.startsWith('audio/');
}
