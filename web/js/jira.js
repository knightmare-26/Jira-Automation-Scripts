// Jira operations used by the app, on top of api.jira(). Every write re-reads the project's
// versions first, so it acts on what Jira has now, not on a list loaded minutes ago.

const today = () => new Date().toISOString().slice(0, 10);
const stamp = () => new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";

export function createJira(api, getCreds, getEmail) {
  const req = (method, path, opts = {}) => api.jira(method, path, { ...opts, creds: getCreds() });
  const versionCache = new Map(); // project key -> { at, list }
  const VERSION_TTL_MS = 2 * 60_000;
  const by = () => (getEmail() ? ` by ${getEmail()}` : "");
  const appendNote = (desc, note) => [desc || "", note].filter(Boolean).join("\n").slice(0, 1000);

  async function versions(key, { fresh = false } = {}) {
    const hit = versionCache.get(key);
    if (!fresh && hit && Date.now() - hit.at < VERSION_TTL_MS) return hit.list;
    const list = await req("GET", `/rest/api/3/project/${encodeURIComponent(key)}/versions`);
    versionCache.set(key, { at: Date.now(), list: list || [] });
    return list || [];
  }

  return {
    myself: (creds) => api.jira("GET", "/rest/api/3/myself", { creds }),

    async projects() {
      const all = [];
      for (let startAt = 0; ; ) {
        const page = await req("GET", "/rest/api/3/project/search", { query: { startAt, maxResults: 100, orderBy: "key" } });
        all.push(...(page.values || []));
        if (page.isLast || !page.values?.length) break;
        startAt += page.values.length;
      }
      return all.map((p) => ({ key: p.key, name: p.name })).sort((a, b) => a.key.localeCompare(b.key));
    },

    versions,
    forget: (key) => versionCache.delete(key),
    forgetAll: () => versionCache.clear(),

    /** Versions for several projects, a few requests at a time. Returns { key: [versions] }. */
    async versionsFor(keys, opts) {
      const out = {};
      const queue = [...keys];
      const worker = async () => {
        while (queue.length) {
          const k = queue.shift();
          try {
            out[k] = await versions(k, opts);
          } catch (e) {
            out[k] = e;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, keys.length) }, worker));
      return out;
    },

    async create(projectKey, name, { startDate, releaseDate } = {}) {
      const body = { name, project: projectKey, description: `Created${by()} on ${stamp()}.` };
      if (startDate) body.startDate = startDate;
      if (releaseDate) body.releaseDate = releaseDate;
      const v = await req("POST", "/rest/api/3/version", { body });
      versionCache.delete(projectKey);
      return v;
    },

    async release(projectKey, version) {
      await req("PUT", `/rest/api/3/version/${version.id}`, {
        body: { released: true, releaseDate: today(), description: appendNote(version.description, `Released${by()} on ${stamp()}.`) },
      });
      versionCache.delete(projectKey);
    },

    async archive(projectKey, version) {
      await req("PUT", `/rest/api/3/version/${version.id}`, {
        body: { archived: true, description: appendNote(version.description, `Archived${by()} on ${stamp()}.`) },
      });
      versionCache.delete(projectKey);
    },

    async rename(projectKey, version, newName) {
      await req("PUT", `/rest/api/3/version/${version.id}`, {
        body: { name: newName, description: appendNote(version.description, `Renamed from "${version.name}"${by()} on ${stamp()}.`) },
      });
      versionCache.delete(projectKey);
    },

    /** Exact-name match (case-insensitive), searching every page of results. */
    async filterByName(name) {
      const wanted = name.trim().toLowerCase();
      for (let startAt = 0; ; ) {
        const page = await req("GET", "/rest/api/3/filter/search", {
          query: { filterName: name.trim(), expand: "jql,owner", startAt, maxResults: 50 },
        });
        const hit = (page.values || []).find((f) => (f.name || "").toLowerCase() === wanted);
        if (hit) return hit;
        if (page.isLast || !page.values?.length) return null;
        startAt += page.values.length;
      }
    },

    updateFilterJql: (filter, jql) => req("PUT", `/rest/api/3/filter/${filter.id}`, { body: { name: filter.name, jql } }),
  };
}
