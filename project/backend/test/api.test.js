const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

// Runs the real server on a free port with a temporary database, so the tests
// never touch project/backend/data.
let server;
let port;
let tempDir;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port: freePort } = probe.address();
      probe.close(() => resolve(freePort));
    });
  });
}

// Uses node:http because fetch does not allow setting the Host header.
function request(method, urlPath, { body, headers = {}, host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        path: `/api${urlPath}`,
        method,
        timeout: 5000,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: /json/.test(res.headers['content-type']) ? JSON.parse(text) : text,
          })
        );
      }
    );
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

async function create(resource, body) {
  const res = await request('POST', `/${resource}`, { body });
  assert.equal(res.status, 201);
  return res.body;
}

async function listTitles(query) {
  const res = await request('GET', `/bookmarks?${query}`);
  assert.equal(res.status, 200);
  return res.body.map((bookmark) => bookmark.title).sort();
}

before(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookmarks-test-'));
  port = await getFreePort();
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      BOOKMARKS_DB_PATH: path.join(tempDir, 'test.db'),
      ALLOWED_HOSTS: 'my-mac.local',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    server.stdout.once('data', resolve);
    server.once('error', reject);
    server.once('exit', (code) => reject(new Error(`server exited with code ${code}`)));
  });
});

after(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const { id } of (await request('GET', '/bookmarks?limit=200')).body) {
    await request('DELETE', `/bookmarks/${id}`);
  }
  for (const { id } of (await request('GET', '/folders')).body) {
    await request('DELETE', `/folders/${id}`);
  }
});

test('accepts localhost, IP addresses, and ALLOWED_HOSTS', async () => {
  for (const host of ['localhost', `localhost:${port}`, '127.0.0.1', '[::1]:80', 'My-Mac.local']) {
    const res = await request('GET', '/tags', { headers: { Host: host } });
    assert.equal(res.status, 200, host);
  }
});

test('rejects other hostnames without acting on the request', async () => {
  const bookmark = await create('bookmarks', { url: 'example.com', title: 'keep' });
  for (const host of ['evil.example', 'localhost.evil.example', '127.0.0.1.evil.example']) {
    const res = await request('DELETE', `/bookmarks/${bookmark.id}`, { headers: { Host: host } });
    assert.equal(res.status, 403, host);
  }
  assert.deepEqual(await listTitles(''), ['keep']);
});

test('does not give other websites access through CORS', async () => {
  const headers = { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'DELETE' };
  for (const method of ['GET', 'OPTIONS']) {
    const res = await request(method, '/bookmarks', { headers });
    assert.equal(res.headers['access-control-allow-origin'], undefined, method);
  }
});

const lanAddress = Object.values(os.networkInterfaces())
  .flat()
  .find((address) => address.family === 'IPv4' && !address.internal)?.address;

test('is not reachable from the network', { skip: !lanAddress && 'no network' }, async () => {
  await assert.rejects(request('GET', '/tags', { host: lanAddress }));
});

test('filters by folder, favorite, and tag', async () => {
  const folder = await create('folders', { name: 'Work' });
  await create('bookmarks', { url: 'a.com', title: 'a', folderId: folder.id, tags: ['News'] });
  await create('bookmarks', { url: 'b.com', title: 'b', isFavorite: true, tags: ['news', 'x'] });
  await create('bookmarks', { url: 'c.com', title: 'c' });

  assert.deepEqual(await listTitles(`folderId=${folder.id}`), ['a']);
  assert.deepEqual(await listTitles('folderId=none'), ['b', 'c']);
  assert.deepEqual(await listTitles('favorite=true'), ['b']);
  assert.deepEqual(await listTitles('tag=NEWS'), ['a', 'b']);
  assert.deepEqual(await listTitles(`tag=news&folderId=${folder.id}`), ['a']);
  assert.equal((await request('GET', '/bookmarks?folderId=abc')).status, 400);
});

test('searches every text field and treats wildcards literally', async () => {
  await create('bookmarks', { url: 'needle.com', title: 'url' });
  await create('bookmarks', { url: 'b.com', title: 'Needle title' });
  await create('bookmarks', { url: 'c.com', title: 'description', description: 'a needle' });
  await create('bookmarks', { url: 'd.com', title: 'tag', tags: ['needle'] });
  await create('bookmarks', { url: 'e.com', title: '100% done' });

  assert.deepEqual(await listTitles('q=NEEDLE'), ['Needle title', 'description', 'tag', 'url']);
  assert.deepEqual(await listTitles('q=%25'), ['100% done']);
  assert.deepEqual(await listTitles('q=_'), []);
});

test('pages through every bookmark once, newest first', async () => {
  const expected = [];
  for (let i = 0; i < 5; i += 1) {
    expected.unshift((await create('bookmarks', { url: `${i}.com` })).id);
  }

  const seen = [];
  const hasMore = [];
  let cursor = '';
  do {
    const res = await request('GET', `/bookmarks?limit=2${cursor}`);
    seen.push(...res.body.map((bookmark) => bookmark.id));
    hasMore.push(res.headers['x-has-more']);
    const last = res.body.at(-1);
    cursor = `&cursorCreatedAt=${encodeURIComponent(last.createdAt)}&cursorId=${last.id}`;
  } while (hasMore.at(-1) === 'true');

  assert.deepEqual(seen, expected);
  assert.deepEqual(hasMore, ['true', 'true', 'false']);
  assert.equal((await request('GET', '/bookmarks?cursorId=1')).status, 400);
});

test('editing keeps omitted fields and updates tag filtering', async () => {
  const { id } = await create('bookmarks', { url: 'a.com', title: 'a', tags: ['old'] });
  const res = await request('PUT', `/bookmarks/${id}`, { body: { tags: ['new'] } });

  assert.equal(res.status, 200);
  assert.equal(res.body.title, 'a');
  assert.equal(res.body.url, 'https://a.com');
  assert.deepEqual(await listTitles('tag=old'), []);
  assert.deepEqual(await listTitles('tag=new'), ['a']);
});

test('deleting a folder deletes only its bookmarks', async () => {
  const folder = await create('folders', { name: 'Temp' });
  await create('bookmarks', { url: 'a.com', title: 'inside', folderId: folder.id, tags: ['t'] });
  await create('bookmarks', { url: 'b.com', title: 'outside' });

  assert.equal((await request('DELETE', `/folders/${folder.id}`)).status, 204);
  assert.deepEqual(await listTitles(''), ['outside']);
  assert.deepEqual((await request('GET', '/tags')).body, []);
});
