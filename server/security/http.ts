import type { Request, Response, NextFunction } from 'express';
import path from 'path';
import { isPdfName, isPdfMime, isHtmlName, isHtmlMime } from './media.ts';

const isProd = () => process.env.NODE_ENV === 'production';

function parseList(v?: string): string[] {
  return (v || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function allowedOrigins(): Set<string> {
  const set = new Set(parseList(process.env.ALLOWED_ORIGINS));
  if (process.env.APP_URL) {
    try {
      set.add(new URL(process.env.APP_URL).origin);
    } catch {}
  }
  return set;
}

/** Strict CORS: only same-origin or explicitly allow-listed origins get credentialed access. */
export function corsMiddleware(req: Request, res: Response, next: NextFunction) {
  const origin = req.headers.origin;
  res.vary('Origin');

  if (origin) {
    let allowed = false;
    try {
      const host = new URL(origin).host;
      allowed = host === req.headers.host || allowedOrigins().has(origin);
    } catch {
      allowed = false;
    }

    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Accept');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length, Content-Disposition');
    } else if (req.method === 'OPTIONS') {
      return res.sendStatus(403);
    } else if (req.method !== 'GET' && req.method !== 'HEAD') {
      // Cross-site state-changing request from an unknown origin: refuse outright
      return res.status(403).json({ error: 'Origin not allowed' });
    }
  }

  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

/** helmet-style security headers without adding a dependency. */
export function securityHeaders(req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');

  const frameAncestors = parseList(process.env.FRAME_ANCESTORS);
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  const isDevPreviewHost = !isProd() && (host.endsWith('.run.app') || host.endsWith('.googleusercontent.com'));
  if (frameAncestors.length === 0 && !isDevPreviewHost) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }

  if (isProd()) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    // CSP is production-only: the Vite dev server injects inline scripts for HMR
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' data: https://fonts.gstatic.com",
        "img-src 'self' data: blob:",
        "media-src 'self' data: blob:",
        "frame-src 'self' blob:",
        "connect-src 'self'",
        "worker-src 'self' blob:",
        "manifest-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        `frame-ancestors ${["'self'", ...frameAncestors].join(' ')}`,
      ].join('; ')
    );
  }
  next();
}

/** Headers for user-uploaded content (including HTML): it may never execute scripts in our origin. */
export function setUntrustedContentHeaders(res: Response) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

/**
 * Headers for user-uploaded PDFs: keep nosniff and same-origin resource policy,
 * while omitting the CSP `sandbox` directive so built-in browser PDF viewers can render inline.
 */
export function setPdfContentHeaders(res: Response) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.removeHeader('Content-Security-Policy');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

/**
 * Headers for interactive previews of user-uploaded HTML sites (`?sandbox=1`).
 * Runs inside a unique opaque (`null`) origin via CSP `sandbox` WITHOUT `allow-same-origin`
 * or `allow-top-navigation`, so scripts/forms/UI work while staying completely isolated from
 * Nest's cookies, session, API, storage, and parent DOM (even in production or a new tab).
 */
export function setInteractiveHtmlContentHeaders(res: Response) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    [
      'sandbox allow-scripts allow-forms allow-modals allow-popups',
      "default-src data: blob: https: 'unsafe-inline' 'unsafe-eval'",
      'img-src data: blob: https: http:',
      'font-src data: blob: https:',
      "style-src data: blob: https: 'unsafe-inline'",
      "script-src data: blob: https: 'unsafe-inline' 'unsafe-eval'",
      'media-src data: blob: https:',
      'connect-src https: wss:',
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
    ].join('; ')
  );
}

/** True when requesting an HTML file for isolated interactive preview (never for downloads). */
export function isInteractiveHtmlRequest(req: Request): boolean {
  const v = String(req.query?.sandbox || '').trim().toLowerCase();
  return (v === '1' || v === 'true') && !isDownloadRequest(req);
}

/** Picks safe response headers based on filename or MIME type. */
export function setContentHeadersForMedia(
  res: Response,
  nameOrMime?: string,
  options?: { interactiveHtml?: boolean }
) {
  if (nameOrMime && (isPdfName(nameOrMime) || isPdfMime(nameOrMime))) {
    setPdfContentHeaders(res);
  } else if (options?.interactiveHtml && nameOrMime && (isHtmlName(nameOrMime) || isHtmlMime(nameOrMime))) {
    setInteractiveHtmlContentHeaders(res);
  } else {
    setUntrustedContentHeaders(res);
  }
}

export function isDownloadRequest(req: Request): boolean {
  const v = String(req.query?.download || '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

export function sanitizeDownloadFileName(raw: string | undefined, fallback = 'download'): string {
  const base = path.basename(String(raw || '').trim());
  const cleaned = base
    .replace(/[\r\n\0"\\<>:|?*]+/g, '')
    .replace(/[^\x20-\x7E]/g, '_')
    .trim();
  const safe = cleaned.replace(/^\.+/, '').slice(0, 150);
  return safe || fallback;
}

export function formatContentDisposition(
  disposition: 'inline' | 'attachment',
  fileName?: string
): string {
  if (!fileName) return disposition;
  const ascii = sanitizeDownloadFileName(fileName, 'download');
  const utf8 = encodeURIComponent(path.basename(fileName).replace(/[\r\n\0]+/g, '').slice(0, 150) || ascii);
  if (disposition === 'attachment') {
    return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
  }
  return `inline; filename*=UTF-8''${utf8}`;
}

export function resolveDownloadDisposition(
  req: Request,
  fallbackName?: string
): { disposition: 'inline' | 'attachment'; header: string } {
  const download = isDownloadRequest(req);
  const queryName = typeof req.query?.name === 'string' && req.query.name.trim() ? req.query.name.trim() : undefined;
  const fileName = download ? queryName || fallbackName : fallbackName;
  const disposition: 'inline' | 'attachment' = download ? 'attachment' : 'inline';
  return {
    disposition,
    header: formatContentDisposition(disposition, fileName),
  };
}

export function getAppBaseUrl(req: Request): string {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}`;
}
