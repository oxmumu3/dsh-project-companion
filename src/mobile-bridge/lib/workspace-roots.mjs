import { isAbsolute, resolve } from 'node:path';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identity = value => typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
  !/[\u0000-\u001f\u007f]/.test(value);
const invalid = () => { throw new Error('CATALOG_UNAVAILABLE'); };

// One projection for the live SDK and the bridge's read-only storage snapshot.
// Environment order is significant. Only the first local directory is a root.
function environmentRows(entries, environments) {
  const ids = new Set(), roots = new Set();
  return entries.map(([id, row]) => {
    const key = row?.defaultEnvironmentId;
    if (!identity(id) || ids.has(id) || !identity(key) || row.path !== undefined ||
        !Array.isArray(row.sessionIds)) invalid();
    const env = environments.get(key);
    if (!env || env.id !== key || !Array.isArray(env.resources) || !env.resources.length) invalid();
    const directories = new Set();
    for (const resource of env.resources) {
      const path = resource?.path;
      if (resource?.kind !== 'dir' || !identity(path) || !isAbsolute(path) ||
          resolve(path) !== path || directories.has(path)) invalid();
      directories.add(path);
    }
    const path = env.resources[0].path;
    if (roots.has(path) || (environments.mainDirectory && environments.mainDirectory(key) !== path)) invalid();
    roots.add(path);
    ids.add(id);
    // WorkspaceEntity properties are getters on the prototype.
    return { id, title:row.title, path, sessionIds:row.sessionIds };
  });
}

export function readWorkspaceRegistry(registry) {
  const rows = registry?.list?.();
  if (!Array.isArray(rows)) invalid();
  if (registry.environments === undefined && !rows.some(row => row?.defaultEnvironmentId !== undefined)) return rows;
  return environmentRows(rows.map(row => [row.id, row]), registry.environments);
}

export function readStoredWorkspaces(domain) {
  const rows = domain?.tables?.workspaces;
  if (!record(rows) || (domain.unit && domain.unit.name !== 'workspace')) invalid();
  const version = domain.unit?.version;
  if (version === 2 || domain.unit === undefined) {
    if (domain.tables.environments !== undefined ||
        Object.values(rows).some(row => !record(row) || row.defaultEnvironmentId !== undefined)) invalid();
    return rows;
  }
  const ids = domain.global?.workspaceIds, table = domain.tables.environments;
  if (version !== 3 || !record(table) || domain.global?.initialized !== true ||
      domain.global.pendingMutation !== undefined || !Array.isArray(ids) || ids.length !== Object.keys(rows).length ||
      ids.some(id => !identity(id) || !Object.hasOwn(rows, id))) invalid();
  const entries = environmentRows(ids.map(id => [id, rows[id]]), {
    get(id) {
      if (!Object.hasOwn(table, id) || !record(table[id])) invalid();
      return { id, resources:table[id].resources };
    },
  });
  return Object.fromEntries(entries.map(row => [row.id, row]));
}
