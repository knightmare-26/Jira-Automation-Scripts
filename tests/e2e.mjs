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
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p === "/js/config.js") {
    res.writeHead(200, { "Content-Type": "text/javascript" });
    return res.end('export default { SUPABASE_URL: "https://mock.supabase.test", SUPABASE_ANON_KEY: "anon" };');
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
  filters: [{ id: "77", name: "Release board", jql: 'project in (AL, TLS) AND fixVersion = 2026Train1 AND summary ~ "2026Train1"', owner: { displayName: "Me" } }],
};
const calls = [];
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
  if ((m = p.match(/^\/rest\/api\/3\/version\/(\d+)$/)) && method === "PUT") {
    const v = Object.values(jira.versions).flat().find((x) => x.id === m[1]);
    Object.assign(v, body);
    return { status: 200, ok: true, data: v };
  }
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
page.on("dialog", (d) => d.accept());
await page.route("https://mock.supabase.test/**", async (route) => {
  const req = route.request();
  if (req.method() === "OPTIONS") return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" } });
  const url = new URL(req.url());
  if (url.pathname === "/functions/v1/jira-proxy") {
    const body = req.postDataJSON();
    if (body.action === "jira") return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(fakeJira(body)) });
    return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ ok: true }) });
  }
  return route.fulfill({ status: 404, body: "{}" });
});
const shot = async (name) => SHOTS && page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });

try {
  await page.goto(BASE);
  await page.getByRole("button", { name: /Try as a guest/ }).click();
  await page.getByRole("heading", { name: /Jira connection/ }).waitFor();
  await shot("1-config");

  // wrong token -> clear error, not saved
  await page.getByLabel("Jira site URL").fill("https://acme.atlassian.net/");
  await page.getByLabel("Jira email").fill("me@acme.com");
  await page.getByLabel("API token").fill("wrong");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText(/Jira rejected the email\/API token/).waitFor();
  await page.getByLabel("API token").fill("tok-123");
  await page.getByRole("button", { name: "Save", exact: true }).click();

  // projects: empty workspace -> add all -> select two
  await page.getByText("Your workspace is empty").waitFor();
  await page.getByRole("button", { name: "Add all 3" }).click();
  await page.locator("label.check", { hasText: "AL" }).first().click();
  await page.locator("label.check", { hasText: "TLS" }).click();
  await page.getByText("2 of 3 selected").waitFor();
  await shot("2-projects");
  await page.getByRole("link", { name: /Manage versions in 2 projects/ }).click();

  // create: one exists in AL+TLS (skipped), one new
  await page.getByLabel(/Version names/).fill("2026Train1, 2026Train2");
  await page.getByRole("button", { name: "Create 2 versions in 2 projects" }).click();
  await page.getByText("2 done · 2 skipped").waitFor();
  assert.ok(jira.versions.AL.some((v) => v.name === "2026Train2" && /Created by me@acme.com/.test(v.description)));
  await shot("3-create");

  // release 2026Train2 in both
  await page.getByRole("tab", { name: "Release / Archive" }).click();
  await page.locator("label.check", { hasText: "2026Train2" }).click();
  await page.getByRole("button", { name: /Release 1 version/ }).click();
  await page.getByText("2 done").waitFor();
  assert.ok(jira.versions.TLS.find((v) => v.name === "2026Train2").released);
  await shot("4-release");

  // rename 2026Train1 -> 2026Train1-final, then go to filters prefilled
  await page.getByRole("tab", { name: "Rename" }).click();
  await page.getByLabel("Current name").selectOption("2026Train1");
  await page.getByLabel("New name").fill("2026Train1-final");
  await page.getByRole("button", { name: /Rename 1 version in 2 projects/ }).click();
  await page.getByText("2 done").waitFor();
  assert.equal(jira.versions.TLS.find((v) => v.id === "2").name, "2026Train1-final");
  assert.equal(jira.versions.TLS.find((v) => v.id === "3").name, "2026Train10", "must not touch 2026Train10");
  await shot("5-rename");
  await page.getByRole("link", { name: /Update filters with these renames/ }).click();

  await page.getByLabel(/Filter names/).fill("Release board, Missing filter");
  await page.getByRole("button", { name: "Load filters" }).click();
  await page.getByText(/Not found: Missing filter/).waitFor();
  assert.equal(await page.getByLabel("Old version").inputValue(), "2026Train1");
  await page.getByRole("button", { name: "Preview changes" }).click();
  await page.locator(".diff-new").waitFor();
  await shot("6-filters-preview");
  await page.getByRole("button", { name: "Apply to 1 filter" }).click();
  await page.getByText("1 done").waitFor();
  assert.equal(jira.filters[0].jql, 'project in (AL, TLS) AND fixVersion = "2026Train1-final" AND summary ~ "2026Train1"');

  // reload keeps guest mode + workspace + selection; the token lives in sessionStorage
  await page.reload();
  await page.getByRole("heading", { name: /Update filters/ }).waitFor();
  await page.getByRole("link", { name: /Projects/ }).click();
  await page.getByText("2 of 3 selected").waitFor();
  assert.deepEqual(errors, [], "no console errors");
  console.log("E2E OK —", calls.length, "Jira calls");
} catch (e) {
  await page.screenshot({ path: "/tmp/claude-0/s/720271622229/scratchpad/e2e-fail.png", fullPage: true });
  console.error("console errors:", errors);
  throw e;
} finally {
  await browser.close();
  server.close();
}
