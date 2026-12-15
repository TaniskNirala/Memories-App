import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeCommentTargetType,
  buildCommentNotificationLink,
  summarizePostCommentCounts,
} from '../server/security/commentAccess.ts';

describe('commentAccess pure helpers', () => {
  it('validates allowed comment target types', () => {
    assert.equal(normalizeCommentTargetType('post'), 'post');
    assert.equal(normalizeCommentTargetType('album'), 'album');
    assert.equal(normalizeCommentTargetType('file'), 'file');
    assert.equal(normalizeCommentTargetType('user'), null);
    assert.equal(normalizeCommentTargetType(''), null);
    assert.equal(normalizeCommentTargetType(undefined), null);
  });

  it('builds deep-link notification URLs for file, post, and album comments', () => {
    assert.equal(
      buildCommentNotificationLink({
        targetType: 'file',
        postId: 'post-1',
        targetId: 'file-2',
        groupId: 'grp-1',
        commentId: 'cmt-9',
      }),
      '/post/post-1?group=grp-1&file=file-2&comment=cmt-9'
    );

    assert.equal(
      buildCommentNotificationLink({
        targetType: 'post',
        targetId: 'post-1',
        groupId: 'grp-1',
        commentId: 'cmt-10',
      }),
      '/post/post-1?group=grp-1&comment=cmt-10'
    );

    assert.equal(
      buildCommentNotificationLink({
        targetType: 'album',
        targetId: 'alb-1',
        groupId: 'grp-1',
        commentId: 'cmt-11',
      }),
      '/album/alb-1?group=grp-1&comment=cmt-11'
    );
  });

  it('summarizes memory-level and per-file comment counts safely', () => {
    const summary = summarizePostCommentCounts(2, {
      'file-a': 3,
      'file-b': 0,
      'file-c': -5,
    });
    assert.equal(summary.memoryCommentsCount, 2);
    assert.equal(summary.totalCommentsCount, 5);
    assert.deepEqual(summary.fileCounts, {
      'file-a': 3,
      'file-b': 0,
      'file-c': 0,
    });
  });
});
