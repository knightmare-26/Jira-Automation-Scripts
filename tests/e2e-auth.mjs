// Logged-in flow against a mocked Supabase (auth, PostgREST, Edge Function), including the
// "waking up the database" banner.   node tests/e2e-auth.mjs
import { createRequire } from "node:module";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const { chromium } = createRequire(import.meta.url)("playwright");

const WEB = path.resolve(import.meta.dirname, "../web");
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

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const USER = { id: "11111111-1111-1111-1111-111111111111", email: "eli@example.com", aud: "authenticated", role: "authenticated" };
const JWT = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ sub: USER.id, email: USER.email, role: "authenticated", aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
const db = { settings: { managed_projects: ["AL"], shortcuts: { Mobile: { projects: ["AL"], versions: [] } } } };
let asleep = true; // the database starts paused; it "wakes" after the first health check
let failNextBatch = 0;
const seen = [];

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("dialog", (d) => { errors.push(`native ${d.type()} dialog`); d.accept(); });
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
const json = (route, status, body) => route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify(body) });

await page.route("https://mock.supabase.co/**", async (route) => {
  const req = route.request();
  if (req.method() === "OPTIONS") return route.fulfill({ status: 200, headers: cors });
  const url = new URL(req.url());
  seen.push(`${req.method()} ${url.pathname}`);
  if (url.pathname === "/functions/v1/jira-proxy") {
    const body = req.postDataJSON();
    const auth = req.headers()["authorization"];
    if (body.action === "login") {
      if (body.identifier !== "eli" || body.password !== "pw12345678") return json(route, 401, { error: "Wrong username or password." });
      return json(route, 200, { session: { access_token: JWT, refresh_token: "r1" } });
    }
    assert.equal(auth, `Bearer ${JWT}`, `${body.action} must carry the user's login`);
    if (body.action === "health") {
      if (asleep) { asleep = false; return route.fulfill({ status: 503, headers: cors, body: "upstream unavailable" }); }
      return json(route, 200, { ok: true, database: "ready" });
    }
    if (body.action === "credentials_get") {
      if (asleep) return route.fulfill({ status: 503, headers: cors, body: "upstream unavailable" });
      return json(route, 200, { base_url: "https://acme.atlassian.net", email: USER.email, has_token: true });
    }
    if (body.action === "jira") {
      assert.equal(body.creds, undefined, "logged-in Jira calls must use the saved token");
      if (body.path === "/rest/api/3/project/search") return json(route, 200, { status: 200, ok: true, data: { values: [{ key: "AL", name: "Alpha" }, { key: "TLS", name: "Tools" }], isLast: true } });
      return json(route, 200, { status: 200, ok: true, data: [] });
    }
    if (body.action === "jira_batch") {
      assert.equal(body.creds, undefined, "logged-in Jira calls must use the saved token");
      if (failNextBatch-- > 0) return route.fulfill({ status: 504, headers: cors, body: "gateway timeout" });
      return json(route, 200, { results: body.requests.map(() => ({ status: 200, ok: true, data: [{ id: "1", name: "R1", released: false, archived: false }] })) });
    }
  }
  if (url.pathname === "/auth/v1/user") return json(route, 200, USER);
  if (url.pathname === "/auth/v1/token") {
    const b = req.postDataJSON();
    if (b.email !== USER.email || b.password !== "pw12345678") return json(route, 400, { error: "invalid_grant", error_description: "Invalid login credentials", code: "invalid_credentials", msg: "Invalid login credentials" });
    return json(route, 200, { access_token: JWT, refresh_token: "r2", token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: USER });
  }
  if (url.pathname === "/auth/v1/logout") return route.fulfill({ status: 204, headers: cors });
  if (url.pathname === "/rest/v1/profiles") return json(route, 200, { username: "eli", email: USER.email });
  if (url.pathname === "/rest/v1/user_settings") {
    if (req.method() === "GET") return json(route, 200, db.settings);
    const row = req.postDataJSON();
    assert.equal(row.user_id, USER.id);
    Object.assign(db.settings, row);
    return route.fulfill({ status: 201, headers: cors });
  }
  return json(route, 404, {});
});

try {
  await page.goto(BASE);
  await page.getByRole("button", { name: /Sign in/ }).click();
  await page.getByLabel("Username or email").fill("eli");
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByText("Wrong username or password.").waitFor();
  await page.getByLabel("Password").fill("pw12345678");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  await page.getByText(/The database isn't answering/).waitFor();          // first try: DB asleep
  await page.getByRole("button", { name: "Retry now" }).click();
  await page.getByText("Signed in as").waitFor();
  assert.ok(await page.locator("#banner").isHidden(), "banner goes away once the DB answers");
  await page.locator(".shortcut", { hasText: "Mobile" }).waitFor();      // saved shortcut shown

  // Saved workspace is AL only; add TLS and check it's written to user_settings.
  await page.goto(BASE + "#/workspace");
  await page.locator("label.check", { hasText: "TLS" }).click();
  await page.getByRole("button", { name: "Add 1 project" }).click();
  await page.getByText("In your workspace (2)").waitFor();
  assert.deepEqual(db.settings.managed_projects, ["AL", "TLS"]);

  // A slow/failed request while the database is healthy is an ordinary error, not "waking up".
  failNextBatch = 1;
  await page.goto(BASE + "#/versions");
  await page.getByRole("button", { name: "Choose projects" }).first().click();
  await page.getByRole("dialog").locator("label.check", { hasText: "TLS" }).click();
  await page.getByRole("button", { name: "Use these projects" }).click();
  await page.getByText(/Couldn't load versions for TLS/).waitFor();
  assert.ok(await page.locator("#banner").isHidden(), "no waking banner when the database is up");
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByRole("tab", { name: "Release & archive" }).click();
  await page.locator(".version-row", { hasText: "R1" }).waitFor();

  // Save the selection.
  await page.getByRole("button", { name: "Save selection" }).click();
  await page.getByRole("dialog", { name: "Save this selection" }).getByLabel("Name").fill("Release team");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.locator(".shortcut", { hasText: "Release team" }).waitFor();
  assert.deepEqual(db.settings.shortcuts["Release team"].projects, ["TLS"]);
  await page.locator(".shortcut", { hasText: "Mobile" }).click();
  await page.locator(".project-bar .chip", { hasText: "AL" }).waitFor();

  // Refresh: still signed in (session kept by supabase-js).
  await page.reload();
  await page.getByText("Signed in as").waitFor();
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("button", { name: /Try without an account/ }).waitFor();

  // Email sign-in goes straight to Supabase Auth, not through the function.
  await page.getByRole("button", { name: /Sign in/ }).click();
  await page.getByLabel("Username or email").fill(USER.email);
  await page.getByLabel("Password").fill("nope-nope");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByText("Wrong username or password.").waitFor();
  await page.getByLabel("Password").fill("pw12345678");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByText("Signed in as").waitFor();
  assert.ok(seen.includes("POST /auth/v1/token"));
  assert.deepEqual(errors, []);
  console.log("E2E auth OK");
} catch (e) {
  await page.screenshot({ path: "/tmp/claude-0/s/720271622229/scratchpad/e2e-auth-fail.png", fullPage: true });
  console.error(errors, seen.slice(-15));
  throw e;
} finally {
  await browser.close();
  server.close();
}
