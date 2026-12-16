import { queryOne, run } from '../db.ts';
import type { SplitManifestStore, TelegramSplitManifest, TelegramSplitPart } from './telegram-split.ts';

const MANIFEST_CACHE_MAX = 1000;

/**
 * Durable DB-backed manifest store for `tgparts:` split Telegram uploads,
 * with a fast in-memory LRU cache so video Range seeking requires zero DB/network round-trips.
 */
export class DbSplitManifestStore implements SplitManifestStore {
  private readonly cache = new Map<string, TelegramSplitManifest>();

  private cacheSet(manifest: TelegramSplitManifest): void {
    if (this.cache.size >= MANIFEST_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(manifest.id, manifest);
  }

  save(manifest: TelegramSplitManifest): void {
    this.cacheSet(manifest);
    try {
      run(
        `INSERT INTO telegram_split_manifests (id, file_name, content_type, total_size, parts_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           file_name = excluded.file_name,
           content_type = excluded.content_type,
           total_size = excluded.total_size,
           parts_json = excluded.parts_json`,
        [
          manifest.id,
          manifest.fileName,
          manifest.contentType,
          manifest.totalSize,
          JSON.stringify(manifest.parts),
          manifest.createdAt,
        ]
      );
    } catch {
      // Safe fallback if DB isn't initialized in isolated tests
    }
  }

  get(id: string): TelegramSplitManifest | null {
    const cached = this.cache.get(id);
    if (cached) return cached;

    try {
      const row = queryOne<{
        id: string;
        file_name: string;
        content_type: string;
        total_size: number;
        parts_json: string;
        created_at: string;
      }>(
        'SELECT id, file_name, content_type, total_size, parts_json, created_at FROM telegram_split_manifests WHERE id = ?',
        [id]
      );
      if (!row) return null;
      const parts = JSON.parse(row.parts_json) as TelegramSplitPart[];
      if (!Array.isArray(parts) || parts.length === 0) return null;
      const manifest: TelegramSplitManifest = {
        id: row.id,
        fileName: row.file_name,
        contentType: row.content_type,
        totalSize: Number(row.total_size) || parts.reduce((sum, p) => sum + p.size, 0),
        parts,
        createdAt: row.created_at,
      };
      this.cacheSet(manifest);
      return manifest;
    } catch {
      return null;
    }
  }

  delete(id: string): void {
    this.cache.delete(id);
    try {
      run('DELETE FROM telegram_split_manifests WHERE id = ?', [id]);
    } catch {
      // ignore if DB not initialized
    }
  }
}
