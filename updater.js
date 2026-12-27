import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pkg from './package.json' with { type: 'json' };
import { protectWindowsDirectory } from './windows-private-directory.js';

const repository = 'WinterOne-hub/dsh-voice-notes';
const releaseApi = `https://api.github.com/repos/${repository}/releases/latest`;
const releaseDownloads = `https://github.com/${repository}/releases/download/`;
const assetHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const stableTagPattern = /^v([0-9.]+)(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
const cacheMs = 15 * 60_000;
const retryMs = 60_000;
const maxReleaseBytes = 256 * 1024;
const maxPackageBytes = 4 * 1024 * 1024;

export class UpdateError extends Error {
  constructor(code, status = 502) {
    super('Voice Notes update could not be completed');
    this.code = code;
    this.status = status;
  }
}

function isNewer(version, installed) {
  const current = versionPattern.exec(installed);
  const candidate = versionPattern.exec(version);
  if (!current || !candidate) return false;
  for (let i = 1; i <= 3; i++) {
    const delta = Number(candidate[i]) - Number(current[i]);
    if (delta !== 0) return delta > 0;
  }
  return false;
}

async function fetchBytes(fetcher, url, limit, redirectHosts = new Set()) {
  const controller = new AbortController();
  const downloading = redirectHosts.size > 0;
  const signal = downloading
    ? AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)])
    : AbortSignal.timeout(18_000);
  let idleTimer;
  function resetIdleTimer() {
    if (!downloading) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(), 18_000);
    idleTimer.unref?.();
  }
  resetIdleTimer();
  try {
    for (let redirects = 0; redirects <= 3; redirects++) {
      const response = await fetcher(url, { signal, redirect: 'manual', credentials: 'omit' });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) break;
        const target = new URL(location, url);
        if (target.protocol !== 'https:' || target.port || target.username || target.password ||
            !redirectHosts.has(target.hostname)) break;
        resetIdleTimer();
        url = target;
        continue;
      }
      if (!downloading && !response.ok) {
        await response.body?.cancel();
        if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
          throw new UpdateError('rateLimited');
        }
        throw new UpdateError(response.status >= 500 ? 'serviceUnavailable' : 'checkFailed');
      }
      if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
        await response.body?.cancel();
        break;
      }
      const parts = [];
      let size = 0;
      for await (const part of response.body) {
        size += part.byteLength;
        if (size > limit) throw new Error('Download too large');
        parts.push(part);
        if (part.byteLength) resetIdleTimer();
      }
      return Buffer.concat(parts, size);
    }
    throw new Error('Download failed');
  } finally {
    clearTimeout(idleTimer);
  }
}

async function latestRelease(fetcher, dataRoot) {
  let release;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      release = JSON.parse(await fetchBytes(fetcher, releaseApi, maxReleaseBytes));
      break;
    } catch (error) {
      const timeout = error.name === 'TimeoutError' || error.cause?.code === 'UND_ERR_CONNECT_TIMEOUT';
      const network = error instanceof TypeError || Boolean(error.cause?.code);
      if (!attempt && (timeout || network || error.code === 'serviceUnavailable')) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        continue;
      }
      if (error instanceof UpdateError) throw error;
      if (timeout) throw new UpdateError('checkTimeout');
      throw new UpdateError(network ? 'network' : 'checkFailed');
    }
  }
  const tag = release?.tag_name;
  const version = typeof tag === 'string' && tag.length <= 80 ? stableTagPattern.exec(tag)?.[1] : undefined;
  if (!version || !versionPattern.test(version) || release.draft !== false || release.prerelease !== false) {
    throw new UpdateError('checkFailed');
  }
  const sameVersion = version === pkg.version;
  if (!sameVersion && !isNewer(version, pkg.version)) return null;
  const name = `${pkg.name}-${version}.tgz`;
  const url = `${releaseDownloads}${encodeURIComponent(tag)}/${name}`;
  const assets = Array.isArray(release.assets) ? release.assets.filter((asset) => asset?.name === name) : [];
  const asset = assets[0];
  if (sameVersion) {
    // A version string alone cannot distinguish a replaced release. Only
    // compare a digest for packages installed through our own verified cache.
    if (!dataRoot || assets.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) return null;
    const manifest = join(dataRoot, '..', 'profiles', 'desktop', 'package.json');
    let source;
    try {
      source = JSON.parse(await readFile(manifest, 'utf8')).dependencies?.[pkg.name];
    } catch {
      return null;
    }
    if (typeof source !== 'string' || !source.startsWith('file:')) return null;
    const cached = cacheName.exec(source.split(/[\\/]/).at(-1));
    if (cached?.[2] === version && asset.digest !== 'sha256:' + cached[1]) {
      throw new UpdateError('replaced', 409);
    }
    return null;
  }
  if (assets.length !== 1 || asset.state !== 'uploaded' ||
      ![url, `${releaseDownloads}${tag}/${name}`].includes(asset.browser_download_url) ||
      !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > maxPackageBytes ||
      !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw new UpdateError('unverified');
  return { version, url, name, size: asset.size, digest: asset.digest.slice(7) };
}

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function cachePackage(dataRoot, release, bytes) {
  const dir = join(dataRoot, 'updates');
  await mkdir(dir, { mode: 0o700 }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new Error('Unsafe update directory');
  if (process.platform === 'win32') await protectWindowsDirectory(dir);
  else if ((info.mode & 0o077) !== 0) throw new Error('Unsafe update directory');
  // Harness saves this path as the install source. Keep the verified tarball available for later profile operations.
  const path = join(dir, `${release.digest}-${release.name}`);
  const temporary = join(dir, `${randomUUID()}.partial`);
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return path;
}

const cacheName = /^([a-f0-9]{64})-dsh-voice-notes-(\d+\.\d+\.\d+)\.tgz$/;

// Harness retains file: dependencies. If profile references cannot be checked,
// leave the cache alone rather than breaking a later offline reinstall.
async function cleanupPackages(dataRoot) {
  const dir = join(dataRoot, 'updates');
  const profiles = join(dataRoot, '..', 'profiles');
  let references = '';
  try {
    if (!(await lstat(dir)).isDirectory() || !(await lstat(profiles)).isDirectory()) return 0;
    const entries = await readdir(profiles, { withFileTypes: true });
    if (!entries.some(entry => entry.isDirectory() && entry.name === 'desktop')) return 0;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return 0;
      if (!entry.isDirectory() || entry.name === 'node_modules') continue;
      for (const file of ['package.json', 'pnpm-lock.yaml']) {
        const path = join(profiles, entry.name, file);
        const info = await lstat(path).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!info) continue;
        if (!info.isFile() || info.size > 8 * 1024 * 1024) return 0;
        references += await readFile(path, 'utf8');
      }
    }
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  if (!references.includes(pkg.name)) return 0;
  const candidates = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const match = cacheName.exec(entry.name);
    if (!match || !entry.isFile() || !isNewer(pkg.version, match[2])) continue;
    const path = join(dir, entry.name);
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > maxPackageBytes) continue;
    if (hash(await readFile(path)) !== match[1]) continue;
    candidates.push({ path, name: entry.name, version: match[2], time: info.mtimeMs });
  }
  candidates.sort((a, b) => a.version === b.version ? b.time - a.time : isNewer(a.version, b.version) ? -1 : 1);
  let removed = 0;
  for (const item of candidates.slice(1)) {
    if (references.includes(item.name)) continue;
    await rm(item.path);
    removed++;
  }
  return removed;
}

export function createUpdater({ dataRoot, getManager, isBusy, fetcher = fetch }) {
  let checked;
  let checking;
  let installing = false;
  let cleaning = false;
  let installed;
  let offered;

  async function check(force) {
    if (checking) return checking;
    if (!force && checked && Date.now() - checked.at < (checked.error ? retryMs : cacheMs)) {
      if (checked.error) throw checked.error;
      return checked.release;
    }
    checking = latestRelease(fetcher, dataRoot).then((release) => {
      checked = { at: Date.now(), release };
      return release;
    }, (error) => {
      checked = { at: Date.now(), error };
      throw error;
    }).finally(() => { checking = null; });
    return checking;
  }

  return {
    async status(force) {
      const base = { current: pkg.version };
      if (installed) return { ...base, state: installed.state, version: installed.version };
      if (installing) return { ...base, state: 'installing' };
      const release = await check(force);
      offered = release;
      return release
        ? { ...base, state: 'available', version: release.version, canInstall: Boolean(getManager()) }
        : { ...base, state: 'current' };
    },
    async cleanup(cleanRecordings) {
      if (installing || installed || cleaning || isBusy()) throw new UpdateError('busy', 409);
      cleaning = true;
      try {
        const packages = await cleanupPackages(dataRoot);
        const recordings = await cleanRecordings();
        return { packages, recordings };
      } finally {
        cleaning = false;
      }
    },
    async install(version) {
      const manager = getManager();
      if (!manager) throw new UpdateError('unsupported', 409);
      if (installing || cleaning || isBusy()) throw new UpdateError('busy', 409);
      if (installed) return installed;
      if (!isNewer(version, pkg.version)) throw new UpdateError('changed', 409);
      installing = true;
      try {
        const expected = offered;
        const release = await check(true);
        if (release?.version !== version || (expected && expected.digest !== release.digest)) {
          throw new UpdateError('changed', 409);
        }
        let bytes;
        try {
          bytes = await fetchBytes(fetcher, release.url, release.size, assetHosts);
        } catch {
          throw new UpdateError('downloadFailed');
        }
        if (bytes.length !== release.size || hash(bytes) !== release.digest) throw new UpdateError('unverified');
        if (isBusy()) throw new UpdateError('busy', 409);
        let result;
        try {
          const path = await cachePackage(dataRoot, release, bytes);
          if (isBusy()) throw new UpdateError('busy', 409);
          result = await manager.installBundle(path, { expected: { name: pkg.name, version }, enabled: true });
        } catch (error) {
          if (error instanceof UpdateError) throw error;
          throw new UpdateError('installFailed');
        }
        if (result?.error?.code === 'incompatible-version') throw new UpdateError('incompatible', 409);
        if (result?.bundle !== pkg.name || result.version !== version ||
            !['restart-required', 'applied'].includes(result.application)) throw new UpdateError('installFailed');
        installed = { state: result.application === 'applied' ? 'installed' : 'restart', version };
        return installed;
      } finally {
        installing = false;
      }
    },
  };
}
