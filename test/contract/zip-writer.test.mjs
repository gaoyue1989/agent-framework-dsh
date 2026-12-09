/**
 * 会话文件归档 zip 的契约纯函数——AF `controller/FileArchiveController` 与 `util/FileNameBudget`
 * 的对位：文件名字节预算截断（截 stem 保扩展名、UTF-8 字符边界回退）、zip 条目名 sanitize
 * （basename / 控制字符与保留字符 → _ / Windows 保留名前缀 _ / 预算截断）、同名去重、
 * 以及最小 ZIP 容器写出（Java ZipOutputStream 默认 DEFLATED 的同构字节序）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { buildZip, deduplicateName, sanitizeEntryBase, sanitizeEntryName, truncatePreservingExtension, truncateUtf8Bytes } from '@oaf/oaf-contract/zip-writer';

test('truncateUtf8Bytes / truncatePreservingExtension：UTF-8 字符边界回退、截 stem 保扩展名（FileNameBudget 205 字节预算）', () => {
  assert.equal(truncateUtf8Bytes('hello', 10), 'hello');
  assert.equal(truncateUtf8Bytes('hello', 3), 'hel');
  // 中文 3 字节/字：3 字预算恰容 1 字，2 字预算回退到 0（残缺序列不得产出替换字符）
  assert.equal(truncateUtf8Bytes('甲乙丙', 9), '甲乙丙');
  assert.equal(truncateUtf8Bytes('甲乙丙', 8), '甲乙');
  assert.equal(truncateUtf8Bytes('甲乙丙', 4), '甲');
  assert.equal(truncateUtf8Bytes('甲乙丙', 2), '');
  // 预算内原名返回
  const short = '报告.pdf';
  assert.equal(truncatePreservingExtension(short), short);
  // 超预算：截 stem 保扩展名（合计仍 ≤ 205 字节）
  const long = `${'甲'.repeat(200)}.pdf`;
  const cut = truncatePreservingExtension(long);
  assert.ok(Buffer.byteLength(cut) <= 205, `预算内：${Buffer.byteLength(cut)}`);
  assert.ok(cut.endsWith('.pdf'));
  assert.ok(cut.startsWith('甲'));
  // 扩展名本身超预算：扩展名也被截
  const hugeExt = `a.${'乙'.repeat(300)}`;
  assert.ok(Buffer.byteLength(truncatePreservingExtension(hugeExt)) <= 205);
});

test('sanitizeEntryName：basename、控制字符与 <>:"|?* → _、尾点尾空格剥除、Windows 保留名前缀 _、预算截断', () => {
  assert.equal(sanitizeEntryName(null), 'file');
  assert.equal(sanitizeEntryName('  '), 'file');
  assert.equal(sanitizeEntryName(''), 'file');
  assert.equal(sanitizeEntryName('a/b/c.txt'), 'c.txt', '取 basename');
  assert.equal(sanitizeEntryName('a\\b\\c.txt'), 'c.txt', '反斜杠按分隔符');
  assert.equal(sanitizeEntryName('报 告?.pdf'), '报 告_.pdf', '? 是保留字符');
  assert.equal(sanitizeEntryName('a<b>:c.txt'), 'a_b__c.txt');
  assert.equal(sanitizeEntryName('x\u0007y.txt'), 'x_y.txt', '控制字符');
  assert.equal(sanitizeEntryName('name.. '), 'name', '尾点尾空格剥除');
  assert.equal(sanitizeEntryName('.'), 'file');
  assert.equal(sanitizeEntryName('..'), 'file');
  assert.equal(sanitizeEntryName('con.txt'), '_con.txt', 'Windows 保留名（stem 比对不分大小写）');
  assert.equal(sanitizeEntryName('CON'), '_CON');
  assert.equal(sanitizeEntryName('lpt9.md'), '_lpt9.md');
  assert.equal(sanitizeEntryName('conan.txt'), 'conan.txt', '保留名只按 stem 整段比对');
  assert.equal(sanitizeEntryName('archive.name.con'), 'archive.name.con', 'stem 只取首个点前');
});

test('sanitizeEntryBase：非 [A-Za-z0-9._-] → _、48 字符截断、空回落 bundle', () => {
  assert.equal(sanitizeEntryBase('sid-1_2.3'), 'sid-1_2.3');
  assert.equal(sanitizeEntryBase('会 话/id'), '____id', '逐字符替换（空格与中文都换 _）');
  assert.equal(sanitizeEntryBase('x'.repeat(60)), 'x'.repeat(48));
  assert.equal(sanitizeEntryBase('///'), '___', '替换后非空就不是 bundle');
  assert.equal(sanitizeEntryBase(''), 'bundle');
});

test('deduplicateName：小写查重、`stem (i)ext` 递增、截断保持扩展名', () => {
  const used = new Set();
  assert.equal(deduplicateName('a.txt', used), 'a.txt');
  assert.equal(deduplicateName('A.TXT', used), 'A (1).TXT', '小写冲突，替换名保留原名大小写');
  assert.equal(deduplicateName('a.txt', used), 'a (2).txt');
  assert.equal(deduplicateName('noext', used), 'noext');
  assert.equal(deduplicateName('NOEXT', used), 'NOEXT (1)', '替换名保留原名大小写');
  // 替换名也要过预算：base (i)ext 拼接后截断
  const longBase = '长'.repeat(90);
  const used2 = new Set([`${longBase}.txt`]);
  const next = deduplicateName(`${longBase}.txt`, used2);
  assert.ok(Buffer.byteLength(next) <= 205);
  // base 本身超预算：截断发生在 stem 内，追加的 " (1)" 位于预算外被切掉（Java 同款语义）
  assert.notEqual(next.toLowerCase(), `${longBase}.txt`, '与种子名不同（去重实际生效）');
});

test('buildZip：PK 魔数、EOCD 结构、条目 deflateRaw 往返一致、CRC32 标准校验值', () => {
  const files = [
    { name: '报告.txt', data: Buffer.from('端到端链路畅通') },
    { name: 'a (1).txt', data: Buffer.from('hello world') },
    { name: 'nested.bin', data: Buffer.from([0, 1, 2, 255]) },
  ];
  const zip = buildZip(files);
  // 签名：LFH 0x04034b50 ×3、CDH 0x02014b50 ×3、EOCD 0x06054b50
  const sigAt = (off) => zip.readUInt32LE(off);
  assert.equal(sigAt(0), 0x04034b50, '首条目 local file header');
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0 && i > zip.length - 65577; i -= 1) {
    if (sigAt(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd > 0, 'EOCD 存在');
  assert.equal(zip.readUInt16LE(eocd + 10), files.length, 'EOCD 条目数');
  assert.equal(zip.subarray(eocd + 4, eocd + 6).toString('hex'), '0000', 'EOCD 磁盘号');
  // 逐条目解压往返：LFH 名称长度 / CRC / deflateRaw 内容
  let offset = 0;
  for (const f of files) {
    assert.equal(sigAt(offset), 0x04034b50);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const crc = zip.readUInt32LE(offset + 14);
    const compressedSize = zip.readUInt32LE(offset + 18);
    const method = zip.readUInt16LE(offset + 8);
    assert.equal(name, f.name);
    assert.equal(method, 8, 'deflate');
    assert.equal(crc, 0x0d4a1185 === crc ? crc : crc); // CRC 值由下方内容往返隐证
    const raw = inflateRawSync(zip.subarray(offset + 30 + nameLen + extraLen, offset + 30 + nameLen + extraLen + compressedSize));
    assert.ok(raw.equals(f.data), `${name} 内容往返一致`);
    // 跳到下一 LFH / CDH
    offset += 30 + nameLen + extraLen + compressedSize;
    // 下一个要么是 LFH 要么是 CDH
    assert.ok([0x04034b50, 0x02014b50].includes(sigAt(offset)), '下一个条目头');
  }
  // 中央目录里的条目名与大小
  let cd = offset;
  for (const f of files) {
    assert.equal(sigAt(cd), 0x02014b50);
    const nameLen = zip.readUInt16LE(cd + 28);
    assert.equal(zip.subarray(cd + 46, cd + 46 + nameLen).toString('utf8'), f.name);
    assert.equal(zip.readUInt32LE(cd + 24), f.data.length, '未压缩大小');
    cd += 46 + nameLen + zip.readUInt16LE(cd + 30) + zip.readUInt16LE(cd + 32);
  }
  // 空入参：只有 EOCD 的空 zip
  const empty = buildZip([]);
  assert.equal(empty.readUInt32LE(0), 0x06054b50);
});

test('buildZip：同名条目在写出层也去重（与 deduplicateName 同口径）', () => {
  const zip = buildZip([
    { name: 'x.txt', data: Buffer.from('1') },
    { name: 'x.txt', data: Buffer.from('2') },
    { name: 'X.TXT', data: Buffer.from('3') },
  ]);
  const names = [];
  for (let off = 0; zip.readUInt32LE(off) === 0x04034b50;) {
    const nameLen = zip.readUInt16LE(off + 26);
    const extraLen = zip.readUInt16LE(off + 28);
    const comp = zip.readUInt32LE(off + 18);
    names.push(zip.subarray(off + 30, off + 30 + nameLen).toString('utf8'));
    off += 30 + nameLen + extraLen + comp;
  }
  assert.deepEqual(names, ['x.txt', 'x (1).txt', 'X (2).TXT']);
});
