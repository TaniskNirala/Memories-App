import { logger } from '../logger.ts';

export interface DbRepairOps {
  queryAll: <T = any>(sql: string, params?: any[]) => T[];
  run: (sql: string, params?: any[]) => void;
}

export interface RepairConvertedEventsResult {
  dedupedCount: number;
  restoredFromTrashCount: number;
  migratedCommentTargetsCount: number;
}

/**
 * Heals historical data created before `POST /api/posts/:id/convert-to-event`
 * set `posts.is_standalone = 0`:
 *
 * 1. If a converted event (`is_event = 1`, `deleted_at IS NULL`, `a.created_at = ai.added_at`)
 *    still has its backing post flagged `is_standalone = 1` (showing both a memory card
 *    and an event card), flip `is_standalone = 0` and migrate post-level comments/reactions
 *    to the event album.
 * 2. If the user already trashed that duplicate memory card (leaving the active event
 *    with 0 non-deleted photos, or leaving a converted-event post trashed while the event
 *    is active), restore the backing post out of Trash (`deleted_at = NULL, is_standalone = 0`)
 *    so the Event recovers all of its photos without duplicating on the timeline.
 */
export function repairConvertedEventDuplicates(db: DbRepairOps): RepairConvertedEventsResult {
  const result: RepairConvertedEventsResult = {
    dedupedCount: 0,
    restoredFromTrashCount: 0,
    migratedCommentTargetsCount: 0,
  };

  try {
    // Case 1: Active converted event still showing a duplicate standalone post
    const duplicateRows = db.queryAll<{ post_id: string; album_id: string }>(
      `SELECT DISTINCT p.id as post_id, a.id as album_id
       FROM album_items ai
       JOIN albums a ON a.id = ai.album_id
       JOIN posts p ON p.id = ai.post_id
       WHERE a.is_event = 1
         AND a.deleted_at IS NULL
         AND a.created_at = ai.added_at
         AND p.deleted_at IS NULL
         AND p.is_standalone = 1`
    );

    for (const row of duplicateRows) {
      db.run('UPDATE posts SET is_standalone = 0 WHERE id = ?', [row.post_id]);
      db.run("UPDATE comments SET target_type = 'album', target_id = ? WHERE target_type = 'post' AND target_id = ?", [
        row.album_id,
        row.post_id,
      ]);
      db.run("UPDATE reactions SET target_type = 'album', target_id = ? WHERE target_type = 'post' AND target_id = ?", [
        row.album_id,
        row.post_id,
      ]);
      result.dedupedCount++;
      result.migratedCommentTargetsCount++;
    }

    // Case 2: User trashed the duplicate memory card, emptying or breaking the converted event
    const trashedConvertedRows = db.queryAll<{ post_id: string; album_id: string }>(
      `SELECT DISTINCT p.id as post_id, a.id as album_id
       FROM album_items ai
       JOIN albums a ON a.id = ai.album_id
       JOIN posts p ON p.id = ai.post_id
       WHERE a.is_event = 1
         AND a.deleted_at IS NULL
         AND a.created_at = ai.added_at
         AND p.deleted_at IS NOT NULL
         AND (
           p.is_standalone = 1
           OR (
             SELECT COUNT(*)
             FROM album_items ai2
             JOIN posts p2 ON p2.id = ai2.post_id AND p2.deleted_at IS NULL
             WHERE ai2.album_id = a.id
           ) = 0
         )`
    );

    for (const row of trashedConvertedRows) {
      db.run('UPDATE posts SET deleted_at = NULL, is_standalone = 0 WHERE id = ?', [row.post_id]);
      db.run("UPDATE comments SET target_type = 'album', target_id = ? WHERE target_type = 'post' AND target_id = ?", [
        row.album_id,
        row.post_id,
      ]);
      db.run("UPDATE reactions SET target_type = 'album', target_id = ? WHERE target_type = 'post' AND target_id = ?", [
        row.album_id,
        row.post_id,
      ]);
      result.restoredFromTrashCount++;
      result.migratedCommentTargetsCount++;
    }

    if (result.dedupedCount > 0 || result.restoredFromTrashCount > 0) {
      logger.info(
        `[Repair] Converted events repaired: ${result.dedupedCount} duplicate card(s) merged, ${result.restoredFromTrashCount} trashed backing post(s) restored.`
      );
    }
  } catch (err) {
    logger.warn('Startup repair of converted events failed:', err);
  }

  return result;
}
