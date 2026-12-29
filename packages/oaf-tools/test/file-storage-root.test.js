/**
 * Unit tests for @oaf/oaf-tools fileStorageRoot() resolution and safe fallback.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileStorageRoot } from '../lib/index.js';

test('fileStorageRoot: prefers FILE_STORAGE_LOCAL_DIR over OAF_FILES_DIR and falls back safely', () => {
  const prevLocal = process.env.FILE_STORAGE_LOCAL_DIR;
  const prevOaf = process.env.OAF_FILES_DIR;
  const base = mkdtempSync(join(tmpdir(), 'oaf-tools-storage-'));
  const dirA = join(base, 'local-dir');
  const dirB = join(base, 'oaf-dir');

  try {
    process.env.FILE_STORAGE_LOCAL_DIR = dirA;
    process.env.OAF_FILES_DIR = dirB;
    assert.equal(fileStorageRoot(), dirA);
    assert.equal(existsSync(dirA), true);

    delete process.env.FILE_STORAGE_LOCAL_DIR;
    assert.equal(fileStorageRoot(), dirB);
    assert.equal(existsSync(dirB), true);

    // Unwritable / impossible path falls back to /tmp/oaf-dsh-files
    process.env.FILE_STORAGE_LOCAL_DIR = '/dev/null/not-a-dir';
    delete process.env.OAF_FILES_DIR;
    assert.equal(fileStorageRoot(), '/tmp/oaf-dsh-files');
    assert.equal(existsSync('/tmp/oaf-dsh-files'), true);
  } finally {
    if (prevLocal === undefined) delete process.env.FILE_STORAGE_LOCAL_DIR;
    else process.env.FILE_STORAGE_LOCAL_DIR = prevLocal;
    if (prevOaf === undefined) delete process.env.OAF_FILES_DIR;
    else process.env.OAF_FILES_DIR = prevOaf;
    rmSync(base, { recursive: true, force: true });
  }
});

test('OafToolsService: inject declares only required tools service', async () => {
  const mod = await import('../lib/index.js');
  assert.deepEqual(mod.default.inject, ['tools']);
});
