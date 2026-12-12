/**
 * Unit tests for Phase 1B AgentScope parity module (`lib/skill-bundle.js`):
 * - computeSkillsBundleVersion (deterministic SHA-256, multi-dir, frontmatter canonical name, disabled overlay)
 * - buildSkillsBundleZip & checkSkillsBundleETag (ZIP packaging, ETag/304, ?version= matching)
 * - validateUserSkillZip & extractUserSkillFromZip (flat/wrapped, supporting files, binary skip, security guards)
 * - buildUserSkillZip & skillDownloadContentDisposition (array/object/Map files, round-trip, RFC 5987)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractZipToDir } from '../lib/skill-batch.js';
import {
  SERVER_PROTOCOL,
  buildPathZip,
  buildSkillsBundleZip,
  buildUserSkillZip,
  checkSkillsBundleETag,
  computeSkillsBundleVersion,
  extractUserSkillFromZip,
  readZipEntries,
  skillDownloadContentDisposition,
  validateUserSkillZip,
} from '../lib/skill-bundle.js';

function makeTmpDir(prefix = 'oaf-skill-bundle-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

/** Craft a raw ZIP buffer with an arbitrary entry name (even unsafe paths like ../evil.txt) for security tests. */
function makeRawUnsafeZip(entryName, dataBuf) {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const data = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(String(dataBuf), 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(0, 8); // stored
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);

  const cdOffset = local.length + nameBuf.length + data.length;
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0x0800, 8);
  cd.writeUInt16LE(0, 10);
  cd.writeUInt32LE(data.length, 20);
  cd.writeUInt32LE(data.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length + nameBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([local, nameBuf, data, cd, nameBuf, eocd]);
}

// ── 1. computeSkillsBundleVersion ────────────────────────────────────────────

test('computeSkillsBundleVersion: handles empty and missing directories deterministically', () => {
  const missingDir = path.join(os.tmpdir(), 'oaf-nonexistent-skills-dir-99999');
  const v1 = computeSkillsBundleVersion([]);
  const v2 = computeSkillsBundleVersion([missingDir]);
  assert.match(v1.version, /^[0-9a-f]{64}$/);
  assert.equal(v1.version, v2.version);
  assert.equal(v1.count, 0);
  assert.equal(v1.skillCount, 0);
  assert.equal(v1.fileCount, 0);
  assert.equal(v1.sizeBytes, 0);
  assert.equal(v1.updated_at, null);
  assert.deepEqual(v1.skills, []);
  assert.equal(v1.serverProtocol, SERVER_PROTOCOL);
});

test('computeSkillsBundleVersion: deterministic SHA-256 across multiple dirs, frontmatter canonical names, and disabled overlay', () => {
  const dirA = makeTmpDir('skills-a-');
  const dirB = makeTmpDir('skills-b-');
  try {
    writeFile(dirA, 'alpha-dir/SKILL.md', '---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n');
    writeFile(dirA, 'alpha-dir/scripts/run.sh', '#!/bin/sh\necho alpha\n');
    writeFile(dirA, '.hidden/SKILL.md', '---\nname: hidden\ndescription: Hidden\n---\n');
    writeFile(dirA, '_bundles/SKILL.md', '---\nname: reserved\ndescription: Reserved\n---\n');

    writeFile(dirB, 'beta/SKILL.md', '---\nname: beta\ndescription: Beta skill\n---\n# Beta\n');
    // Duplicate canonical name 'alpha' in dirB should be shadowed by dirA
    writeFile(dirB, 'alpha-dup/SKILL.md', '---\nname: alpha\ndescription: Shadowed alpha\n---\n# Shadowed\n');

    const first = computeSkillsBundleVersion([dirA, dirB]);
    const second = computeSkillsBundleVersion([dirA, dirB]);
    assert.equal(first.version, second.version);
    assert.match(first.version, /^[0-9a-f]{64}$/);
    assert.equal(first.count, 2);
    assert.equal(first.skillCount, 2);
    assert.equal(first.fileCount, 3);
    assert.deepEqual(first.skills, ['alpha', 'beta']);
    assert.ok(typeof first.updated_at === 'string' && !Number.isNaN(Date.parse(first.updated_at)));

    // Mutating a file changes version fingerprint
    writeFile(dirB, 'beta/SKILL.md', '---\nname: beta\ndescription: Beta skill v2\n---\n# Beta v2\n');
    const afterEdit = computeSkillsBundleVersion([dirA, dirB]);
    assert.notEqual(afterEdit.version, first.version);

    // Disabling via .skill-states.json excludes skill and changes fingerprint
    writeFile(dirB, '.skill-states.json', JSON.stringify(['beta']));
    const afterDisable = computeSkillsBundleVersion([dirA, dirB]);
    assert.notEqual(afterDisable.version, afterEdit.version);
    assert.equal(afterDisable.count, 1);
    assert.deepEqual(afterDisable.skills, ['alpha']);

    // Disabling via options.disabled also works
    const afterOptDisable = computeSkillsBundleVersion([dirA, dirB], {
      disabled: ['alpha'],
      loadSkillStates: false,
    });
    assert.equal(afterOptDisable.count, 1);
    assert.deepEqual(afterOptDisable.skills, ['beta']);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

// ── 2. buildSkillsBundleZip & checkSkillsBundleETag ──────────────────────────

test('buildSkillsBundleZip: deterministic ZIP packaging, extractable with nested paths, and ETag/304 checks', () => {
  const dir = makeTmpDir('bundle-zip-');
  const extractDir = makeTmpDir('bundle-extract-');
  try {
    writeFile(dir, 'dir-one/SKILL.md', '---\nname: skill-one\ndescription: One\n---\nBody 1\n');
    writeFile(dir, 'dir-one/scripts/tool.py', 'print("ok")\n');
    writeFile(dir, 'skill-two/SKILL.md', '---\nname: skill-two\ndescription: Two\n---\nBody 2\n');
    writeFile(dir, '.skill-states.json', JSON.stringify(['skill-two']));

    const ver = computeSkillsBundleVersion(dir);
    const b1 = buildSkillsBundleZip(dir);
    const b2 = buildSkillsBundleZip(dir);

    assert.equal(b1.status, 200);
    assert.equal(b1.notModified, false);
    assert.equal(b1.version, ver.version);
    assert.equal(b1.etag, `"${ver.version}"`);
    assert.equal(b1.count, 1);
    assert.equal(b1.fileCount, 2);
    assert.ok(Buffer.isBuffer(b1.buffer));
    assert.equal(b1.size, b1.buffer.length);
    // Byte-for-byte determinism
    assert.equal(b1.sha256, b2.sha256);
    assert.deepEqual(b1.buffer, b2.buffer);

    // Extract with in-memory reader and verify canonical name prefixing + disabled exclusion
    const entries = readZipEntries(b1.buffer);
    assert.deepEqual(entries.map((e) => e.path), ['skill-one/SKILL.md', 'skill-one/scripts/tool.py']);
    assert.equal(entries[1].data.toString('utf8'), 'print("ok")\n');

    // Also verify compatibility with skill-batch.js extractZipToDir
    extractZipToDir(b1.buffer, extractDir);
    assert.equal(
      fs.readFileSync(path.join(extractDir, 'skill-one', 'scripts', 'tool.py'), 'utf8'),
      'print("ok")\n',
    );

    // ETag / If-None-Match 304 checks
    const notModQuoted = buildSkillsBundleZip(dir, { ifNoneMatch: `"${ver.version}"` });
    assert.equal(notModQuoted.notModified, true);
    assert.equal(notModQuoted.status, 304);
    assert.equal(notModQuoted.buffer, null);

    const notModWeak = buildSkillsBundleZip(dir, { ifNoneMatch: `W/"${ver.version}"` });
    assert.equal(notModWeak.notModified, true);
    assert.equal(notModWeak.status, 304);

    // ?version= matching & mismatching
    const verMatch = buildSkillsBundleZip(dir, { version: ver.version });
    assert.equal(verMatch.versionMatch, true);
    assert.equal(verMatch.status, 200);

    const verMatch304 = buildSkillsBundleZip(dir, { version: ver.version, notModifiedOnVersionMatch: true });
    assert.equal(verMatch304.notModified, true);
    assert.equal(verMatch304.status, 304);

    const verMismatch = buildSkillsBundleZip(dir, { version: 'deadbeef' });
    assert.equal(verMismatch.versionMatch, false);
    assert.equal(verMismatch.notModified, false);

    // Standalone helper check
    assert.deepEqual(checkSkillsBundleETag('abc123', { ifNoneMatch: '"other", "abc123"' }), {
      notModified: true,
      versionMatch: null,
      etag: '"abc123"',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
});

// ── 3. validateUserSkillZip & extractUserSkillFromZip ────────────────────────

test('validateUserSkillZip & extractUserSkillFromZip: parses flat and wrapped zips with supporting files and binary skip', () => {
  const skillMd = '---\nname: my-helper\ndescription: "Helps with tasks"\ndisplayName: 助手\nversion: 1.2.0\n---\n\n# My Helper\nUse this skill.\n';

  // Flat zip with binary image + __MACOSX noise
  const flatZip = buildPathZip([
    { path: 'SKILL.md', data: skillMd },
    { path: 'scripts/run.py', data: 'print(42)\n' },
    { path: 'references/guide.md', data: '# Guide\n' },
    { path: 'assets/logo.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]) },
    { path: '__MACOSX/._SKILL.md', data: 'noise' },
    { path: '.DS_Store', data: 'noise' },
  ]);

  const res = validateUserSkillZip(flatZip);
  assert.equal(res.valid, true);
  assert.equal(res.name, 'my-helper');
  assert.equal(res.description, 'Helps with tasks');
  assert.equal(res.displayName, '助手');
  assert.equal(res.version, '1.2.0');
  assert.equal(res.content, skillMd);
  assert.equal(res.skillRoot, '.');
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.files.map((f) => f.path), ['SKILL.md', 'references/guide.md', 'scripts/run.py']);
  assert.equal(res.files.find((f) => f.path === 'scripts/run.py').content, 'print(42)\n');
  assert.deepEqual(res.skipped, ['assets/logo.png']);

  // Wrapped zip (2 levels deep)
  const wrappedZip = buildPathZip([
    { path: 'outer/my-helper/SKILL.md', data: skillMd },
    { path: 'outer/my-helper/scripts/run.py', data: 'print(99)\n' },
  ]);
  const extracted = extractUserSkillFromZip(wrappedZip);
  assert.equal(extracted.valid, true);
  assert.equal(extracted.skillRoot, 'outer/my-helper');
  assert.deepEqual(extracted.files.map((f) => f.path), ['SKILL.md', 'scripts/run.py']);
  assert.equal(extracted.files[1].content, 'print(99)\n');
});

test('validateUserSkillZip: rejects missing SKILL.md, missing frontmatter fields, invalid names, and package conflicts', () => {
  // Missing SKILL.md
  const noMd = buildPathZip([{ path: 'README.md', data: '# Hi' }]);
  const rNoMd = validateUserSkillZip(noMd);
  assert.equal(rNoMd.valid, false);
  assert.equal(rNoMd.errors[0].code, 'missing_skill_md');

  // Missing name & description
  const noFm = buildPathZip([{ path: 'SKILL.md', data: '# Plain markdown without frontmatter\n' }]);
  const rNoFm = validateUserSkillZip(noFm);
  assert.equal(rNoFm.valid, false);
  assert.deepEqual(rNoFm.errors.map((e) => e.code).sort(), ['missing_description', 'missing_name']);

  // Invalid / reserved skill name
  const badName = buildPathZip([{ path: 'SKILL.md', data: '---\nname: _reserved\ndescription: Bad\n---\nBody\n' }]);
  const rBadName = validateUserSkillZip(badName);
  assert.equal(rBadName.valid, false);
  assert.equal(rBadName.errors[0].code, 'invalid_name');

  // Binary SKILL.md
  const binMd = buildPathZip([{ path: 'SKILL.md', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]) }]);
  const rBinMd = validateUserSkillZip(binMd);
  assert.equal(rBinMd.valid, false);
  assert.equal(rBinMd.errors[0].code, 'skill_md_encoding');

  // Package conflict when user does not already own an override
  const validZip = buildPathZip([{ path: 'SKILL.md', data: '---\nname: pkg-skill\ndescription: Desc\n---\nBody\n' }]);
  const rConflict = validateUserSkillZip(validZip, { existingPackageSkills: ['pkg-skill'] });
  assert.equal(rConflict.valid, false);
  assert.equal(rConflict.errors[0].code, 'name_conflicts_with_package');

  // Allowed when user already has an override for pkg-skill
  const rAllowed = validateUserSkillZip(validZip, {
    existingPackageSkills: ['pkg-skill'],
    existingUserSkills: ['pkg-skill'],
  });
  assert.equal(rAllowed.valid, true);
});

test('validateUserSkillZip: rejects empty, corrupt, oversized, too-many-entries, zip-bomb, and path-traversal zips', () => {
  assert.equal(validateUserSkillZip(Buffer.alloc(0)).errors[0].code, 'empty_file');
  assert.equal(validateUserSkillZip(Buffer.from('not a zip at all')).errors[0].code, 'invalid_zip');

  const smallValid = buildPathZip([{ path: 'SKILL.md', data: '---\nname: ok\ndescription: ok\n---\nBody\n' }]);
  assert.equal(validateUserSkillZip(smallValid, { maxZipBytes: 10 }).errors[0].code, 'zip_too_large');
  assert.equal(validateUserSkillZip(smallValid, { maxEntries: 0 }).errors[0].code, 'zip_entries_too_many');
  assert.equal(validateUserSkillZip(smallValid, { maxExtractedBytes: 5 }).errors[0].code, 'zip_extract_too_large');

  const traversalZip = makeRawUnsafeZip('../evil.txt', 'pwned');
  const rTrav = validateUserSkillZip(traversalZip);
  assert.equal(rTrav.valid, false);
  assert.equal(rTrav.errors[0].code, 'zip_path_traversal');
});

// ── 4. buildUserSkillZip & skillDownloadContentDisposition ───────────────────

test('buildUserSkillZip: packages skill records (array/object/Map files) and round-trips cleanly', () => {
  const skillMd = '---\nname: demo-skill\ndescription: Demo description\n---\n# Demo\n';

  // 1. Plain object files
  const zipFromObj = buildUserSkillZip({
    name: 'demo-skill',
    content: skillMd,
    files: {
      'scripts/hello.sh': '#!/bin/sh\necho hi\n',
      'docs/readme.txt': 'hello',
    },
  });
  const rt1 = extractUserSkillFromZip(zipFromObj);
  assert.equal(rt1.valid, true);
  assert.equal(rt1.name, 'demo-skill');
  assert.equal(rt1.description, 'Demo description');
  assert.equal(rt1.content, skillMd);
  assert.deepEqual(rt1.files.map((f) => f.path), ['SKILL.md', 'docs/readme.txt', 'scripts/hello.sh']);

  // 2. Round-trip directly from extractUserSkillFromZip output (Array<{path, content}>)
  const zipFromArr = buildUserSkillZip(rt1);
  assert.deepEqual(zipFromArr, zipFromObj);

  // 3. Map files + wrapDir: true
  const zipWrapped = buildUserSkillZip(
    {
      name: 'demo-skill',
      content: skillMd,
      files: new Map([['scripts/run.js', 'console.log(1)\n']]),
    },
    { wrapDir: true },
  );
  const rawEntries = readZipEntries(zipWrapped);
  assert.deepEqual(rawEntries.map((e) => e.path), ['demo-skill/SKILL.md', 'demo-skill/scripts/run.js']);
  const rtWrapped = extractUserSkillFromZip(zipWrapped);
  assert.equal(rtWrapped.valid, true);
  assert.equal(rtWrapped.skillRoot, 'demo-skill');

  // 4. Validation errors on invalid buildUserSkillZip inputs
  assert.throws(() => buildUserSkillZip(null), /skillRecord is required/);
  assert.throws(() => buildUserSkillZip({ name: '_bad', content: skillMd }), /Invalid skill name/);
  assert.throws(() => buildUserSkillZip({ name: 'demo-skill', content: '' }), /must provide SKILL\.md/);
  assert.throws(
    () => buildUserSkillZip({ name: 'demo-skill', content: skillMd, files: { '../escape.txt': 'x' } }),
    /Invalid skill file path/,
  );

  // 5. Content-Disposition RFC 5987 header
  assert.equal(
    skillDownloadContentDisposition('my-skill'),
    "attachment; filename*=UTF-8''my-skill.zip",
  );
  assert.equal(
    skillDownloadContentDisposition('财务助手'),
    `attachment; filename*=UTF-8''${encodeURIComponent('财务助手.zip')}`,
  );
});
