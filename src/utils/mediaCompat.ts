/**
 * Media compatibility helpers.
 *
 * Browsers only render a handful of image & video formats natively. Phones and cameras produce
 * HEIC/HEIF/HIF, TIFF, Camera RAW (DNG/CR2/CR3/NEF/ARW…), HEVC .mov, MKV, AVI, AMR, etc.,
 * and some pickers leave `File.type` empty.
 *
 * These helpers:
 *  - accept every photo, RAW, video, and audio format on upload
 *  - request lightweight server JPEG previews for non-web images before upload
 *  - detect when a file will need server conversion (so UI can show a conversion progress bar)
 *  - automatically self-heal already-uploaded images & videos via `?compat=1`
 */

const EXT_MIME: Record<string, string> = {
  // Standard & modern web images
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', jpe: 'image/jpeg',
  png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', ico: 'image/x-icon',

  // Non-web / phone / camera images & RAW
  heic: 'image/heic', heif: 'image/heif', hif: 'image/heif', heics: 'image/heic-sequence', heifs: 'image/heif-sequence',
  bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
  dng: 'image/x-adobe-dng', cr2: 'image/x-canon-cr2', cr3: 'image/x-canon-cr3',
  nef: 'image/x-nikon-nef', arw: 'image/x-sony-arw', orf: 'image/x-olympus-orf',
  rw2: 'image/x-panasonic-rw2', raf: 'image/x-fuji-raf', srw: 'image/x-samsung-srw', pef: 'image/x-pentax-pef',
  psd: 'image/vnd.adobe.photoshop', jp2: 'image/jp2', j2k: 'image/jp2', jxl: 'image/jxl',
  tga: 'image/x-tga', ppm: 'image/x-portable-pixmap', pgm: 'image/x-portable-graymap', pbm: 'image/x-portable-bitmap',

  // Video
  mp4: 'video/mp4', m4v: 'video/mp4', mp4v: 'video/mp4', mov: 'video/quicktime', qt: 'video/quicktime', webm: 'video/webm',
  mkv: 'video/x-matroska', '3gp': 'video/3gpp', '3gpp': 'video/3gpp', '3g2': 'video/3gpp2', avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv', flv: 'video/x-flv', f4v: 'video/x-f4v',
  mpg: 'video/mpeg', mpeg: 'video/mpeg', mpe: 'video/mpeg', m2v: 'video/mpeg', mod: 'video/mpeg',
  ts: 'video/mp2t', mts: 'video/mp2t', m2ts: 'video/mp2t', tod: 'video/mp2t', ogv: 'video/ogg', ogm: 'video/ogg',
  vob: 'video/dvd', asf: 'video/x-ms-asf', divx: 'video/x-divx', rmvb: 'video/vnd.rn-realvideo',
  hevc: 'video/hevc', h265: 'video/hevc',

  // Audio
  mp3: 'audio/mpeg', m4a: 'audio/mp4', m4b: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
  ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
  amr: 'audio/amr', wma: 'audio/x-ms-wma', aiff: 'audio/aiff', aif: 'audio/aiff',
  caf: 'audio/x-caf', alac: 'audio/mp4', mka: 'audio/x-matroska',

  // Documents
  pdf: 'application/pdf', html: 'text/html', htm: 'text/html',
};

/** Accept string for file pickers covering every supported image, RAW, video, audio, PDF, and HTML format. */
export const ALL_MEDIA_ACCEPT =
  'image/*,video/*,audio/*,.heic,.heif,.hif,.heics,.heifs,.tif,.tiff,.bmp,.avif,.dng,.cr2,.cr3,.nef,.arw,.orf,.rw2,.raf,.srw,.pef,.psd,.jp2,.j2k,.jxl,.mkv,.avi,.mov,.qt,.wmv,.flv,.f4v,.3gp,.3gpp,.3g2,.mpg,.mpeg,.m2v,.ts,.mts,.m2ts,.ogv,.ogm,.vob,.asf,.hevc,.h265,.mp4v,.mod,.tod,.amr,.wma,.aiff,.aif,.caf,.flac,.opus,.m4a,.m4b,.ogg,.pdf,.html,.htm,application/pdf,text/html';

/** Image types every modern browser can draw natively. */
const WEB_SAFE_IMAGES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);

const NON_WEB_VIDEO_EXTS = new Set([
  'mov', 'qt', 'mkv', 'avi', 'wmv', 'flv', 'f4v', '3gp', '3gpp', '3g2', 'mpg', 'mpeg', 'mpe', 'm2v', 'ts', 'mts', 'm2ts', 'ogv', 'ogm', 'vob', 'asf', 'divx', 'rmvb', 'hevc', 'h265', 'mod', 'tod', 'mp4v',
]);

const NON_WEB_AUDIO_EXTS = new Set(['amr', 'wma', 'aiff', 'aif', 'caf', 'mka']);

export function extOf(name: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

/** Best-guess MIME type, filling in what the browser left blank and stripping MIME parameters. */
export function guessMime(file: File): string {
  const t = (file.type || '').split(';')[0].trim().toLowerCase();
  if (t && t !== 'application/octet-stream') return t;
  return EXT_MIME[extOf(file.name)] || '';
}

export function isMediaFile(file: File): boolean {
  const t = guessMime(file);
  if (t === 'image/svg+xml' || t.includes('svg') || t.includes('xhtml')) return false;
  return (
    t.startsWith('image/') ||
    t.startsWith('video/') ||
    t.startsWith('audio/') ||
    t === 'application/pdf' ||
    t === 'text/html'
  );
}

/** Returns true when a selected file will be converted on the server (HEIC/TIFF/RAW/MKV/MOV/AVI/AMR…). */
export function willNeedServerConversion(file: File): boolean {
  const mime = guessMime(file);
  const ext = extOf(file.name);
  if (mime.startsWith('image/')) return !WEB_SAFE_IMAGES.has(mime);
  if (mime.startsWith('video/')) return NON_WEB_VIDEO_EXTS.has(ext) || mime === 'video/quicktime' || mime === 'video/hevc';
  if (mime.startsWith('audio/')) return NON_WEB_AUDIO_EXTS.has(ext);
  return false;
}

/** Returns true when a selected photo needs a server-generated JPEG preview in Chrome/Firefox/Edge. */
export function needsServerPreview(file: File): boolean {
  const mime = guessMime(file);
  return mime.startsWith('image/') && !WEB_SAFE_IMAGES.has(mime);
}

/** Asks the server to render a small JPEG preview for HEIC/TIFF/RAW files before upload. */
export async function fetchServerPreviewUrl(file: File): Promise<string | null> {
  try {
    const fd = new FormData();
    fd.append('file', file, file.name);
    const res = await fetch('/api/posts/preview-media', {
      method: 'POST',
      credentials: 'include',
      body: fd,
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob || blob.size < 32) return null;
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

/** Appends `compat=1` to a media URL so the server converts any incompatible image/video/audio on the fly. */
export function withCompatParam(url: string): string {
  if (!url || url.startsWith('blob:') || url.startsWith('data:')) return url;
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.searchParams.get('compat') === '1') return url;
    parsed.searchParams.set('compat', '1');
    return parsed.origin === window.location.origin
      ? `${parsed.pathname}${parsed.search}${parsed.hash}`
      : parsed.toString();
  } catch {
    return url.includes('?') ? `${url}&compat=1` : `${url}?compat=1`;
  }
}

/** Returns true if a URL already points at a non-web format that the server converts on the fly. */
export function isNonWebMediaUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /\.(heic|heif|hif|tif|tiff|bmp|dng|cr2|cr3|nef|arw|orf|rw2|raf|psd|jp2|jxl|mkv|avi|wmv|flv|3gp|3gpp|3g2|mpg|mpeg|m2v|ts|mts|m2ts|ogv|ogm|vob|asf|hevc|h265|qt|mod|tod|mp4v|amr|wma|aiff|aif|caf)([?&#]|$)/i.test(
    decodeURIComponent(url)
  );
}

async function drawToJpeg(source: Blob): Promise<Blob | null> {
  try {
    const bmp = await createImageBitmap(source);
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext('2d')?.drawImage(bmp, 0, 0);
    bmp.close?.();
    return await new Promise((res) => canvas.toBlob((b) => res(b), 'image/jpeg', 0.92));
  } catch {
    return null;
  }
}

/**
 * Converts an image blob to JPEG when the browser itself can decode it (e.g., Safari decodes HEIC).
 * Otherwise returns null and the server converts it seamlessly on upload.
 */
export async function convertToJpeg(blob: Blob): Promise<Blob | null> {
  return drawToJpeg(blob);
}

/**
 * Normalizes a File on selection:
 *  - fills in a missing MIME type from the extension
 *  - converts non-web images to JPEG in browsers that support native decoding (Safari)
 *  - passes everything else cleanly to the server conversion pipeline
 */
export async function normalizeMediaFile(file: File): Promise<File> {
  const mime = guessMime(file);
  if (!mime) return file;

  if (mime.startsWith('image/') && !WEB_SAFE_IMAGES.has(mime)) {
    const jpeg = await convertToJpeg(file);
    if (jpeg) {
      const name = file.name.replace(/\.[^.]+$/, '') + '.jpg';
      return new File([jpeg], name, { type: 'image/jpeg', lastModified: file.lastModified });
    }
  }

  if (mime !== file.type) {
    return new File([file], file.name, { type: mime, lastModified: file.lastModified });
  }
  return file;
}

export async function normalizeMediaFiles(files: File[]): Promise<File[]> {
  const media = files.filter(isMediaFile);
  return Promise.all(media.map((f) => normalizeMediaFile(f).catch(() => f)));
}

/**
 * Switches a `<video>` element to the server's on-the-fly MP4 transcoding endpoint (`?compat=1`)
 * whenever the browser fails to play it OR loads an HEVC video with a black screen (`videoWidth === 0`).
 * Returns true if it triggered a compat reload.
 */
export function triggerVideoCompatFallback(videoEl: HTMLVideoElement): boolean {
  if (!videoEl || videoEl.dataset.compatVideoTried === '1') return false;
  const src = videoEl.currentSrc || videoEl.getAttribute('src') || '';
  if (!src || src.startsWith('blob:') || src.startsWith('data:')) return false;
  const compatUrl = withCompatParam(src);
  if (compatUrl === src) return false;
  videoEl.dataset.compatVideoTried = '1';
  const wasPlaying = !videoEl.paused;
  videoEl.src = compatUrl;
  videoEl.load();
  if (wasPlaying) {
    videoEl.play().catch(() => {});
  }
  return true;
}

/**
 * Global self-healing fallback for ANY `<img>` or `<video>` on the page.
 *
 * - If an `<img>` fails to decode (e.g., old HEIC/HEIF/TIFF/RAW/CMYK/AVIF file or transient server hiccup),
 *   requests `?compat=1` from the server so the server converts it to standard sRGB JPEG and caches it.
 * - If a `<video>` fails to decode (e.g., HEVC `.mov`/`.mp4`, `.mkv`, `.avi`), switches to `?compat=1`
 *   so the server transcodes & streams H.264/AAC MP4.
 */
export function installImageFallback(): void {
  if (typeof window === 'undefined') return;
  const cache = new Map<string, Promise<string | null>>();

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const fetchWithRetry = async (src: string): Promise<globalThis.Response | null> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(800 * 2 ** (attempt - 1));
      try {
        const res = await fetch(src, { credentials: 'include', cache: 'no-store' });
        if (res.ok) return res;
        if (res.status === 401 || res.status === 403 || res.status === 404) return null;
      } catch {
        // network error: retry
      }
    }
    return null;
  };

  const repairImage = (src: string) => {
    const compatSrc = withCompatParam(src);
    let p = cache.get(compatSrc);
    if (!p) {
      p = (async () => {
        try {
          const res = await fetchWithRetry(compatSrc);
          if (!res) return null;
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('svg') || ct.includes('html') || ct.includes('json')) return null;
          const blob = await res.blob();
          if (!blob || blob.size < 32) return null;
          return URL.createObjectURL(blob);
        } catch {
          return null;
        }
      })();
      cache.set(compatSrc, p);
      p.then((v) => {
        if (!v) cache.delete(compatSrc);
      });
    }
    return p;
  };

  window.addEventListener(
    'error',
    (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;

      if (target.tagName === 'IMG') {
        const el = target as HTMLImageElement;
        const src = el.currentSrc || el.src;
        if (!src || src.startsWith('blob:') || src.startsWith('data:') || el.dataset.compatTried) return;
        // Let components with custom multi-stage handlers defer to ?compat=1 first
        el.dataset.compatTried = '1';
        repairImage(src).then((fixed) => {
          if (fixed) {
            el.removeAttribute('srcset');
            el.src = fixed;
          }
        });
      } else if (target.tagName === 'VIDEO') {
        triggerVideoCompatFallback(target as HTMLVideoElement);
      }
    },
    true // capture: media error events don't bubble
  );
}
