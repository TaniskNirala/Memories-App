import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export function isDeleteProtected(): boolean {
  // Deletion is enabled by default so users can manage and delete memories, photos, and albums.
  // Can be explicitly protected by setting PROTECT_DELETE=true if desired.
  if (process.env.PROTECT_DELETE === 'true' || process.env.PROTECT_DELETE === '1') {
    return true;
  }
  return false;
}

export const isPreviewEnvironment = isDeleteProtected;

/**
 * Resolves the HTTP port to bind to:
 * 1. Explicit CLI flag (`--port 3000`, `--port=3000`, `-p 3000`)
 * 2. When a container reverse proxy owns `PORT` (`PORT === NGINX_PORT`), use `DEFAULT_APP_PORT` (or 3000)
 * 3. Standard `PORT` environment variable (Render, Railway, Fly, etc.) or 3000
 */
export function resolveServerPort(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): number {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
    }
  }

  const envPort = Number(env.PORT);
  const nginxPort = Number(env.NGINX_PORT);
  if (Number.isInteger(nginxPort) && nginxPort > 0 && envPort === nginxPort) {
    const defaultAppPort = Number(env.DEFAULT_APP_PORT);
    return Number.isInteger(defaultAppPort) && defaultAppPort > 0 && defaultAppPort <= 65535
      ? defaultAppPort
      : 3000;
  }

  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
    return envPort;
  }
  return 3000;
}

export function resolveServerHost(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      return argv[i + 1];
    } else if (arg.startsWith('--host=')) {
      const val = arg.slice('--host='.length);
      if (val) return val;
    }
  }
  const configured = (env.HOST || '').trim();
  // On Render, external port detection requires binding 0.0.0.0 rather than loopback
  if (env.RENDER && (!configured || configured === 'localhost' || configured === '127.0.0.1')) {
    return '0.0.0.0';
  }
  return configured || '0.0.0.0';
}

/**
 * Serves prebuilt static `dist/` in production OR on Render whenever `dist/index.html` exists
 * (prevents accidentally booting Vite dev middleware on Render if NODE_ENV wasn't set).
 */
export function shouldServeStaticDist(
  hasDist: boolean,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.NODE_ENV === 'production') return true;
  if (env.RENDER && hasDist) return true;
  return false;
}

/** Symlink-safe check for whether `moduleUrl` is the direct Node/tsx entrypoint. */
export function isMainEntrypoint(moduleUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  const selfPath = fileURLToPath(moduleUrl);
  const resolvedArg = path.resolve(argv1);
  if (selfPath === resolvedArg) return true;
  try {
    return fs.realpathSync(selfPath) === fs.realpathSync(resolvedArg);
  } catch {
    return false;
  }
}
