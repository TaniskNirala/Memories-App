/**
 * HEIC / HEIF → JPEG on the server.
 *
 * Phones (Samsung, iPhone…) save photos as HEIC, which Chrome, Edge, Firefox and Android
 * browsers cannot display. The browser-side converter can't run on this site because the
 * Content-Security-Policy (correctly) blocks `eval`, so the conversion happens here instead:
 *  - new uploads are converted before they are stored (see makeWebCompatible)
 *  - photos already stored as HEIC are converted the first time they are viewed,
 *    and the JPEG is cached on disk for every later view.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Request, Response } from 'express';
import { logger, errMessage } from '../logger.ts';

const HEIC_EXT_RE = /\.(heic|heif)$/i;
const CACHE_DIR = path.resolve(process.cwd(), 'uploads', 'heic-cache');

export function isHeicName(name: string | undefined): boolean {
  return HEIC_EXT_RE.test(String(name || ''));
}

export function isHeicBuffer(buf: Buffer): boolean {
  if (buf.length < 12 || buf.toString('ascii', 4, 8) !== 'ftyp') return false;
  const brand = buf.toString('ascii', 8, 12).toLowerCase();
  return ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand);
}

// One conversion at a time: decoding a 12 MP HEIC takes a few seconds and ~150 MB of RAM,
// and a grid can ask for 20 at once. Running them in a line keeps small servers alive.
let chain: Promise<unknown> = Promise.resolve();
function queued<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

let converterPromise: Promise<any> | null = null;
function getConverter() {
  converterPromise ??= import('heic-convert' as string).then((m: any) => m.default || m);
  return converterPromise;
}

/** Converts HEIC bytes to JPEG bytes, or returns null if it can't. */
export function heicToJpeg(input: Buffer, quality = 0.88): Promise<Buffer | null> {
  return queued(async () => {
    try {
      const convert = await getConverter();
      const out = await convert({ buffer: input, format: 'JPEG', quality });
      return Buffer.from(out);
    } catch (err) {
      logger.warn('HEIC conversion failed:', errMessage(err) || err);
      return null;
    }
  });
}

const inFlight = new Map<string, Promise<string | null>>();

/**
 * Sends a stored HEIC photo to the browser as JPEG.
 * `load` fetches the original bytes (from Telegram, S3 or disk). Returns false if it couldn't.
 */
export async function serveHeicAsJpeg(
  storageKey: string,
  load: () => Promise<Buffer | null>,
  req: Request,
  res: Response
): Promise<boolean> {
  const hash = crypto.createHash('sha1').update(storageKey).digest('hex');
  const cachePath = path.join(CACHE_DIR, `${hash}.jpg`);

  if (!fs.existsSync(cachePath)) {
    let job = inFlight.get(hash);
    if (!job) {
      job = (async () => {
        const original = await load();
        if (!original || !isHeicBuffer(original)) return null;
        const jpeg = await heicToJpeg(original);
        if (!jpeg) return null;
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        const tmp = `${cachePath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, jpeg);
        fs.renameSync(tmp, cachePath);
        return cachePath;
      })().finally(() => inFlight.delete(hash));
      inFlight.set(hash, job);
    }
    if (!(await job)) return false;
  }

  const stat = fs.statSync(cachePath);
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  if (req.method === 'HEAD') {
    res.end();
  } else {
    fs.createReadStream(cachePath).pipe(res);
  }
  return true;
}
