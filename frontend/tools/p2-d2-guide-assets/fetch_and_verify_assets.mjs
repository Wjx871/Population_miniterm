import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export const ASSET_ROOT = process.platform === 'win32' && existsSync('D:/CodexTemp/p2-d2-guide-assets')
  ? 'D:/CodexTemp/p2-d2-guide-assets' : join(homedir(), '.yixun', 'p2-d2-guide-assets');
export const LOCK_URL = new URL('manifest.lock.json', import.meta.url);
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const VERSION = '0.10.35';
const PREFIX = '/assets/mediapipe/';
const TARBALL = `https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-${VERSION}.tgz`;
const MODEL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const SOURCE_LICENSE = 'https://raw.githubusercontent.com/google-ai-edge/mediapipe/f8ef212d5c962c0e853db7e59d217056b187084b/LICENSE';
const DOWNLOADS = new Set([TARBALL, MODEL, SOURCE_LICENSE]);
const RUNTIME_FILES = [
  'vision_bundle.cjs', 'vision_bundle.mjs',
  ...['internal', 'nosimd_internal', 'module_internal'].flatMap((tag) =>
    ['js', 'wasm'].map((ext) => `wasm/vision_wasm_${tag}.${ext}`)),
];
const PACKAGE_FILES = [...RUNTIME_FILES, 'package.json', 'README.md', 'vision.d.ts',
  'vision_bundle.cjs.map', 'vision_bundle.mjs.map'];
const ASSET_ROLES = new Map([
  ['vision_bundle.cjs', 'commonjs-alternate'],
  ['vision_bundle.mjs', 'esm-worker-entry'],
  ...[['internal', 'classic-simd'], ['nosimd_internal', 'classic-scalar'], ['module_internal', 'module-simd']]
    .flatMap(([tag, role]) => ['js', 'wasm'].map((ext) => [`wasm/vision_wasm_${tag}.${ext}`, role])),
]);
const RUNTIME_SELECTION = {
  classicSimdMinimum: ['vision_bundle.mjs', 'wasm/vision_wasm_internal.js',
    'wasm/vision_wasm_internal.wasm', 'face_landmarker.task'],
  classicScalarCompatibility: ['wasm/vision_wasm_nosimd_internal.js', 'wasm/vision_wasm_nosimd_internal.wasm'],
  moduleSimdTest: ['vision_bundle.mjs', 'wasm/vision_wasm_module_internal.js',
    'wasm/vision_wasm_module_internal.wasm', 'face_landmarker.task'],
};
const MODEL_FILES = ['face_detector.tflite', 'face_landmarks_detector.tflite',
  'geometry_pipeline_metadata_landmarks.binarypb', 'face_blendshapes.tflite'];
const TAR_LIMIT = 40 * 1024 * 1024;

/** @typedef {{bytes: number, sha256: string}} Fingerprint */

/** Validate a portable, same-tree filename; reject escapes, devices and backend model names. @param {string} path */
export function safeRelativePath(path) {
  if (typeof path !== 'string' || path.length > 240 ||
      !path.split('/').every((part) => /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(part) &&
        !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)) ||
      /yunet|sface|minifas|\.(?:onnx|pth|pt|bin)(?:$|\/)/i.test(path)) {
    throw new Error('INVALID_ASSET_PATH');
  }
  return path;
}

/** @param {string} parent @param {string} child */
function contains(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/** Reject repository paths and their ancestors as write roots. @param {string} root @param {string} [workspace] */
export function assertExternalRoot(root, workspace = REPO_ROOT) {
  const p = resolve(root);
  const repo = resolve(workspace);
  if (contains(repo, p) || contains(p, repo)) throw new Error('ASSET_ROOT_NOT_ISOLATED');
  return p;
}

/** @param {Fingerprint} record */
function validFingerprint(record) {
  if (!record || !Number.isSafeInteger(record.bytes) || record.bytes < 1 || record.bytes > TAR_LIMIT ||
      typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256)) {
    throw new Error('INVALID_FINGERPRINT');
  }
}

/** @param {Buffer} value @param {Fingerprint} record @param {string} label */
export function verifyBytes(value, record, label) {
  validFingerprint(record);
  if (value.length !== record.bytes || createHash('sha256').update(value).digest('hex') !== record.sha256) {
    throw new Error(`ASSET_MISMATCH: ${label}`);
  }
}

/** Check lock shape and exact upstream/deployment allowlists before any I/O based on the manifest. @param {any} lock */
export function validateManifest(lock) {
  if (!lock || lock.schemaVersion !== 1 || lock.assetStatus !== 'LOCAL_ISOLATED_VERIFICATION_ONLY' ||
      lock.siteDirectory !== `site-${VERSION}` || lock.packageName !== '@mediapipe/tasks-vision' ||
      lock.packageVersion !== VERSION || lock.tarball?.url !== TARBALL || lock.model?.url !== MODEL ||
      lock.licensing?.sourceLicense?.url !== SOURCE_LICENSE ||
      lock.tarball.path !== `sources/tasks-vision-${VERSION}.tgz` ||
      lock.model.path !== 'sources/face_landmarker.task' || lock.model.deployPath !== `${PREFIX}face_landmarker.task` ||
      lock.licensing.sourceLicense.path !== 'sources/legal/mediapipe-v0.10.35.LICENSE.txt' ||
      typeof lock.tarball.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(lock.tarball.integrity) ||
      typeof lock.tarball.npmSha1 !== 'string' || !/^[a-f0-9]{40}$/.test(lock.tarball.npmSha1)) {
    throw new Error('INVALID_ASSET_LOCK');
  }
  for (const item of [lock.tarball, lock.model, lock.licensing.sourceLicense]) validFingerprint(item);
  if (!Array.isArray(lock.files) || lock.files.length !== PACKAGE_FILES.length ||
      lock.tarball.registryFileCount !== lock.files.length ||
      !Array.isArray(lock.model.zipMembers) || lock.model.zipMembers.length !== MODEL_FILES.length) {
    throw new Error('INVALID_ASSET_INVENTORY');
  }
  const archiveNames = new Set(PACKAGE_FILES.map((name) => `package/${name}`));
  const deployPaths = new Set([lock.model.deployPath]);
  for (const file of lock.files) {
    validFingerprint(file);
    if (!archiveNames.delete(safeRelativePath(file.archivePath)) ||
        safeRelativePath(file.path) !== `sources/stable-${VERSION}/${file.archivePath}`) {
      throw new Error('INVALID_ARCHIVE_MEMBER');
    }
    const name = file.archivePath.slice('package/'.length);
    const expectedPath = RUNTIME_FILES.includes(name) ? `${PREFIX}${name}` : null;
    if (file.deployPath !== expectedPath) throw new Error('INVALID_DEPLOY_PATH');
    if (file.role !== (ASSET_ROLES.get(name) ?? 'evidence-only')) throw new Error('INVALID_ASSET_ROLE');
    if (file.deployPath !== null) deployPaths.add(file.deployPath);
  }
  const selection = lock.runtimeSelection;
  if (selection?.moduleScalarArtifactPublished !== false ||
      Object.keys(selection).length !== Object.keys(RUNTIME_SELECTION).length + 1 ||
      !Object.entries(RUNTIME_SELECTION).every(([key, files]) => {
        const paths = selection[key];
        return Array.isArray(paths) && paths.length === files.length
          && files.every((name, index) => paths[index] === `${PREFIX}${name}` && deployPaths.has(paths[index]));
      })) {
    throw new Error('INVALID_RUNTIME_SELECTION');
  }
  if (lock.files.reduce((n, entry) => n + entry.bytes, 0) !== lock.tarball.registryUnpackedBytes) {
    throw new Error('INVALID_ASSET_INVENTORY');
  }
  const modelNames = new Set(MODEL_FILES);
  for (const file of lock.model.zipMembers) {
    validFingerprint(file);
    if (!modelNames.delete(safeRelativePath(file.name)) || file.storedBytes !== file.bytes) {
      throw new Error('INVALID_MODEL_MEMBER');
    }
  }
  return lock;
}

/** Reject symlinks and junctions anywhere in an existing path before reading or creating files. @param {string} path */
async function straightPath(path) {
  const info = await lstat(path);
  if (info.isSymbolicLink() || relative(path, await realpath(path)) !== '') {
    throw new Error('LINKED_ASSET_PATH');
  }
  return info;
}

/** @param {string} p @param {boolean} create */
async function directory(p, create) {
  try {
    if (!(await straightPath(p)).isDirectory()) throw new Error('EXPECTED_DIRECTORY');
  } catch (err) {
    if (!create || err.code !== 'ENOENT') throw err;
    const parent = resolve(p, '..');
    if (parent === p) throw err;
    await directory(parent, true);
    await mkdir(p);
    if (!(await straightPath(p)).isDirectory()) throw new Error('EXPECTED_DIRECTORY');
  }
}

/** Check all members before file writes; archive extraction cannot choose output paths. @param {Buffer} compressed @param {any[]} inventory */
function packageContents(compressed, inventory) {
  const tar = gunzipSync(compressed, { maxOutputLength: TAR_LIMIT });
  const pending = new Map(inventory.map((entry) => [entry.archivePath, entry]));
  const entries = new Map();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const head = tar.subarray(offset, offset + 512);
    if (!head.some((byte) => byte !== 0)) break;
    const name = safeRelativePath(head.toString('ascii', 0, 100).split('\0')[0]);
    const countField = head.toString('ascii', 124, 136).split('\0')[0].trim();
    const wanted = pending.get(name);
    if (!wanted || head[156] !== 48 || head.toString('ascii', 257, 265) !== 'ustar\x0000' ||
        head.subarray(345, 500).some(Boolean) || !/^[0-7]{1,11}$/.test(countField)) {
      throw new Error('INVALID_TAR_ENTRY');
    }
    const count = parseInt(countField, 8);
    const start = offset + 512;
    if (count !== wanted.bytes || start + count > tar.length) throw new Error('INVALID_TAR_SIZE');
    const item = tar.subarray(start, start + count);
    verifyBytes(item, wanted, name);
    entries.set(name, item);
    pending.delete(name);
    offset = start + Math.ceil(count / 512) * 512;
  }
  if (pending.size !== 0 || offset + 1024 > tar.length || tar.subarray(offset).some(Boolean)) {
    throw new Error('INCOMPLETE_TAR');
  }
  return entries;
}

/** Inspect the standard, single-disk ZIP directly in memory; do not extract model subfiles. @param {Buffer} zip @param {any[]} inventory */
function verifyModelZip(zip, inventory) {
  const eocd = zip.length - 22;
  if (eocd < 0 || zip.readUInt32LE(eocd) !== 0x06054b50 || zip.readUInt32LE(eocd + 4) !== 0 ||
      zip.readUInt16LE(eocd + 8) !== inventory.length || zip.readUInt16LE(eocd + 10) !== inventory.length ||
      zip.readUInt16LE(eocd + 20) !== 0) throw new Error('INVALID_MODEL_ZIP');
  let center = zip.readUInt32LE(eocd + 16);
  if (center + zip.readUInt32LE(eocd + 12) !== eocd) throw new Error('INVALID_MODEL_ZIP');
  const localEnd = center;
  for (const entry of inventory) {
    if (center + 46 > eocd || zip.readUInt32LE(center) !== 0x02014b50 ||
        zip.readUInt32LE(center + 8) !== 0 || zip.readUInt32LE(center + 20) !== entry.bytes ||
        zip.readUInt32LE(center + 24) !== entry.bytes) throw new Error('INVALID_MODEL_ZIP_MEMBER');
    const nameLen = zip.readUInt16LE(center + 28);
    const local = zip.readUInt32LE(center + 42);
    if (center + 46 + nameLen > eocd || local + 30 > localEnd || zip.readUInt32LE(local) !== 0x04034b50 ||
        zip.toString('ascii', center + 46, center + 46 + nameLen) !== entry.name ||
        zip.readUInt16LE(local + 26) !== nameLen ||
        zip.toString('ascii', local + 30, local + 30 + nameLen) !== entry.name) {
      throw new Error('INVALID_MODEL_ZIP_MEMBER');
    }
    const start = local + 30 + nameLen + zip.readUInt16LE(local + 28);
    if (start + entry.bytes > localEnd) throw new Error('INVALID_MODEL_ZIP_RANGE');
    verifyBytes(zip.subarray(start, start + entry.bytes), entry, entry.name);
    center += 46 + nameLen + zip.readUInt16LE(center + 30) + zip.readUInt16LE(center + 32);
  }
  if (center !== eocd) throw new Error('INVALID_MODEL_ZIP_DIRECTORY');
}

/** Only first-party pinned HTTPS, no redirects; bound resource loading by length and time. @param {any} entry */
async function download(entry) {
  if (!DOWNLOADS.has(entry.url)) throw new Error('SOURCE_NOT_ALLOWLISTED');
  const reply = await fetch(entry.url, { redirect: 'error', signal: AbortSignal.timeout(60_000),
    headers: { 'accept-encoding': 'identity' } });
  if (!reply.ok || reply.status !== 200 || reply.url !== entry.url || !reply.body ||
      (reply.headers.has('content-length') && Number(reply.headers.get('content-length')) !== entry.bytes)) {
    throw new Error('UNEXPECTED_SOURCE_RESPONSE');
  }
  const chunks = [];
  let n = 0;
  for await (const chunk of reply.body) {
    n += chunk.length;
    if (n > entry.bytes) throw new Error('SOURCE_EXCEEDS_LOCKED_SIZE');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, n);
  verifyBytes(bytes, entry, entry.path);
  return bytes;
}

/** @param {string} root @param {string} path @param {Fingerprint} record @param {(() => Promise<Buffer>) | undefined} materialize */
async function readLocked(root, path, record, materialize) {
  const target = join(root, safeRelativePath(path));
  const parent = resolve(target, '..');
  if (!contains(root, target)) throw new Error('ASSET_PATH_OUTSIDE_ROOT');
  await directory(parent, materialize !== undefined);
  try {
    const info = await straightPath(target);
    if (!info.isFile() || info.nlink !== 1 || info.size !== record.bytes) throw new Error(`ASSET_MISMATCH: ${path}`);
    const bytes = await readFile(target);
    verifyBytes(bytes, record, path);
    return bytes;
  } catch (err) {
    if (!materialize || err.code !== 'ENOENT') throw err;
    const bytes = await materialize();
    verifyBytes(bytes, record, path);
    await writeFile(target, bytes, { flag: 'wx' });
    return bytes;
  }
}

/** @param {{verifyOnly?: boolean, rootDirectory?: string}} [options] */
export async function verifyAssets({ verifyOnly = false, rootDirectory = ASSET_ROOT } = {}) {
  const lock = validateManifest(JSON.parse(await readFile(LOCK_URL, 'utf8')));
  if (!isAbsolute(ASSET_ROOT) || !isAbsolute(rootDirectory) || !contains(resolve(ASSET_ROOT), resolve(rootDirectory))) {
    throw new Error('EXPECTED_WINDOWS_ASSET_ROOT');
  }
  const root = assertExternalRoot(rootDirectory);
  await directory(root, !verifyOnly);
  assertExternalRoot(await realpath(root), await realpath(REPO_ROOT));
  const source = (entry) => readLocked(root, entry.path, entry, verifyOnly ? undefined : () => download(entry));
  const tar = await source(lock.tarball);
  if (`sha512-${createHash('sha512').update(tar).digest('base64')}` !== lock.tarball.integrity ||
      createHash('sha1').update(tar).digest('hex') !== lock.tarball.npmSha1) throw new Error('NPM_INTEGRITY_MISMATCH');
  const entries = packageContents(tar, lock.files);
  const npm = JSON.parse(entries.get('package/package.json').toString('utf8'));
  if (npm.name !== lock.packageName || npm.version !== lock.packageVersion || npm.license !== 'Apache-2.0') {
    throw new Error('NPM_METADATA_MISMATCH');
  }
  const model = await source(lock.model);
  verifyModelZip(model, lock.model.zipMembers);
  await source(lock.licensing.sourceLicense);
  for (const entry of [...lock.files, lock.model]) {
    const bytes = entry.archivePath ? entries.get(entry.archivePath) : model;
    const cached = verifyOnly ? undefined : async () => bytes;
    if (entry.archivePath) await readLocked(root, entry.path, entry, cached);
    if (entry.deployPath) await readLocked(root, `${lock.siteDirectory}${entry.deployPath}`, entry, cached);
  }
  return { packageVersion: lock.packageVersion, mode: verifyOnly ? 'offline' : 'fetch-or-verify',
    npmMembersVerified: lock.files.length, modelZipMembersVerified: lock.model.zipMembers.length,
    deployedAssetsVerified: 1 + lock.files.filter((entry) => entry.deployPath).length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = process.argv.slice(2);
    if (options.length > 1 || (options.length === 1 && options[0] !== '--verify-only')) {
      throw new Error('USAGE: node fetch_and_verify_assets.mjs [--verify-only]');
    }
    console.log(JSON.stringify(await verifyAssets({ verifyOnly: options.length === 1 })));
  } catch (err) {
    console.error(`Guide assets rejected: ${err.message}`);
    process.exitCode = 1;
  }
}
