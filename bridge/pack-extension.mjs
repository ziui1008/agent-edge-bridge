#!/usr/bin/env node
// pack-extension.mjs — 纯 Node.js 零依赖 MV3 扩展打包与商店合规校验（v2.3.1）
//
// 生成标准 ZIP 压缩包（DEFLATE / CRC32）与 SHA256SUMS.txt，可用于 Chrome Web Store /
// Microsoft Edge Add-ons / GitHub Release，不依赖外部 zip/powershell 工具。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildZipBuffer(entries) {
  // entries: [{ name: 'path/in/zip', data: Buffer }]
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Fixed deterministic DOS timestamp: 2026-01-01 00:00:00
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header sig
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, body);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central dir sig
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + body.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

const ALLOWED_EXT_FILES = /\.(json|js|mjs|html|css|png|svg)$/i;
const FORBIDDEN_NAMES = /(^|\/)(\.git|\.DS_Store|Thumbs\.db|.*\.log(\.\d+)?|.*\.pid|.*\.map|.*\.tmp)$/i;

export function collectExtensionFiles(extensionDir) {
  const base = resolve(extensionDir);
  if (!existsSync(base)) throw new Error(`扩展目录不存在: ${base}`);

  const manifestPath = join(base, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error(`缺少 manifest.json: ${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.manifest_version !== 3) throw new Error(`manifest_version 必须为 3，当前: ${manifest.manifest_version}`);
  if (!manifest.version || !/^\d+(?:\.\d+){0,3}$/.test(manifest.version)) {
    throw new Error(`无效扩展版本号: ${manifest.version}`);
  }
  if (!manifest.background?.service_worker || manifest.background?.type !== 'module') {
    throw new Error('MV3 background.service_worker + type="module" 缺失');
  }
  if (!manifest.icons || !manifest.icons['16'] || !manifest.icons['48'] || !manifest.icons['128']) {
    throw new Error('商店合规检查失败：manifest.json 缺少 16/48/128 尺寸 icons 声明');
  }
  for (const sz of ['16', '48', '128']) {
    const iconFile = join(base, manifest.icons[sz]);
    if (!existsSync(iconFile)) throw new Error(`manifest 声明的图标不存在: ${manifest.icons[sz]}`);
  }

  const out = [];
  const walk = (dir) => {
    const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      const full = join(dir, d.name);
      const rel = relative(base, full).replace(/\\/g, '/');
      if (FORBIDDEN_NAMES.test(rel)) {
        throw new Error(`扩展目录包含禁止打包文件: ${rel}`);
      }
      if (d.isDirectory()) {
        walk(full);
      } else if (d.isFile()) {
        if (!ALLOWED_EXT_FILES.test(rel)) {
          throw new Error(`扩展目录包含非白名单文件类型: ${rel}`);
        }
        const st = statSync(full);
        if (st.size > 5 * 1024 * 1024) throw new Error(`文件过大 (>5MB): ${rel}`);
        out.push({ name: rel, data: readFileSync(full), size: st.size });
      }
    }
  };
  walk(base);
  return { manifest, entries: out };
}

export function packExtension({
  extensionDir = '',
  extDir = '',
  outDir = join(ROOT, 'dist'),
  outFile = '',
  checkOnly = false,
} = {}) {
  const resolvedExtDir = extensionDir || extDir || join(ROOT, 'extension');
  const { manifest, entries } = collectExtensionFiles(resolvedExtDir);
  const zipBuf = buildZipBuffer(entries);
  const sha256 = createHash('sha256').update(zipBuf).digest('hex');
  const displayVersion = manifest.version_name || manifest.version;
  const fileName = outFile ? resolve(outFile) : resolve(outDir, `agent-edge-bridge-extension-v${displayVersion}.zip`);

  if (!checkOnly) {
    mkdirSync(dirname(fileName), { recursive: true });
    writeFileSync(fileName, zipBuf);
    const sumFile = join(dirname(fileName), 'SHA256SUMS.txt');
    const baseName = fileName.split(/[\\/]/).pop();
    writeFileSync(sumFile, `${sha256}  ${baseName}\n`, 'utf8');
  }

  return {
    ok: true,
    version: displayVersion,
    manifestVersion: manifest.version,
    fileCount: entries.length,
    files: entries.map((e) => e.name),
    zipBytes: zipBuf.length,
    sha256,
    outFile: checkOnly ? null : fileName,
  };
}

const _selfPath = fileURLToPath(import.meta.url);
const _argPath = process.argv[1] ? resolve(process.argv[1]) : '';
const _isMain =
  _argPath &&
  (process.platform === 'win32' ? _argPath.toLowerCase() === _selfPath.toLowerCase() : _argPath === _selfPath);
if (_isMain) {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');
  const idxOut = args.indexOf('--out');
  const idxExt = args.indexOf('--extension');
  const res = packExtension({
    ...(idxExt >= 0 && args[idxExt + 1] ? { extensionDir: args[idxExt + 1] } : {}),
    ...(idxOut >= 0 && args[idxOut + 1] ? { outFile: args[idxOut + 1] } : {}),
    checkOnly,
  });
  console.log(JSON.stringify(res, null, 2));
}
