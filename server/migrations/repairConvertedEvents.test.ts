import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'libsql';
import { repairConvertedEventDuplicates } from './repairConvertedEvents.ts';

function createMemoryDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    CREATE TABLE posts (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      caption TEXT,
      is_standalone INTEGER NOT NULL DEFAULT 1,
      deleted_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE albums (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      creator_id TEXT NOT NULL,
      is_event INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE album_items (
      album_id TEXT NOT NULL,
      post_id TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      added_at TEXT NOT NULL,
      PRIMARY KEY (album_id, post_id)
    );
    CREATE TABLE comments (
      id TEXT PRIMARY KEY,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      text TEXT NOT NULL
    );
    CREATE TABLE reactions (
      id TEXT PRIMARY KEY,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      emoji TEXT NOT NULL
    );
  `);

  const ops = {
    queryAll<T = any>(sql: string, params: any[] = []): T[] {
      const stmt = db.prepare(sql);
      return (params.length > 0 ? stmt.all(...params) : stmt.all()) as T[];
    },
    run(sql: string, params: any[] = []): void {
      const stmt = db.prepare(sql);
      if (params.length > 0) stmt.run(...params);
      else stmt.run();
    },
  };

  return { db, ops };
}

describe('repairConvertedEventDuplicates', () => {
  it('merges duplicate standalone post card and migrates post comments onto converted event', () => {
    const { db, ops } = createMemoryDb();
    const ts = '2026-08-07T10:00:00.000Z';

    ops.run(`INSERT INTO users (id, username) VALUES ('u1', 'tanisk')`);
    ops.run(`INSERT INTO posts (id, owner_id, caption, is_standalone, deleted_at, created_at) VALUES ('p1', 'u1', 'Simmi Didi Da Birthdayy', 1, NULL, '2026-08-07T09:00:00.000Z')`);
    ops.run(`INSERT INTO albums (id, title, creator_id, is_event, deleted_at, created_at) VALUES ('a1', 'Simmi Didi Da Birthdayy', 'u1', 1, NULL, ?)`, [ts]);
    ops.run(`INSERT INTO album_items (album_id, post_id, position, added_at) VALUES ('a1', 'p1', 0, ?)`, [ts]);
    ops.run(`INSERT INTO comments (id, target_type, target_id, text) VALUES ('c1', 'post', 'p1', 'Happy birthday!')`);
    ops.run(`INSERT INTO reactions (id, target_type, target_id, emoji) VALUES ('r1', 'post', 'p1', '🎉')`);

    const res = repairConvertedEventDuplicates(ops);
    assert.equal(res.dedupedCount, 1);
    assert.equal(res.restoredFromTrashCount, 0);

    const post = db.prepare('SELECT is_standalone, deleted_at FROM posts WHERE id = ?').get('p1') as any;
    assert.equal(post.is_standalone, 0);
    assert.equal(post.deleted_at, null);

    const comment = db.prepare('SELECT target_type, target_id FROM comments WHERE id = ?').get('c1') as any;
    assert.equal(comment.target_type, 'album');
    assert.equal(comment.target_id, 'a1');

    const reaction = db.prepare('SELECT target_type, target_id FROM reactions WHERE id = ?').get('r1') as any;
    assert.equal(reaction.target_type, 'album');
    assert.equal(reaction.target_id, 'a1');

    // Second pass is strictly idempotent
    const second = repairConvertedEventDuplicates(ops);
    assert.equal(second.dedupedCount, 0);
    assert.equal(second.restoredFromTrashCount, 0);
  });

  it('recovers trashed duplicate backing post so empty converted event gets its photos back without duplicating', () => {
    const { db, ops } = createMemoryDb();
    const ts = '2026-08-07T10:00:00.000Z';

    ops.run(`INSERT INTO users (id, username) VALUES ('u1', 'tanisk')`);
    ops.run(`INSERT INTO posts (id, owner_id, caption, is_standalone, deleted_at, created_at) VALUES ('p1', 'u1', 'Simmi Didi Da Birthdayy', 1, '2026-08-08T12:00:00.000Z', '2026-08-07T09:00:00.000Z')`);
    ops.run(`INSERT INTO albums (id, title, creator_id, is_event, deleted_at, created_at) VALUES ('a1', 'Simmi Didi Da Birthdayy', 'u1', 1, NULL, ?)`, [ts]);
    ops.run(`INSERT INTO album_items (album_id, post_id, position, added_at) VALUES ('a1', 'p1', 0, ?)`, [ts]);

    // Also include an intentionally trashed standalone post added manually AFTER album creation (added_at > created_at)
    ops.run(`INSERT INTO posts (id, owner_id, caption, is_standalone, deleted_at, created_at) VALUES ('p2', 'u1', 'Manual Trash', 1, '2026-08-08T13:00:00.000Z', '2026-08-07T09:00:00.000Z')`);
    ops.run(`INSERT INTO albums (id, title, creator_id, is_event, deleted_at, created_at) VALUES ('a2', 'Manual Event', 'u1', 1, NULL, '2026-08-07T08:00:00.000Z')`);
    ops.run(`INSERT INTO album_items (album_id, post_id, position, added_at) VALUES ('a2', 'p2', 0, '2026-08-07T08:05:00.000Z')`);

    const res = repairConvertedEventDuplicates(ops);
    assert.equal(res.restoredFromTrashCount, 1);

    const p1 = db.prepare('SELECT is_standalone, deleted_at FROM posts WHERE id = ?').get('p1') as any;
    assert.equal(p1.deleted_at, null);
    assert.equal(p1.is_standalone, 0);

    // Manually added & intentionally trashed post p2 was NOT touched
    const p2 = db.prepare('SELECT is_standalone, deleted_at FROM posts WHERE id = ?').get('p2') as any;
    assert.equal(p2.deleted_at, '2026-08-08T13:00:00.000Z');
    assert.equal(p2.is_standalone, 1);
  });
});
