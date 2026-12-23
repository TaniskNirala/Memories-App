import { isVideoMedia, isAudioMedia, type MediaLike } from './videoThumbnail.ts';

const PDF_EXT_RE = /\.pdf(\?|#|$)/i;
const HTML_EXT_RE = /\.(html|htm)(\?|#|$)/i;

export type MediaKind = 'photo' | 'video' | 'audio' | 'pdf' | 'html';

export function isPdfMedia(media?: MediaLike | null): boolean {
  if (!media) return false;
  if (media.fileType === 'pdf') return true;
  const mime = (media.mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime === 'application/pdf') return true;
  if (media.storageKey && PDF_EXT_RE.test(media.storageKey)) return true;
  if (media.viewUrl && PDF_EXT_RE.test(media.viewUrl)) return true;
  return false;
}

export function isHtmlMedia(media?: MediaLike | null): boolean {
  if (!media) return false;
  if (media.fileType === 'html') return true;
  const mime = (media.mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime === 'text/html') return true;
  if (media.storageKey && HTML_EXT_RE.test(media.storageKey)) return true;
  if (media.viewUrl && HTML_EXT_RE.test(media.viewUrl)) return true;
  return false;
}

export function isDocumentMedia(media?: MediaLike | null): boolean {
  return isPdfMedia(media) || isHtmlMedia(media);
}

export function getMediaKind(media?: MediaLike | null): MediaKind {
  if (isVideoMedia(media)) return 'video';
  if (isAudioMedia(media)) return 'audio';
  if (isPdfMedia(media)) return 'pdf';
  if (isHtmlMedia(media)) return 'html';
  return 'photo';
}

export function getMediaNoun(media?: MediaLike | null): string {
  switch (getMediaKind(media)) {
    case 'video':
      return 'Video';
    case 'audio':
      return 'Audio';
    case 'pdf':
      return 'PDF';
    case 'html':
      return 'HTML';
    default:
      return 'Photo';
  }
}

export function getMediaDisplayName(media?: MediaLike | null, fallback = 'File'): string {
  const raw = media?.storageKey || media?.viewUrl || '';
  if (!raw) return fallback;
  const withoutQuery = raw.split('?')[0].split('#')[0];
  const segment = withoutQuery.split('/').pop() || '';
  try {
    const decoded = decodeURIComponent(segment);
    // Strip leading `<timestamp>_<uuid>_` upload prefix when present for cleaner display
    const cleaned = decoded.replace(/^\d{10,}_[0-9a-f-]{16,}_?/i, '').trim();
    const stem = cleaned.replace(/\.[^.]+$/, '').trim();
    if (!cleaned || cleaned.startsWith('.') || !stem || /^[0-9a-f-]{20,}$/i.test(stem)) {
      return fallback;
    }
    return cleaned;
  } catch {
    return segment || fallback;
  }
}

const DEFAULT_EXT_BY_KIND: Record<MediaKind, string> = {
  photo: '.jpg',
  video: '.mp4',
  audio: '.mp3',
  pdf: '.pdf',
  html: '.html',
};

const EXT_FROM_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'application/pdf': '.pdf',
  'text/html': '.html',
};

function sanitizeBaseName(raw: string): string {
  return raw
    .replace(/[\r\n\0<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

/**
 * Produces a clean, safe download filename preserving original extension when available.
 */
export function deriveDownloadFilename(
  media?: MediaLike | null,
  caption?: string,
  index?: number
): string {
  const kind = getMediaKind(media);
  const rawName = getMediaDisplayName(media, '');
  const rawSource = (media?.storageKey || media?.viewUrl || '').split('?')[0].split('#')[0];
  const extMatch = /\.([a-z0-9]{1,8})$/i.exec(rawName || rawSource);
  const mime = (media?.mimeType || '').split(';')[0].trim().toLowerCase();
  const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : EXT_FROM_MIME[mime] || DEFAULT_EXT_BY_KIND[kind];

  const captionClean = caption ? sanitizeBaseName(caption) : '';
  const suffix = typeof index === 'number' && index >= 0 ? `_${index + 1}` : '';

  if (captionClean) {
    return `${captionClean}${suffix}${ext}`;
  }
  if (rawName && !/^[0-9a-f-]{20,}$/i.test(rawName.replace(/\.[^.]+$/, ''))) {
    const base = sanitizeBaseName(rawName.replace(/\.[^.]+$/, ''));
    if (base) return `${base}${ext}`;
  }
  return `${getMediaNoun(media).toLowerCase()}${suffix || '_file'}${ext}`;
}

/**
 * Appends `download=1` (and optional safe `name`) so the server responds with
 * `Content-Disposition: attachment` for direct streaming downloads.
 */
export function withDownloadParam(url: string, fileName?: string, origin = 'http://localhost'): string {
  if (!url || url.startsWith('blob:') || url.startsWith('data:')) return url;
  const isRelative = !/^https?:\/\//i.test(url);
  try {
    const parsed = new URL(url, origin);
    parsed.searchParams.set('download', '1');
    if (fileName) parsed.searchParams.set('name', fileName);
    return isRelative ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString();
  } catch {
    const sep = url.includes('?') ? '&' : '?';
    const nameParam = fileName ? `&name=${encodeURIComponent(fileName)}` : '';
    return `${url}${sep}download=1${nameParam}`;
  }
}

/**
 * Appends `sandbox=1` so the server responds with an isolated interactive sandbox CSP
 * (`sandbox allow-scripts ...` without `allow-same-origin` or `allow-top-navigation`).
 */
export function withSandboxPreviewParam(url: string, origin = 'http://localhost'): string {
  if (!url || url.startsWith('blob:') || url.startsWith('data:')) return url;
  const isRelative = !/^https?:\/\//i.test(url);
  try {
    const parsed = new URL(url, origin);
    parsed.searchParams.delete('download');
    parsed.searchParams.set('sandbox', '1');
    return isRelative ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString();
  } catch {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}sandbox=1`;
  }
}

export function isSameOriginMediaUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith('/')) return true;
  if (typeof window === 'undefined') return false;
  try {
    return new URL(url, window.location.origin).origin === window.location.origin;
  } catch {
    return false;
  }
}
