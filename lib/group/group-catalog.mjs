import { CLI_IDS, CLI_META } from './cli-detect.mjs';
import { macPathDirs, windowsPathDirs } from './platform-probe.mjs';

/** Share only detection results across workspaces. Catalogs also depend on cwd and CLI path. */
export function createGroupCatalog({ detect, customPaths, probeOptions, workspaceOf, onChange }) {
  let cliCache;
  let cliCacheAt = 0;
  let cliCacheKey = '';
  let cliInflight;
  let pathDirsCache;
  const CLI_TTL_MS = 60_000;
  const CATALOG_TTL_MS = 120_000;
  const catalogCache = new Map();
  const catalogInflight = new Map();

  // Recovered real PATH dirs, computed once per manager (used to augment spawned CLIs' PATH). Best-effort.
  function getPathDirs() {
    if (pathDirsCache) return pathDirsCache;
    try {
      pathDirsCache = process.platform === 'win32' ? windowsPathDirs({ env: process.env })
        : process.platform === 'darwin' ? macPathDirs({ env: process.env }) : [];
    } catch { pathDirsCache = []; }
    return pathDirsCache;
  }

  // Detection is cached briefly and invalidated on refresh, on config (customPaths) change, or when it
  // aged out. It runs off the host thread (detectClisAsync, 2.8.7): listClis never waits and answers the
  // cache, loadClis waits where an answer matters (the CLI list route, wake, the first turn). A failure
  // degrades to "all unavailable" rather than escaping into a route or the host.
  const UNAVAILABLE = () => CLI_IDS.map(id => ({ ...CLI_META[id], available: false, appOnly: false, path: '', transport: '', source: '', note: '' }));
  function customKey() {
    let custom = {};
    try { custom = customPaths() ?? {}; } catch { custom = {}; }
    return { custom, key: JSON.stringify(custom) };
  }
  function refreshClis(custom, key) {
    if (cliInflight?.key === key) return cliInflight.task;
    const task = Promise.resolve()
      .then(() => detect({ customPaths: custom }))
      .then(rows => (Array.isArray(rows) ? rows : UNAVAILABLE()), () => cliCache ?? UNAVAILABLE())
      .then(rows => {
        if (cliInflight?.task !== task) return rows;
        const changed = JSON.stringify(rows) !== JSON.stringify(cliCache);
        cliCache = rows;
        cliCacheAt = Date.now();
        cliCacheKey = key;
        if (changed) onChange();
        return rows;
      })
      .finally(() => { if (cliInflight?.task === task) cliInflight = undefined; });
    cliInflight = { key, task };
    return task;
  }
  const needsRefresh = (refresh, key) => !cliCache || refresh || key !== cliCacheKey || Date.now() - cliCacheAt > CLI_TTL_MS;

  /** The cached CLI rows; starts a background refresh when they are missing or old. Never waits. */
  function listClis(refresh = false) {
    const { custom, key } = customKey();
    if (needsRefresh(refresh, key)) void refreshClis(custom, key).catch(() => {});
    return cliCache ?? [];
  }

  /** The CLI rows, waiting for a detection when there is none yet, it was asked for, or the paths changed. */
  async function loadClis(refresh = false) {
    const { custom, key } = customKey();
    if (!cliCache || refresh || key !== cliCacheKey) return refreshClis(custom, key);
    if (needsRefresh(false, key)) void refreshClis(custom, key).catch(() => {});
    return cliCache;
  }

  async function cliRow(member) {
    return (await loadClis(false)).find(row => row.id === member) ?? (await loadClis(true)).find(row => row.id === member);
  }

  function invalidateClis() {
    cliInflight = undefined;
    cliCache = undefined;
    cliCacheAt = 0;
    cliCacheKey = '';
    catalogCache.clear();
    catalogInflight.clear();
  }

  const catalogKey = (session, member) => JSON.stringify([workspaceOf(session), member]);
  const catalogOf = (session, member) => catalogCache.get(catalogKey(session, member))?.catalog;

  async function loadCatalog(member, { session, refresh = false } = {}) {
    if (!CLI_IDS.includes(member)) throw new Error(`Unknown CLI member: ${member}`);
    const cli = await cliRow(member);
    const key = catalogKey(session, member);
    const cached = catalogCache.get(key);
    if (!refresh && cached && cached.path === cli?.path && Date.now() - cached.at < CATALOG_TTL_MS) {
      return cached.catalog;
    }
    const pending = catalogInflight.get(key);
    if (pending && pending.path === cli?.path) return pending.task;

    const options = { cli, cwd: workspaceOf(session), pathDirs: getPathDirs() };
    const task = Promise.resolve()
      .then(() => probeOptions(member, options))
      .then(catalog => {
        if (catalogInflight.get(key)?.task === task) {
          for (const [id, entry] of catalogCache) {
            if (Date.now() - entry.at >= CATALOG_TTL_MS) catalogCache.delete(id);
          }
          catalogCache.set(key, { catalog, at: Date.now(), path: cli?.path });
        }
        return catalog;
      })
      .finally(() => {
        if (catalogInflight.get(key)?.task === task) catalogInflight.delete(key);
      });
    catalogInflight.set(key, { path: cli?.path, task });
    return task;
  }

  return { listClis, loadClis, cliRow, getPathDirs, invalidateClis, catalogOf, loadCatalog };
}
