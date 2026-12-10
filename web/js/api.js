// Talks to Supabase: the login session (supabase-js), the jira-proxy Edge Function and the
// user's saved settings. Guests never touch the database: their settings live in this browser.
import { createClient } from "../vendor/supabase.js";

const REQUEST_TIMEOUT_MS = 30_000;
const GUEST_KEY = "jvm:guest";
const GUEST_TOKEN_KEY = "jvm:guest-token";

export class ApiError extends Error {
  constructor(message, { status = 0, waking = false } = {}) {
    super(message);
    this.status = status;
    this.waking = waking; // Supabase unreachable: probably a paused free-tier project.
  }
}

export function createApi(config) {
  const supabase = createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  const fnUrl = `${config.SUPABASE_URL.replace(/\/$/, "")}/functions/v1/jira-proxy`;

  async function call(action, payload = {}, { timeout = REQUEST_TIMEOUT_MS } = {}) {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token || config.SUPABASE_ANON_KEY;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let res;
    try {
      res = await fetch(fnUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: config.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, ...payload }),
        signal: controller.signal,
      });
    } catch (e) {
      throw new ApiError(
        e.name === "AbortError" ? "The server took too long to answer." : "Can't reach the server.",
        { waking: true },
      );
    } finally {
      clearTimeout(timer);
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      // 5xx from the gateway (not our function's JSON) usually means the project is paused/booting.
      const waking = res.status >= 500 && !(body && body.error);
      throw new ApiError(body?.error || `Server error (${res.status})`, { status: res.status, waking });
    }
    return body;
  }

  return {
    supabase,

    /**
     * Is the database up right now? Used before showing "waking up": a failed request alone
     * doesn't mean the project is paused (it could be the network or Jira).
     */
    async isDatabaseUp() {
      try {
        const res = await call("health", {}, { timeout: 10_000 });
        return res?.database === "ready";
      } catch {
        return false;
      }
    },

    // ------------------------------------------------------------ auth
    async session() {
      const { data } = await supabase.auth.getSession();
      return data.session;
    },
    onAuthChange(cb) {
      return supabase.auth.onAuthStateChange((_event, session) => cb(session));
    },
    async signIn(identifier, password) {
      if (identifier.includes("@")) {
        // Email: straight to Supabase Auth (its rate limits then count per user's IP, not per server).
        let result;
        try {
          result = await supabase.auth.signInWithPassword({ email: identifier, password });
        } catch {
          throw new ApiError("Can't reach the server.", { waking: true });
        }
        const { error } = result;
        if (!error) return;
        if (/confirm/i.test(error.message)) throw new ApiError("Please confirm your email address first (check your inbox).");
        if (error.status === 0 || error.status >= 500 || /fetch/i.test(error.message)) throw new ApiError("Can't reach the server.", { waking: true });
        throw new ApiError("Wrong username or password.", { status: error.status });
      }
      // Username: the Edge Function looks up the email, so emails are never exposed to the browser.
      const { session } = await call("login", { identifier, password });
      const { error } = await supabase.auth.setSession(session);
      if (error) throw new ApiError(error.message);
    },
    async signUp(email, username, password) {
      const redirectTo = location.origin + location.pathname;
      const result = await call("signup", { email, username, password, redirectTo });
      if (result.session) await supabase.auth.setSession(result.session);
      return result;
    },
    async signOut() {
      await supabase.auth.signOut({ scope: "local" });
    },
    async profile(userId) {
      const { data, error } = await supabase.from("profiles").select("username, email").eq("id", userId).maybeSingle();
      if (error) throw dbError(error);
      return data;
    },

    // ------------------------------------------------------------ settings (logged in)
    async loadSettings(userId) {
      const { data, error } = await supabase.from("user_settings").select("managed_projects, shortcuts").eq("user_id", userId).maybeSingle();
      if (error) throw dbError(error);
      return {
        managed: Array.isArray(data?.managed_projects) ? data.managed_projects : [],
        shortcuts: data?.shortcuts && typeof data.shortcuts === "object" ? data.shortcuts : {},
      };
    },
    async saveSettings(userId, patch) {
      const row = { user_id: userId, updated_at: new Date().toISOString() };
      if (patch.managed) row.managed_projects = patch.managed;
      if (patch.shortcuts) row.shortcuts = patch.shortcuts;
      const { error } = await supabase.from("user_settings").upsert(row, { onConflict: "user_id" });
      if (error) throw dbError(error);
    },
    getCredentials: () => call("credentials_get"),
    saveCredentials: (base_url, email, token) => call("credentials_save", { base_url, email, token }),

    // ------------------------------------------------------------ guest settings (this browser)
    loadGuest() {
      let saved = {};
      try {
        saved = JSON.parse(localStorage.getItem(GUEST_KEY) || "{}");
      } catch {
        /* ignore */
      }
      return {
        base_url: saved.base_url || "",
        email: saved.email || "",
        token: sessionStorage.getItem(GUEST_TOKEN_KEY) || "",
        managed: Array.isArray(saved.managed) ? saved.managed : [],
      };
    },
    saveGuest({ base_url, email, token, managed }) {
      const prev = this.loadGuest();
      localStorage.setItem(
        GUEST_KEY,
        JSON.stringify({ base_url: base_url ?? prev.base_url, email: email ?? prev.email, managed: managed ?? prev.managed }),
      );
      if (token !== undefined) {
        if (token) sessionStorage.setItem(GUEST_TOKEN_KEY, token);
        else sessionStorage.removeItem(GUEST_TOKEN_KEY);
      }
    },
    clearGuest() {
      localStorage.removeItem(GUEST_KEY);
      sessionStorage.removeItem(GUEST_TOKEN_KEY);
    },

    // ------------------------------------------------------------ Jira (through the proxy)
    /** creds: undefined = the user's saved credentials; an object = use these (guests, testing). */
    async jira(method, path, { query, body, creds } = {}) {
      const res = await call("jira", { method, path, query, body, creds });
      if (!res.ok) throw jiraError(res);
      return res.data;
    },

    /**
     * Several Jira requests in one round trip. Returns one entry per request, in order:
     * { ok: true, data } or { ok: false, error: ApiError }. Only the whole call failing throws.
     */
    async jiraBatch(requests, { creds } = {}) {
      const { results } = await call("jira_batch", { requests, creds }, { timeout: 60_000 });
      return results.map((r) => (r.ok ? { ok: true, data: r.data } : { ok: false, error: jiraError(r) }));
    },
  };
}

function jiraError(res) {
  const d = res.data || {};
  const detail =
    (d.errorMessages && d.errorMessages.join(" ")) ||
    (d.errors && Object.values(d.errors).join(" ")) ||
    d.message ||
    "";
  const hint =
    res.status === 401 ? "Jira rejected the email/API token." :
    res.status === 403 ? "Your Jira account isn't allowed to do this." :
    res.status === 404 ? "Not found in Jira." :
    res.status >= 500 ? "" : `Jira error ${res.status}.`;
  return new ApiError([hint, detail].filter(Boolean).join(" ") || `Jira error ${res.status}.`, { status: res.status });
}

function dbError(error) {
  // PostgREST network failures surface as a generic fetch error.
  const waking = /fetch|network|Failed to fetch|timeout/i.test(error.message || "");
  return new ApiError(waking ? "Can't reach the database." : error.message, { waking });
}
