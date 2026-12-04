// verify-package.cjs —— 用宿主同款规则校验分发包，不依赖任何第三方库
//
// 用法：node scripts/verify-package.cjs <zip> [...more zips]
//
// 校验项（对齐 HanaAgent 的 lib/extension-platform/package-file-worker.mjs）：
//   * 条目名不得含反斜杠、NUL、绝对路径、`.`/`..` 段（宿主用 yauzl strictFileNames，
//     遇到反斜杠直接报 "invalid characters in fileName" → 安装侧显示
//     「安装准备失败：Archive could not be read safely.」）
//   * 条目数 ≤ 30000，解压后总大小 ≤ 512 MiB
//   * 不得有 data descriptor（GP bit 3），宿主的解包路径不吃这种写法
//   * 扫描中央目录能完整解析（结构自洽）

const fs = require("node:fs");
const path = require("node:path");

const MAX_ENTRIES = 30000;
const MAX_BYTES = 512 * 1024 * 1024;

function fail(msg) {
  throw new Error(msg);
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  fail("EOCD not found: not a valid zip");
}

function decodeName(buf, flags) {
  const raw = buf;
  if (flags & 0x800) return raw.toString("utf8");
  // 无 UTF-8 标志时按 CP437 近似；ASCII 名走同一路径，够用
  return raw.toString("latin1");
}

function unsafeNameReason(name) {
  if (name.includes("\0")) return "contains NUL";
  if (name.includes("\\")) return "contains backslash";
  if (path.posix.isAbsolute(name)) return "absolute path";
  if (/^[a-zA-Z]:/.test(name)) return "absolute path (windows drive)";
  const parts = name.replace(/\/$/, "").split("/");
  if (parts.some((p) => p === ".." || p === "." )) return "dot path segment";
  if (parts.some((p, i) => p === "" && i !== parts.length - 1)) return "empty path segment";
  return null;
}

function verify(file) {
  const buf = fs.readFileSync(file);
  const eocd = findEocd(buf);
  let entries = buf.readUInt16LE(eocd + 10);
  let cdSize = buf.readUInt32LE(eocd + 12);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  if (entries === 0xffff || cdOffset === 0xffffffff) fail("zip64 not supported by this checker");

  let pos = cdOffset;
  let count = 0;
  let bytes = 0;
  const bad = [];
  const descriptors = [];

  while (pos < cdOffset + cdSize && count < entries) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) fail(`broken central directory at offset ${pos}`);
    const flags = buf.readUInt16LE(pos + 8);
    const uncompressed = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const nameBuf = buf.subarray(pos + 46, pos + 46 + nameLen);
    const name = decodeName(nameBuf, flags);

    const reason = unsafeNameReason(name);
    if (reason) bad.push(`${name} (${reason})`);
    if (flags & 0x0008) descriptors.push(name);

    count += 1;
    bytes += uncompressed;
    if (count > MAX_ENTRIES) fail(`entry count exceeds ${MAX_ENTRIES}`);
    if (bytes > MAX_BYTES) fail("uncompressed size exceeds 512 MiB");

    pos += 46 + nameLen + extraLen + commentLen;
  }

  if (count !== entries) fail(`central directory ended early: read ${count} of ${entries}`);
  if (bad.length) fail(`unsafe entry name(s): ${bad.slice(0, 5).join(", ")}${bad.length > 5 ? ` (+${bad.length - 5} more)` : ""}`);
  if (descriptors.length) fail(`data descriptor (GP bit 3) present on ${descriptors.length} entry(ies), first: ${descriptors[0]}`);

  return { entries: count, bytes };
}

let failed = false;
const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error("usage: node verify-package.cjs <zip> [...]");
  process.exit(2);
}
for (const file of targets) {
  try {
    const r = verify(file);
    console.log(`PASS ${path.basename(file)} entries=${r.entries} bytes=${r.bytes}`);
  } catch (error) {
    failed = true;
    console.log(`FAIL ${path.basename(file)} → ${error.message}`);
  }
}
process.exit(failed ? 1 : 0);
