// Jira data for the app. Two ideas keep it fast:
//  1. Batching: N projects' versions come back in one round trip (jira_batch), not N.
//  2. Show what we have, refresh behind it: versions and projects are cached, the page renders
//     from the cache at once, and a refresh only happens when the copy is older than maxAge.
// Writes always plan against a fresh read (maxAge 0), and their responses update the cache,
// so nothing has to be reloaded afterwards.

const READ_CHUNK = 50; // the server's batch limit
const WRITE_CHUNK = 8; // small, so the progress bar moves
export const VERSIONS_MAX_AGE_MS = 60_000;

const versionsPath = (key) => `/rest/api/3/project/${encodeURIComponent(key)}/versions`;
const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));

export function createJira(api, { creds, cacheId, guard = (fn) => fn() }) {
  // creds(): typed-in credentials for guests, undefined for signed-in users (server uses saved ones).
  // cacheId(): who/which Jira site the cache belongs to, so accounts never see each other's data.
  // guard(fn): runs every server call; the app uses it to wait out a paused database.
  const batch = (requests) => guard(() => api.jiraBatch(requests, { creds: creds() }));
  const get = (path, query) => guard(() => api.jira("GET", path, { query, creds: creds() }));
  const versionCache = new Map(); // project key -> { at, list }
  const projectsKey = () => `jvm:projects:${cacheId()}`;

  // ------------------------------------------------------------ projects
  function cachedProjects() {
    try {
      const saved = JSON.parse(localStorage.getItem(projectsKey()) || "null");
      return saved?.list ? saved : null; // { at, list }
    } catch {
      return null;
    }
  }

  async function projects() {
    const all = [];
    for (let startAt = 0; ; ) {
      const page = await get("/rest/api/3/project/search", { startAt, maxResults: 100, orderBy: "key" });
      all.push(...(page.values || []));
      if (page.isLast || !page.values?.length) break;
      startAt += page.values.length;
    }
    const list = all.map((p) => ({ key: p.key, name: p.name })).sort((a, b) => a.key.localeCompare(b.key));
    try {
      localStorage.setItem(projectsKey(), JSON.stringify({ at: Date.now(), list }));
    } catch {
      /* storage full or blocked: still works, just not cached */
    }
    return list;
  }

  // ------------------------------------------------------------ versions
  /** Synchronous: whatever is cached for these keys. { byKey, missing: [keys], oldest: ms|null } */
  function peekVersions(keys) {
    const byKey = {};
    const missing = [];
    let oldest = null;
    for (const k of keys) {
      const hit = versionCache.get(k);
      if (!hit) missing.push(k);
      else {
        byKey[k] = hit.list;
        oldest = oldest === null ? hit.at : Math.min(oldest, hit.at);
      }
    }
    return { byKey, missing, oldest };
  }

  /**
   * Versions for many projects. Only projects whose cached copy is older than maxAge are fetched,
   * all in one batch call. Returns { byKey, errors: { key: message } }.
   */
  async function versions(keys, { maxAge = VERSIONS_MAX_AGE_MS } = {}) {
    const now = Date.now();
    const stale = keys.filter((k) => !(now - (versionCache.get(k)?.at ?? -Infinity) <= maxAge));
    const errors = {};
    await Promise.all(
      chunks(stale, READ_CHUNK).map(async (group) => {
        const results = await batch(group.map((k) => ({ method: "GET", path: versionsPath(k) })));
        results.forEach((r, i) => {
          if (r.ok) versionCache.set(group[i], { at: Date.now(), list: r.data || [] });
          else errors[group[i]] = r.error.message;
        });
      }),
    );
    const byKey = {};
    for (const k of keys) if (versionCache.has(k) && !errors[k]) byKey[k] = versionCache.get(k).list;
    return { byKey, errors };
  }

  // Keep the cache in step with a successful write, so the page needn't reload.
  // step.removes: the id of a version the step deletes (a merge), which Jira doesn't echo back.
  function remember(step, data) {
    const hit = versionCache.get(step.key);
    if (!hit) return;
    const gone = String(step.removes ?? data?.id ?? "");
    if (!gone) return;
    const list = hit.list.filter((v) => String(v.id) !== gone);
    if (data?.id && !step.removes) list.push(data);
    versionCache.set(step.key, { at: hit.at, list });
  }

  /**
   * Run planned steps (see plan.js) in small batches. onProgress(step, result) is called for each
   * one, in order. Returns the results: { ok, data } or { ok: false, error }.
   */
  async function run(steps, onProgress = () => {}) {
    const out = [];
    for (const group of chunks(steps, WRITE_CHUNK)) {
      let results;
      try {
        results = await batch(group.map((s) => s.request));
      } catch (e) {
        results = group.map(() => ({ ok: false, error: e }));
      }
      group.forEach((step, i) => {
        const r = results[i];
        if (r.ok) remember(step, r.data);
        else if (step.key) versionCache.delete(step.key); // unsure what Jira has now: re-read next time
        out.push(r);
        onProgress(step, r);
      });
    }
    return out;
  }

  return {
    myself: (c) => guard(() => api.jira("GET", "/rest/api/3/myself", { creds: c })),
    cachedProjects,
    projects,
    peekVersions,
    versions,
    run,
    forgetAll: () => versionCache.clear(),

    /** Filters you own or have starred, with their JQL. */
    async myFilters() {
      const list = await get("/rest/api/3/filter/my", { includeFavourites: true, expand: "jql,owner" });
      return (list || []).sort((a, b) => a.name.localeCompare(b.name));
    },

    /** Exact-name match (case-insensitive) among filters you can see. */
    async filterByName(name) {
      const wanted = name.trim().toLowerCase();
      for (let startAt = 0; ; ) {
        const page = await get("/rest/api/3/filter/search", { filterName: name.trim(), expand: "jql,owner", startAt, maxResults: 50 });
        const hit = (page.values || []).find((f) => (f.name || "").toLowerCase() === wanted);
        if (hit) return hit;
        if (page.isLast || !page.values?.length) return null;
        startAt += page.values.length;
      }
    },
  };
}
