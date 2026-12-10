/**
 * Media compatibility helpers.
 *
 * Browsers only render a handful of image formats (JPEG, PNG, WebP, GIF, AVIF, BMP, SVG).
 * Phones often produce HEIC/HEIF (iPhone, many Android), and some files arrive with an
 * empty `File.type` (Windows / Android pickers). Both cases used to upload fine but then
 * never display. These helpers fix that on the way in, and repair old uploads on the way out.
 */

const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp', heic: 'image/heic', heif: 'image/heif',
  tif: 'image/tiff', tiff: 'image/tiff', dng: 'image/x-adobe-dng',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mkv: 'video/x-matroska', '3gp': 'video/3gpp', '3g2': 'video/3gpp2', avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv', flv: 'video/x-flv', mpg: 'video/mpeg', mpeg: 'video/mpeg', ts: 'video/mp2t',
  mts: 'video/mp2t', m2ts: 'video/mp2t', ogv: 'video/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg',
  oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', amr: 'audio/amr',
};

/** Image types every modern browser can draw natively. */
const WEB_SAFE_IMAGES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/bmp']);

export function extOf(name: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

/** Best-guess MIME type, filling in what the browser left blank. */
export function guessMime(file: File): string {
  const t = (file.type || '').toLowerCase();
  if (t && t !== 'application/octet-stream') return t;
  return EXT_MIME[extOf(file.name)] || '';
}

export function isMediaFile(file: File): boolean {
  const t = guessMime(file);
  return t.startsWith('image/') || t.startsWith('video/') || t.startsWith('audio/');
}

function isHeicBytes(buf: ArrayBuffer): boolean {
  const b = new Uint8Array(buf.slice(0, 32));
  if (b.length < 12) return false;
  const box = String.fromCharCode(b[4], b[5], b[6], b[7]);
  if (box !== 'ftyp') return false;
  const brand = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase();
  return ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand);
}

let heic2anyPromise: Promise<any> | null = null;
function loadHeic2any() {
  heic2anyPromise ??= import('heic2any').then((m: any) => m.default || m);
  return heic2anyPromise;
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

/** Converts any image blob the browser cannot show (HEIC, HEIF, TIFF…) to JPEG. */
export async function convertToJpeg(blob: Blob): Promise<Blob | null> {
  // Safari can decode HEIC natively; try that first (fast, no extra code).
  const native = await drawToJpeg(blob);
  if (native) return native;
  try {
    const heic2any = await loadHeic2any();
    const out = await heic2any({ blob, toType: 'image/jpeg', quality: 0.92 });
    return Array.isArray(out) ? out[0] : out;
  } catch (err) {
    console.warn('Image conversion failed', err);
    return null;
  }
}

/**
 * Returns a File that every browser can display:
 *  - fills in a missing MIME type from the extension
 *  - converts HEIC / HEIF / TIFF photos to JPEG
 * Videos and audio are passed through (the server converts unplayable videos).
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
 * Repairs images that were uploaded before conversion existed (e.g. old HEIC photos).
 * When any <img> fails to load, fetch its bytes; if they are HEIC, convert in the
 * browser and swap in the JPEG. Runs once per URL and is cached.
 */
export function installImageFallback(): void {
  if (typeof window === 'undefined') return;
  const cache = new Map<string, Promise<string | null>>();

  const repair = (src: string) => {
    let p = cache.get(src);
    if (!p) {
      p = (async () => {
        try {
          const res = await fetch(src, { credentials: 'include' });
          if (!res.ok) return null;
          const buf = await res.arrayBuffer();
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          const looksHeic = isHeicBytes(buf) || ct.includes('heic') || ct.includes('heif') || ct.includes('tiff');
          const blob = new Blob([buf], { type: looksHeic ? 'image/heic' : ct || 'image/jpeg' });
          // Fixes wrong/missing Content-Type too: a blob URL is drawn regardless of server headers.
          if (!looksHeic) return URL.createObjectURL(blob);
          const jpeg = await convertToJpeg(blob);
          return jpeg ? URL.createObjectURL(jpeg) : null;
        } catch {
          return null;
        }
      })();
      cache.set(src, p);
    }
    return p;
  };

  window.addEventListener(
    'error',
    (ev) => {
      const el = ev.target as HTMLImageElement | null;
      if (!el || el.tagName !== 'IMG') return;
      const src = el.currentSrc || el.src;
      if (!src || src.startsWith('blob:') || src.startsWith('data:') || el.dataset.compatTried) return;
      el.dataset.compatTried = '1';
      repair(src).then((fixed) => {
        if (fixed) {
          el.removeAttribute('srcset');
          el.src = fixed;
        }
      });
    },
    true // capture: <img> error events don't bubble
  );
}
