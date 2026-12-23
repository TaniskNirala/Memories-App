import { createApp } from '../server.ts';
import { LocalDiskStorageAdapter } from '../server/storage/local.ts';
import { queryOne, run } from '../server/db.ts';
import http from 'http';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

async function loginUser(baseUrl: string, username: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = await res.json();
  if (!res.ok && res.status !== 403) {
    throw new Error(`Login failed for ${username}: ${data.error}`);
  }
  // Sessions are cookie-only now: pull the session value out of Set-Cookie (it works as a Bearer token too)
  const setCookie = res.headers.getSetCookie?.() || [];
  const match = setCookie.map((c) => /kinfolk_session=([^;]+)/.exec(c)).find(Boolean);
  return match ? decodeURIComponent(match[1]) : (data.token as string);
}

function rawRequest(baseUrl: string, pathname: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl);
    const req = http.request({ host: u.hostname, port: u.port, path: pathname, method, headers }, (r) => {
      r.resume();
      resolve({ status: r.statusCode || 0, headers: r.headers });
    });
    req.on('error', reject);
    req.end();
  });
}

async function runTests() {
  process.env.NODE_ENV = 'test';
  const testDbFile = path.resolve(process.cwd(), 'data/test_sandbox.sqlite');
  process.env.DB_PATH = testDbFile;
  if (fs.existsSync(testDbFile)) {
    fs.unlinkSync(testDbFile);
  }
  console.log('--- Starting Nest Automated Tests ---');

  const app = await createApp();
  const server = http.createServer(app);

  await new Promise<void>((resolve) => {
    server.listen(0, () => resolve());
  });

  const address = server.address() as any;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  console.log(`Test server running at ${baseUrl}`);

  try {
    // Seed isolated test fixtures in test runner
    const now = new Date().toISOString();
    const secretHash = await bcrypt.hash('secret123', 10);
    const adminHash = await bcrypt.hash('admin123', 10);

    const testUsers = [
      { id: 'u-elena', username: 'elena', pass: secretHash, name: 'Elena Rostova', role: 'pending', color: '#10b981' },
      { id: 'u-maya', username: 'maya', pass: secretHash, name: 'Maya Lin', role: 'member', color: '#3b82f6' },
      { id: 'u-leo', username: 'leo', pass: secretHash, name: 'Leo Torres', role: 'member', color: '#8b5cf6' },
      { id: 'u-sam', username: 'sam', pass: secretHash, name: 'Sam Rivera', role: 'member', color: '#ec4899' },
      { id: 'u-admin', username: 'admin', pass: adminHash, name: 'Jordan Admin', role: 'admin', color: '#f59e0b' },
    ];

    for (const u of testUsers) {
      run(
        `INSERT OR REPLACE INTO users (id, username, password_hash, display_name, role, status, avatar_color, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
        [u.id, u.username, u.pass, u.name, u.role, u.color, now]
      );
    }

    const gHikersId = 'g-weekend-hikers';
    const gRecipeId = 'g-recipe-club';
    const gEveryoneId = '56896808-0e5c-4303-b413-98b0eb3ad540';

    run(
      `INSERT OR REPLACE INTO groups (id, name, description, creator_id, is_everyone, created_at)
       VALUES (?, 'Everyone', 'Family circle containing all approved members', 'u-admin', 1, ?)`,
      [gEveryoneId, now]
    );
    run(
      `INSERT OR REPLACE INTO groups (id, name, description, creator_id, is_everyone, created_at)
       VALUES (?, 'Weekend Hikers', 'Hiking trails and summits', 'u-maya', 0, ?)`,
      [gHikersId, now]
    );
    run(
      `INSERT OR REPLACE INTO groups (id, name, description, creator_id, is_everyone, created_at)
       VALUES (?, 'Recipe Club', 'Cooking experiments and favorites', 'u-sam', 0, ?)`,
      [gRecipeId, now]
    );

    run(`INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, 'u-maya', ?)`, [gEveryoneId, now]);
    run(`INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, 'u-leo', ?)`, [gEveryoneId, now]);
    run(`INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, 'u-sam', ?)`, [gEveryoneId, now]);
    run(`INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, 'u-admin', ?)`, [gEveryoneId, now]);

    run(`INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, 'u-maya', ?)`, [gHikersId, now]);
    run(`INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, 'u-leo', ?)`, [gHikersId, now]);
    run(`INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, 'u-sam', ?)`, [gRecipeId, now]);
    run(`INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, 'u-leo', ?)`, [gRecipeId, now]);

    const samPostId = 'p-sam-private';
    run(
      `INSERT OR REPLACE INTO posts (id, owner_id, caption, taken_at, uploaded_at, date_basis, is_standalone, deleted_at, created_at)
       VALUES (?, 'u-sam', 'Sam Private Post', ?, ?, 'taken_at', 1, NULL, ?)`,
      [samPostId, now, now, now]
    );
    run(`DELETE FROM item_groups WHERE item_id = ?`, [samPostId]);

    const mayaPostId = 'p-maya-hike';
    run(
      `INSERT OR REPLACE INTO posts (id, owner_id, caption, taken_at, uploaded_at, date_basis, is_standalone, deleted_at, created_at)
       VALUES (?, 'u-maya', 'Trail Summit Hike', ?, ?, 'taken_at', 1, NULL, ?)`,
      [mayaPostId, now, now, now]
    );
    run(
      `INSERT OR REPLACE INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type, width, height)
       VALUES ('pf-maya-1', ?, 'posts/u-maya/trail.jpg', 'photo', 0, 'posts/u-maya/trail.jpg', 12345, 'image/jpeg', 1200, 800)`,
      [mayaPostId]
    );
    run(
      `INSERT OR REPLACE INTO item_groups (id, item_type, item_id, group_id, added_by, is_reference, reference_status, added_at)
       VALUES ('ig-hike-wknd', 'post', ?, ?, 'u-maya', 0, 'approved', ?)`,
      [mayaPostId, gHikersId, now]
    );
    run(
      `INSERT OR REPLACE INTO item_groups (id, item_type, item_id, group_id, added_by, is_reference, reference_status, added_at)
       VALUES ('ig-hike-ref-recipe', 'post', ?, ?, 'u-leo', 1, 'pending_owner_approval', ?)`,
      [mayaPostId, gRecipeId, now]
    );
    run(
      `INSERT OR REPLACE INTO comments (id, target_type, target_id, group_id, author_id, text, created_at)
       VALUES ('c-hiker-1', 'post', ?, ?, 'u-leo', 'Great hike on the trail!', ?)`,
      [mayaPostId, gHikersId, now]
    );
    // -------------------------------------------------------------
    // Test Case 1: Pending users see nothing
    // -------------------------------------------------------------
    console.log('\n[Test 1] Pending users see nothing:');
    try {
      run("UPDATE users SET role = 'pending' WHERE username = 'elena'");
      const elenaToken = await loginUser(baseUrl, 'elena', 'secret123');
      const feedRes = await fetch(`${baseUrl}/api/feed`, {
        headers: { Authorization: `Bearer ${elenaToken}` },
      });

      if (feedRes.status !== 403) {
        throw new Error(`Expected status 403 for pending user feed, got ${feedRes.status}`);
      }

      const feedData = await feedRes.json();
      if (!feedData.isPending) {
        throw new Error(`Expected isPending flag in error response, got ${JSON.stringify(feedData)}`);
      }

      const groupsRes = await fetch(`${baseUrl}/api/groups`, {
        headers: { Authorization: `Bearer ${elenaToken}` },
      });

      if (groupsRes.status !== 403) {
        throw new Error(`Expected status 403 for pending user groups, got ${groupsRes.status}`);
      }

      console.log('✓ PASS: Pending user cannot access feed or groups (HTTP 403 Forbidden with isPending flag)');
      results.push({ name: 'Pending users see nothing', passed: true });
    } catch (err: any) {
      console.error('✗ FAIL: Test 1 failed:', err.message);
      results.push({ name: 'Pending users see nothing', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test Case 2: A private post is invisible to others
    // -------------------------------------------------------------
    console.log('\n[Test 2] A private post is invisible to others:');
    try {
      // Find Sam's private post (no item_groups entries)
      const samPrivatePost = queryOne<any>(
        `SELECT p.id FROM posts p
         LEFT JOIN item_groups ig ON ig.item_type = 'post' AND ig.item_id = p.id
         WHERE p.owner_id = (SELECT id FROM users WHERE username = 'sam')
         GROUP BY p.id HAVING COUNT(ig.id) = 0`
      );

      if (!samPrivatePost) {
        throw new Error('Seed private post for Sam not found');
      }

      // Maya attempts to fetch Sam's private post
      const mayaToken = await loginUser(baseUrl, 'maya', 'secret123');
      const mayaGetRes = await fetch(`${baseUrl}/api/posts/${samPrivatePost.id}`, {
        headers: { Authorization: `Bearer ${mayaToken}` },
      });

      if (mayaGetRes.status !== 404 && mayaGetRes.status !== 403) {
        throw new Error(`Expected status 404/403 when Maya accesses Sam's private post, got ${mayaGetRes.status}`);
      }

      // Maya's feed must not contain Sam's private post
      const mayaFeedRes = await fetch(`${baseUrl}/api/feed`, {
        headers: { Authorization: `Bearer ${mayaToken}` },
      });
      const mayaFeed = await mayaFeedRes.json();
      const hasPrivatePost = mayaFeed.items?.some((i: any) => i.id === samPrivatePost.id);

      if (hasPrivatePost) {
        throw new Error("Sam's private post appeared in Maya's feed!");
      }

      // Sam CAN view his own post
      const samToken = await loginUser(baseUrl, 'sam', 'secret123');
      const samGetRes = await fetch(`${baseUrl}/api/posts/${samPrivatePost.id}`, {
        headers: { Authorization: `Bearer ${samToken}` },
      });
      if (samGetRes.status !== 200) {
        throw new Error(`Expected status 200 for Sam viewing his own post, got ${samGetRes.status}`);
      }

      console.log("✓ PASS: Sam's private post is completely invisible to Maya (404 & excluded from feed), but visible to owner Sam");
      results.push({ name: 'Private post is invisible to others', passed: true });
    } catch (err: any) {
      console.error('✗ FAIL: Test 2 failed:', err.message);
      results.push({ name: 'Private post is invisible to others', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test Case 3: Reference into a group shows locked placeholder to members who cannot see original
    // -------------------------------------------------------------
    console.log('\n[Test 3] Reference into group shows locked placeholder:');
    try {
      // Find Maya's post that Leo referenced into Recipe Club (where reference_status = 'pending_owner_approval')
      const refPlacement = queryOne<any>(
        `SELECT ig.item_id, ig.group_id
         FROM item_groups ig
         JOIN group_members gm ON ig.group_id = gm.group_id
         JOIN users u ON gm.user_id = u.id AND u.username = 'sam'
         WHERE ig.is_reference = 1 AND ig.reference_status = 'pending_owner_approval'`
      );

      if (!refPlacement) {
        throw new Error('Seed reference request not found');
      }

      // Sam is a member of Recipe Club, but not Weekend Hikers
      const samToken = await loginUser(baseUrl, 'sam', 'secret123');
      const samPostRes = await fetch(`${baseUrl}/api/posts/${refPlacement.item_id}`, {
        headers: { Authorization: `Bearer ${samToken}` },
      });
      const samPostData = await samPostRes.json();

      if (!samPostData.isLocked) {
        throw new Error(`Expected isLocked = true for Sam viewing referenced post, got: ${JSON.stringify(samPostData)}`);
      }

      if (!samPostData.lockedReason || !samPostData.lockedReason.includes('Pending approval')) {
        throw new Error(`Expected lockedReason with 'Pending approval', got: ${samPostData.lockedReason}`);
      }

      // Feed check for Sam in Recipe Club
      const samFeedRes = await fetch(`${baseUrl}/api/feed?groupId=${refPlacement.group_id}`, {
        headers: { Authorization: `Bearer ${samToken}` },
      });
      const samFeed = await samFeedRes.json();
      const lockedFeedItem = samFeed.items?.find((i: any) => i.id === refPlacement.item_id);

      if (!lockedFeedItem || !lockedFeedItem.isLockedPlaceholder) {
        throw new Error('Referenced post did not appear as locked placeholder in Recipe Club feed');
      }

      console.log('✓ PASS: Referenced post displays locked placeholder with owner approval notice to unapproved viewers');
      results.push({ name: 'Reference shows locked placeholder to non-authorized members', passed: true });
    } catch (err: any) {
      console.error('✗ FAIL: Test 3 failed:', err.message);
      results.push({ name: 'Reference shows locked placeholder', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test Case 4: Comments in one group are not visible from another group
    // -------------------------------------------------------------
    console.log('\n[Test 4] Comments in one group are not visible from another group:');
    try {
      // Find comment on Post 1 in Weekend Hikers
      const hikersComment = queryOne<any>(
        `SELECT c.*, g.name as group_name
         FROM comments c
         JOIN groups g ON c.group_id = g.id
         WHERE g.name = 'Weekend Hikers' LIMIT 1`
      );

      if (!hikersComment) {
        throw new Error('Seed comment in Weekend Hikers not found');
      }

      // Sam (not in Weekend Hikers) attempts to fetch comments for that group placement
      const samToken = await loginUser(baseUrl, 'sam', 'secret123');
      const samCommentsRes = await fetch(
        `${baseUrl}/api/comments?targetType=post&targetId=${hikersComment.target_id}&groupId=${hikersComment.group_id}`,
        { headers: { Authorization: `Bearer ${samToken}` } }
      );

      if (samCommentsRes.status !== 403) {
        throw new Error(`Expected status 403 for non-member accessing group comments, got ${samCommentsRes.status}`);
      }

      // Leo (in Weekend Hikers) CAN fetch comments
      const leoToken = await loginUser(baseUrl, 'leo', 'secret123');
      const leoCommentsRes = await fetch(
        `${baseUrl}/api/comments?targetType=post&targetId=${hikersComment.target_id}&groupId=${hikersComment.group_id}`,
        { headers: { Authorization: `Bearer ${leoToken}` } }
      );

      if (leoCommentsRes.status !== 200) {
        throw new Error(`Expected status 200 for member accessing group comments, got ${leoCommentsRes.status}`);
      }

      const leoComments = await leoCommentsRes.json();
      if (!Array.isArray(leoComments.comments) || leoComments.comments.length === 0) {
        throw new Error('Expected comments in Weekend Hikers for Leo');
      }

      // Also check another group (e.g. Everyone): comments from Weekend Hikers do NOT appear in Everyone
      const everyoneGroup = queryOne<any>('SELECT id FROM groups WHERE is_everyone = 1');
      const everyoneCommentsRes = await fetch(
        `${baseUrl}/api/comments?targetType=post&targetId=${hikersComment.target_id}&groupId=${everyoneGroup.id}`,
        { headers: { Authorization: `Bearer ${leoToken}` } }
      );
      const everyoneComments = await everyoneCommentsRes.json();
      const leakedComment = everyoneComments.comments?.find((c: any) => c.id === hikersComment.id);

      if (leakedComment) {
        throw new Error('Comment from Weekend Hikers leaked into Everyone circle comments!');
      }

      console.log('✓ PASS: Group comments are strictly isolated per group placement and require circle membership');
      results.push({ name: 'Comments in one group are not visible from another group', passed: true });
    } catch (err: any) {
      console.error('✗ FAIL: Test 4 failed:', err.message);
      results.push({ name: 'Comments isolation', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test Case 5: /switch-user passwordless login is gone
    // -------------------------------------------------------------
    console.log('\n[Test 5] /switch-user endpoint removed:');
    try {
      const r = await fetch(`${baseUrl}/api/auth/switch-user`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin' }),
      });
      const body: any = await r.json().catch(() => ({}));
      if (r.status === 200 || body.token) throw new Error(`switch-user still issues a session (status ${r.status})`);
      console.log(`  switch-user returned ${r.status}, no token`);
      results.push({ name: 'switch-user endpoint removed', passed: true });
    } catch (err: any) {
      results.push({ name: 'switch-user endpoint removed', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test Case 6: Media endpoints require authentication
    // -------------------------------------------------------------
    console.log('\n[Test 6] Media endpoints require auth:');
    try {
      const mediaDir = path.resolve(process.cwd(), 'uploads', 'posts', 'u-maya');
      fs.mkdirSync(mediaDir, { recursive: true });
      const mediaFile = path.join(mediaDir, 'authtest.jpg');
      fs.writeFileSync(mediaFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

      const urls = [
        '/api/storage/view?key=posts/u-maya/authtest.jpg',
        '/uploads/posts/u-maya/authtest.jpg',
        '/api/storage/file/1',
        '/api/storage/file/1/x.jpg',
      ];
      for (const u of urls) {
        const r = await fetch(`${baseUrl}${u}`);
        if (r.status !== 401) throw new Error(`${u} returned ${r.status} without login (expected 401)`);
      }

      // Forged / bad token must be rejected
      const bad = await fetch(`${baseUrl}/api/storage/view?key=posts/u-maya/authtest.jpg&token=deadbeef&expires=${Date.now() + 60000}`);
      if (bad.status !== 401) throw new Error(`bad token returned ${bad.status}`);

      // Logged-in approved member can fetch
      const mayaToken = await loginUser(baseUrl, 'maya', 'secret123');
      const authH = { Authorization: `Bearer ${mayaToken}` };
      for (const u of ['/api/storage/view?key=posts/u-maya/authtest.jpg', '/uploads/posts/u-maya/authtest.jpg']) {
        const r = await fetch(`${baseUrl}${u}`, { headers: authH });
        if (r.status !== 200) throw new Error(`${u} returned ${r.status} with login (expected 200)`);
      }

      // Pending user is blocked
      run("UPDATE users SET role = 'pending' WHERE username = 'elena'");
      const elenaToken = await loginUser(baseUrl, 'elena', 'secret123');
      const pr = await fetch(`${baseUrl}/api/storage/view?key=posts/u-maya/authtest.jpg`, { headers: { Authorization: `Bearer ${elenaToken}` } });
      if (pr.status !== 401) throw new Error(`pending user got ${pr.status}`);

      fs.unlinkSync(mediaFile);
      results.push({ name: 'Media endpoints require auth', passed: true });
    } catch (err: any) {
      results.push({ name: 'Media endpoints require auth', passed: false, error: err.message });
    }


    // -------------------------------------------------------------
    // Test Case 7: Session token is not exposed to scripts
    // -------------------------------------------------------------
    console.log('\n[Test 7] Login does not return the session token in the body:');
    try {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'maya', password: 'secret123' }),
      });
      const body: any = await r.json();
      if (body.token) throw new Error('token present in JSON body');
      const sc = (r.headers.getSetCookie?.() || []).join(';');
      if (!/HttpOnly/i.test(sc) || !/SameSite=Lax/i.test(sc)) throw new Error(`cookie flags wrong: ${sc}`);
      const stored = queryOne<{ n: number }>("SELECT COUNT(*) as n FROM sessions WHERE LENGTH(token) = 64");
      if (!stored || stored.n < 1) throw new Error('sessions are not stored hashed');
      results.push({ name: 'Session token httpOnly + hashed at rest', passed: true });
    } catch (err: any) {
      results.push({ name: 'Session token httpOnly + hashed at rest', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test Case 8: CORS and headers
    // -------------------------------------------------------------
    console.log('\n[Test 8] CORS allow-list and security headers:');
    try {
      const evil = await rawRequest(baseUrl, '/api/health', { Origin: 'https://evil.example' });
      if (evil.headers['access-control-allow-origin']) throw new Error('evil origin was reflected');
      const evilPost = await rawRequest(baseUrl, '/api/auth/logout', { Origin: 'https://evil.example' }, 'POST');
      if (evilPost.status !== 403) throw new Error(`cross-site POST returned ${evilPost.status}`);
      const same = await rawRequest(baseUrl, '/api/health', { Origin: baseUrl });
      if (same.headers['access-control-allow-origin'] !== baseUrl) throw new Error('same-origin request not allowed');
      if (same.headers['x-powered-by']) throw new Error('X-Powered-By still exposed');
      if (same.headers['x-content-type-options'] !== 'nosniff') throw new Error('nosniff missing');
      results.push({ name: 'CORS allow-list and security headers', passed: true });
    } catch (err: any) {
      results.push({ name: 'CORS allow-list and security headers', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test Case 9: Upload hardening
    // -------------------------------------------------------------
    console.log('\n[Test 9] Upload hardening:');
    try {
      // Token forged with the old hard-coded secret must be rejected
      const expires = Date.now() + 600000;
      const key = 'posts/u-maya/evil.jpg';
      const forged = crypto.createHmac('sha256', 'kinfolk-local-secret-key-32chars!!').update(`upload:${key}:${expires}`).digest('hex');
      const put = await fetch(`${baseUrl}/api/storage/upload?key=${encodeURIComponent(key)}&token=${forged}&expires=${expires}`, { method: 'PUT', body: 'x' });
      if (put.status !== 403) throw new Error(`forged upload token returned ${put.status}`);

      // Dangerous active/executable extensions can never be signed
      const { LocalDiskStorageAdapter } = await import('../server/storage/local.ts');
      for (const badKey of ['posts/u-maya/evil.svg', 'posts/u-maya/evil.php', 'posts/u-maya/evil.xhtml']) {
        let threw = false;
        try {
          await new LocalDiskStorageAdapter().getSignedUploadUrl(badKey, 'application/octet-stream');
        } catch {
          threw = true;
        }
        if (!threw) throw new Error(`${badKey} could be signed for upload`);
      }

      // Multipart upload of an SVG or PHP file is refused
      const mayaToken = await loginUser(baseUrl, 'maya', 'secret123');
      const svgForm = new FormData();
      svgForm.append('file', new Blob(['<svg onload="alert(1)"></svg>'], { type: 'image/svg+xml' }), 'evil.svg');
      const svgUp = await fetch(`${baseUrl}/api/posts/upload-file`, { method: 'POST', headers: { Authorization: `Bearer ${mayaToken}` }, body: svgForm });
      if (svgUp.status !== 400) throw new Error(`svg upload returned ${svgUp.status}`);

      // HTML upload succeeds and is served strictly sandboxed with nosniff
      const htmlForm = new FormData();
      htmlForm.append('file', new Blob(['<h1>Hello</h1><script>window.__xss=1</script>'], { type: 'text/html' }), 'note.html');
      const htmlUp = await fetch(`${baseUrl}/api/posts/upload-file`, { method: 'POST', headers: { Authorization: `Bearer ${mayaToken}` }, body: htmlForm });
      if (htmlUp.status !== 200) throw new Error(`html upload returned ${htmlUp.status}`);
      const htmlData: any = await htmlUp.json();
      if (htmlData.fileType !== 'html') throw new Error(`expected fileType=html, got ${htmlData.fileType}`);
      const htmlRes = await fetch(`${baseUrl}/api/storage/view?key=${encodeURIComponent(htmlData.storageKey)}`, {
        headers: { Authorization: `Bearer ${mayaToken}` },
      });
      const htmlCsp = htmlRes.headers.get('content-security-policy') || '';
      if (!htmlCsp.includes('sandbox') || htmlCsp.includes('allow-scripts')) {
        throw new Error(`plain html should be strictly sandboxed without scripts: ${htmlCsp}`);
      }
      if (htmlRes.headers.get('x-content-type-options') !== 'nosniff') throw new Error('html missing nosniff');

      // Interactive HTML preview (`?sandbox=1`) allows isolated scripts without same-origin/top-navigation escape
      const htmlSandboxRes = await fetch(`${baseUrl}/api/storage/view?key=${encodeURIComponent(htmlData.storageKey)}&sandbox=1`, {
        headers: { Authorization: `Bearer ${mayaToken}` },
      });
      const htmlSandboxCsp = htmlSandboxRes.headers.get('content-security-policy') || '';
      if (!htmlSandboxCsp.includes('sandbox allow-scripts')) {
        throw new Error(`sandbox=1 html missing sandbox allow-scripts CSP: ${htmlSandboxCsp}`);
      }
      if (htmlSandboxCsp.includes('allow-same-origin') || htmlSandboxCsp.includes('allow-top-navigation')) {
        throw new Error(`sandbox=1 html CSP must not allow same-origin or top-navigation: ${htmlSandboxCsp}`);
      }
      if (htmlSandboxRes.headers.get('x-content-type-options') !== 'nosniff') {
        throw new Error('sandbox=1 html missing nosniff');
      }

      // Download always overrides sandbox=1 so attachments keep strict non-script CSP
      const htmlDlRes = await fetch(`${baseUrl}/api/storage/view?key=${encodeURIComponent(htmlData.storageKey)}&sandbox=1&download=1`, {
        headers: { Authorization: `Bearer ${mayaToken}` },
      });
      const htmlDlCsp = htmlDlRes.headers.get('content-security-policy') || '';
      if (htmlDlCsp.includes('allow-scripts')) {
        throw new Error(`download=1 html must not include allow-scripts: ${htmlDlCsp}`);
      }
      if (!(htmlDlRes.headers.get('content-disposition') || '').startsWith('attachment;')) {
        throw new Error('download=1 html missing attachment disposition');
      }

      // PDF upload succeeds and is served as application/pdf without sandbox CSP + supports ?download=1
      const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
      const pdfForm = new FormData();
      pdfForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'sample.pdf');
      const pdfUp = await fetch(`${baseUrl}/api/posts/upload-file`, { method: 'POST', headers: { Authorization: `Bearer ${mayaToken}` }, body: pdfForm });
      if (pdfUp.status !== 200) throw new Error(`pdf upload returned ${pdfUp.status}`);
      const pdfData: any = await pdfUp.json();
      if (pdfData.fileType !== 'pdf') throw new Error(`expected fileType=pdf, got ${pdfData.fileType}`);
      const pdfRes = await fetch(`${baseUrl}/api/storage/view?key=${encodeURIComponent(pdfData.storageKey)}`, {
        headers: { Authorization: `Bearer ${mayaToken}` },
      });
      if (!(pdfRes.headers.get('content-type') || '').includes('application/pdf')) {
        throw new Error(`pdf wrong content-type: ${pdfRes.headers.get('content-type')}`);
      }
      if ((pdfRes.headers.get('content-security-policy') || '').includes('sandbox')) {
        throw new Error('pdf should not include sandbox CSP so browser PDF viewer can render');
      }
      const dlRes = await fetch(
        `${baseUrl}/api/storage/view?key=${encodeURIComponent(pdfData.storageKey)}&download=1&name=${encodeURIComponent('My Doc.pdf')}`,
        { headers: { Authorization: `Bearer ${mayaToken}` } }
      );
      const disp = dlRes.headers.get('content-disposition') || '';
      if (!disp.startsWith('attachment;') || !disp.includes('My Doc.pdf')) {
        throw new Error(`unexpected download Content-Disposition: ${disp}`);
      }
      results.push({ name: 'Upload hardening', passed: true });
    } catch (err: any) {
      results.push({ name: 'Upload hardening', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test Case 10: Per-file authorization + body size limits
    // -------------------------------------------------------------
    console.log('\n[Test 10] Per-file media authorization and body limits:');
    try {
      const dir = path.resolve(process.cwd(), 'uploads', 'posts', 'u-maya');
      fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, 'private-test.jpg');
      fs.writeFileSync(f, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      const leoToken = await loginUser(baseUrl, 'leo', 'secret123');
      const r = await fetch(`${baseUrl}/api/storage/view?key=posts/u-maya/private-test.jpg`, { headers: { Authorization: `Bearer ${leoToken}` } });
      fs.unlinkSync(f);
      if (r.status !== 403) throw new Error(`other member got ${r.status} for an unshared file`);

      const big = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'x', password: 'a'.repeat(2 * 1024 * 1024) }),
      });
      if (big.status !== 413) throw new Error(`2 MB JSON body returned ${big.status}`);
      results.push({ name: 'Per-file authorization + body limits', passed: true });
    } catch (err: any) {
      results.push({ name: 'Per-file authorization + body limits', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test Case 11: Password policy, re-auth on delete, rate limiting
    // -------------------------------------------------------------
    console.log('\n[Test 11] Password policy (5-char min), delete re-auth, login rate limit:');
    try {
      const tooShort = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'weakling', password: '1234', displayName: 'Weak' }),
      });
      if (tooShort.status !== 400) throw new Error(`4-char password accepted (${tooShort.status})`);

      const fiveCharOk = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'fivechar', password: 'abcde', displayName: 'Five Char' }),
      });
      if (!fiveCharOk.ok) throw new Error(`5-char password rejected (${fiveCharOk.status})`);

      // Also verify 5-char password works on password reset
      const adminTok = await loginUser(baseUrl, 'admin', 'admin123');
      const usersList = await (await fetch(`${baseUrl}/api/admin/users`, { headers: { Authorization: `Bearer ${adminTok}` } })).json();
      const fiveUser = (usersList.users || []).find((u: any) => u.username === 'fivechar');
      if (fiveUser) {
        const genRes = await (await fetch(`${baseUrl}/api/admin/generate-reset-link/${fiveUser.id}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminTok}` },
        })).json();
        const resetRes = await fetch(`${baseUrl}/api/auth/redeem-reset`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: genRes.token, newPassword: 'vwxyz' }),
        });
        if (!resetRes.ok) throw new Error(`5-char password rejected on reset (${resetRes.status})`);
      }

      const mayaToken = await loginUser(baseUrl, 'maya', 'secret123');
      const noPw = await fetch(`${baseUrl}/api/auth/account`, { method: 'DELETE', headers: { Authorization: `Bearer ${mayaToken}`, 'Content-Type': 'application/json' }, body: '{}' });
      if (noPw.status !== 403) throw new Error(`account delete without password returned ${noPw.status}`);

      let blocked = false;
      for (let i = 0; i < 8; i++) {
        const r = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'ratelimit-target', password: `wrong-${i}` }),
        });
        if (r.status === 429) {
          blocked = true;
          break;
        }
      }
      if (!blocked) throw new Error('login was never rate limited');
      results.push({ name: 'Password policy, delete re-auth, login rate limit', passed: true });
    } catch (err: any) {
      results.push({ name: 'Password policy, delete re-auth, login rate limit', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test 12: Profile photo upload, replace and remove
    // -------------------------------------------------------------
    console.log('\n[Test 12] Profile photo upload, replace and remove:');
    try {
      const mayaToken = await loginUser(baseUrl, 'maya', 'secret123');
      const auth = { Authorization: `Bearer ${mayaToken}` };

      // A 1x1 PNG is enough to exercise the whole path
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64'
      );
      const asForm = (name: string, type: string, bytes: Buffer) => {
        const fd = new FormData();
        // Copy into a plain Uint8Array so the Blob constructor accepts it
        fd.append('avatar', new Blob([new Uint8Array(bytes)], { type }), name);
        return fd;
      };

      const up = await fetch(`${baseUrl}/api/auth/avatar`, { method: 'POST', headers: auth, body: asForm('a.png', 'image/png', png) });
      const upBody: any = await up.json();
      if (up.status !== 200 || !upBody.avatarUrl) {
        throw new Error(`avatar upload failed: ${up.status} ${JSON.stringify(upBody)}`);
      }

      // The photo is served back to the signed-in owner…
      const view = await fetch(`${baseUrl}${upBody.avatarUrl}`, { headers: auth });
      if (view.status !== 200) throw new Error(`uploaded photo not readable (${view.status})`);
      await view.arrayBuffer();

      // …and is echoed by /me and by other people's feeds
      const me: any = await (await fetch(`${baseUrl}/api/auth/me`, { headers: auth })).json();
      if (me.user?.avatarUrl !== upBody.avatarUrl) throw new Error('/me does not expose avatarUrl');

      const feedRes = await fetch(`${baseUrl}/api/feed`, { headers: auth });
      const feed: any = await feedRes.json();
      const ownPost = (feed.items || []).find((i: any) => i.owner?.username === 'maya');
      if (!ownPost || ownPost.owner.avatarUrl !== upBody.avatarUrl) {
        throw new Error('feed items do not carry the owner photo');
      }

      // Replacing returns a new file and the old one is gone
      const up2 = await fetch(`${baseUrl}/api/auth/avatar`, { method: 'POST', headers: auth, body: asForm('b.png', 'image/png', png) });
      const upBody2: any = await up2.json();
      if (upBody2.avatarUrl === upBody.avatarUrl) throw new Error('replace returned the same file');

      // Wrong type and oversize uploads are rejected with a JSON error
      const gif = await fetch(`${baseUrl}/api/auth/avatar`, { method: 'POST', headers: auth, body: asForm('x.gif', 'image/gif', png) });
      if (gif.status !== 400) throw new Error(`gif upload returned ${gif.status}`);
      const gifBody: any = await gif.json();
      if (!gifBody.error) throw new Error('gif rejection was not JSON');

      const big = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024 + 16)]);
      const tooBig = await fetch(`${baseUrl}/api/auth/avatar`, { method: 'POST', headers: auth, body: asForm('big.png', 'image/png', big) });
      const tooBigBody: any = await tooBig.json();
      if (tooBig.status !== 400 || !tooBigBody.error) {
        throw new Error(`oversize upload returned ${tooBig.status} ${JSON.stringify(tooBigBody)}`);
      }

      // Anonymous uploads are refused
      const anon = await fetch(`${baseUrl}/api/auth/avatar`, { method: 'POST', body: asForm('a.png', 'image/png', png) });
      if (anon.status !== 401) throw new Error(`anonymous upload returned ${anon.status}`);

      // Removing falls back to the colour initials
      const del = await fetch(`${baseUrl}/api/auth/me`, {
        method: 'PATCH',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ removeAvatar: true }),
      });
      if (del.status !== 200) throw new Error(`avatar removal returned ${del.status}`);
      const me2: any = await (await fetch(`${baseUrl}/api/auth/me`, { headers: auth })).json();
      if (me2.user?.avatarUrl) throw new Error('avatarUrl still set after removal');

      // The object itself is deleted from storage (the view route then 404s)
      const goneKey = decodeURIComponent(upBody2.avatarUrl.split('key=')[1]);
      if (fs.existsSync(new LocalDiskStorageAdapter().getFilePath(goneKey))) {
        throw new Error('removed avatar file is still on disk');
      }
      const gone = await fetch(`${baseUrl}${upBody2.avatarUrl}`, { headers: auth });
      if (gone.status !== 404) throw new Error(`removed avatar requested back gave ${gone.status}, want 404`);
      await gone.arrayBuffer();

      results.push({ name: 'Profile photo upload / replace / remove', passed: true });
    } catch (err: any) {
      console.error('✗ FAIL: Test 12 failed:', err.message);
      results.push({ name: 'Profile photo upload / replace / remove', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test 13: Admin password reset key & full reset URL redemption + Telegram-style avatar key access
    // -------------------------------------------------------------
    console.log('\n[Test 13] Admin reset key & link redemption + Telegram-style avatar key access:');
    try {
      const adminToken = await loginUser(baseUrl, 'admin', 'admin123');
      const adminAuth = { Authorization: `Bearer ${adminToken}` };

      // 1. Generate reset link for Leo and redeem by pasting the FULL URL (common admin copy-paste)
      const gen1 = await fetch(`${baseUrl}/api/admin/generate-reset-link/u-leo`, {
        method: 'POST',
        headers: adminAuth,
      });
      const genData1: any = await gen1.json();
      if (gen1.status !== 200 || !genData1.token || !genData1.resetUrl) {
        throw new Error(`generate-reset-link failed: ${gen1.status}`);
      }
      if (!genData1.resetUrl.includes(`/#token=${genData1.token}`)) {
        throw new Error(`unexpected resetUrl format: ${genData1.resetUrl}`);
      }

      const redeemUrlRes = await fetch(`${baseUrl}/api/auth/redeem-reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: genData1.resetUrl,
          newPassword: 'NewStrongPassword!123',
        }),
      });
      const redeemUrlBody: any = await redeemUrlRes.json();
      if (redeemUrlRes.status !== 200) {
        throw new Error(`redeeming full resetUrl failed (${redeemUrlRes.status}): ${redeemUrlBody.error}`);
      }

      // Verify Leo can log in with the new password
      const leoNewToken = await loginUser(baseUrl, 'leo', 'NewStrongPassword!123');
      if (!leoNewToken) throw new Error('Leo could not log in with new password');

      // Re-using the same reset link must fail
      const reuseRes = await fetch(`${baseUrl}/api/auth/redeem-reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: genData1.token,
          newPassword: 'AnotherStrongPassword!456',
        }),
      });
      if (reuseRes.status !== 400) throw new Error('used reset token was accepted a second time');

      // 2. Generate another reset link and redeem using raw token
      const gen2 = await fetch(`${baseUrl}/api/admin/generate-reset-link/u-leo`, {
        method: 'POST',
        headers: adminAuth,
      });
      const genData2: any = await gen2.json();
      const redeemRawRes = await fetch(`${baseUrl}/api/auth/redeem-reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: genData2.token,
          newPassword: 'ResetBackPassword!789',
        }),
      });
      if (redeemRawRes.status !== 200) throw new Error('redeeming raw token failed');

      // 3. Verify non-admin member can view a Telegram-style avatar key (`tg:...`) stored in users.avatar_url
      const fakeTgAvatarKey = 'tg:FAKEFILEID@42/avatar.png';
      run('UPDATE users SET avatar_url = ? WHERE id = ?', [fakeTgAvatarKey, 'u-maya']);
      const leoCheckToken = await loginUser(baseUrl, 'leo', 'ResetBackPassword!789');
      const tgAvatarRes = await fetch(
        `${baseUrl}/api/storage/view?key=${encodeURIComponent(fakeTgAvatarKey)}`,
        { headers: { Authorization: `Bearer ${leoCheckToken}` } }
      );
      // Should NOT be 403 Forbidden! (404 because fake Telegram file does not exist locally, proving access guard passed)
      if (tgAvatarRes.status === 403 || tgAvatarRes.status === 401) {
        throw new Error(`Telegram-backed avatar key was blocked by media access guard (${tgAvatarRes.status})`);
      }
      run('UPDATE users SET avatar_url = NULL WHERE id = ?', ['u-maya']);

      results.push({ name: 'Admin reset key & link redemption + Telegram avatar access', passed: true });
    } catch (err: any) {
      console.error('✗ FAIL: Test 13 failed:', err.message);
      results.push({ name: 'Admin reset key & link redemption + Telegram avatar access', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test 14: Album-linked photo inherits circle placements & circle icon/banner API
    // -------------------------------------------------------------
    console.log('\n[Test 14] Album photo circle inheritance & circle icon/banner:');
    try {
      const adminToken = await loginUser(baseUrl, 'admin', 'admin123');
      const samToken = await loginUser(baseUrl, 'sam', 'secret123');
      const adminAuth = { Authorization: `Bearer ${adminToken}` };
      const samAuth = { Authorization: `Bearer ${samToken}` };

      // Create an album placed in Everyone circle
      const albRes = await fetch(`${baseUrl}/api/albums`, {
        method: 'POST',
        headers: { ...adminAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Test Trip Album',
          isEvent: true,
          groupIds: [gEveryoneId],
        }),
      });
      const albData: any = await albRes.json();
      if (albRes.status !== 201 || !albData.albumId) {
        throw new Error(`Album creation failed: ${albRes.status}`);
      }

      // Verify GET /api/albums/:id returns placements
      const albDetailRes = await fetch(`${baseUrl}/api/albums/${albData.albumId}`, { headers: samAuth });
      const albDetail: any = await albDetailRes.json();
      if (!albDetail.album?.placements?.some((p: any) => p.groupId === gEveryoneId)) {
        throw new Error('Album detail did not return placements');
      }

      // Create a post attached only via album_items (no direct item_groups placement)
      const albumPostId = 'post-in-album-test';
      const nowIso = new Date().toISOString();
      run(
        `INSERT INTO posts (id, owner_id, caption, taken_at, uploaded_at, date_basis, is_standalone, created_at)
         VALUES (?, 'u-admin', 'Album photo', ?, ?, 'taken_at', 0, ?)`,
        [albumPostId, nowIso, nowIso, nowIso]
      );
      run(
        `INSERT INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type)
         VALUES ('pf-album-1', ?, 'uploads/posts/u-admin/sample.jpg', 'photo', 0, 'uploads/posts/u-admin/sample.jpg', 1024, 'image/jpeg')`,
        [albumPostId]
      );
      run(
        `INSERT INTO album_items (album_id, post_id, position, added_at) VALUES (?, ?, 0, ?)`,
        [albData.albumId, albumPostId, nowIso]
      );

      const postGetRes = await fetch(`${baseUrl}/api/posts/${albumPostId}`, { headers: samAuth });
      const postGetData: any = await postGetRes.json();
      if (postGetRes.status !== 200 || postGetData.post?.activeGroupId !== gEveryoneId) {
        throw new Error(`Expected inherited activeGroupId=${gEveryoneId}, got ${postGetData.post?.activeGroupId}`);
      }
      if (!postGetData.post?.placements?.some((p: any) => p.groupId === gEveryoneId)) {
        throw new Error('Expected inherited placements on album post');
      }

      // Upload circle icon & banner on Everyone (as admin)
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=',
        'base64'
      );
      for (const kind of ['icon', 'banner'] as const) {
        const fd = new FormData();
        fd.append('image', new Blob([tinyPng], { type: 'image/png' }), `${kind}.png`);
        const upRes = await fetch(`${baseUrl}/api/groups/${gEveryoneId}/image/${kind}`, {
          method: 'POST',
          headers: adminAuth,
          body: fd,
        });
        const upData: any = await upRes.json();
        if (upRes.status !== 200 || (kind === 'icon' ? !upData.iconUrl : !upData.bannerUrl)) {
          throw new Error(`Circle ${kind} upload failed: ${upRes.status}`);
        }
      }

      // Verify GET /api/groups/:id/photos returns the album photo
      const photosRes = await fetch(`${baseUrl}/api/groups/${gEveryoneId}/photos`, { headers: samAuth });
      const photosData: any = await photosRes.json();
      if (photosRes.status !== 200 || !photosData.photos?.some((p: any) => p.postId === albumPostId)) {
        throw new Error('Circle photos endpoint did not include album photo');
      }

      // Remove banner
      const delBannerRes = await fetch(`${baseUrl}/api/groups/${gEveryoneId}/image/banner`, {
        method: 'DELETE',
        headers: adminAuth,
      });
      const delBannerData: any = await delBannerRes.json();
      if (delBannerRes.status !== 200 || delBannerData.bannerUrl) {
        throw new Error('Circle banner delete failed');
      }

      results.push({ name: 'Album photo circle inheritance & circle icon/banner API', passed: true });
    } catch (err: any) {
      console.error('✗ FAIL: Test 14 failed:', err.message);
      results.push({ name: 'Album photo circle inheritance & circle icon/banner API', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test 15: Per-photo comments in multi-photo memories & access checks
    // -------------------------------------------------------------
    console.log('\n[Test 15] Per-photo comments isolation, access control & counts:');
    try {
      const mayaToken = await loginUser(baseUrl, 'maya', 'secret123');
      const leoToken = await loginUser(baseUrl, 'leo', 'ResetBackPassword!789');
      const samToken = await loginUser(baseUrl, 'sam', 'secret123');
      const mayaAuth = { Authorization: `Bearer ${mayaToken}`, 'Content-Type': 'application/json' };
      const leoAuth = { Authorization: `Bearer ${leoToken}`, 'Content-Type': 'application/json' };
      const samAuth = { Authorization: `Bearer ${samToken}`, 'Content-Type': 'application/json' };

      const multiPostId = 'p-multi-photo-comments';
      const file1Id = 'pf-multi-1';
      const file2Id = 'pf-multi-2';
      const nowIso = new Date().toISOString();

      run(
        `INSERT OR REPLACE INTO posts (id, owner_id, caption, taken_at, uploaded_at, date_basis, is_standalone, created_at)
         VALUES (?, 'u-maya', 'Multi photo trip', ?, ?, 'taken_at', 1, ?)`,
        [multiPostId, nowIso, nowIso, nowIso]
      );
      run(
        `INSERT OR REPLACE INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type)
         VALUES (?, ?, 'posts/u-maya/p1.jpg', 'photo', 0, 'posts/u-maya/p1.jpg', 1000, 'image/jpeg')`,
        [file1Id, multiPostId]
      );
      run(
        `INSERT OR REPLACE INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type)
         VALUES (?, ?, 'posts/u-maya/p2.jpg', 'photo', 1, 'posts/u-maya/p2.jpg', 1000, 'image/jpeg')`,
        [file2Id, multiPostId]
      );
      run(
        `INSERT OR REPLACE INTO item_groups (id, item_type, item_id, group_id, added_by, is_reference, reference_status, added_at)
         VALUES ('ig-multi-hikers', 'post', ?, ?, 'u-maya', 0, 'approved', ?)`,
        [multiPostId, gHikersId, nowIso]
      );

      // Leo (in Weekend Hikers) posts a comment specifically on Photo #2 (file2Id)
      const postFileCommentRes = await fetch(`${baseUrl}/api/comments`, {
        method: 'POST',
        headers: leoAuth,
        body: JSON.stringify({
          targetType: 'file',
          targetId: file2Id,
          groupId: gHikersId,
          text: 'Amazing angle on photo 2!',
        }),
      });
      if (postFileCommentRes.status !== 201) {
        const body = await postFileCommentRes.text();
        throw new Error(`Expected 201 posting file comment, got ${postFileCommentRes.status}: ${body}`);
      }

      // Photo #1 has 0 comments; Photo #2 has 1 comment
      const file1Comments = await (
        await fetch(`${baseUrl}/api/comments?targetType=file&targetId=${file1Id}&groupId=${gHikersId}`, {
          headers: mayaAuth,
        })
      ).json();
      const file2Comments = await (
        await fetch(`${baseUrl}/api/comments?targetType=file&targetId=${file2Id}&groupId=${gHikersId}`, {
          headers: mayaAuth,
        })
      ).json();
      if ((file1Comments.comments || []).length !== 0) {
        throw new Error('Comment on Photo #2 leaked into Photo #1');
      }
      if ((file2Comments.comments || []).length !== 1 || file2Comments.comments[0].text !== 'Amazing angle on photo 2!') {
        throw new Error(`Expected Photo #2 comment, got ${JSON.stringify(file2Comments)}`);
      }

      // Sam (not in Weekend Hikers) cannot read or post comments on Photo #2
      const samGetFile = await fetch(
        `${baseUrl}/api/comments?targetType=file&targetId=${file2Id}&groupId=${gHikersId}`,
        { headers: samAuth }
      );
      if (samGetFile.status !== 403) {
        throw new Error(`Non-member read file comments returned ${samGetFile.status}, want 403`);
      }

      // Also cannot comment on a private post's file via another shared group (Everyone)
      const samPrivateFileId = 'pf-sam-private-1';
      run(
        `INSERT OR REPLACE INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type)
         VALUES (?, ?, 'posts/u-sam/priv.jpg', 'photo', 0, 'posts/u-sam/priv.jpg', 500, 'image/jpeg')`,
        [samPrivateFileId, samPostId]
      );
      const mayaTryPrivateFile = await fetch(
        `${baseUrl}/api/comments?targetType=file&targetId=${samPrivateFileId}&groupId=${gEveryoneId}`,
        { headers: mayaAuth }
      );
      if (mayaTryPrivateFile.status !== 403 && mayaTryPrivateFile.status !== 404) {
        throw new Error(`Unauthorized file access via shared circle returned ${mayaTryPrivateFile.status}, want 403 or 404`);
      }

      // Feed & post detail return per-file commentsCount and combined total commentsCount
      const postDetail: any = await (
        await fetch(`${baseUrl}/api/posts/${multiPostId}?groupId=${gHikersId}`, { headers: mayaAuth })
      ).json();
      const f1 = postDetail.post?.files?.find((f: any) => f.id === file1Id);
      const f2 = postDetail.post?.files?.find((f: any) => f.id === file2Id);
      if (f1?.commentsCount !== 0 || f2?.commentsCount !== 1 || postDetail.post?.commentsCount !== 1) {
        throw new Error(`Unexpected file/post comment counts: ${JSON.stringify(postDetail.post)}`);
      }

      // Maya received notification linking to Photo #2 (?file=...)
      const mayaNotifs: any = await (
        await fetch(`${baseUrl}/api/notifications`, { headers: mayaAuth })
      ).json();
      const photoNotif = (mayaNotifs.notifications || []).find(
        (n: any) => typeof n.link === 'string' && n.link.includes(`file=${file2Id}`)
      );
      if (!photoNotif) {
        throw new Error('Owner did not receive notification with fileId deep link');
      }

      results.push({ name: 'Per-photo comments isolation, access control & counts', passed: true });
    } catch (err: any) {
      console.error('✗ FAIL: Test 15 failed:', err.message);
      results.push({ name: 'Per-photo comments isolation, access control & counts', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test Case 16: Convert memory to Event replaces standalone card cleanly + Trash/Restore
    // -------------------------------------------------------------
    console.log('\n[Test 16] Convert memory to Event deduplication, idempotency & Event trash/restore:');
    try {
      const mayaToken = await loginUser(baseUrl, 'maya', 'secret123');
      const mayaAuth = { Authorization: `Bearer ${mayaToken}`, 'Content-Type': 'application/json' };
      const nowIso = new Date().toISOString();
      const convPostId = 'p-convert-dedup-test';

      run(
        `INSERT OR REPLACE INTO posts (id, owner_id, caption, taken_at, uploaded_at, date_basis, is_standalone, deleted_at, created_at)
         VALUES (?, 'u-maya', 'Simmi Birthday Test', ?, ?, 'taken_at', 1, NULL, ?)`,
        [convPostId, nowIso, nowIso, nowIso]
      );
      run(
        `INSERT OR REPLACE INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type)
         VALUES ('pf-conv-1', ?, 'posts/u-maya/c1.jpg', 'photo', 0, 'posts/u-maya/c1.jpg', 1000, 'image/jpeg')`,
        [convPostId]
      );
      run(
        `INSERT OR REPLACE INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type)
         VALUES ('pf-conv-2', ?, 'posts/u-maya/c2.jpg', 'photo', 1, 'posts/u-maya/c2.jpg', 1000, 'image/jpeg')`,
        [convPostId]
      );
      run(
        `INSERT OR REPLACE INTO item_groups (id, item_type, item_id, group_id, added_by, is_reference, reference_status, added_at)
         VALUES ('ig-conv-hikers', 'post', ?, ?, 'u-maya', 0, 'approved', ?)`,
        [convPostId, gHikersId, nowIso]
      );
      run(
        `INSERT OR REPLACE INTO comments (id, target_type, target_id, group_id, author_id, text, created_at)
         VALUES ('c-conv-pre', 'post', ?, ?, 'u-maya', 'Pre-conversion comment', ?)`,
        [convPostId, gHikersId, nowIso]
      );

      // Convert post to event
      const convRes = await fetch(`${baseUrl}/api/posts/${convPostId}/convert-to-event`, {
        method: 'POST',
        headers: mayaAuth,
        body: JSON.stringify({ title: 'Simmi Birthday Event', eventDate: nowIso.slice(0, 10), eventPlace: 'Meet' }),
      });
      const convData: any = await convRes.json();
      if (convRes.status !== 201 || !convData.albumId) {
        throw new Error(`Convert failed: ${convRes.status} ${JSON.stringify(convData)}`);
      }

      // Converting again is idempotent (no second event created)
      const convAgainRes = await fetch(`${baseUrl}/api/posts/${convPostId}/convert-to-event`, {
        method: 'POST',
        headers: mayaAuth,
        body: JSON.stringify({ title: 'Simmi Birthday Event' }),
      });
      const convAgainData: any = await convAgainRes.json();
      if (!convAgainData.alreadyConverted || convAgainData.albumId !== convData.albumId) {
        throw new Error(`Repeat convert was not idempotent: ${JSON.stringify(convAgainData)}`);
      }

      // Feed must show ONLY the Event collection_card with 2 photos, and NO duplicate single_post
      const feedAfter: any = await (await fetch(`${baseUrl}/api/feed?limit=30`, { headers: mayaAuth })).json();
      const dupPostInFeed = (feedAfter.items || []).find((i: any) => i.type === 'single_post' && i.id === convPostId);
      const eventInFeed = (feedAfter.items || []).find((i: any) => i.type === 'collection_card' && i.id === convData.albumId);
      if (dupPostInFeed) {
        throw new Error('Converted post still appeared as a duplicate single_post on the feed!');
      }
      if (!eventInFeed || eventInFeed.itemCount !== 2 || !eventInFeed.isEvent) {
        throw new Error(`Converted event missing or wrong count in feed: ${JSON.stringify(eventInFeed)}`);
      }

      // Pre-conversion memory comment migrated to the event album
      const albumComments: any = await (
        await fetch(`${baseUrl}/api/comments?targetType=album&targetId=${convData.albumId}&groupId=${gHikersId}`, {
          headers: mayaAuth,
        })
      ).json();
      if (!albumComments.comments?.some((c: any) => c.text === 'Pre-conversion comment')) {
        throw new Error('Pre-conversion memory comment did not migrate to converted event');
      }

      // Soft-delete (Move to Trash) the event
      const trashRes = await fetch(`${baseUrl}/api/albums/${convData.albumId}`, {
        method: 'DELETE',
        headers: mayaAuth,
        body: JSON.stringify({ permanent: false }),
      });
      if (!trashRes.ok) throw new Error(`Soft delete album failed: ${trashRes.status}`);

      // Event removed from feed and appears in trash list
      const feedWhileTrashed: any = await (await fetch(`${baseUrl}/api/feed?limit=30`, { headers: mayaAuth })).json();
      if ((feedWhileTrashed.items || []).some((i: any) => i.id === convData.albumId || i.id === convPostId)) {
        throw new Error('Trashed event or backing post still visible in feed');
      }
      const trashList: any = await (await fetch(`${baseUrl}/api/posts/trash/list`, { headers: mayaAuth })).json();
      const trashedEntry = (trashList.trash || []).find((t: any) => t.itemType === 'album' && t.id === convData.albumId);
      if (!trashedEntry) {
        throw new Error('Trashed event missing from /api/posts/trash/list');
      }

      // Restore event from trash -> comes back with 2 photos and still no duplicate single_post
      const restoreRes = await fetch(`${baseUrl}/api/albums/${convData.albumId}/restore`, {
        method: 'POST',
        headers: mayaAuth,
      });
      if (!restoreRes.ok) throw new Error(`Restore album failed: ${restoreRes.status}`);

      const feedRestored: any = await (await fetch(`${baseUrl}/api/feed?limit=30`, { headers: mayaAuth })).json();
      const restoredEvent = (feedRestored.items || []).find((i: any) => i.type === 'collection_card' && i.id === convData.albumId);
      const restoredDupPost = (feedRestored.items || []).find((i: any) => i.type === 'single_post' && i.id === convPostId);
      if (!restoredEvent || restoredEvent.itemCount !== 2 || restoredDupPost) {
        throw new Error(`Restored event invalid: event=${JSON.stringify(restoredEvent)} dup=${Boolean(restoredDupPost)}`);
      }

      // Permanent delete removes album and exclusive backing post cleanly
      const permDelRes = await fetch(`${baseUrl}/api/albums/${convData.albumId}`, {
        method: 'DELETE',
        headers: mayaAuth,
        body: JSON.stringify({ permanent: true }),
      });
      if (!permDelRes.ok) throw new Error(`Permanent delete album failed: ${permDelRes.status}`);
      const orphanPost = queryOne('SELECT id FROM posts WHERE id = ?', [convPostId]);
      if (orphanPost) {
        throw new Error('Permanent event delete left orphan backing post behind');
      }

      results.push({ name: 'Convert memory to Event deduplication, idempotency & Event trash/restore', passed: true });
    } catch (err: any) {
      console.error('✗ FAIL: Test 16 failed:', err.message);
      results.push({ name: 'Convert memory to Event deduplication, idempotency & Event trash/restore', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Test 17: Move and Copy items between posts (existing & new post) + ref-count safe delete
    // -------------------------------------------------------------
    try {
      const mayaToken = await loginUser(baseUrl, 'maya', 'secret123');
      const samToken = await loginUser(baseUrl, 'sam', 'secret123');
      const mayaAuth = { Authorization: `Bearer ${mayaToken}`, 'Content-Type': 'application/json' };
      const samAuth = { Authorization: `Bearer ${samToken}`, 'Content-Type': 'application/json' };
      const tNow = new Date().toISOString();

      // Create two test files on local disk so permanent delete ref-count can be verified
      const diskDir = path.resolve(process.cwd(), 'uploads/posts/u-maya');
      fs.mkdirSync(diskDir, { recursive: true });
      const sharedKey = 'posts/u-maya/transfer-shared.jpg';
      const secondKey = 'posts/u-maya/transfer-second.jpg';
      fs.writeFileSync(path.resolve(process.cwd(), 'uploads', sharedKey), 'shared-bytes');
      fs.writeFileSync(path.resolve(process.cwd(), 'uploads', secondKey), 'second-bytes');

      const postAId = 'p-transfer-src';
      const postBId = 'p-transfer-dst';
      const fileA1Id = 'pf-transfer-a1';
      const fileA2Id = 'pf-transfer-a2';
      const fileB1Id = 'pf-transfer-b1';

      run(
        `INSERT INTO posts (id, owner_id, caption, taken_at, uploaded_at, date_basis, is_standalone, deleted_at, created_at)
         VALUES (?, 'u-maya', 'Source Post', ?, ?, 'taken_at', 1, NULL, ?)`,
        [postAId, tNow, tNow, tNow]
      );
      run(
        `INSERT INTO posts (id, owner_id, caption, taken_at, uploaded_at, date_basis, is_standalone, deleted_at, created_at)
         VALUES (?, 'u-maya', 'Destination Post', ?, ?, 'taken_at', 1, NULL, ?)`,
        [postBId, tNow, tNow, tNow]
      );
      run(
        `INSERT INTO item_groups (id, item_type, item_id, group_id, added_by, is_reference, reference_status, added_at)
         VALUES (?, 'post', ?, ?, 'u-maya', 0, 'approved', ?)`,
        [crypto.randomUUID(), postAId, gHikersId, tNow]
      );
      run(
        `INSERT INTO item_groups (id, item_type, item_id, group_id, added_by, is_reference, reference_status, added_at)
         VALUES (?, 'post', ?, ?, 'u-maya', 0, 'approved', ?)`,
        [crypto.randomUUID(), postBId, gHikersId, tNow]
      );
      run(
        `INSERT INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type)
         VALUES (?, ?, ?, 'photo', 0, ?, 12, 'image/jpeg')`,
        [fileA1Id, postAId, sharedKey, sharedKey]
      );
      run(
        `INSERT INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type)
         VALUES (?, ?, ?, 'photo', 1, ?, 12, 'image/jpeg')`,
        [fileA2Id, postAId, secondKey, secondKey]
      );
      run(
        `INSERT INTO post_files (id, post_id, storage_key, file_type, position, thumb_key, file_size, mime_type)
         VALUES (?, ?, ?, 'photo', 0, ?, 12, 'image/jpeg')`,
        [fileB1Id, postBId, secondKey, secondKey]
      );

      // Add a per-file comment on fileA2Id so we verify Move preserves file comments
      run(
        `INSERT INTO comments (id, target_type, target_id, group_id, author_id, text, created_at)
         VALUES (?, 'file', ?, ?, 'u-maya', 'Moves with item', ?)`,
        [crypto.randomUUID(), fileA2Id, gHikersId, tNow]
      );

      // 1. Unauthorized user (Sam) cannot transfer Maya's items or list her targets
      const unauthTargets = await fetch(`${baseUrl}/api/posts/transfer-targets?excludePostId=${postAId}`, {
        headers: samAuth,
      });
      const unauthTargetsData: any = await unauthTargets.json();
      if ((unauthTargetsData.targets || []).some((t: any) => t.id === postBId)) {
        throw new Error('Sam should not see Maya posts as editable transfer targets');
      }
      const unauthRes = await fetch(`${baseUrl}/api/posts/${postAId}/transfer-items`, {
        method: 'POST',
        headers: samAuth,
        body: JSON.stringify({ action: 'copy', fileIds: [fileA1Id], targetPostId: postBId }),
      });
      if (unauthRes.status !== 403) {
        throw new Error(`Expected 403 for non-owner transfer, got ${unauthRes.status}`);
      }

      // 2. Maya lists transfer targets -> includes Destination Post, excludes Source Post
      const targetsRes = await fetch(`${baseUrl}/api/posts/transfer-targets?excludePostId=${postAId}`, {
        headers: mayaAuth,
      });
      const targetsData: any = await targetsRes.json();
      if (targetsRes.status !== 200 || !targetsData.targets?.some((t: any) => t.id === postBId)) {
        throw new Error('Destination Post missing from transfer-targets');
      }
      if (targetsData.targets?.some((t: any) => t.id === postAId)) {
        throw new Error('Excluded source post should not appear in transfer-targets');
      }

      // 3. Copy fileA1Id into a brand new post
      const copyNewRes = await fetch(`${baseUrl}/api/posts/${postAId}/transfer-items`, {
        method: 'POST',
        headers: mayaAuth,
        body: JSON.stringify({
          action: 'copy',
          fileIds: [fileA1Id],
          createNewPost: { caption: 'Copied Standalone', takenAt: '2026-08-10' },
        }),
      });
      const copyNewData: any = await copyNewRes.json();
      if (!copyNewRes.ok || !copyNewData.createdNewPost || copyNewData.targetFiles?.length !== 1) {
        throw new Error(`Copy to new post failed: ${JSON.stringify(copyNewData)}`);
      }
      if (copyNewData.sourceFiles?.length !== 2) {
        throw new Error('Copy should keep both files in source post');
      }

      // Permanently deleting the copied post must NOT unlink sharedKey on disk because postAId still uses it
      const delCopiedPostRes = await fetch(`${baseUrl}/api/posts/${copyNewData.targetPostId}`, {
        method: 'DELETE',
        headers: mayaAuth,
        body: JSON.stringify({ permanent: true }),
      });
      if (!delCopiedPostRes.ok) {
        throw new Error(`Failed to delete copied post: ${delCopiedPostRes.status}`);
      }
      if (!fs.existsSync(path.resolve(process.cwd(), 'uploads', sharedKey))) {
        throw new Error('Permanent delete of copied post deleted shared file still referenced by original post!');
      }

      // 4. Move fileA2Id from postAId into existing postBId (preserves file ID & comments, re-indexes source)
      const moveRes = await fetch(`${baseUrl}/api/posts/${postAId}/transfer-items`, {
        method: 'POST',
        headers: mayaAuth,
        body: JSON.stringify({ action: 'move', fileIds: [fileA2Id], targetPostId: postBId }),
      });
      const moveData: any = await moveRes.json();
      if (!moveRes.ok || moveData.sourcePostDeleted || moveData.sourceFiles?.length !== 1 || moveData.targetFiles?.length !== 2) {
        throw new Error(`Move to existing post failed: ${JSON.stringify(moveData)}`);
      }
      const movedComments: any = await (
        await fetch(`${baseUrl}/api/comments?targetType=file&targetId=${fileA2Id}&groupId=${gHikersId}`, {
          headers: mayaAuth,
        })
      ).json();
      if (!movedComments.comments?.some((c: any) => c.text === 'Moves with item')) {
        throw new Error('Per-file comment did not move with the transferred item');
      }

      // 5. Move the last remaining item (fileA1Id) out of postAId -> cleans up empty source post
      const moveLastRes = await fetch(`${baseUrl}/api/posts/${postAId}/transfer-items`, {
        method: 'POST',
        headers: mayaAuth,
        body: JSON.stringify({ action: 'move', fileIds: [fileA1Id], targetPostId: postBId }),
      });
      const moveLastData: any = await moveLastRes.json();
      if (!moveLastRes.ok || !moveLastData.sourcePostDeleted || moveLastData.targetFiles?.length !== 3) {
        throw new Error(`Move last item failed: ${JSON.stringify(moveLastData)}`);
      }
      const removedSource = queryOne('SELECT id FROM posts WHERE id = ?', [postAId]);
      if (removedSource) {
        throw new Error('Empty source post should be removed when last item is moved out');
      }

      // Cleanup destination post
      await fetch(`${baseUrl}/api/posts/${postBId}`, {
        method: 'DELETE',
        headers: mayaAuth,
        body: JSON.stringify({ permanent: true }),
      });

      results.push({ name: 'Move & Copy items across existing/new posts with ref-safe cleanup', passed: true });
    } catch (err: any) {
      console.error('✗ FAIL: Test 17 failed:', err.message);
      results.push({ name: 'Move & Copy items across existing/new posts with ref-safe cleanup', passed: false, error: err.message });
    }

    // -------------------------------------------------------------
    // Summary
    // -------------------------------------------------------------
    console.log('\n=======================================');
    console.log('TEST SUMMARY:');
    let allPassed = true;
    for (const r of results) {
      console.log(`${r.passed ? '✓ PASS' : '✗ FAIL'} : ${r.name}${r.passed || !r.error ? '' : ` — ${r.error}`}`);
      if (!r.passed) allPassed = false;
    }
    console.log('=======================================');

    server.closeAllConnections?.();
    server.close();

    if (fs.existsSync(testDbFile)) {
      try {
        fs.unlinkSync(testDbFile);
      } catch {}
    }

    process.exit(allPassed ? 0 : 1);
  } catch (err) {
    console.error('Fatal test error:', err);
    if (fs.existsSync(testDbFile)) {
      try {
        fs.unlinkSync(testDbFile);
      } catch {}
    }
    server.close();
    process.exit(1);
  }
}

runTests();
