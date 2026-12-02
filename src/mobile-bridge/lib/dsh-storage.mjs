import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const count = value => Number.isSafeInteger(value) && value >= 0;
export const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
export const isoDate = (value, fallback = null) => {
  if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) return fallback;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? time.toISOString() : fallback;
};

export function storageError(code, message) {
  return Object.assign(new Error(message), { code });
}

function assertInside(root, file) {
  const realRoot = fs.realpathSync(root);
  const realParent = fs.realpathSync(path.dirname(file));
  if (!within(path.resolve(root), path.resolve(file)) || !within(realRoot, realParent)) {
    throw storageError('DSH_STORAGE_UNSAFE', '文件位置超出授权范围');
  }
}

// The SDK publishes files by replacement. Opening with O_NOFOLLOW and then
// checking that descriptor lets us read a complete, regular previous or current copy.
export function readOwnedFile(root, file, maxBytes = 32 * 1024 * 1024) {
  let fd;
  try {
    assertInside(root, file);
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) {
      throw storageError('DSH_STORAGE_UNSAFE', '文件无法安全读取');
    }
    return { bytes: fs.readFileSync(fd), mtimeMs: info.mtimeMs };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readOwnedJson(root, file, maxBytes) {
  const found = readOwnedFile(root, file, maxBytes);
  return found ? JSON.parse(found.bytes.toString('utf8')) : null;
}

export function readOptional(fn, fallback = null) {
  try { return fn(); } catch { return fallback; }
}

function mkdirInside(root, dir) {
  if (!within(path.resolve(root), path.resolve(dir))) {
    throw storageError('DSH_STORAGE_UNSAFE', '文件位置超出授权范围');
  }
  const realRoot = fs.realpathSync(root);
  let current = root;
  for (const part of path.relative(root, dir).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try { fs.mkdirSync(current, { mode: 0o700 }); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!fs.lstatSync(current).isDirectory() || !within(realRoot, fs.realpathSync(current))) {
      throw storageError('DSH_STORAGE_UNSAFE', '文件位置超出授权范围');
    }
  }
}

export function publishPrivateFile(root, file, text, assertCurrent = null) {
  const dir = path.dirname(file);
  mkdirInside(root, dir);
  assertInside(root, file);
  const temp = path.join(dir, '.dot-' + randomUUID() + '.tmp');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    assertCurrent?.();
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function readDomain(home, name) {
  const file = path.join(home, 'storages', name + '.json');
  const raw = readOwnedFile(home, file);
  const unit = raw ? JSON.parse(raw.bytes.toString('utf8')) : { unit: { name, version: 1 }, global: null, tables: { state: {} } };
  if (unit?.unit?.name !== name || unit.unit.version !== 1 || !record(unit.tables) ||
      (unit.tables.state !== undefined && !record(unit.tables.state))) {
    throw storageError('DSH_STORAGE_INVALID', '共享存储格式无法识别');
  }
  return {
    row: unit.tables.state?.profile ?? null,
    write(row) {
      const next = { ...unit, tables: { ...unit.tables, state: { ...unit.tables.state, profile: row } } };
      publishPrivateFile(home, file, JSON.stringify(next, null, 2) + '\n', () => {
        const current = readOwnedFile(home, file);
        if (Boolean(raw) !== Boolean(current) || (raw && !raw.bytes.equals(current.bytes))) {
          throw storageError('DSH_STORAGE_CHANGED', '共享记录刚刚更新，请重试');
        }
      });
    },
  };
}

export function watchStorage(home, targets, callback, extraTargets = () => []) {
  const watchers = new Map();
  let timer;
  let stopped = false;
  const focused = () => [...targets, ...extraTargets()];
  const schedule = (directory, filename) => {
    const file = path.join(directory, filename ?? '');
    if (!focused().some(target => within(target, file) || within(file, target))) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      attach();
      try { Promise.resolve(callback()).catch(() => {}); } catch { /* Watch listeners are best effort. */ }
    }, 35);
    timer.unref?.();
  };
  function attach() {
    if (stopped) return;
    const wanted = new Map();
    for (const target of focused()) {
      let dir = fs.existsSync(target) && readOptional(() => fs.lstatSync(target).isDirectory(), false)
        ? target
        : path.dirname(target);
      while (!fs.existsSync(dir) && dir !== home && dir !== path.dirname(dir)) dir = path.dirname(dir);
      const recursive = dir === target;
      wanted.set(dir, wanted.get(dir) || recursive);
    }
    for (const [dir, entry] of watchers) {
      if (wanted.get(dir) !== entry.recursive) {
        entry.watch.close();
        watchers.delete(dir);
      }
    }
    for (const [dir, recursive] of wanted) {
      if (watchers.has(dir)) continue;
      try {
        const watch = fs.watch(dir, { recursive, persistent: false }, (_, filename) => schedule(dir, filename));
        watch.on('error', () => { watch.close(); watchers.delete(dir); });
        watchers.set(dir, { watch, recursive });
      } catch { /* A later directory event can attach the narrower watch. */ }
    }
  }
  attach();
  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const { watch } of watchers.values()) watch.close();
    watchers.clear();
  };
}
