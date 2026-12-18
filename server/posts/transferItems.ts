import crypto from 'crypto';
import { queryAll, queryOne, run } from '../db.ts';
import type { StorageAdapter } from '../storage/types.ts';
import type { Row } from '../rows.ts';

export type TransferAction = 'move' | 'copy';

export interface CreateNewPostInput {
  caption?: string;
  takenAt?: string;
  groupIds?: string[];
}

export interface TransferPostItemsInput {
  sourcePostId: string;
  userId: string;
  userRole: string;
  action: TransferAction;
  fileIds: string[];
  targetPostId?: string;
  createNewPost?: CreateNewPostInput;
  storage: StorageAdapter;
}

export interface TransferTargetSummary {
  id: string;
  caption: string;
  takenAt: string;
  isStandalone: boolean;
  itemCount: number;
  thumbUrl: string | null;
  firstFileType: string | null;
  eventTitle: string | null;
  groupNames: string[];
  owner: {
    id: string;
    username: string;
    displayName: string;
  };
}

export class TransferError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function normalizeTransferDate(raw: unknown, fallbackIso: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    return fallbackIso;
  }
  const trimmed = raw.trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? new Date(`${trimmed}T12:00:00.000Z`)
    : new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return fallbackIso;
  }
  return parsed.toISOString();
}

export function deduplicateIds(rawIds: unknown): string[] {
  if (!Array.isArray(rawIds)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of rawIds) {
    if (typeof id === 'string') {
      const trimmed = id.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

export function isStorageKeyReferencedElsewhere(
  storageKey: string | null | undefined,
  excludeFileIds: string[] = []
): boolean {
  if (!storageKey) return false;
  const cleanExclude = excludeFileIds.filter((id) => typeof id === 'string' && id.length > 0);
  if (cleanExclude.length === 0) {
    const row = queryOne<{ count: number }>(
      `SELECT COUNT(*) as count
       FROM post_files
       WHERE storage_key = ? OR thumb_key = ? OR live_video_key = ?`,
      [storageKey, storageKey, storageKey]
    );
    return (row?.count || 0) > 0;
  }
  const placeholders = cleanExclude.map(() => '?').join(', ');
  const row = queryOne<{ count: number }>(
    `SELECT COUNT(*) as count
     FROM post_files
     WHERE (storage_key = ? OR thumb_key = ? OR live_video_key = ?)
       AND id NOT IN (${placeholders})`,
    [storageKey, storageKey, storageKey, ...cleanExclude]
  );
  return (row?.count || 0) > 0;
}

export async function deleteUnreferencedStorageObjects(
  storage: StorageAdapter,
  fileRows: Array<{
    id?: string | null;
    storage_key?: string | null;
    thumb_key?: string | null;
    live_video_key?: string | null;
  }>,
  excludeFileIds: string[] = []
): Promise<void> {
  const candidateKeys = new Set<string>();
  const effectiveExcluded = new Set<string>(excludeFileIds);
  for (const row of fileRows) {
    if (row.id) effectiveExcluded.add(String(row.id));
    if (row.storage_key) candidateKeys.add(String(row.storage_key));
    if (row.thumb_key && row.thumb_key !== row.storage_key) candidateKeys.add(String(row.thumb_key));
    if (row.live_video_key) candidateKeys.add(String(row.live_video_key));
  }

  const excludedArr = Array.from(effectiveExcluded);
  for (const key of candidateKeys) {
    if (!isStorageKeyReferencedElsewhere(key, excludedArr)) {
      await storage.deleteObject(key);
    }
  }
}

async function formatPostFilesWithUrls(postId: string, storage: StorageAdapter) {
  const rows = queryAll<Row>('SELECT * FROM post_files WHERE post_id = ? ORDER BY position ASC', [postId]);
  return Promise.all(
    rows.map(async (f) => ({
      id: String(f.id),
      storageKey: String(f.storage_key),
      thumbKey: String(f.thumb_key || f.storage_key),
      fileType: String(f.file_type || 'photo'),
      position: Number(f.position ?? 0),
      fileSize: Number(f.file_size ?? 0),
      mimeType: String(f.mime_type || 'image/jpeg'),
      width: f.width != null ? Number(f.width) : null,
      height: f.height != null ? Number(f.height) : null,
      viewUrl: await storage.getSignedViewUrl(String(f.storage_key), 86400),
      thumbUrl: await storage.getSignedViewUrl(String(f.thumb_key || f.storage_key), 86400),
      liveVideoKey: f.live_video_key ? String(f.live_video_key) : undefined,
      liveVideoUrl: f.live_video_key ? await storage.getSignedViewUrl(String(f.live_video_key), 86400) : undefined,
      tgDeleted: Boolean(f.tg_deleted_at),
      tgDeletedAt: f.tg_deleted_at ? String(f.tg_deleted_at) : null,
    }))
  );
}

interface TransferTargetQueryRow {
  id: string;
  caption: string | null;
  taken_at: string;
  is_standalone: number;
  created_at: string;
  owner_id: string;
  owner_username: string;
  owner_display_name: string;
  item_count: number;
  first_thumb_key: string | null;
  first_storage_key: string | null;
  first_file_type: string | null;
  event_title: string | null;
}

export async function listTransferTargetsForUser({
  userId,
  userRole,
  excludePostId,
  storage,
}: {
  userId: string;
  userRole: string;
  excludePostId?: string;
  storage: StorageAdapter;
}): Promise<TransferTargetSummary[]> {
  const isAdmin = userRole === 'admin';
  const whereClauses = ['p.deleted_at IS NULL'];
  const params: string[] = [];

  if (!isAdmin) {
    whereClauses.push('p.owner_id = ?');
    params.push(userId);
  }
  if (excludePostId) {
    whereClauses.push('p.id != ?');
    params.push(excludePostId);
  }

  const posts = queryAll<TransferTargetQueryRow>(
    `SELECT p.id, p.caption, p.taken_at, p.is_standalone, p.created_at,
            u.id as owner_id, u.username as owner_username, u.display_name as owner_display_name,
            (SELECT COUNT(*) FROM post_files pf WHERE pf.post_id = p.id) as item_count,
            (SELECT pf.thumb_key FROM post_files pf WHERE pf.post_id = p.id ORDER BY pf.position ASC LIMIT 1) as first_thumb_key,
            (SELECT pf.storage_key FROM post_files pf WHERE pf.post_id = p.id ORDER BY pf.position ASC LIMIT 1) as first_storage_key,
            (SELECT pf.file_type FROM post_files pf WHERE pf.post_id = p.id ORDER BY pf.position ASC LIMIT 1) as first_file_type,
            (SELECT a.title
             FROM album_items ai
             JOIN albums a ON a.id = ai.album_id
             WHERE ai.post_id = p.id AND a.deleted_at IS NULL
             ORDER BY a.created_at DESC LIMIT 1) as event_title
     FROM posts p
     JOIN users u ON u.id = p.owner_id
     WHERE ${whereClauses.join(' AND ')}
     ORDER BY COALESCE(p.taken_at, p.created_at) DESC
     LIMIT 120`,
    params
  );

  return Promise.all(
    posts.map(async (p) => {
      const postId = String(p.id);
      let groupRows = queryAll<Row>(
        `SELECT g.name
         FROM item_groups ig
         JOIN groups g ON g.id = ig.group_id
         WHERE ig.item_type = 'post' AND ig.item_id = ?`,
        [postId]
      );
      if (groupRows.length === 0) {
        groupRows = queryAll<Row>(
          `SELECT DISTINCT g.name
           FROM album_items ai
           JOIN albums a ON a.id = ai.album_id AND a.deleted_at IS NULL
           JOIN item_groups ig ON ig.item_type = 'album' AND ig.item_id = a.id
           JOIN groups g ON g.id = ig.group_id
           WHERE ai.post_id = ?`,
          [postId]
        );
      }

      const key = p.first_thumb_key || p.first_storage_key;
      const thumbUrl = key ? await storage.getSignedViewUrl(String(key), 3600) : null;

      return {
        id: postId,
        caption: p.caption ? String(p.caption) : '',
        takenAt: String(p.taken_at || p.created_at),
        isStandalone: Boolean(p.is_standalone),
        itemCount: Number(p.item_count || 0),
        thumbUrl,
        firstFileType: p.first_file_type ? String(p.first_file_type) : null,
        eventTitle: p.event_title ? String(p.event_title) : null,
        groupNames: groupRows.map((g) => String(g.name)),
        owner: {
          id: String(p.owner_id),
          username: String(p.owner_username),
          displayName: String(p.owner_display_name),
        },
      };
    })
  );
}

export async function transferPostItems(input: TransferPostItemsInput) {
  const {
    sourcePostId,
    userId,
    userRole,
    action,
    fileIds: rawFileIds,
    targetPostId: rawTargetPostId,
    createNewPost,
    storage,
  } = input;
  const isAdmin = userRole === 'admin';

  if (action !== 'move' && action !== 'copy') {
    throw new TransferError(400, 'Action must be either "move" or "copy"');
  }

  const fileIds = deduplicateIds(rawFileIds);
  if (fileIds.length === 0) {
    throw new TransferError(400, 'Select at least one item to transfer');
  }

  const sourcePost = queryOne<Row>('SELECT * FROM posts WHERE id = ? AND deleted_at IS NULL', [sourcePostId]);
  if (!sourcePost) {
    throw new TransferError(404, 'Source post not found');
  }
  if (!isAdmin && sourcePost.owner_id !== userId) {
    throw new TransferError(403, 'Only the author or an admin can move or copy items from this post');
  }

  const placeholders = fileIds.map(() => '?').join(', ');
  const selectedFiles = queryAll<Row>(
    `SELECT * FROM post_files
     WHERE post_id = ? AND id IN (${placeholders})
     ORDER BY position ASC`,
    [sourcePostId, ...fileIds]
  );

  if (selectedFiles.length !== fileIds.length) {
    throw new TransferError(404, 'One or more selected items were not found in this post');
  }

  const hasTargetPostId = typeof rawTargetPostId === 'string' && rawTargetPostId.trim().length > 0;
  const wantsNewPost = Boolean(createNewPost);

  if (hasTargetPostId === wantsNewPost) {
    throw new TransferError(400, 'Specify either an existing target post or createNewPost details');
  }

  let destinationPostId = '';
  let createdNewPostFlag = false;
  const now = new Date().toISOString();

  if (hasTargetPostId) {
    destinationPostId = rawTargetPostId!.trim();
    if (destinationPostId === sourcePostId) {
      throw new TransferError(400, 'Destination post must be different from the current post');
    }

    const targetPost = queryOne<Row>('SELECT * FROM posts WHERE id = ? AND deleted_at IS NULL', [destinationPostId]);
    if (!targetPost) {
      throw new TransferError(404, 'Destination post not found');
    }
    if (!isAdmin && targetPost.owner_id !== userId) {
      throw new TransferError(403, 'You can only move or copy items into posts you own');
    }
  } else {
    destinationPostId = crypto.randomUUID();
    createdNewPostFlag = true;
    const caption =
      typeof createNewPost?.caption === 'string' && createNewPost.caption.trim().length > 0
        ? createNewPost.caption.trim()
        : null;
    const takenAt = normalizeTransferDate(createNewPost?.takenAt, String(sourcePost.taken_at || now));

    // Resolve circle placements: explicit groupIds when provided, otherwise inherit source post's circles
    let targetGroupIds: string[] = [];
    if (Array.isArray(createNewPost?.groupIds)) {
      for (const gid of deduplicateIds(createNewPost.groupIds)) {
        const member = queryOne('SELECT user_id FROM group_members WHERE group_id = ? AND user_id = ?', [gid, userId]);
        const grp = queryOne<Row>('SELECT id, is_everyone FROM groups WHERE id = ?', [gid]);
        if (grp && (member || isAdmin || grp.is_everyone === 1)) {
          targetGroupIds.push(gid);
        }
      }
    } else {
      const inheritedPostGroups = queryAll<Row>(
        "SELECT group_id FROM item_groups WHERE item_type = 'post' AND item_id = ?",
        [sourcePostId]
      );
      if (inheritedPostGroups.length > 0) {
        targetGroupIds = inheritedPostGroups.map((r) => String(r.group_id));
      } else {
        const inheritedAlbumGroups = queryAll<Row>(
          `SELECT DISTINCT ig.group_id
           FROM album_items ai
           JOIN albums a ON a.id = ai.album_id AND a.deleted_at IS NULL
           JOIN item_groups ig ON ig.item_type = 'album' AND ig.item_id = a.id
           WHERE ai.post_id = ?`,
          [sourcePostId]
        );
        targetGroupIds = inheritedAlbumGroups.map((r) => String(r.group_id));
      }
    }

    run(
      `INSERT INTO posts (id, owner_id, caption, taken_at, uploaded_at, date_basis, is_standalone, deleted_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?)`,
      [
        destinationPostId,
        userId,
        caption,
        takenAt,
        now,
        String(sourcePost.date_basis || 'taken_at'),
        now,
      ]
    );

    for (const gid of deduplicateIds(targetGroupIds)) {
      run(
        `INSERT OR IGNORE INTO item_groups (id, item_type, item_id, group_id, added_by, is_reference, reference_status, added_at)
         VALUES (?, 'post', ?, ?, ?, 0, 'approved', ?)`,
        [crypto.randomUUID(), destinationPostId, gid, userId, now]
      );
    }
  }

  const maxPosRow = queryOne<{ maxPos: number }>(
    'SELECT COALESCE(MAX(position), -1) as maxPos FROM post_files WHERE post_id = ?',
    [destinationPostId]
  );
  const startPos = Number(maxPosRow?.maxPos ?? -1) + 1;

  let sourcePostDeleted = false;

  if (action === 'copy') {
    for (let i = 0; i < selectedFiles.length; i++) {
      const f = selectedFiles[i];
      run(
        `INSERT INTO post_files
          (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type, width, height, checksum, tg_deleted_at, live_video_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          crypto.randomUUID(),
          destinationPostId,
          f.storage_key,
          f.file_type || 'photo',
          startPos + i,
          f.thumb_key || f.storage_key,
          f.file_size ?? 0,
          f.mime_type || 'image/jpeg',
          f.width ?? null,
          f.height ?? null,
          f.checksum ?? null,
          f.tg_deleted_at ?? null,
          f.live_video_key ?? null,
        ]
      );
    }
  } else {
    // Move: update post_id and position in place so per-file comments & reactions follow the item
    for (let i = 0; i < selectedFiles.length; i++) {
      const f = selectedFiles[i];
      run('UPDATE post_files SET post_id = ?, position = ? WHERE id = ?', [
        destinationPostId,
        startPos + i,
        f.id,
      ]);
    }

    const remainingSourceFiles = queryAll<Row>(
      'SELECT id FROM post_files WHERE post_id = ? ORDER BY position ASC',
      [sourcePostId]
    );

    if (remainingSourceFiles.length === 0) {
      run("DELETE FROM item_groups WHERE item_type = 'post' AND item_id = ?", [sourcePostId]);
      run('DELETE FROM album_items WHERE post_id = ?', [sourcePostId]);
      run("DELETE FROM comments WHERE target_type = 'post' AND target_id = ?", [sourcePostId]);
      run("DELETE FROM reactions WHERE target_type = 'post' AND target_id = ?", [sourcePostId]);
      run('DELETE FROM posts WHERE id = ?', [sourcePostId]);
      sourcePostDeleted = true;
    } else {
      for (let idx = 0; idx < remainingSourceFiles.length; idx++) {
        run('UPDATE post_files SET position = ? WHERE id = ?', [idx, remainingSourceFiles[idx].id]);
      }
    }
  }

  const [sourceFiles, targetFiles] = await Promise.all([
    sourcePostDeleted ? Promise.resolve([]) : formatPostFilesWithUrls(sourcePostId, storage),
    formatPostFilesWithUrls(destinationPostId, storage),
  ]);

  return {
    success: true,
    action,
    sourcePostId,
    targetPostId: destinationPostId,
    createdNewPost: createdNewPostFlag,
    sourcePostDeleted,
    transferredCount: selectedFiles.length,
    sourceFiles,
    targetFiles,
  };
}
