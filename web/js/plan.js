// Turns "what the user asked for" + "what Jira has now" into a list of steps, before anything is
// changed. Pure functions, so the preview and the tests see exactly what will run.
//
// A step is { key, text, request } (will run) or { key, text, skip: "reason" } (won't).

const appendNote = (desc, note) => [desc || "", note].filter(Boolean).join("\n").slice(0, 1000);
const versionPath = (v) => `/rest/api/3/version/${v.id}`;
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** note(text) adds "by X on date" — passed in so the plan stays pure and testable. */
export function planCreate(byKey, keys, names, { startDate, releaseDate, note = (s) => s } = {}) {
  const steps = [];
  for (const key of keys) {
    const existing = byKey[key] || [];
    for (const name of names) {
      if (existing.some((v) => sameName(v.name, name))) {
        steps.push({ key, text: `${key}: ${name}`, skip: "already exists" });
        continue;
      }
      const body = { name, project: key, description: note("Created") };
      if (startDate) body.startDate = startDate;
      if (releaseDate) body.releaseDate = releaseDate;
      steps.push({ key, text: `${key}: create ${name}`, request: { method: "POST", path: "/rest/api/3/version", body } });
    }
  }
  return steps;
}

/** kind: "release" | "archive". Projects that don't have the version are left out. */
export function planStatus(kind, byKey, keys, names, { today, note = (s) => s } = {}) {
  const steps = [];
  for (const key of keys) {
    for (const name of names) {
      const v = (byKey[key] || []).find((x) => x.name === name);
      if (!v) continue;
      if (kind === "release" && v.released) steps.push({ key, text: `${key}: ${name}`, skip: "already released" });
      else if (kind === "archive" && v.archived) steps.push({ key, text: `${key}: ${name}`, skip: "already archived" });
      else {
        const body =
          kind === "release"
            ? { released: true, releaseDate: today, description: appendNote(v.description, note("Released")) }
            : { archived: true, description: appendNote(v.description, note("Archived")) };
        steps.push({ key, text: `${key}: ${kind} ${name}`, request: { method: "PUT", path: versionPath(v), body } });
      }
    }
  }
  return steps;
}

/** renames: [{ from, to }]. A project that already has the new name is skipped. */
export function planRename(byKey, keys, renames, { note = (s) => s } = {}) {
  const steps = [];
  for (const key of keys) {
    const list = byKey[key] || [];
    for (const { from, to } of renames) {
      const v = list.find((x) => x.name === from);
      if (!v) continue;
      if (list.some((x) => x.id !== v.id && sameName(x.name, to))) {
        steps.push({ key, text: `${key}: ${from} → ${to}`, skip: `"${to}" already exists` });
        continue;
      }
      const body = { name: to, description: appendNote(v.description, note(`Renamed from "${from}"`)) };
      steps.push({ key, text: `${key}: ${from} → ${to}`, request: { method: "PUT", path: versionPath(v), body } });
    }
  }
  return steps;
}

/** Version names across projects: [{ name, keys: [...] }], natural sort ("Train2" before "Train10"). */
export function versionIndex(byKey, keys, include = () => true) {
  const map = new Map();
  for (const key of keys) {
    for (const v of byKey[key] || []) {
      if (!include(v)) continue;
      if (!map.has(v.name)) map.set(v.name, []);
      map.get(v.name).push(key);
    }
  }
  return [...map]
    .map(([name, ks]) => ({ name, keys: ks }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}
