// Jira Version Manager backend: one Supabase Edge Function.
//
//  - Proxies the browser's Jira calls (Jira Cloud doesn't allow calls from other websites).
//  - Logged-in users: reads their saved Jira token from the database and decrypts it here, so the
//    token never goes back to the browser after it's saved.
//  - Guests: forward the credentials they typed for this one request; nothing is stored.
//  - Login by username or email, sign-up, and saving credentials (Fernet-encrypted).
//
// Secrets (supabase secrets set …): ENCRYPTION_KEY (a Fernet key; required). Tokens it can't
// decrypt (e.g. saved under an older key) count as not saved, so users enter them again.
// Optional: ALLOWED_ORIGINS (comma-separated, e.g. https://you.github.io), JIRA_HOST_SUFFIXES.
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.

import { createClient } from "npm:@supabase/supabase-js@2.120.0"; // same version as web/vendor
import { decryptStoredToken, fernetEncrypt } from "./fernet.js";
import { buildJiraUrl, checkRequest, normaliseBaseUrl } from "./jira.js";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ENCRYPTION_KEY = Deno.env.get("ENCRYPTION_KEY") || "";
const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") || "").split(",").map((s) => s.trim()).filter(Boolean);
const HOST_SUFFIXES = (Deno.env.get("JIRA_HOST_SUFFIXES") || ".atlassian.net").split(",").map((s) => s.trim()).filter(Boolean);
const JIRA_TIMEOUT_MS = 25_000;

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const anonClient = () => createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function corsHeaders(origin: string | null): Record<string, string> {
  const allow = !ALLOWED_ORIGINS.length ? "*" : origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
}

// A JWT can't change, so its user is cached briefly per instance: saves a round trip to the auth
// server on every Jira call. (A revoked session keeps working here for at most USER_TTL_MS.)
const USER_TTL_MS = 60_000;
const userCache = new Map<string, { user: any; exp: number }>();

// The token's own expiry (ms). It was just verified by getUser, so reading the claim is safe.
function jwtExpiry(jwt: string) {
  try {
    const payload = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return typeof payload.exp === "number" ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function currentUser(req: Request) {
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!jwt || jwt === ANON_KEY) return null;
  const hit = userCache.get(jwt);
  if (hit && hit.exp > Date.now()) return hit.user;
  const { data, error } = await admin.auth.getUser(jwt);
  if (error) return null;
  if (userCache.size > 1000) userCache.clear();
  userCache.set(jwt, { user: data.user, exp: Math.min(Date.now() + USER_TTL_MS, jwtExpiry(jwt)) });
  return data.user;
}

async function requireUser(req: Request) {
  const user = await currentUser(req);
  if (!user) throw new HttpError(401, "Please sign in again.");
  return user;
}

// ---------------------------------------------------------------- actions

async function health() {
  const { error } = await admin.from("profiles").select("id", { head: true, count: "exact" }).limit(1);
  return { ok: !error, database: error ? "unavailable" : "ready" };
}

// Failed sign-ins per account, per function instance: slows down password guessing against one
// account. Best effort (instances don't share it), on top of Supabase Auth's own limits.
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCK_MS = 15 * 60_000;
const loginFailures = new Map<string, { count: number; until: number }>();

function checkLoginAllowed(id: string) {
  const f = loginFailures.get(id);
  if (f && f.count >= LOGIN_MAX_FAILURES && f.until > Date.now()) {
    throw new HttpError(429, "Too many failed sign-ins. Try again in 15 minutes.");
  }
}
function noteLoginFailure(id: string) {
  const f = loginFailures.get(id);
  const fresh = !f || f.until <= Date.now();
  if (loginFailures.size > 5000) loginFailures.clear();
  loginFailures.set(id, { count: fresh ? 1 : f!.count + 1, until: Date.now() + LOGIN_LOCK_MS });
}

async function login(body: any) {
  const identifier = String(body.identifier || "").trim();
  const password = String(body.password || "");
  if (!identifier || !password) throw new HttpError(400, "Enter your username (or email) and password.");
  const throttleKey = identifier.toLowerCase();
  checkLoginAllowed(throttleKey);
  try {
    return await loginOnce(identifier, password);
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) noteLoginFailure(throttleKey);
    throw e;
  }
}

async function loginOnce(identifier: string, password: string) {
  let email = identifier;
  if (!identifier.includes("@")) {
    const { data } = await admin.from("profiles").select("email").eq("username", identifier).maybeSingle();
    if (!data?.email) throw new HttpError(401, "Wrong username or password.");
    email = data.email;
  }
  const { data, error } = await anonClient().auth.signInWithPassword({ email, password });
  if (error || !data.session) {
    if (error && /confirm/i.test(error.message)) throw new HttpError(401, "Please confirm your email address first (check your inbox).");
    throw new HttpError(401, "Wrong username or password.");
  }
  loginFailures.delete(identifier.toLowerCase());
  return { session: { access_token: data.session.access_token, refresh_token: data.session.refresh_token } };
}

async function signup(body: any) {
  const email = String(body.email || "").trim().toLowerCase();
  const username = String(body.username || "").trim();
  const password = String(body.password || "");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, "Enter a valid email address.");
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) throw new HttpError(400, "Username: 3–32 letters, numbers, dots, dashes or underscores.");
  if (password.length < 8) throw new HttpError(400, "Password must be at least 8 characters.");

  const { data: taken } = await admin.from("profiles").select("id").eq("username", username).maybeSingle();
  if (taken) throw new HttpError(409, "That username is taken.");

  const { data, error } = await anonClient().auth.signUp({
    email,
    password,
    options: { data: { username }, emailRedirectTo: typeof body.redirectTo === "string" ? body.redirectTo : undefined },
  });
  if (error) throw new HttpError(400, error.message);
  // Supabase returns a user with no identities when the email is already registered.
  if (!data.user || (data.user.identities && data.user.identities.length === 0)) {
    throw new HttpError(409, "That email is already registered. Try signing in.");
  }
  const { error: profileError } = await admin.from("profiles").upsert({ id: data.user.id, username, email });
  if (profileError) {
    if (/username/i.test(profileError.message)) throw new HttpError(409, "That username is taken.");
    throw new HttpError(500, "Couldn't create your profile. Please try again.");
  }
  if (data.session) {
    return { session: { access_token: data.session.access_token, refresh_token: data.session.refresh_token } };
  }
  return { confirmEmail: true };
}

async function savedCredentials(userId: string) {
  const { data, error } = await admin.from("jira_credentials").select("base_url, email, encrypted_token").eq("user_id", userId).maybeSingle();
  if (error) throw new HttpError(503, "Database unavailable.");
  if (!data) return null;
  // token: the decrypted token, or null if none is saved or it can't be read with the current key.
  return { base_url: data.base_url, email: data.email, token: await decryptStoredToken(ENCRYPTION_KEY, data.encrypted_token) };
}

async function getCredentials(req: Request) {
  const user = await requireUser(req);
  const row = await savedCredentials(user.id);
  return { base_url: row?.base_url || "", email: row?.email || user.email || "", has_token: !!row?.token };
}

async function saveCredentials(req: Request, body: any) {
  const user = await requireUser(req);
  const base_url = normaliseBaseUrl(body.base_url, HOST_SUFFIXES);
  const email = String(body.email || "").trim();
  if (!email) throw new HttpError(400, "Enter your Jira email.");
  const row: Record<string, string> = { user_id: user.id, base_url, email };
  const token = String(body.token || "").trim();
  if (token) {
    if (!ENCRYPTION_KEY) throw new HttpError(500, "Server isn't configured to store tokens (ENCRYPTION_KEY missing).");
    row.encrypted_token = await fernetEncrypt(ENCRYPTION_KEY, token);
  } else {
    const existing = await savedCredentials(user.id);
    if (!existing?.token) throw new HttpError(400, "Enter your Jira API token.");
  }
  const { error } = await admin.from("jira_credentials").upsert(row, { onConflict: "user_id" });
  if (error) throw new HttpError(500, "Couldn't save your Jira settings.");
  return { ok: true };
}

type JiraCreds = { base: string; email: string; token: string };
type JiraRequest = { method?: string; path: string; query?: Record<string, unknown>; body?: unknown };

// Whose Jira to call: the typed-in creds (guests, testing settings) or the user's saved ones.
async function resolveCreds(req: Request, body: any): Promise<JiraCreds> {
  let base: string, email: string, token: string;
  if (body.creds) {
    base = normaliseBaseUrl(body.creds.base_url, HOST_SUFFIXES);
    email = String(body.creds.email || "").trim();
    token = String(body.creds.token || "").trim();
    if (!token && body.creds.use_saved_token) {
      const user = await requireUser(req);
      token = (await savedCredentials(user.id))?.token || "";
    }
  } else {
    const user = await requireUser(req);
    const row = await savedCredentials(user.id);
    if (!row?.base_url || !row?.token) throw new HttpError(412, "Enter your Jira API token on the Jira connection page.");
    base = normaliseBaseUrl(row.base_url, HOST_SUFFIXES);
    email = row.email;
    token = row.token;
  }
  if (!email || !token) throw new HttpError(400, "Jira email and API token are required.");
  return { base, email, token };
}

// One Jira request. Never throws for Jira-side problems: returns { status, ok, data }.
async function callJira(c: JiraCreds, r: JiraRequest) {
  const method = checkRequest(r.method, r.path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JIRA_TIMEOUT_MS);
  try {
    const res = await fetch(buildJiraUrl(c.base, r.path, r.query), {
      method,
      headers: {
        Authorization: "Basic " + btoa(`${c.email}:${c.token}`),
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: method === "GET" ? undefined : JSON.stringify(r.body ?? {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text.slice(0, 500) };
    }
    return { status: res.status, ok: res.ok, data };
  } catch (e) {
    const timeout = (e as Error).name === "AbortError";
    return { status: timeout ? 504 : 502, ok: false, data: { message: timeout ? "Jira didn't answer in time." : "Couldn't reach Jira." } };
  } finally {
    clearTimeout(timer);
  }
}

async function jira(req: Request, body: any) {
  checkRequest(body.method, body.path);
  return callJira(await resolveCreds(req, body), body);
}

// Several Jira requests in one call, run a few at a time: loading 20 projects' versions is one
// round trip from the browser instead of 20. Results come back in request order.
const BATCH_MAX = 50;
const BATCH_CONCURRENCY = 6;
async function jiraBatch(req: Request, body: any) {
  const requests: JiraRequest[] = Array.isArray(body.requests) ? body.requests : [];
  if (!requests.length || requests.length > BATCH_MAX) throw new HttpError(400, `Send 1–${BATCH_MAX} requests.`);
  for (const r of requests) checkRequest(r.method, r.path); // reject the whole batch before calling Jira
  const creds = await resolveCreds(req, body);
  const results = new Array(requests.length);
  let next = 0;
  const worker = async () => {
    while (next < requests.length) {
      const i = next++;
      results[i] = await callJira(creds, requests[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, requests.length) }, worker));
  return { results };
}

// ---------------------------------------------------------------- router

Deno.serve(async (req) => {
  const cors = corsHeaders(req.headers.get("Origin"));
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const reply = (status: number, payload: unknown) =>
    new Response(JSON.stringify(payload), { status, headers: { ...cors, "Content-Type": "application/json" } });

  if (req.method !== "POST") return reply(405, { error: "POST only" });
  let body: any;
  try {
    body = await req.json();
  } catch {
    return reply(400, { error: "Invalid JSON" });
  }

  try {
    switch (body.action) {
      case "health":
        return reply(200, await health());
      case "login":
        return reply(200, await login(body));
      case "signup":
        return reply(200, await signup(body));
      case "credentials_get":
        return reply(200, await getCredentials(req));
      case "credentials_save":
        return reply(200, await saveCredentials(req, body));
      case "jira":
        return reply(200, await jira(req, body));
      case "jira_batch":
        return reply(200, await jiraBatch(req, body));
      default:
        return reply(400, { error: "Unknown action" });
    }
  } catch (e) {
    if (e instanceof HttpError) return reply(e.status, { error: e.message });
    // Validation errors from jira.js are user-facing; anything else is logged without details.
    const msg = (e as Error).message || "";
    if (/^(Jira URL|Method|Path not allowed)/.test(msg)) return reply(400, { error: msg });
    console.error("jira-proxy error:", (e as Error).name);
    return reply(500, { error: "Something went wrong. Please try again." });
  }
});
