import { queryOne, queryAll } from '../db.ts';
import { canUserViewPost } from './postAccess.ts';
import type { Row } from '../rows.ts';

export type CommentTargetType = 'post' | 'album' | 'file';

export function normalizeCommentTargetType(raw: unknown): CommentTargetType | null {
  if (raw === 'post' || raw === 'album' || raw === 'file') {
    return raw;
  }
  return null;
}

export function buildCommentNotificationLink(params: {
  targetType: CommentTargetType;
  targetId: string;
  groupId: string;
  commentId: string;
  postId?: string;
}): string {
  const { targetType, targetId, groupId, commentId, postId } = params;
  const g = encodeURIComponent(groupId);
  const c = encodeURIComponent(commentId);
  if (targetType === 'file') {
    const resolvedPostId = postId || targetId;
    return `/post/${encodeURIComponent(resolvedPostId)}?group=${g}&file=${encodeURIComponent(targetId)}&comment=${c}`;
  }
  const base = targetType === 'album' ? 'album' : 'post';
  return `/${base}/${encodeURIComponent(targetId)}?group=${g}&comment=${c}`;
}

export function summarizePostCommentCounts(
  memoryCommentsCount: number,
  fileCountsById: Record<string, number>
): {
  memoryCommentsCount: number;
  totalCommentsCount: number;
  fileCounts: Record<string, number>;
} {
  const safeMemory = Math.max(0, Math.floor(Number(memoryCommentsCount) || 0));
  const cleanFileCounts: Record<string, number> = {};
  let fileTotal = 0;
  for (const [id, rawCount] of Object.entries(fileCountsById)) {
    const count = Math.max(0, Math.floor(Number(rawCount) || 0));
    cleanFileCounts[id] = count;
    fileTotal += count;
  }
  return {
    memoryCommentsCount: safeMemory,
    totalCommentsCount: safeMemory + fileTotal,
    fileCounts: cleanFileCounts,
  };
}

export function isUserInGroup(userId: string, groupId: string, userRole: string): boolean {
  if (userRole === 'admin') return true;
  const member = queryOne('SELECT user_id FROM group_members WHERE group_id = ? AND user_id = ?', [
    groupId,
    userId,
  ]);
  return Boolean(member);
}

export type ResolvedCommentTarget =
  | {
      ok: true;
      targetType: CommentTargetType;
      targetId: string;
      postId?: string;
      ownerId?: string;
      fileIndex?: number;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export function resolveCommentTargetAccess(params: {
  userId: string;
  userRole: string;
  targetType: CommentTargetType;
  targetId: string;
  groupId: string;
  requirePlacementForPost?: boolean;
}): ResolvedCommentTarget {
  const { userId, userRole, targetType, targetId, groupId, requirePlacementForPost = false } = params;

  if (!isUserInGroup(userId, groupId, userRole)) {
    return { ok: false, status: 403, error: 'You are not a member of this circle' };
  }

  if (targetType === 'file') {
    const fileRow = queryOne<Row>('SELECT id, post_id, position FROM post_files WHERE id = ?', [targetId]);
    if (!fileRow) {
      return { ok: false, status: 404, error: 'Photo or media item not found' };
    }
    const access = canUserViewPost(userId, userRole, String(fileRow.post_id));
    if (!access.post) {
      return { ok: false, status: 404, error: 'Memory not found' };
    }
    if (!access.canView) {
      return { ok: false, status: 403, error: 'You do not have access to this photo' };
    }
    if (requirePlacementForPost && !postVisibleInGroup(String(fileRow.post_id), groupId, userId, userRole, access.post)) {
      return { ok: false, status: 403, error: 'This memory is not shared in the selected circle' };
    }
    return {
      ok: true,
      targetType,
      targetId,
      postId: String(fileRow.post_id),
      ownerId: String(access.post.owner_id),
      fileIndex: Number(fileRow.position) || 0,
    };
  }

  if (targetType === 'post') {
    const access = canUserViewPost(userId, userRole, targetId);
    if (!access.post) {
      return { ok: false, status: 404, error: 'Memory not found' };
    }
    if (!access.canView) {
      return { ok: false, status: 403, error: 'You do not have access to this memory' };
    }
    if (requirePlacementForPost && !postVisibleInGroup(targetId, groupId, userId, userRole, access.post)) {
      return { ok: false, status: 403, error: 'This memory is not shared in the selected circle' };
    }
    return {
      ok: true,
      targetType,
      targetId,
      postId: targetId,
      ownerId: String(access.post.owner_id),
    };
  }

  // targetType === 'album'
  const album = queryOne<Row>('SELECT id, creator_id, status, deleted_at FROM albums WHERE id = ?', [targetId]);
  if (!album || album.deleted_at) {
    return { ok: false, status: 404, error: 'Collection not found' };
  }
  return {
    ok: true,
    targetType,
    targetId,
    ownerId: String(album.creator_id),
  };
}

function postVisibleInGroup(
  postId: string,
  groupId: string,
  userId: string,
  userRole: string,
  postRow: Row
): boolean {
  if (userRole === 'admin' || postRow.owner_id === userId) return true;
  if (postRow.visibility_override === 'public_all') return true;

  const direct = queryOne<Row>(
    `SELECT id, is_reference, reference_status
     FROM item_groups
     WHERE item_type = 'post' AND item_id = ? AND group_id = ?`,
    [postId, groupId]
  );
  if (direct && (!direct.is_reference || direct.reference_status === 'approved')) {
    return true;
  }

  const viaAlbum = queryOne<Row>(
    `SELECT ig.id
     FROM album_items ai
     JOIN albums a ON ai.album_id = a.id
     JOIN item_groups ig ON ig.item_type = 'album' AND ig.item_id = a.id
     WHERE ai.post_id = ? AND ig.group_id = ? AND a.deleted_at IS NULL AND a.status = 'approved'`,
    [postId, groupId]
  );
  return Boolean(viaAlbum);
}

export function getPostCommentCountsForGroup(
  postId: string,
  fileIds: string[],
  groupId?: string
): {
  memoryCommentsCount: number;
  totalCommentsCount: number;
  fileCounts: Record<string, number>;
} {
  if (!groupId) {
    return summarizePostCommentCounts(0, {});
  }

  const memRow = queryOne<{ count: number }>(
    "SELECT COUNT(*) as count FROM comments WHERE target_type = 'post' AND target_id = ? AND group_id = ? AND deleted_at IS NULL",
    [postId, groupId]
  );
  const memoryCommentsCount = memRow?.count || 0;

  const fileCounts: Record<string, number> = {};
  if (fileIds.length > 0) {
    const placeholders = fileIds.map(() => '?').join(', ');
    const rows = queryAll<{ target_id: string; count: number }>(
      `SELECT target_id, COUNT(*) as count
       FROM comments
       WHERE target_type = 'file' AND target_id IN (${placeholders}) AND group_id = ? AND deleted_at IS NULL
       GROUP BY target_id`,
      [...fileIds, groupId]
    );
    for (const r of rows) {
      fileCounts[String(r.target_id)] = Number(r.count) || 0;
    }
  }

  return summarizePostCommentCounts(memoryCommentsCount, fileCounts);
}
