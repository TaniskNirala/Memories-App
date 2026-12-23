import type { MediaLike } from './videoThumbnail.ts';
import {
  deriveDownloadFilename,
  getMediaKind,
  isSameOriginMediaUrl,
  withDownloadParam,
} from './mediaTypes.ts';

function triggerAnchorDownload(href: string, fileName: string): void {
  const a = document.createElement('a');
  a.href = href;
  a.download = fileName;
  a.rel = 'noopener noreferrer';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    try {
      a.remove();
    } catch {}
  }, 150);
}

/**
 * Downloads the currently viewed media item reliably:
 * - Same-origin server URLs stream straight to disk using `?download=1` (`Content-Disposition: attachment`),
 *   so even multi-GB videos never buffer in browser RAM.
 * - Cross-origin / blob / data URLs fall back to blob fetch + `<a download>`.
 */
export async function downloadMediaFile(
  media: MediaLike,
  caption?: string,
  index?: number
): Promise<{ ok: boolean; fileName: string; message: string }> {
  const url = media.viewUrl || media.thumbUrl || '';
  const fileName = deriveDownloadFilename(media, caption, index);
  if (!url) {
    return { ok: false, fileName, message: 'No downloadable URL available' };
  }

  try {
    if (url.startsWith('blob:') || url.startsWith('data:')) {
      triggerAnchorDownload(url, fileName);
      return { ok: true, fileName, message: `Downloading ${fileName}` };
    }

    if (isSameOriginMediaUrl(url)) {
      const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
      const dlUrl = withDownloadParam(url, fileName, origin);
      triggerAnchorDownload(dlUrl, fileName);
      return { ok: true, fileName, message: `Downloading ${fileName}` };
    }

    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    triggerAnchorDownload(objUrl, fileName);
    setTimeout(() => URL.revokeObjectURL(objUrl), 30000);
    return { ok: true, fileName, message: `Downloading ${fileName}` };
  } catch {
    return { ok: false, fileName, message: 'Could not download file' };
  }
}

async function convertBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = 'anonymous';
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed'));
      el.src = objectUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');
    ctx.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!pngBlob) throw new Error('PNG encoding failed');
    return pngBlob;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function copyTextSafe(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to textarea copy
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * Copies the viewed item to clipboard:
 * - Photos: copies the image binary (PNG via ClipboardItem), falling back to copying the direct link.
 * - HTML files: copies the raw HTML source text, falling back to the link.
 * - Videos, audio, PDFs: copies the shareable direct link.
 */
export async function copyMediaToClipboard(
  media: MediaLike,
  options?: { htmlText?: string | null }
): Promise<{ ok: boolean; mode: 'image' | 'html' | 'link'; message: string }> {
  const url = media.viewUrl || media.thumbUrl || '';
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const absoluteUrl = (() => {
    if (!url) return '';
    try {
      return new URL(url, origin || 'http://localhost').toString();
    } catch {
      return url;
    }
  })();

  const kind = getMediaKind(media);

  if (kind === 'photo' && url && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      const res = await fetch(url, { credentials: 'include' });
      if (res.ok) {
        const rawBlob = await res.blob();
        const pngBlob = await convertBlobToPng(rawBlob);
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
        return { ok: true, mode: 'image', message: 'Image copied to clipboard' };
      }
    } catch {
      // Fall back to copying direct link when browser blocks binary clipboard writes
    }
  }

  if (kind === 'html') {
    let text = options?.htmlText ?? null;
    if (text === null && url) {
      try {
        const res = await fetch(url, { credentials: 'include' });
        if (res.ok) text = await res.text();
      } catch {
        text = null;
      }
    }
    if (text !== null) {
      const ok = await copyTextSafe(text);
      if (ok) return { ok: true, mode: 'html', message: 'HTML source copied' };
    }
  }

  if (absoluteUrl) {
    const ok = await copyTextSafe(absoluteUrl);
    if (ok) return { ok: true, mode: 'link', message: 'Link copied' };
  }

  return { ok: false, mode: 'link', message: 'Could not copy to clipboard' };
}
