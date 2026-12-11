import crypto from 'crypto';
import type { Request, Response } from 'express';
import { run } from '../db.ts';
import { hashToken } from './tokens.ts';

export const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days, renewed while the user is active
export const SESSION_RENEW_BELOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface CookiePolicy {
  sameSite: 'lax' | 'strict' | 'none';
  secure: boolean;
  partitioned: boolean;
}

export function resolveCookieOptions(
  req?: { secure?: boolean; headers?: Record<string, string | string[] | undefined> },
  env: NodeJS.ProcessEnv = process.env
): CookiePolicy {
  const explicit = String(env.COOKIE_SAMESITE || '').trim().toLowerCase();
  const hdrs = req?.headers || {};
  const rawHost = String(hdrs['x-forwarded-host'] || hdrs.host || '').split(',')[0].trim();
  const host = rawHost.split(':')[0].toLowerCase();
  const origin = String(hdrs.origin || '').toLowerCase();
  const referer = String(hdrs.referer || '').toLowerCase();
  const fwdProto = String(hdrs['x-forwarded-proto'] || '').toLowerCase();
  const isCloudPreviewHost =
    host.endsWith('.run.app') ||
    host.endsWith('.googleusercontent.com');
  const isHttps =
    Boolean(req?.secure) ||
    fwdProto.split(',')[0].trim() === 'https' ||
    origin.startsWith('https://') ||
    referer.startsWith('https://') ||
    isCloudPreviewHost;

  const secFetchDest = String(hdrs['sec-fetch-dest'] || '').toLowerCase();
  const secFetchSite = String(hdrs['sec-fetch-site'] || '').toLowerCase();
  const isEmbeddedHttps =
    isHttps &&
    (isCloudPreviewHost ||
      secFetchDest === 'iframe' ||
      secFetchSite === 'cross-site');

  // Inside non-production cross-site HTTPS preview iframes (such as AI Studio's *.run.app),
  // browsers silently drop SameSite=Lax cookies even if COOKIE_SAMESITE=lax was inherited
  // from a template env. Always use SameSite=None; Secure; Partitioned (CHIPS) for the preview
  // host so sign-in and uploads work reliably without manual env edits.
  if (env.NODE_ENV !== 'production' && isEmbeddedHttps && explicit !== 'strict') {
    return { sameSite: 'none', secure: true, partitioned: true };
  }

  if (explicit === 'strict' || explicit === 'none' || explicit === 'lax') {
    const secure = explicit === 'none' || env.NODE_ENV === 'production' || isHttps;
    return {
      sameSite: explicit,
      secure,
      partitioned: explicit === 'none' && secure,
    };
  }

  if (isEmbeddedHttps) {
    return { sameSite: 'none', secure: true, partitioned: true };
  }

  return {
    sameSite: 'lax',
    secure: env.NODE_ENV === 'production' || Boolean(req?.secure),
    partitioned: false,
  };
}

export function setSessionCookie(req: Request, res: Response, token: string, expires: Date) {
  const { sameSite, secure, partitioned } = resolveCookieOptions(req);
  res.cookie('kinfolk_session', token, {
    httpOnly: true,
    secure,
    sameSite,
    ...(partitioned ? { partitioned: true } : {}),
    expires,
    path: '/',
  } as any);
}

export function clearSessionCookie(res: Response) {
  const { sameSite, secure, partitioned } = resolveCookieOptions(res.req);
  res.clearCookie('kinfolk_session', {
    path: '/',
    sameSite,
    secure,
    ...(partitioned ? { partitioned: true } : {}),
  } as any);
}

/** Creates a session row (token stored hashed) and sets the httpOnly cookie. */
export function createSession(req: Request, res: Response, userId: string): { token: string; expiresAt: Date } {
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  run('INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)', [
    hashToken(token),
    userId,
    expiresAt.toISOString(),
    now.toISOString(),
  ]);
  setSessionCookie(req, res, token, expiresAt);
  return { token, expiresAt };
}
