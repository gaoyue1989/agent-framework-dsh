import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  S3StorageClient,
  SkillS3SyncService,
  parseFileS3Config,
  parseSkillS3Config,
  signS3Request,
} from '../lib/s3-storage.js';

function startMockS3Server() {
  const objects = new Map(); // bucket/key -> { buffer, contentType, etag, lastModified }
  const seenAuth = [];

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      seenAuth.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        amzDate: req.headers['x-amz-date'],
        contentSha256: req.headers['x-amz-content-sha256'],
      });

      const u = new URL(req.url, `http://${req.headers.host}`);
      const parts = u.pathname.replace(/^\/+/, '').split('/');
      const bucket = decodeURIComponent(parts[0] ?? '');
      const key = parts.slice(1).map(decodeURIComponent).join('/');

      if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
        const prefix = u.searchParams.get('prefix') ?? '';
        const items = [];
        for (const [full, obj] of objects.entries()) {
          if (!full.startsWith(`${bucket}/`)) continue;
          const k = full.slice(bucket.length + 1);
          if (k.startsWith(prefix)) {
            items.push({ key: k, ...obj });
          }
        }
        items.sort((a, b) => a.key.localeCompare(b.key));
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <Name>${bucket}</Name>
  <IsTruncated>false</IsTruncated>
  ${items.map(it => `<Contents><Key>${it.key}</Key><LastModified>${it.lastModified}</LastModified><ETag>"${it.etag}"</ETag><Size>${it.buffer.length}</Size></Contents>`).join('\n')}
</ListBucketResult>`;
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(xml);
        return;
      }

      const full = `${bucket}/${key}`;

      if (req.method === 'PUT') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const buffer = Buffer.concat(chunks);
        const etag = createHash('md5').update(buffer).digest('hex');
        const contentType = req.headers['content-type'] ?? 'application/octet-stream';
        const lastModified = new Date().toUTCString();
        objects.set(full, { buffer, contentType, etag, lastModified });
        res.writeHead(200, { ETag: `"${etag}"` });
        res.end();
        return;
      }

      if (req.method === 'GET') {
        const obj = objects.get(full);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': obj.contentType,
          'Content-Length': String(obj.buffer.length),
          ETag: `"${obj.etag}"`,
          'Last-Modified': obj.lastModified,
        });
        res.end(obj.buffer);
        return;
      }

      if (req.method === 'HEAD') {
        const obj = objects.get(full);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': obj.contentType,
          'Content-Length': String(obj.buffer.length),
          ETag: `"${obj.etag}"`,
          'Last-Modified': obj.lastModified,
        });
        res.end();
        return;
      }

      if (req.method === 'DELETE') {
        if (!objects.has(full)) {
          res.writeHead(404);
          res.end();
          return;
        }
        objects.delete(full);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        endpoint: `http://127.0.0.1:${port}`,
        seenAuth,
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}

test('parseFileS3Config & parseSkillS3Config: defaults and SKILL->FILE fallback chain', () => {
  const fileDef = parseFileS3Config({});
  assert.equal(fileDef.type, 'local');
  assert.equal(fileDef.localDir, '/data/files');
  assert.equal(fileDef.bucket, 'agent-files');
  assert.equal(fileDef.region, 'us-east-1');

  const skillFallback = parseSkillS3Config({
    FILE_STORAGE_TYPE: 's3',
    FILE_STORAGE_S3_ENDPOINT: 'http://minio:9000/',
    FILE_STORAGE_S3_ACCESS_KEY: 'ak-file',
    FILE_STORAGE_S3_SECRET_KEY: 'sk-file',
    FILE_STORAGE_S3_BUCKET: 'shared-bucket',
    FILE_STORAGE_S3_REGION: 'ap-southeast-1',
    SKILL_STORAGE_TYPE: 's3',
    SKILL_STORAGE_S3_PREFIX: '/skills/prod/',
    SKILL_SYNC_INTERVAL_MS: '3000',
    SKILL_UPGRADE_POLICY: 'skip_existing',
  });
  assert.equal(skillFallback.type, 's3');
  assert.equal(skillFallback.endpoint, 'http://minio:9000');
  assert.equal(skillFallback.accessKeyId, 'ak-file');
  assert.equal(skillFallback.secretAccessKey, 'sk-file');
  assert.equal(skillFallback.bucket, 'shared-bucket');
  assert.equal(skillFallback.prefix, 'skills/prod');
  assert.equal(skillFallback.region, 'ap-southeast-1');
  assert.equal(skillFallback.syncIntervalMs, 3000);
  assert.equal(skillFallback.upgradePolicy, 'skip_existing');
});

test('signS3Request: matches official AWS SigV4 GET object test vector', () => {
  // AWS S3 Signature Version 4 official test vector (GET /test.txt)
  const headers = signS3Request({
    method: 'GET',
    url: 'https://examplebucket.s3.amazonaws.com/test.txt',
    headers: { range: 'bytes=0-9' },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    service: 's3',
    now: new Date('2013-05-24T00:00:00Z'),
  });

  assert.equal(headers['x-amz-date'], '20130524T000000Z');
  assert.equal(headers['x-amz-content-sha256'], 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(
    headers.Authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, '
    + 'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, '
    + 'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  );
});

test('S3StorageClient: builds path-style and virtual-hosted-style URLs', () => {
  const pathClient = new S3StorageClient({
    endpoint: 'http://minio.local:9000',
    bucket: 'my-bucket',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    pathStyle: true,
  });
  assert.equal(pathClient.buildUrl('dir/file.txt').toString(), 'http://minio.local:9000/my-bucket/dir/file.txt');

  const vhClient = new S3StorageClient({
    endpoint: 'https://s3.us-east-1.amazonaws.com',
    bucket: 'my-bucket',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    pathStyle: false,
  });
  assert.equal(vhClient.buildUrl('dir/file.txt').toString(), 'https://my-bucket.s3.us-east-1.amazonaws.com/dir/file.txt');
});

test('S3StorageClient: PUT / GET / HEAD / LIST / DELETE against local mock S3 server', async () => {
  const srv = await startMockS3Server();
  try {
    const client = new S3StorageClient({
      endpoint: srv.endpoint,
      accessKeyId: 'test-ak',
      secretAccessKey: 'test-sk',
      bucket: 'agent-files',
      region: 'us-east-1',
    });

    // Missing object -> null
    assert.equal(await client.getObject('missing.txt'), null);
    assert.equal(await client.headObject('missing.txt'), null);

    // PUT
    const putRes = await client.putObject('docs/hello.txt', 'hello s3', { contentType: 'text/plain' });
    assert.equal(putRes.status, 200);
    assert.ok(putRes.etag.length > 0);

    // HEAD
    const head = await client.headObject('docs/hello.txt');
    assert.equal(head.contentType, 'text/plain');
    assert.equal(head.size, 8);
    assert.equal(head.etag, putRes.etag);

    // GET
    const got = await client.getObject('docs/hello.txt');
    assert.equal(got.buffer.toString('utf8'), 'hello s3');
    assert.equal(got.contentType, 'text/plain');
    assert.equal(got.size, 8);

    // LIST
    await client.putObject('docs/nested/a.md', '# A', { contentType: 'text/markdown' });
    const listed = await client.listObjects('docs/');
    assert.deepEqual(listed.map(x => x.key), ['docs/hello.txt', 'docs/nested/a.md']);

    // DELETE
    assert.equal(await client.deleteObject('docs/hello.txt'), true);
    assert.equal(await client.getObject('docs/hello.txt'), null);
    assert.equal(await client.deleteObject('docs/hello.txt'), false);

    // Every request carried SigV4 headers
    assert.ok(srv.seenAuth.every(r => r.authorization?.startsWith('AWS4-HMAC-SHA256 ')));
  } finally {
    await srv.close();
  }
});

test('SkillS3SyncService.syncOnce: pulls skill files and respects overwrite vs skip_existing', async () => {
  const srv = await startMockS3Server();
  const dir = await mkdtemp(join(tmpdir(), 'oaf-s3-sync-'));
  try {
    const client = new S3StorageClient({
      endpoint: srv.endpoint,
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      bucket: 'agent-files',
    });

    await client.putObject('skills/alpha/SKILL.md', 'remote-v1', { contentType: 'text/markdown' });
    await client.putObject('skills/alpha/scripts/run.sh', '#!/bin/sh\necho hi\n', { contentType: 'text/plain' });

    // Pre-create local file to test skip_existing
    await mkdir(join(dir, 'alpha'), { recursive: true });
    await writeFile(join(dir, 'alpha/SKILL.md'), 'local-custom', 'utf8');

    const skipSync = new SkillS3SyncService({
      client,
      stagingDir: dir,
      prefix: 'skills',
      upgradePolicy: 'skip_existing',
    });
    const r1 = await skipSync.syncOnce();
    assert.equal(r1.downloaded, 1);
    assert.equal(r1.skipped, 1);
    assert.equal(r1.errors.length, 0);
    assert.equal(await readFile(join(dir, 'alpha/SKILL.md'), 'utf8'), 'local-custom');
    assert.equal(await readFile(join(dir, 'alpha/scripts/run.sh'), 'utf8'), '#!/bin/sh\necho hi\n');

    // Now test overwrite policy
    const overwriteSync = new SkillS3SyncService({
      client,
      stagingDir: dir,
      prefix: 'skills',
      upgradePolicy: 'overwrite',
    });
    const r2 = await overwriteSync.syncOnce();
    assert.equal(r2.downloaded, 2);
    assert.equal(r2.skipped, 0);
    assert.equal(r2.errors.length, 0);
    assert.equal(await readFile(join(dir, 'alpha/SKILL.md'), 'utf8'), 'remote-v1');

    // start() & stop() lifecycle
    overwriteSync.start();
    overwriteSync.stop();
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});
