import { createApi, ApiError } from "./api.js";
import { createJira } from "./jira.js";
import { applyMappings } from "./jql.js";

// ====================================================================== tiny DOM helpers

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else if (k === "checked") el.checked = !!v;
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $ = (sel, root = document) => root.querySelector(sel);
// replaceChildren() would print "null" for empty slots: skip them.
const put = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const splitList = (s) => [...new Set(String(s || "").split(",").map((x) => x.trim()).filter(Boolean))];

function notice(kind, ...content) {
  return h("div", { class: `notice notice-${kind}`, role: kind === "error" ? "alert" : "status" }, ...content);
}

function busy(button, label) {
  const old = button.textContent;
  button.disabled = true;
  button.textContent = label;
  return () => {
    button.disabled = false;
    button.textContent = old;
  };
}

// Per-item log for batch actions, with an honest summary at the end.
function resultsPanel(title) {
  const counts = { ok: 0, skip: 0, fail: 0 };
  const list = h("ul", { class: "results-list" });
  const summary = h("p", { class: "results-summary" }, "Working…");
  const el = h("section", { class: "results card", "aria-live": "polite" }, h("h3", {}, title), summary, list);
  return {
    el,
    add(status, text) {
      counts[status]++;
      const icon = { ok: "✓", skip: "–", fail: "✕" }[status];
      list.append(h("li", { class: `r-${status}` }, h("span", { class: "r-icon", "aria-hidden": "true" }, icon), text));
    },
    done() {
      const parts = [];
      if (counts.ok) parts.push(`${counts.ok} done`);
      if (counts.skip) parts.push(`${counts.skip} skipped`);
      if (counts.fail) parts.push(`${counts.fail} failed`);
      summary.textContent = parts.join(" · ") || "Nothing to do.";
      summary.className = `results-summary ${counts.fail ? "has-fail" : "all-ok"}`;
      return counts;
    },
  };
}

// ====================================================================== state

const state = {
  api: null,
  jira: null,
  user: null, // { id, email, username }
  guest: false,
  creds: { base_url: "", email: "", has_token: false, token: "" },
  connected: false,
  allProjects: null, // [{ key, name }] from Jira
  managed: [],
  shortcuts: {},
  selected: new Set(),
  prefillVersions: [],
  lastRenames: [],
  versionsTab: "create",
  showReleased: false,
};

const app = () => $("#app");
const selectedKey = () => (state.guest ? "jvm:selected:guest" : `jvm:selected:${state.user?.id}`);
const saveSelected = () => localStorage.setItem(selectedKey(), JSON.stringify([...state.selected]));
const workspace = () => (state.allProjects || []).filter((p) => state.managed.includes(p.key));
const selectedList = () => [...state.selected].filter((k) => state.managed.includes(k)).sort();

function guestCreds() {
  return state.guest ? { base_url: state.creds.base_url, email: state.creds.email, token: state.creds.token } : undefined;
}

// ====================================================================== waking-up banner

// One shared wait: every call that found the database asleep waits for the same retry tick
// (the "Retry now" button or 15 seconds), so nested calls can't cancel each other.
let wakeWait = null;
function waitForWake() {
  if (wakeWait) return wakeWait.promise;
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  const timer = setTimeout(() => fire(), 15_000);
  const fire = () => {
    clearTimeout(timer);
    wakeWait = null;
    resolve();
  };
  wakeWait = { promise };
  const banner = $("#banner");
  banner.hidden = false;
  put(banner,
    h("strong", {}, "Waking up the database… "),
    "It pauses after a quiet week and takes 1–2 minutes to come back. This page retries on its own. ",
    h("button", { class: "link", onclick: fire }, "Retry now"),
  );
  return promise;
}
function hideWaking() {
  if (!wakeWait) $("#banner").hidden = true;
}

// Run fn; while Supabase looks paused, show the banner and retry until it answers.
// Resolves with fn's result; other errors are thrown as usual.
async function withWake(fn) {
  for (;;) {
    try {
      const result = await fn();
      hideWaking();
      return result;
    } catch (e) {
      if (!(e instanceof ApiError && e.waking)) throw e;
      await waitForWake();
    }
  }
}

// ====================================================================== start-up

async function init() {
  let config;
  try {
    config = (await import("./config.js")).default;
  } catch {
    config = null;
  }
  if (!config?.SUPABASE_URL || !config?.SUPABASE_ANON_KEY || /YOUR-/.test(config.SUPABASE_URL)) {
    return renderSetupNeeded();
  }
  state.api = createApi(config);
  state.jira = createJira(state.api, guestCreds, () => state.creds.email);

  state.api.onAuthChange((session) => {
    if (!session && state.user) {
      resetState();
      renderLanding();
    }
  });
  window.addEventListener("hashchange", () => state.connected !== null && (state.user || state.guest) && route());

  const session = await state.api.session();
  if (session) return enterUser(session);
  if (localStorage.getItem("jvm:mode") === "guest") return enterGuest();
  renderLanding();
}

function resetState() {
  Object.assign(state, {
    user: null, guest: false, creds: { base_url: "", email: "", has_token: false, token: "" }, connected: false,
    allProjects: null, managed: [], shortcuts: {}, selected: new Set(), prefillVersions: [], lastRenames: [],
  });
  state.jira?.forgetAll();
  localStorage.removeItem("jvm:mode");
  hideWaking();
}

async function enterUser(session) {
  renderLoading("Loading your workspace…");
  const ok = await withWake(async () => {
    const [profile, settings, creds] = await Promise.all([
      state.api.profile(session.user.id),
      state.api.loadSettings(session.user.id),
      state.api.getCredentials(),
    ]);
    state.guest = false;
    state.user = { id: session.user.id, email: session.user.email, username: profile?.username || session.user.email };
    state.managed = settings.managed;
    state.shortcuts = settings.shortcuts;
    state.creds = { ...creds, token: "" };
    state.connected = !!(creds.base_url && creds.has_token);
    return true;
  }).catch((e) => {
    renderFatal(e.message);
    return false;
  });
  if (!ok) return;
  restoreSelected();
  afterLogin();
}

function enterGuest() {
  localStorage.setItem("jvm:mode", "guest");
  const g = state.api.loadGuest();
  state.guest = true;
  state.user = null;
  state.creds = { base_url: g.base_url, email: g.email, token: g.token, has_token: !!g.token };
  state.managed = g.managed;
  state.shortcuts = {};
  state.connected = !!(g.base_url && g.email && g.token);
  restoreSelected();
  afterLogin();
}

function restoreSelected() {
  try {
    state.selected = new Set(JSON.parse(localStorage.getItem(selectedKey()) || "[]"));
  } catch {
    state.selected = new Set();
  }
}

function afterLogin() {
  if (!location.hash || location.hash === "#/") location.hash = state.connected ? "#/projects" : "#/config";
  route();
}

async function ensureProjects({ refresh = false } = {}) {
  if (state.allProjects && !refresh) return state.allProjects;
  state.allProjects = await state.jira.projects();
  return state.allProjects;
}

// ====================================================================== screens outside the app

function renderSetupNeeded() {
  put(app(), 
    h("main", { class: "center card narrow" },
      h("h1", {}, "🎯 Jira Version Manager"),
      notice("error", "This site isn't connected to Supabase yet."),
      h("p", {}, "Set the repository variables SUPABASE_URL and SUPABASE_ANON_KEY (Settings → Secrets and variables → Actions → Variables) and re-run the Pages workflow. For local testing, copy web/js/config.example.js to web/js/config.js."),
    ),
  );
}

function renderLoading(text) {
  put(app(), h("main", { class: "center" }, h("p", { class: "muted spinner" }, text)));
}

function renderFatal(message) {
  put(app(), 
    h("main", { class: "center card narrow" },
      notice("error", message || "Something went wrong."),
      h("button", { class: "btn", onclick: () => location.reload() }, "Reload"),
      " ",
      h("button", { class: "btn btn-ghost", onclick: async () => { await state.api.signOut(); resetState(); renderLanding(); } }, "Sign out"),
    ),
  );
}

function renderLanding() {
  history.replaceState(null, "", location.pathname);
  put(app(), 
    h("main", { class: "landing" },
      h("header", { class: "hero" },
        h("h1", {}, "🎯 Jira Version Manager"),
        h("p", { class: "lead" }, "Create, release, archive and rename fix versions across many Jira projects at once, and update the filters that use them."),
        h("div", { class: "cta" },
          h("button", { class: "btn btn-primary btn-lg", onclick: () => renderAuth("signin") }, "🔐 Sign in"),
          h("button", { class: "btn btn-lg", onclick: () => renderAuth("signup") }, "📝 Create an account"),
          h("button", { class: "btn btn-ghost btn-lg", onclick: enterGuest }, "🚀 Try as a guest"),
        ),
        h("p", { class: "muted small" }, "Guest mode keeps your settings in this browser only; your API token is forgotten when you close the tab."),
      ),
      h("section", { class: "grid-2" },
        h("div", { class: "card" },
          h("h2", {}, "What it does"),
          h("ul", {},
            h("li", {}, h("strong", {}, "Batch actions: "), "create, release, archive and rename versions in every selected project."),
            h("li", {}, h("strong", {}, "Your workspace: "), "keep a list of the projects you work on."),
            h("li", {}, h("strong", {}, "Shortcuts: "), "save project selections for one-click access."),
            h("li", {}, h("strong", {}, "Filters: "), "swap old versions for new ones in saved filters' JQL, with a preview first."),
          ),
        ),
        h("div", { class: "card" },
          h("h2", {}, "Getting started"),
          h("ol", {},
            h("li", {}, "Sign in (or try as a guest)."),
            h("li", {}, "Enter your Jira site, email and ", h("a", { href: "https://id.atlassian.com/manage-profile/security/api-tokens", target: "_blank", rel: "noopener" }, "API token"), "."),
            h("li", {}, "Add projects to your workspace and pick the ones to work on."),
            h("li", {}, "Run version actions across all of them."),
          ),
          h("p", { class: "muted small" }, "Your token is encrypted on the server and never sent back to the browser."),
        ),
      ),
    ),
  );
}

function renderAuth(mode) {
  const msg = h("div");
  const signin = h("form", { class: "stack", onsubmit: async (e) => {
      e.preventDefault();
      const f = e.target;
      const done = busy(f.querySelector("button[type=submit]"), "Signing in…");
      put(msg, );
      try {
        await withWake(async () => {
          await state.api.signIn(f.identifier.value.trim(), f.password.value);
          await enterUser(await state.api.session());
        });
      } catch (err) {
        put(msg, notice("error", err.message));
      } finally {
        done();
      }
    } },
    field("Username or email", h("input", { name: "identifier", autocomplete: "username", required: true })),
    field("Password", h("input", { name: "password", type: "password", autocomplete: "current-password", required: true })),
    h("button", { class: "btn btn-primary", type: "submit" }, "Sign in"),
  );
  const signup = h("form", { class: "stack", onsubmit: async (e) => {
      e.preventDefault();
      const f = e.target;
      put(msg, );
      if (f.password.value !== f.confirm.value) return put(msg, notice("error", "Passwords don't match."));
      const done = busy(f.querySelector("button[type=submit]"), "Creating account…");
      try {
        const result = await withWake(() => state.api.signUp(f.email.value.trim(), f.username.value.trim(), f.password.value));
        if (result?.session) await enterUser(await state.api.session());
        else if (result?.confirmEmail) put(msg, notice("ok", "Account created. Check your email for a confirmation link, then sign in."));
      } catch (err) {
        put(msg, notice("error", err.message));
      } finally {
        done();
      }
    } },
    field("Email", h("input", { name: "email", type: "email", autocomplete: "email", required: true })),
    field("Username", h("input", { name: "username", autocomplete: "username", required: true, pattern: "[A-Za-z0-9_.\\-]{3,32}", title: "3–32 letters, numbers, dots, dashes or underscores" })),
    field("Password", h("input", { name: "password", type: "password", autocomplete: "new-password", minlength: "8", required: true })),
    field("Confirm password", h("input", { name: "confirm", type: "password", autocomplete: "new-password", required: true })),
    h("button", { class: "btn btn-primary", type: "submit" }, "Create account"),
  );
  const tabs = tabBar([["signin", "Sign in"], ["signup", "Create account"]], mode, (m) => renderAuth(m));
  put(app(), 
    h("main", { class: "center card narrow" },
      h("button", { class: "link back", onclick: renderLanding }, "← Back"),
      h("h1", {}, mode === "signin" ? "Welcome back" : "Create your account"),
      tabs,
      msg,
      mode === "signin" ? signin : signup,
    ),
  );
  app().querySelector("input")?.focus();
}

function field(label, input, help) {
  const id = input.id || `f-${Math.random().toString(36).slice(2, 9)}`;
  input.id = id;
  return h("div", { class: "field" }, h("label", { for: id }, label), input, help ? h("p", { class: "help" }, help) : null);
}

function tabBar(items, active, onPick) {
  return h("div", { class: "tabs", role: "tablist" },
    items.map(([id, label]) =>
      h("button", { role: "tab", class: `tab ${id === active ? "active" : ""}`, "aria-selected": String(id === active), onclick: () => onPick(id) }, label),
    ),
  );
}

// ====================================================================== app shell

const NAV = [
  ["#/projects", "📂 Projects"],
  ["#/versions", "🚀 Versions"],
  ["#/filters", "🔍 Filters"],
  ["#/config", "⚙️ Jira connection"],
];

function shell(content) {
  const current = location.hash.split("?")[0];
  const nav = h("nav", { class: "nav", "aria-label": "Main" },
    NAV.map(([href, label]) => {
      const disabled = !state.connected && href !== "#/config";
      return disabled
        ? h("span", { class: "nav-item disabled", title: "Connect to Jira first" }, label)
        : h("a", { href, class: `nav-item ${current.startsWith(href) ? "active" : ""}`, "aria-current": current.startsWith(href) ? "page" : null }, label);
    }),
  );

  const who = state.guest
    ? h("div", { class: "who" }, h("div", {}, h("strong", {}, "Guest mode")), h("p", { class: "muted small" }, "Settings stay in this browser."),
        h("button", { class: "btn btn-primary btn-sm", onclick: () => { localStorage.removeItem("jvm:mode"); resetState(); renderAuth("signup"); } }, "Sign up to save"),
        " ",
        h("button", { class: "btn btn-ghost btn-sm", onclick: () => { state.api.clearGuest(); resetState(); renderLanding(); } }, "Leave & clear"))
    : h("div", { class: "who" }, h("div", {}, "Signed in as ", h("strong", {}, state.user.username)),
        h("button", { class: "btn btn-ghost btn-sm", onclick: async () => { await state.api.signOut(); resetState(); renderLanding(); } }, "Sign out"));

  const side = h("aside", { class: "sidebar" },
    h("a", { href: "#/projects", class: "brand" }, "🎯 Jira Version Manager"),
    who,
    nav,
    state.connected ? shortcutsBox() : null,
  );
  put(app(), h("div", { class: "layout" }, side, h("main", { class: "content", id: "main" }, content)));
}

function shortcutsBox() {
  const names = Object.keys(state.shortcuts).sort((a, b) => a.localeCompare(b));
  return h("section", { class: "shortcuts" },
    h("div", { class: "shortcuts-head" },
      h("h2", {}, "Shortcuts"),
      h("button", { class: "btn btn-sm", disabled: state.guest || !state.selected.size, title: state.guest ? "Sign up to save shortcuts" : state.selected.size ? "Save the selected projects as a shortcut" : "Select projects first", onclick: saveShortcut }, "＋ Save"),
    ),
    state.guest ? h("p", { class: "muted small" }, "Sign up to save shortcuts.") : null,
    !state.guest && !names.length ? h("p", { class: "muted small" }, "Select projects, then save them here for one-click access.") : null,
    h("ul", { class: "shortcut-list" },
      names.map((name) => {
        const sc = state.shortcuts[name];
        return h("li", {},
          h("button", { class: "shortcut", title: (sc.projects || []).join(", "), onclick: () => applyShortcut(name) }, `📍 ${name}`, h("span", { class: "muted small" }, ` ${(sc.projects || []).length}`)),
          h("button", { class: "icon-btn", "aria-label": `Delete shortcut ${name}`, onclick: () => deleteShortcut(name) }, "🗑"),
        );
      }),
    ),
  );
}

async function saveShortcut() {
  const name = prompt(`Name for this shortcut (${plural(state.selected.size, "project")}):`)?.trim();
  if (!name) return;
  if (state.shortcuts[name] && !confirm(`Replace the shortcut "${name}"?`)) return;
  const next = { ...state.shortcuts, [name]: { projects: [...state.selected].sort(), versions: state.prefillVersions } };
  try {
    await withWake(() => state.api.saveSettings(state.user.id, { shortcuts: next }));
    state.shortcuts = next;
    route();
  } catch (e) {
    alert(`Couldn't save the shortcut: ${e.message}`);
  }
}

function applyShortcut(name) {
  const sc = state.shortcuts[name];
  const missing = (sc.projects || []).filter((k) => !state.managed.includes(k));
  state.selected = new Set((sc.projects || []).filter((k) => state.managed.includes(k)));
  state.prefillVersions = sc.versions || [];
  saveSelected();
  if (missing.length) alert(`Not in your workspace any more, so not selected: ${missing.join(", ")}`);
  location.hash = "#/versions";
  route();
}

async function deleteShortcut(name) {
  if (!confirm(`Delete the shortcut "${name}"?`)) return;
  const next = { ...state.shortcuts };
  delete next[name];
  try {
    await withWake(() => state.api.saveSettings(state.user.id, { shortcuts: next }));
    state.shortcuts = next;
    route();
  } catch (e) {
    alert(`Couldn't delete the shortcut: ${e.message}`);
  }
}

async function saveManaged(next) {
  if (state.guest) state.api.saveGuest({ managed: next });
  else await withWake(() => state.api.saveSettings(state.user.id, { managed: next }));
  state.managed = next;
  state.selected = new Set([...state.selected].filter((k) => next.includes(k)));
  saveSelected();
}

// ====================================================================== router

function route() {
  const path = location.hash.split("?")[0] || "#/projects";
  if (!state.connected && path !== "#/config") {
    location.hash = "#/config";
    return;
  }
  if (path.startsWith("#/config")) return pageConfig();
  if (path.startsWith("#/projects")) return pageProjects(path.endsWith("/manage") ? "manage" : "active");
  if (path.startsWith("#/versions")) return pageVersions();
  if (path.startsWith("#/filters")) return pageFilters();
  location.hash = "#/projects";
}

function pageLoading(title, text = "Loading…") {
  shell([h("h1", {}, title), h("p", { class: "muted spinner" }, text)]);
}

function pageError(title, err, retry) {
  shell([h("h1", {}, title), notice("error", err.message || String(err)), h("button", { class: "btn", onclick: retry }, "Try again")]);
}

// ---------------------------------------------------------------------- config

function pageConfig() {
  const msg = h("div");
  const url = h("input", { name: "url", type: "url", placeholder: "https://yourcompany.atlassian.net", value: state.creds.base_url, required: true });
  const email = h("input", { name: "email", type: "email", value: state.creds.email || state.user?.email || "", required: true });
  const token = h("input", { name: "token", type: "password", autocomplete: "off", placeholder: state.creds.has_token ? "Saved — leave blank to keep it" : "Paste your API token", required: !state.creds.has_token });

  const current = () => ({ base_url: url.value.trim().replace(/\/+$/, ""), email: email.value.trim(), token: token.value.trim() });

  async function test(button) {
    const c = current();
    if (!c.base_url || !c.email || (!c.token && !state.creds.has_token)) {
      put(msg, notice("error", "Enter the Jira URL, email and API token first."));
      return false;
    }
    const done = button ? busy(button, "Testing…") : () => {};
    try {
      const me = await withWake(() =>
        state.jira.myself({ ...c, use_saved_token: !c.token && state.creds.has_token && !state.guest }),
      );
      if (me) put(msg, notice("ok", `✅ Connected to Jira as ${me.displayName || me.emailAddress || c.email}.`));
      return !!me;
    } catch (e) {
      put(msg, notice("error", `❌ ${e.message}`));
      return false;
    } finally {
      done();
    }
  }

  const form = h("form", { class: "stack card", onsubmit: async (e) => {
      e.preventDefault();
      const c = current();
      const done = busy(form.querySelector("button[type=submit]"), "Saving…");
      try {
        if (!(await test())) return;
        if (state.guest) {
          state.api.saveGuest({ base_url: c.base_url, email: c.email, token: c.token || state.creds.token });
          state.creds = { ...c, token: c.token || state.creds.token, has_token: true };
        } else {
          await withWake(() => state.api.saveCredentials(c.base_url, c.email, c.token));
          state.creds = { base_url: c.base_url, email: c.email, has_token: true, token: "" };
        }
        state.connected = true;
        state.allProjects = null;
        state.jira.forgetAll();
        put(msg, notice("ok", "✅ Saved."));
        location.hash = "#/projects";
      } catch (err) {
        put(msg, notice("error", err.message));
      } finally {
        done();
      }
    } },
    field("Jira site URL", url, "Your Jira Cloud address, e.g. https://yourcompany.atlassian.net"),
    field("Jira email", email, "The email you log in to Jira with."),
    field("API token", token, h("span", {}, "Create one at ", h("a", { href: "https://id.atlassian.com/manage-profile/security/api-tokens", target: "_blank", rel: "noopener" }, "id.atlassian.com → API tokens"), state.guest ? ". Kept only until you close this tab." : ". Stored encrypted; never shown again.")),
    h("div", { class: "row" },
      h("button", { class: "btn btn-primary", type: "submit" }, "Save"),
      h("button", { class: "btn", type: "button", onclick: (e) => test(e.target) }, "Test connection"),
    ),
  );
  shell([
    h("h1", {}, "⚙️ Jira connection"),
    !state.connected ? notice("info", "Connect to your Jira site to get started.") : null,
    msg,
    form,
  ]);
}

// ---------------------------------------------------------------------- projects

async function pageProjects(tab) {
  if (!state.allProjects) {
    pageLoading("📂 Projects", "Loading your Jira projects…");
    try {
      if (!(await withWake(() => ensureProjects()))) return;
    } catch (e) {
      return pageError("📂 Projects", e, () => pageProjects(tab));
    }
  }
  const tabs = tabBar([["active", "🎯 Select projects"], ["manage", "⚙️ Manage workspace"]], tab, (t) => {
    location.hash = t === "manage" ? "#/projects/manage" : "#/projects";
  });
  shell([h("h1", {}, "📂 Projects"), tabs, tab === "manage" ? manageWorkspace() : selectProjects()]);
}

function projectChecklist(projects, checked, onToggle, { name }) {
  return h("div", { class: "checklist" },
    projects.map((p) =>
      h("label", { class: "check" },
        h("input", { type: "checkbox", name, value: p.key, checked: checked.has(p.key), onchange: (e) => onToggle(p.key, e.target.checked) }),
        h("span", { class: "check-key" }, p.key),
        h("span", { class: "check-name" }, p.name),
      ),
    ),
  );
}

function selectProjects() {
  const ws = workspace();
  if (!ws.length) {
    return h("div", { class: "card" },
      h("p", {}, "Your workspace is empty. Add the Jira projects you work with first."),
      h("div", { class: "row" },
        h("a", { class: "btn btn-primary", href: "#/projects/manage" }, "Add projects"),
        h("button", { class: "btn", onclick: async (e) => { const d = busy(e.target, "Adding…"); try { await saveManaged(state.allProjects.map((p) => p.key)); route(); } catch (err) { alert(err.message); } finally { d(); } } }, `Add all ${state.allProjects.length}`),
      ),
    );
  }
  const search = h("input", { type: "search", placeholder: "Filter projects…", "aria-label": "Filter projects" });
  const count = h("span", { class: "muted" });
  const listHost = h("div");
  const footer = h("div", { class: "sticky-actions" });
  const visible = () => {
    const q = search.value.trim().toLowerCase();
    return ws.filter((p) => !q || p.key.toLowerCase().includes(q) || p.name.toLowerCase().includes(q));
  };
  const refresh = () => {
    count.textContent = `${state.selected.size} of ${ws.length} selected`;
    put(footer, 
      state.selected.size
        ? h("a", { class: "btn btn-primary", href: "#/versions" }, `Manage versions in ${plural(state.selected.size, "project")} →`)
        : h("span", { class: "muted" }, "Select the projects you want to work on."),
    );
  };
  const draw = () => {
    put(listHost, projectChecklist(visible(), state.selected, (key, on) => {
      on ? state.selected.add(key) : state.selected.delete(key);
      saveSelected();
      refresh();
      $(".shortcuts")?.replaceWith(shortcutsBox());
    }, { name: "select" }));
  };
  search.addEventListener("input", draw);
  const setAll = (on) => {
    for (const p of visible()) on ? state.selected.add(p.key) : state.selected.delete(p.key);
    saveSelected();
    draw();
    refresh();
    $(".shortcuts")?.replaceWith(shortcutsBox());
  };
  draw();
  refresh();
  return h("div", { class: "card" },
    h("div", { class: "toolbar" }, search,
      h("button", { class: "btn btn-sm", onclick: () => setAll(true) }, "Select all"),
      h("button", { class: "btn btn-sm", onclick: () => setAll(false) }, "Clear"),
      count),
    listHost,
    footer,
  );
}

function manageWorkspace() {
  const msg = h("div");
  const inWs = workspace();
  const available = state.allProjects.filter((p) => !state.managed.includes(p.key));
  const toAdd = new Set();
  const toRemove = new Set();
  const search = h("input", { type: "search", placeholder: "Search Jira projects…", "aria-label": "Search Jira projects" });
  const availHost = h("div");
  const addBtn = h("button", { class: "btn btn-primary", disabled: true, onclick: async (e) => {
      const d = busy(e.target, "Adding…");
      try {
        await saveManaged([...state.managed, ...toAdd]);
        route();
      } catch (err) {
        put(msg, notice("error", err.message));
        d();
      }
    } }, "Add selected");
  const rmBtn = h("button", { class: "btn btn-danger", disabled: true, onclick: async (e) => {
      const d = busy(e.target, "Removing…");
      try {
        await saveManaged(state.managed.filter((k) => !toRemove.has(k)));
        route();
      } catch (err) {
        put(msg, notice("error", err.message));
        d();
      }
    } }, "Remove selected");
  const sync = () => {
    addBtn.disabled = !toAdd.size;
    addBtn.textContent = toAdd.size ? `Add ${plural(toAdd.size, "project")}` : "Add selected";
    rmBtn.disabled = !toRemove.size;
    rmBtn.textContent = toRemove.size ? `Remove ${plural(toRemove.size, "project")}` : "Remove selected";
  };
  const drawAvail = () => {
    const q = search.value.trim().toLowerCase();
    const list = available.filter((p) => !q || p.key.toLowerCase().includes(q) || p.name.toLowerCase().includes(q));
    put(availHost, 
      list.length
        ? projectChecklist(list, toAdd, (k, on) => { on ? toAdd.add(k) : toAdd.delete(k); sync(); }, { name: "add" })
        : h("p", { class: "muted" }, available.length ? "No match." : "Every Jira project is already in your workspace."),
    );
  };
  search.addEventListener("input", drawAvail);
  drawAvail();

  return h("div", { class: "stack" },
    msg,
    h("section", { class: "card" },
      h("div", { class: "card-head" },
        h("h2", {}, `Add from Jira (${available.length})`),
        h("button", { class: "btn btn-sm btn-ghost", onclick: async (e) => { const d = busy(e.target, "Refreshing…"); try { await withWake(() => ensureProjects({ refresh: true })); route(); } catch (err) { put(msg, notice("error", err.message)); d(); } } }, "↻ Refresh from Jira"),
      ),
      h("div", { class: "toolbar" }, search),
      availHost,
      h("div", { class: "row" }, addBtn),
    ),
    h("section", { class: "card" },
      h("h2", {}, `In your workspace (${inWs.length})`),
      inWs.length
        ? projectChecklist(inWs, toRemove, (k, on) => { on ? toRemove.add(k) : toRemove.delete(k); sync(); }, { name: "remove" })
        : h("p", { class: "muted" }, "Nothing yet."),
      h("div", { class: "row" }, rmBtn),
    ),
  );
}

// ---------------------------------------------------------------------- versions

function workingOn(keys) {
  return h("p", { class: "working-on" },
    h("strong", {}, `Working on ${plural(keys.length, "project")}: `),
    keys.map((k) => h("span", { class: "chip" }, k)),
    " ",
    h("a", { href: "#/projects" }, "change"),
  );
}

async function pageVersions() {
  if (!state.allProjects) {
    pageLoading("🚀 Versions");
    try {
      if (!(await withWake(() => ensureProjects()))) return;
    } catch (e) {
      return pageError("🚀 Versions", e, pageVersions);
    }
  }
  const keys = selectedList();
  const tabs = tabBar([["create", "Create"], ["release", "Release / Archive"], ["rename", "Rename"]], state.versionsTab, (t) => {
    state.versionsTab = t;
    pageVersions();
  });
  if (!keys.length) {
    return shell([h("h1", {}, "🚀 Versions"), notice("info", "No projects selected. ", h("a", { href: "#/projects" }, "Pick some projects"), " first.")]);
  }
  const body = h("div");
  shell([h("h1", {}, "🚀 Versions"), workingOn(keys), tabs, body]);
  if (state.versionsTab === "create") body.append(createTab(keys));
  else if (state.versionsTab === "release") releaseTab(keys, body);
  else renameTab(keys, body);
}

function createTab(keys) {
  const out = h("div");
  const names = h("input", { name: "names", placeholder: "e.g. 2026Train1, 2026Train2", value: state.prefillVersions.join(", ") });
  const start = h("input", { name: "start", type: "date" });
  const release = h("input", { name: "release", type: "date" });
  const go = h("button", { class: "btn btn-primary", type: "submit" }, "Create versions");
  const sync = () => {
    const n = splitList(names.value).length;
    go.disabled = !n;
    go.textContent = n ? `Create ${plural(n, "version")} in ${plural(keys.length, "project")}` : "Create versions";
  };
  names.addEventListener("input", sync);
  sync();
  const form = h("form", { class: "card stack", onsubmit: async (e) => {
      e.preventDefault();
      const wanted = splitList(names.value);
      if (start.value && release.value && start.value > release.value) {
        return put(out, notice("error", "The start date is after the release date."));
      }
      state.prefillVersions = wanted;
      const done = busy(go, "Creating…");
      const panel = resultsPanel("Create versions");
      put(out, panel.el);
      for (const key of keys) {
        let existing;
        try {
          existing = new Set((await state.jira.versions(key, { fresh: true })).map((v) => v.name.toLowerCase()));
        } catch (err) {
          panel.add("fail", `${key}: couldn't read versions — ${err.message}`);
          continue;
        }
        for (const name of wanted) {
          if (existing.has(name.toLowerCase())) {
            panel.add("skip", `${key}: ${name} already exists`);
            continue;
          }
          try {
            await state.jira.create(key, name, { startDate: start.value || undefined, releaseDate: release.value || undefined });
            panel.add("ok", `${key}: created ${name}`);
          } catch (err) {
            panel.add("fail", `${key}: ${name} — ${err.message}`);
          }
        }
      }
      panel.done();
      done();
      sync();
    } },
    field("Version names (comma separated)", names),
    h("div", { class: "grid-2" }, field("Start date (optional)", start), field("Release date (optional)", release)),
    h("div", { class: "row" }, go),
  );
  return h("div", {}, form, out);
}

// Load versions for the selected projects; returns { byKey, errors } or null when waiting on the DB.
async function loadVersions(keys, host, opts) {
  put(host, h("p", { class: "muted spinner" }, `Loading versions from ${plural(keys.length, "project")}…`));
  const res = await withWake(() => state.jira.versionsFor(keys, opts));
  if (!res) return null;
  const byKey = {};
  const errors = [];
  for (const k of keys) {
    if (res[k] instanceof Error) errors.push(`${k}: ${res[k].message}`);
    else byKey[k] = res[k];
  }
  return { byKey, errors };
}

async function releaseTab(keys, host, opts = {}) {
  const loaded = await loadVersions(keys, host, opts);
  if (!loaded) return;
  const { byKey, errors } = loaded;
  const want = (v) => (state.showReleased ? v.released && !v.archived : !v.released && !v.archived);
  const names = new Map(); // name -> [project keys]
  for (const [k, list] of Object.entries(byKey)) for (const v of list) if (want(v)) names.set(v.name, [...(names.get(v.name) || []), k]);
  const sorted = [...names.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const picked = new Set(); // never pre-ticked: releasing must be a deliberate choice
  const out = h("div");
  const search = h("input", { type: "search", placeholder: "Filter versions…", "aria-label": "Filter versions" });
  const listHost = h("div");
  const relBtn = h("button", { class: "btn btn-primary" }, "Release");
  const arcBtn = h("button", { class: "btn" }, "Archive");
  const sync = () => {
    relBtn.disabled = !picked.size || state.showReleased;
    arcBtn.disabled = !picked.size;
    relBtn.textContent = picked.size ? `✅ Release ${plural(picked.size, "version")}` : "✅ Release";
    arcBtn.textContent = picked.size ? `📦 Archive ${plural(picked.size, "version")}` : "📦 Archive";
  };
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const list = sorted.filter((n) => !q || n.toLowerCase().includes(q));
    put(listHost, 
      list.length
        ? h("div", { class: "checklist" },
            list.map((n) =>
              h("label", { class: "check" },
                h("input", { type: "checkbox", name: "version", value: n, checked: picked.has(n), onchange: (e) => { e.target.checked ? picked.add(n) : picked.delete(n); sync(); } }),
                h("span", { class: "check-key" }, n),
                h("span", { class: "check-name" }, names.get(n).length === keys.length ? "all projects" : `${names.get(n).length} of ${keys.length}: ${names.get(n).join(", ")}`),
              ),
            ),
          )
        : h("p", { class: "muted" }, sorted.length ? "No match." : state.showReleased ? "No released (unarchived) versions." : "No unreleased versions."),
    );
  };
  search.addEventListener("input", draw);

  async function run(kind) {
    const verb = kind === "release" ? "Release" : "Archive";
    if (!confirm(`${verb} ${plural(picked.size, "version")} (${[...picked].join(", ")}) in every selected project that has them?`)) return;
    relBtn.disabled = arcBtn.disabled = true;
    const panel = resultsPanel(`${verb} versions`);
    put(out, panel.el);
    for (const key of keys) {
      let fresh;
      try {
        fresh = await state.jira.versions(key, { fresh: true });
      } catch (err) {
        panel.add("fail", `${key}: couldn't read versions — ${err.message}`);
        continue;
      }
      for (const name of picked) {
        const v = fresh.find((x) => x.name === name);
        if (!v) continue; // not in this project: nothing to report
        if (kind === "release" && v.released) { panel.add("skip", `${key}: ${name} already released`); continue; }
        if (kind === "archive" && v.archived) { panel.add("skip", `${key}: ${name} already archived`); continue; }
        try {
          await state.jira[kind](key, v);
          panel.add("ok", `${key}: ${kind === "release" ? "released" : "archived"} ${name}`);
        } catch (err) {
          panel.add("fail", `${key}: ${name} — ${err.message}`);
        }
      }
    }
    panel.done();
    picked.clear();
    const reload = h("button", { class: "btn", onclick: () => releaseTab(keys, host) }, "↻ Reload versions");
    panel.el.append(reload);
  }
  relBtn.addEventListener("click", () => run("release"));
  arcBtn.addEventListener("click", () => run("archive"));
  draw();
  sync();

  put(host, 
    errors.length ? notice("error", `Couldn't load: ${errors.join("; ")}`) : null,
    h("div", { class: "card stack" },
      h("div", { class: "toolbar" },
        tabBar([["open", "Unreleased"], ["released", "Released, not archived"]], state.showReleased ? "released" : "open", (t) => {
          state.showReleased = t === "released";
          releaseTab(keys, host);
        }),
        search,
        h("button", { class: "btn btn-sm btn-ghost", onclick: () => releaseTab(keys, host, { fresh: true }) }, "↻ Reload"),
      ),
      listHost,
      h("div", { class: "row" }, relBtn, arcBtn),
    ),
    out,
  );
}

async function renameTab(keys, host) {
  const loaded = await loadVersions(keys, host);
  if (!loaded) return;
  const { byKey, errors } = loaded;
  const names = [...new Set(Object.values(byKey).flat().filter((v) => !v.archived).map((v) => v.name))].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
  const rows = [{ old: "", new: "" }];
  const out = h("div");
  const rowsHost = h("div", { class: "stack" });
  const go = h("button", { class: "btn btn-primary" }, "Rename");
  const active = () => rows.filter((r) => r.old && r.new.trim() && r.new.trim() !== r.old);
  const sync = () => {
    const n = active().length;
    go.disabled = !n;
    go.textContent = n ? `✏️ Rename ${plural(n, "version")} in ${plural(keys.length, "project")}` : "✏️ Rename";
  };
  const draw = () => {
    put(rowsHost, 
      ...rows.map((r) => {
        const sel = h("select", { "aria-label": "Current name", onchange: (e) => { r.old = e.target.value; sync(); } },
          h("option", { value: "" }, "Select a version…"),
          names.map((n) => h("option", { value: n, selected: n === r.old }, n)),
        );
        const input = h("input", { "aria-label": "New name", placeholder: "New name", value: r.new, oninput: (e) => { r.new = e.target.value; sync(); } });
        return h("div", { class: "map-row" }, sel, h("span", { class: "arrow", "aria-hidden": "true" }, "→"), input,
          h("button", { class: "icon-btn", "aria-label": "Remove row", disabled: rows.length === 1, onclick: () => { rows.splice(rows.indexOf(r), 1); draw(); sync(); } }, "✕"));
      }),
    );
  };
  go.addEventListener("click", async () => {
    const list = active();
    const dupes = list.map((r) => r.new.trim()).filter((n, i, a) => a.indexOf(n) !== i);
    if (dupes.length) return put(out, notice("error", `Two rows rename to the same name: ${[...new Set(dupes)].join(", ")}`));
    if (!confirm(`Rename ${list.map((r) => `${r.old} → ${r.new.trim()}`).join(", ")} in every selected project that has them?`)) return;
    const done = busy(go, "Renaming…");
    const panel = resultsPanel("Rename versions");
    put(out, panel.el);
    const succeeded = [];
    for (const key of keys) {
      let fresh;
      try {
        fresh = await state.jira.versions(key, { fresh: true });
      } catch (err) {
        panel.add("fail", `${key}: couldn't read versions — ${err.message}`);
        continue;
      }
      for (const r of list) {
        const newName = r.new.trim();
        const v = fresh.find((x) => x.name === r.old);
        if (!v) continue;
        if (fresh.some((x) => x.name.toLowerCase() === newName.toLowerCase() && x.id !== v.id)) {
          panel.add("skip", `${key}: "${newName}" already exists, ${r.old} left as is`);
          continue;
        }
        try {
          await state.jira.rename(key, v, newName);
          panel.add("ok", `${key}: ${r.old} → ${newName}`);
          if (!succeeded.some((s) => s.old === r.old)) succeeded.push({ old: r.old, new: newName });
        } catch (err) {
          panel.add("fail", `${key}: ${r.old} — ${err.message}`);
        }
      }
    }
    panel.done();
    done();
    if (succeeded.length) {
      state.lastRenames = succeeded;
      panel.el.append(
        h("p", {}, "Saved filters that use the old names won't follow the rename on their own."),
        h("a", { class: "btn btn-primary", href: "#/filters" }, "🔍 Update filters with these renames →"),
      );
    }
    rows.splice(0, rows.length, { old: "", new: "" });
    renameTabRefreshNames();
  });
  // After renaming, reload the dropdown names without wiping the results panel.
  async function renameTabRefreshNames() {
    const res = await state.jira.versionsFor(keys).catch(() => null);
    if (res) {
      names.splice(0, names.length, ...new Set(Object.values(res).filter(Array.isArray).flat().filter((v) => !v.archived).map((v) => v.name)));
      names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    }
    draw();
    sync();
  }
  draw();
  sync();
  put(host, 
    errors.length ? notice("error", `Couldn't load: ${errors.join("; ")}`) : null,
    h("div", { class: "card stack" },
      rowsHost,
      h("div", { class: "row" },
        h("button", { class: "btn btn-sm", onclick: () => { rows.push({ old: "", new: "" }); draw(); sync(); } }, "＋ Add row"),
        go),
    ),
    out,
  );
}

// ---------------------------------------------------------------------- filters

function pageFilters() {
  const msg = h("div");
  const out = h("div");
  const namesInput = h("input", { name: "filters", placeholder: "Filter name 1, Filter name 2" });
  let filters = [];
  const rows = state.lastRenames.length ? state.lastRenames.map((r) => ({ old: r.old, new: r.new })) : [{ old: "", new: "" }];
  const rowsHost = h("div", { class: "stack" });
  const filtersHost = h("div");
  const versionNames = h("datalist", { id: "version-names" });

  // Suggest version names from the selected projects (cached, so cheap).
  const keys = selectedList();
  if (keys.length) {
    state.jira.versionsFor(keys).then((res) => {
      const all = new Set(Object.values(res).filter(Array.isArray).flat().map((v) => v.name));
      for (const r of state.lastRenames) all.add(r.old);
      put(versionNames, ...[...all].sort().map((n) => h("option", { value: n })));
    }).catch(() => {});
  }

  const mappings = () => {
    const m = {};
    for (const r of rows) {
      const old = r.old.trim();
      const news = splitList(r.new);
      if (old && news.length) m[old] = [...new Set([...(m[old] || []), ...news])];
    }
    return m;
  };

  const drawRows = () => {
    put(rowsHost, 
      ...rows.map((r) =>
        h("div", { class: "map-row" },
          h("input", { "aria-label": "Old version", placeholder: "Old version, e.g. 2026Train1", list: "version-names", value: r.old, oninput: (e) => { r.old = e.target.value; } }),
          h("span", { class: "arrow", "aria-hidden": "true" }, "→"),
          h("input", { "aria-label": "New version(s)", placeholder: "New version(s), comma separated", list: "version-names", value: r.new, oninput: (e) => { r.new = e.target.value; } }),
          h("button", { class: "icon-btn", "aria-label": "Remove row", disabled: rows.length === 1, onclick: () => { rows.splice(rows.indexOf(r), 1); drawRows(); } }, "✕"),
        ),
      ),
    );
  };

  const drawFilters = () => {
    put(filtersHost, 
      filters.length
        ? h("ul", { class: "filter-list" },
            filters.map((f) => h("li", {}, h("strong", {}, f.name), f.owner?.displayName ? h("span", { class: "muted small" }, ` · owner: ${f.owner.displayName}`) : null, h("code", { class: "jql" }, f.jql || "")))
          )
        : null,
    );
  };

  const load = async (e) => {
    e.preventDefault();
    const wanted = splitList(namesInput.value);
    if (!wanted.length) return;
    const done = busy(e.target.querySelector("button[type=submit]"), "Loading…");
    put(msg, );
    put(out, );
    const found = [];
    const missing = [];
    try {
      for (const name of wanted) {
        try {
          const f = await withWake(() => state.jira.filterByName(name));
          f ? found.push(f) : missing.push(name);
        } catch (err) {
          missing.push(`${name} (${err.message})`);
        }
      }
      filters = found;
      drawFilters();
      if (missing.length) put(msg, notice("error", `Not found: ${missing.join(", ")}. Filter names must match exactly, and you must be able to see the filter.`));
      else put(msg, notice("ok", `Loaded ${plural(found.length, "filter")}.`));
      editor.hidden = !found.length;
    } finally {
      done();
    }
  };

  const preview = () => {
    const m = mappings();
    if (!Object.keys(m).length) return put(out, notice("error", "Add at least one old → new version."));
    const changes = filters.map((f) => ({ f, before: f.jql || "", after: applyMappings(f.jql || "", m) }));
    const changed = changes.filter((c) => c.after !== c.before);
    const applyBtn = h("button", { class: "btn btn-primary", disabled: !changed.length }, changed.length ? `Apply to ${plural(changed.length, "filter")}` : "Nothing to change");
    applyBtn.addEventListener("click", async () => {
      const done = busy(applyBtn, "Updating…");
      const panel = resultsPanel("Update filters");
      put(out, panel.el);
      for (const c of changed) {
        try {
          await state.jira.updateFilterJql(c.f, c.after);
          c.f.jql = c.after;
          panel.add("ok", `${c.f.name}: updated`);
        } catch (err) {
          const hint = err.status === 403 || err.status === 400 ? " (only the filter's owner can edit it)" : "";
          panel.add("fail", `${c.f.name}: ${err.message}${hint}`);
        }
      }
      for (const c of changes) if (c.after === c.before) panel.add("skip", `${c.f.name}: no matching versions in its JQL`);
      panel.done();
      done();
      drawFilters();
    });
    put(out, 
      h("section", { class: "card" },
        h("h3", {}, "Preview"),
        changes.map((c) =>
          h("div", { class: "diff" },
            h("p", {}, h("strong", {}, c.f.name), c.after === c.before ? h("span", { class: "muted" }, " — no change") : null),
            c.after !== c.before ? [h("div", { class: "diff-old" }, h("code", {}, c.before)), h("div", { class: "diff-new" }, h("code", {}, c.after))] : null,
          ),
        ),
        h("div", { class: "row" }, applyBtn),
      ),
    );
  };

  const editor = h("section", { class: "card stack", hidden: true },
    h("h2", {}, "Replace versions"),
    state.lastRenames.length ? h("p", { class: "muted small" }, "Filled in from your last rename.") : null,
    rowsHost,
    h("div", { class: "row" },
      h("button", { class: "btn btn-sm", onclick: () => { rows.push({ old: "", new: "" }); drawRows(); } }, "＋ Add row"),
      h("button", { class: "btn btn-primary", onclick: preview }, "Preview changes"),
    ),
  );
  drawRows();

  shell([
    h("h1", {}, "🔍 Update filters"),
    h("p", { class: "muted" }, "Swap old fix versions for new ones in saved filters' JQL. You'll see every change before it's applied."),
    versionNames,
    h("form", { class: "card stack", onsubmit: load },
      field("Filter names (comma separated)", namesInput),
      h("div", { class: "row" }, h("button", { class: "btn", type: "submit" }, "Load filters")),
    ),
    msg,
    filtersHost,
    editor,
    out,
  ]);
}

init().catch((e) => {
  console.error(e);
  renderFatal("The app couldn't start. Please reload the page.");
});
