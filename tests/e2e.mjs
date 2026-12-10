// End-to-end check of the static site with a fake Edge Function + Jira (guest mode).
//   node tests/e2e.mjs            (serves web/ itself on a free port)
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const WEB = path.resolve(import.meta.dirname, "../web");
const SHOTS = process.env.SHOTS || "";
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p === "/js/config.js") {
    res.writeHead(200, { "Content-Type": "text/javascript" });
    return res.end('export default { SUPABASE_URL: "https://mock.supabase.co", SUPABASE_ANON_KEY: "anon" };');
  }
  if (p.endsWith("/")) p += "index.html";
  const file = path.join(WEB, p);
  if (!file.startsWith(WEB) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

// ---- fake Jira
let nextId = 100;
const jira = {
  projects: [{ key: "AL", name: "Alpha" }, { key: "TLS", name: "Tools" }, { key: "CAS", name: "Cassini" }],
  versions: {
    AL: [{ id: "1", name: "2026Train1", released: false, archived: false, description: "" }],
    TLS: [{ id: "2", name: "2026Train1", released: false, archived: false }, { id: "3", name: "2026Train10", released: false, archived: false }],
    CAS: [],
  },
  filters: [{ id: "77", name: "Release board", jql: 'project in (AL, TLS) AND fixVersion = 2026Train1 AND summary ~ "2026Train1"', owner: { displayName: "Me" }, mine: true },
    { id: "78", name: "Team board", jql: "project = CAS AND fixVersion = 2026Train1", owner: { displayName: "Sam" } },
    { id: "79", name: "Unrelated", jql: "project = AL", owner: { displayName: "Me" }, mine: true }],
};
const calls = [];
const merges = [];
function fakeJira({ method, path: p, query, body, creds }) {
  calls.push(`${method} ${p}`);
  if (!creds || creds.token !== "tok-123") return { status: 401, ok: false, data: { errorMessages: ["Unauthorized"] } };
  let m;
  if (p === "/rest/api/3/myself") return { status: 200, ok: true, data: { displayName: "Test User" } };
  if (p === "/rest/api/3/project/search") return { status: 200, ok: true, data: { values: jira.projects, isLast: true } };
  if ((m = p.match(/^\/rest\/api\/3\/project\/(\w+)\/versions$/))) return { status: 200, ok: true, data: jira.versions[m[1]] };
  if (p === "/rest/api/3/version" && method === "POST") {
    if (body.project === "CAS" && body.name === "FAILME") return { status: 400, ok: false, data: { errors: { name: "bad name" } } };
    const v = { id: String(nextId++), name: body.name, released: false, archived: false, description: body.description };
    jira.versions[body.project].push(v);
    return { status: 201, ok: true, data: v };
  }
  if ((m = p.match(/^\/rest\/api\/3\/version\/(\d+)\/mergeto\/(\d+)$/)) && method === "PUT") {
    for (const list of Object.values(jira.versions)) {
      const i = list.findIndex((x) => x.id === m[1]);
      if (i >= 0) list.splice(i, 1);
    }
    merges.push(`${m[1]}->${m[2]}`);
    return { status: 204, ok: true, data: null };
  }
  if ((m = p.match(/^\/rest\/api\/3\/version\/(\d+)$/)) && method === "PUT") {
    const v = Object.values(jira.versions).flat().find((x) => x.id === m[1]);
    Object.assign(v, body);
    return { status: 200, ok: true, data: v };
  }
  if (p === "/rest/api/3/filter/my") return { status: 200, ok: true, data: jira.filters.filter((f) => f.mine) };
  if (p === "/rest/api/3/filter/search") {
    const vals = jira.filters.filter((f) => f.name.toLowerCase().includes(query.filterName.toLowerCase()));
    return { status: 200, ok: true, data: { values: vals, isLast: true } };
  }
  if ((m = p.match(/^\/rest\/api\/3\/filter\/(\d+)$/)) && method === "PUT") {
    const f = jira.filters.find((x) => x.id === m[1]);
    f.jql = body.jql;
    return { status: 200, ok: true, data: f };
  }
  return { status: 404, ok: false, data: { errorMessages: ["nope"] } };
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message + " " + (e.stack || "")));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("dialog", (d) => { errors.push(`native ${d.type()} dialog`); d.accept(); });
let roundTrips = 0;
await page.route("https://mock.supabase.co/**", async (route) => {
  const req = route.request();
  if (req.method() === "OPTIONS") return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" } });
  const url = new URL(req.url());
  if (url.pathname === "/functions/v1/jira-proxy") {
    const body = req.postDataJSON();
    roundTrips++;
    if (body.action === "health") return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ ok: true, database: "ready" }) });
    if (body.action === "jira_batch") {
      const results = body.requests.map((r) => fakeJira({ ...r, method: r.method || "GET", creds: body.creds }));
      return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ results }) });
    }
    if (body.action === "jira") return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(fakeJira(body)) });
    return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ ok: true }) });
  }
  return route.fulfill({ status: 404, body: "{}" });
});
const shot = async (name) => { if (!SHOTS) return; await page.waitForTimeout(300); await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); };

try {
  await page.goto(BASE);
  await page.getByRole("button", { name: /Try without an account/ }).click();
  await page.getByRole("heading", { name: "Jira connection" }).waitFor();
  await shot("1-config");

  // wrong token -> clear error, not saved
  await page.getByLabel("Jira site URL").fill("https://acme.atlassian.net/");
  await page.getByLabel("Jira email").fill("me@acme.com");
  await page.getByLabel("API token").fill("wrong");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText(/Jira rejected the email\/API token/).waitFor();
  await page.getByLabel("API token").fill("tok-123");
  await page.getByRole("button", { name: "Save", exact: true }).click();

  // empty workspace -> add all, then pick two projects on the Versions page
  await page.getByText("Your workspace is empty").waitFor();
  await page.getByRole("button", { name: "Add all 3 projects" }).click();
  await page.getByText("In your workspace (3)").waitFor();
  await page.getByRole("link", { name: /Versions/ }).click();
  await page.getByRole("button", { name: "Choose projects" }).first().click();
  const picker = page.getByRole("dialog", { name: "Choose projects" });
  await picker.locator("label.check", { hasText: "AL" }).first().click();
  await picker.locator("label.check", { hasText: "TLS" }).click();
  await picker.getByText("2 of 3 selected").waitFor();
  await shot("2-picker");
  await picker.getByRole("button", { name: "Use these projects" }).click();
  await page.locator(".project-bar .chip", { hasText: "TLS" }).waitFor();

  // create: 2026Train1 exists in AL+TLS (skipped, and the page says so before you click), one new
  await page.getByLabel("Version names").fill("2026Train1, 2026Train2");
  await page.getByText(/“2026Train1” already exists in every project/).waitFor();
  const before = roundTrips;
  await page.getByRole("button", { name: "Create 2 versions in 2 projects" }).click();
  const preview = page.getByRole("dialog", { name: "Create versions" });
  await preview.getByText("Skipping 2:").waitFor();
  await shot("3-create-preview");
  await preview.getByRole("button", { name: "Create 2" }).click();
  await page.getByText("2 done, 2 skipped").waitFor();
  assert.equal(roundTrips - before, 2, "one batch read + one batch write");
  assert.ok(jira.versions.AL.some((v) => v.name === "2026Train2" && /Created by me@acme.com/.test(v.description)));
  await shot("4-create-done");

  // release 2026Train2 in both: list comes from the cache updated by the create
  await page.getByRole("tab", { name: "Release & archive" }).click();
  await page.locator(".version-row", { hasText: "2026Train2" }).click();
  await page.getByRole("button", { name: "Release 1 version" }).click();
  await page.getByRole("dialog", { name: "Release versions" }).getByRole("button", { name: "Release 2" }).click();
  await page.getByText("2 done").waitFor();
  assert.ok(jira.versions.TLS.find((v) => v.name === "2026Train2").released);
  assert.equal(await page.locator(".version-row", { hasText: "2026Train2" }).count(), 0, "released version leaves the Unreleased list");
  await shot("5-release");

  // unrelease it again from the Released view, then archive and unarchive it
  await page.getByRole("tab", { name: "Released", exact: true }).click();
  await page.locator(".version-row", { hasText: "2026Train2" }).click();
  await page.getByRole("button", { name: "Unrelease 1 version" }).click();
  await page.getByRole("dialog", { name: "Unrelease versions" }).getByRole("button", { name: "Unrelease 2" }).click();
  await page.getByText("2 done").waitFor();
  assert.ok(!jira.versions.AL.find((v) => v.name === "2026Train2").released);
  assert.match(jira.versions.AL.find((v) => v.name === "2026Train2").description, /Unreleased by me@acme.com/);
  await page.getByRole("tab", { name: "Unreleased" }).click();
  await page.locator(".version-row", { hasText: "2026Train2" }).click();
  await page.getByRole("button", { name: "Archive 1 version" }).click();
  await page.getByRole("dialog", { name: "Archive versions" }).getByRole("button", { name: "Archive 2" }).click();
  await page.getByText("2 done").waitFor();
  await page.getByRole("tab", { name: "Archived" }).click();
  await page.locator(".version-row", { hasText: "2026Train2" }).click();
  await page.getByRole("button", { name: "Unarchive 1 version" }).click();
  await page.getByRole("dialog", { name: "Unarchive versions" }).getByRole("button", { name: "Unarchive 2" }).click();
  await page.getByText("2 done").waitFor();
  assert.ok(!jira.versions.TLS.find((v) => v.name === "2026Train2").archived);
  await page.getByRole("tab", { name: "Unreleased" }).click();

  // cancel leaves Jira alone
  await page.locator(".version-row", { hasText: "2026Train10" }).click();
  await page.getByRole("button", { name: "Archive 1 version" }).click();
  await page.getByRole("dialog", { name: "Archive versions" }).getByRole("button", { name: "Cancel" }).click();
  assert.ok(!jira.versions.TLS.find((v) => v.name === "2026Train10").archived);

  // rename 2026Train1 -> 2026Train1-final, then hand off to filters
  await page.getByRole("tab", { name: "Rename" }).click();
  await page.getByLabel("Current name").selectOption("2026Train1");
  await page.getByLabel("New name").fill("2026Train1-final");
  await page.getByRole("button", { name: "Rename 1 version" }).click();
  await page.getByRole("dialog", { name: "Rename versions" }).getByRole("button", { name: "Rename 2" }).click();
  await page.getByText("2 done").waitFor();
  assert.equal(jira.versions.TLS.find((v) => v.id === "2").name, "2026Train1-final");
  assert.equal(jira.versions.TLS.find((v) => v.id === "3").name, "2026Train10", "must not touch 2026Train10");
  await shot("6-rename");
  await page.getByRole("link", { name: /Update filters/ }).click();

  // filters: yours are listed; the affected one is ticked; add someone else's by name
  assert.equal(await page.getByLabel("Old version").inputValue(), "2026Train1");
  await page.locator(".filter-list li.affected", { hasText: "Release board" }).waitFor();
  await page.getByLabel("Add a filter by name").fill("Missing filter");
  await page.getByRole("button", { name: "Add filter" }).click();
  await page.getByText(/No filter called "Missing filter"/).waitFor();
  await page.getByLabel("Add a filter by name").fill("Team board");
  await page.getByRole("button", { name: "Add filter" }).click();
  await page.locator(".filter-list li.affected", { hasText: "Team board" }).waitFor();
  await page.locator(".filter-list li.affected", { hasText: "Team board" }).getByRole("checkbox").uncheck();
  await page.getByRole("button", { name: "Review 1 filter" }).click();
  const diff = page.getByRole("dialog", { name: "Update filters" });
  await diff.locator(".diff-new").waitFor();
  await shot("7-filters-preview");
  await diff.getByRole("button", { name: "Update 1 filter" }).click();
  await page.getByText("1 done").waitFor();
  assert.equal(jira.filters[0].jql, 'project in (AL, TLS) AND fixVersion = "2026Train1-final" AND summary ~ "2026Train1"');
  assert.equal(jira.filters[1].jql, "project = CAS AND fixVersion = 2026Train1", "unticked filter left alone");

  // merge 2026Train2 into 2026Train1-final in both projects
  await page.getByRole("link", { name: /Versions/ }).click();
  await page.getByRole("tab", { name: "Merge" }).click();
  await page.getByLabel("Merge", { exact: true }).selectOption("2026Train2");
  await page.getByLabel("Into").selectOption("2026Train1-final");
  await page.getByText("Both exist in every project.").waitFor();
  await page.getByRole("button", { name: "Merge 2026Train2 into 2026Train1-final" }).click();
  const mergeDlg = page.getByRole("dialog", { name: "Merge versions" });
  await mergeDlg.getByText(/can't be undone/).waitFor();
  await shot("8-merge-preview");
  await mergeDlg.getByRole("button", { name: "Merge 2" }).click();
  await page.getByText("2 done").waitFor();
  assert.equal(merges.length, 2);
  assert.ok(!Object.values(jira.versions).flat().some((v) => v.name === "2026Train2"));
  assert.equal(await page.getByLabel("Merge", { exact: true }).locator("option", { hasText: "2026Train2" }).count(), 0, "merged version leaves the list");
  await page.getByRole("link", { name: "Update filters" }).click();
  assert.equal(await page.getByLabel("Old version").inputValue(), "2026Train2");

  // reload keeps guest mode + workspace + selection; the token lives in sessionStorage
  await page.reload();
  await page.getByRole("heading", { name: "Filters", exact: true }).waitFor();
  await page.getByRole("link", { name: /Versions/ }).click();
  await page.locator(".project-bar .chip", { hasText: "TLS" }).waitFor();
  await page.getByRole("tab", { name: "Release & archive" }).click();
  await page.locator(".version-row", { hasText: "2026Train10" }).waitFor();
  assert.deepEqual(errors, [], "no console errors, no native dialogs");
  console.log("E2E OK —", calls.length, "Jira calls in", roundTrips, "round trips");
} catch (e) {
  await page.screenshot({ path: "/tmp/claude-0/s/720271622229/scratchpad/e2e-fail.png", fullPage: true });
  console.error("console errors:", errors);
  throw e;
} finally {
  await browser.close();
  server.close();
}
