import { createApi, ApiError } from "./api.js";
import { createJira, VERSIONS_MAX_AGE_MS } from "./jira.js";
import { applyMappings } from "./jql.js";
import { planCreate, planStatus, planRename, planMerge, versionIndex } from "./plan.js";
import {
  h, put, $, plural, splitList, ago, notice, field, tabBar, busy,
  dialog, confirmDialog, promptDialog, toast, progressPanel,
} from "./ui.js";

// ====================================================================== state

const state = {
  api: null,
  jira: null,
  user: null, // { id, email, username }
  guest: false,
  creds: { base_url: "", email: "", has_token: false, token: "" },
  connected: false,
  projects: null, // [{ key, name }] — every Jira project you can see (cached in localStorage)
  managed: [], // the workspace: project keys you work with
  shortcuts: {}, // saved selections: name -> { projects, versions }
  selected: new Set(),
  lastRenames: [], // [{ from, to }] handed from Rename to Filters
  filters: null, // your Jira filters, loaded once per visit
  // per-page UI state, kept across re-renders and background refreshes
  versionsTab: "create",
  create: { names: "", start: "", release: "" },
  status: { view: "open", search: "", picked: new Set() },
  renames: [{ from: "", to: "" }],
  merge: { from: "", to: "" },
};

const app = () => $("#app");
const selectedKey = () => `jvm:selected:${state.guest ? "guest" : state.user?.id}`;
const saveSelected = () => localStorage.setItem(selectedKey(), JSON.stringify([...state.selected]));
const selectedList = () => [...state.selected].filter((k) => state.managed.includes(k)).sort();
const projectName = (key) => state.projects?.find((p) => p.key === key)?.name || "";
const stamp = () => new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
const today = () => new Date().toISOString().slice(0, 10);
const note = (what) => `${what}${state.creds.email ? ` by ${state.creds.email}` : ""} on ${stamp()}.`;

// ====================================================================== waking up a paused database

// Free Supabase projects pause after a quiet week. A failed request alone doesn't prove that
// (the network or Jira could be at fault), so we ask the server's health check first, and only
// show the banner and keep retrying when the database really isn't answering.
let wakeWait = null;
function waitForWake() {
  if (wakeWait) return wakeWait;
  wakeWait = new Promise((resolve) => {
    const fire = () => {
      clearTimeout(timer);
      wakeWait = null;
      resolve();
    };
    const timer = setTimeout(fire, 15_000);
    const banner = $("#banner");
    banner.hidden = false;
    put(banner,
      h("strong", {}, "The database isn't answering. "),
      "It's probably paused or restarting (free projects sleep after a quiet week). This page keeps retrying. ",
      h("button", { class: "link", onclick: fire }, "Retry now"),
    );
  });
  return wakeWait;
}
function hideWaking() {
  if (!wakeWait) $("#banner").hidden = true;
}

async function withWake(fn) {
  let retriedAfterWake = false;
  for (;;) {
    try {
      const result = await fn();
      hideWaking();
      return result;
    } catch (e) {
      if (!(e instanceof ApiError && e.waking)) throw e;
      if (await state.api.isDatabaseUp()) {
        // Database is fine. Right after a wake-up, give the request one more go; otherwise it's a
        // plain error (slow network, Jira timing out…), not a pause.
        if (wakeWait === null && !retriedAfterWake && !$("#banner").hidden) {
          retriedAfterWake = true;
          continue;
        }
        hideWaking();
        throw new ApiError(e.message, { status: e.status });
      }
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
  state.jira = createJira(state.api, {
    creds: () => (state.guest ? { base_url: state.creds.base_url, email: state.creds.email, token: state.creds.token } : undefined),
    cacheId: () => `${state.guest ? "guest" : state.user?.id}:${state.creds.base_url}`,
    guard: withWake,
  });

  state.api.onAuthChange((session) => {
    if (!session && state.user) {
      resetState();
      renderLanding();
    }
  });
  window.addEventListener("hashchange", () => (state.user || state.guest) && route());

  const session = await state.api.session();
  if (session) return enterUser(session);
  if (localStorage.getItem("jvm:mode") === "guest") return enterGuest();
  renderLanding();
}

function resetState() {
  Object.assign(state, {
    user: null, guest: false, creds: { base_url: "", email: "", has_token: false, token: "" }, connected: false,
    projects: null, managed: [], shortcuts: {}, selected: new Set(), lastRenames: [], filters: null,
    create: { names: "", start: "", release: "" }, status: { view: "open", search: "", picked: new Set() }, renames: [{ from: "", to: "" }], merge: { from: "", to: "" },
  });
  state.jira?.forgetAll();
  localStorage.removeItem("jvm:mode");
  hideWaking();
}

async function enterUser(session) {
  renderLoading("Loading your workspace…");
  try {
    await withWake(async () => {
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
    });
  } catch (e) {
    return renderFatal(e.message);
  }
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
  state.projects = state.jira.cachedProjects()?.list || null;
  if (!location.hash || location.hash === "#/") location.hash = state.connected ? "#/versions" : "#/config";
  route();
}

/** Every Jira project you can see. From the cache when there is one; refresh: true re-reads Jira. */
async function ensureProjects({ refresh = false } = {}) {
  if (!state.projects || refresh) state.projects = await state.jira.projects();
  return state.projects;
}

// ====================================================================== screens outside the app

function renderSetupNeeded() {
  put(app(),
    h("main", { class: "center card narrow" },
      h("h1", {}, "Jira Version Manager"),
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
      h("div", { class: "row" },
        h("button", { class: "btn", onclick: () => location.reload() }, "Reload"),
        h("button", { class: "btn btn-ghost", onclick: signOut }, "Sign out"),
      ),
    ),
  );
}

async function signOut() {
  await state.api.signOut();
  resetState();
  renderLanding();
}

function renderLanding() {
  history.replaceState(null, "", location.pathname);
  put(app(),
    h("main", { class: "landing" },
      h("header", { class: "hero" },
        h("p", { class: "wordmark" }, routeGlyph(), "Jira Version Manager"),
        h("h1", {}, "One release train, every project it stops at."),
        h("p", { class: "lead" }, "Create, release, archive, rename and merge fix versions across all the Jira projects that ship together. You see every change before it reaches Jira."),
        h("div", { class: "cta" },
          h("button", { class: "btn btn-primary btn-lg", onclick: () => renderAuth("signin") }, "Sign in"),
          h("button", { class: "btn btn-lg", onclick: () => renderAuth("signup") }, "Create an account"),
          h("button", { class: "btn btn-ghost btn-lg", onclick: enterGuest }, "Try without an account"),
        ),
        h("p", { class: "muted small" }, "Without an account, settings stay in this browser and your Jira token is forgotten when you close the tab."),
      ),
      sampleTimetable(),
      h("section", { class: "facts" },
        h("div", {}, h("h2", {}, "Preview first"), h("p", {}, "Every batch shows what will change and what will be skipped. Nothing is sent to Jira until you confirm.")),
        h("div", {}, h("h2", {}, "Saved selections"), h("p", {}, "Keep the groups of projects you release together and switch between them in one click.")),
        h("div", {}, h("h2", {}, "Filters follow"), h("p", {}, "After a rename or merge, swap the old version for the new one in your saved filters.")),
      ),
      h("p", { class: "muted small" }, "Your Jira token is encrypted on the server and never sent back to the browser."),
    ),
  );
}

// The landing page's picture: the real thing the app shows, with made-up data.
function sampleTimetable() {
  const projects = ["APP", "WEB", "API", "OPS", "DATA"];
  const trains = [["2026Train4", [1, 1, 1, 1, 1]], ["2026Train5", [1, 1, 1, 0, 1]], ["2026Train6", [1, 0, 1, 0, 0]]];
  return h("figure", { class: "sample", "aria-label": "Example: three versions across five projects" },
    timetable(projects, trains.map(([name, stops]) => ({ name, keys: projects.filter((_, i) => stops[i]) })), { sample: true }),
    h("figcaption", { class: "muted small" }, "Each row is a version; a dot means the project has it."),
  );
}

// A short piece of route line, used as the logo.
const routeGlyph = () => h("span", { class: "glyph", "aria-hidden": "true" }, h("i"), h("i"), h("i"));

function renderAuth(mode) {
  const msg = h("div");
  const submit = (label, work) => async (e) => {
    e.preventDefault();
    const done = busy(e.target.querySelector("button[type=submit]"), label);
    put(msg);
    try {
      await work(e.target);
    } catch (err) {
      put(msg, notice("error", err.message));
    } finally {
      done();
    }
  };
  const signin = h("form", { class: "stack", onsubmit: submit("Signing in…", async (f) => {
      await withWake(() => state.api.signIn(f.identifier.value.trim(), f.password.value));
      await enterUser(await state.api.session());
    }) },
    field("Username or email", h("input", { name: "identifier", autocomplete: "username", required: true })),
    field("Password", h("input", { name: "password", type: "password", autocomplete: "current-password", required: true })),
    h("button", { class: "btn btn-primary", type: "submit" }, "Sign in"),
  );
  const signup = h("form", { class: "stack", onsubmit: submit("Creating account…", async (f) => {
      if (f.password.value !== f.confirm.value) throw new Error("Passwords don't match.");
      const result = await withWake(() => state.api.signUp(f.email.value.trim(), f.username.value.trim(), f.password.value));
      if (result?.session) await enterUser(await state.api.session());
      else if (result?.confirmEmail) put(msg, notice("ok", "Account created. Check your email for a confirmation link, then sign in."));
    }) },
    field("Email", h("input", { name: "email", type: "email", autocomplete: "email", required: true })),
    field("Username", h("input", { name: "username", autocomplete: "username", required: true, pattern: "[A-Za-z0-9_.\\-]{3,32}", title: "3–32 letters, numbers, dots, dashes or underscores" })),
    field("Password", h("input", { name: "password", type: "password", autocomplete: "new-password", minlength: "8", required: true })),
    field("Confirm password", h("input", { name: "confirm", type: "password", autocomplete: "new-password", required: true })),
    h("button", { class: "btn btn-primary", type: "submit" }, "Create account"),
  );
  put(app(),
    h("main", { class: "center card narrow" },
      h("button", { class: "link back", onclick: renderLanding }, "← Back"),
      h("h1", {}, mode === "signin" ? "Welcome back" : "Create your account"),
      tabBar([["signin", "Sign in"], ["signup", "Create account"]], mode, renderAuth),
      msg,
      mode === "signin" ? signin : signup,
    ),
  );
  app().querySelector("input")?.focus();
}

// ====================================================================== app shell

const NAV = [
  ["#/versions", "Versions"],
  ["#/filters", "Filters"],
  ["#/workspace", "Workspace"],
  ["#/config", "Jira connection"],
];

function shell(...content) {
  const current = location.hash.split("?")[0];
  const nav = h("nav", { class: "nav", "aria-label": "Main" },
    NAV.map(([href, label]) =>
      !state.connected && href !== "#/config"
        ? h("span", { class: "nav-item disabled", title: "Connect to Jira first" }, label)
        : h("a", { href, class: `nav-item ${current === href ? "active" : ""}`, "aria-current": current === href ? "page" : null }, label),
    ),
  );
  const who = state.guest
    ? h("div", { class: "who" },
        h("div", {}, h("strong", {}, "No account")),
        h("p", { class: "small faint" }, "Settings stay in this browser."),
        h("div", { class: "row tight" },
          h("button", { class: "btn btn-primary btn-sm", onclick: () => { localStorage.removeItem("jvm:mode"); resetState(); renderAuth("signup"); } }, "Sign up to save"),
          h("button", { class: "btn btn-ghost btn-sm", onclick: () => { state.api.clearGuest(); resetState(); renderLanding(); } }, "Leave & clear"),
        ))
    : h("div", { class: "who" },
        h("div", {}, "Signed in as ", h("strong", {}, state.user.username)),
        h("button", { class: "btn btn-ghost btn-sm", onclick: signOut }, "Sign out"));

  put(app(),
    h("div", { class: "layout" },
      h("aside", { class: "sidebar" },
        h("a", { href: "#/versions", class: "brand" }, routeGlyph(), "Version Manager"),
        who,
        nav,
        state.connected ? savedSelections() : null,
      ),
      h("main", { class: "content", id: "main" }, content),
    ),
  );
}

// ---------------------------------------------------------------------- saved selections

function savedSelections() {
  const names = Object.keys(state.shortcuts).sort((a, b) => a.localeCompare(b));
  return h("section", { class: "shortcuts" },
    h("h2", {}, "Saved selections"),
    state.guest
      ? h("p", { class: "muted small" }, "Sign up to save groups of projects.")
      : !names.length
        ? h("p", { class: "muted small" }, "Pick projects on the Versions page, then save them here for one-click access.")
        : null,
    h("ul", { class: "shortcut-list" },
      names.map((name) => {
        const sc = state.shortcuts[name];
        return h("li", {},
          h("button", { class: "shortcut", title: (sc.projects || []).join(", "), onclick: () => applyShortcut(name) },
            name, h("span", { class: "count" }, (sc.projects || []).length)),
          h("button", { class: "icon-btn", "aria-label": `Delete saved selection ${name}`, onclick: () => deleteShortcut(name) }, "✕"),
        );
      }),
    ),
  );
}

async function saveShortcut() {
  const name = await promptDialog("Save this selection", {
    label: "Name",
    help: `${plural(state.selected.size, "project")}: ${selectedList().join(", ")}`,
  });
  if (!name) return;
  if (state.shortcuts[name] && !(await confirmDialog("Replace it?", `There's already a selection called "${name}".`, { ok: "Replace" }))) return;
  const next = { ...state.shortcuts, [name]: { projects: selectedList(), versions: splitList(state.create.names) } };
  try {
    await withWake(() => state.api.saveSettings(state.user.id, { shortcuts: next }));
    state.shortcuts = next;
    toast(`Saved "${name}".`);
    route();
  } catch (e) {
    toast(`Couldn't save: ${e.message}`, "error");
  }
}

function applyShortcut(name) {
  const sc = state.shortcuts[name];
  const missing = (sc.projects || []).filter((k) => !state.managed.includes(k));
  setSelection((sc.projects || []).filter((k) => state.managed.includes(k)));
  if (sc.versions?.length) state.create.names = sc.versions.join(", ");
  if (missing.length) toast(`Not in your workspace any more: ${missing.join(", ")}`, "error");
  if (location.hash !== "#/versions") location.hash = "#/versions";
  else route();
}

async function deleteShortcut(name) {
  if (!(await confirmDialog("Delete saved selection?", `"${name}" will be removed. Your projects aren't affected.`, { ok: "Delete", danger: true }))) return;
  const next = { ...state.shortcuts };
  delete next[name];
  try {
    await withWake(() => state.api.saveSettings(state.user.id, { shortcuts: next }));
    state.shortcuts = next;
    route();
  } catch (e) {
    toast(`Couldn't delete: ${e.message}`, "error");
  }
}

function setSelection(keys) {
  state.selected = new Set(keys);
  state.status.picked.clear();
  saveSelected();
}

async function saveManaged(next) {
  if (state.guest) state.api.saveGuest({ managed: next });
  else await withWake(() => state.api.saveSettings(state.user.id, { managed: next }));
  state.managed = next;
  setSelection([...state.selected].filter((k) => next.includes(k)));
}

// ====================================================================== router

function route() {
  const path = location.hash.split("?")[0] || "#/versions";
  if (!state.connected && path !== "#/config") {
    location.hash = "#/config";
    return;
  }
  if (path === "#/config") return pageConfig();
  if (path === "#/workspace") return pageWorkspace();
  if (path === "#/versions") return pageVersions();
  if (path === "#/filters") return pageFilters();
  location.hash = "#/versions"; // includes the old #/projects links
}

// ---------------------------------------------------------------------- Jira connection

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
      const me = await state.jira.myself({ ...c, use_saved_token: !c.token && state.creds.has_token && !state.guest });
      put(msg, notice("ok", `Connected to Jira as ${me?.displayName || me?.emailAddress || c.email}.`));
      return true;
    } catch (e) {
      put(msg, notice("error", e.message));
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
        const siteChanged = c.base_url !== state.creds.base_url;
        if (state.guest) {
          state.api.saveGuest({ base_url: c.base_url, email: c.email, token: c.token || state.creds.token });
          state.creds = { ...c, token: c.token || state.creds.token, has_token: true };
        } else {
          await withWake(() => state.api.saveCredentials(c.base_url, c.email, c.token));
          state.creds = { base_url: c.base_url, email: c.email, has_token: true, token: "" };
        }
        state.connected = true;
        state.jira.forgetAll();
        state.filters = null;
        if (siteChanged) state.projects = state.jira.cachedProjects()?.list || null;
        toast("Jira connection saved.");
        location.hash = state.managed.length ? "#/versions" : "#/workspace";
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
  shell(
    h("h1", {}, "Jira connection"),
    !state.connected ? notice("info", "Connect to your Jira site to get started.") : null,
    msg,
    form,
  );
}

// ---------------------------------------------------------------------- workspace

function checklist(projects, checked, onToggle, name) {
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

const matches = (q) => (p) => !q || p.key.toLowerCase().includes(q) || (p.name || "").toLowerCase().includes(q);

async function pageWorkspace() {
  if (!state.projects) {
    shell(h("h1", {}, "Workspace"), h("p", { class: "muted spinner" }, "Loading your Jira projects…"));
    try {
      await ensureProjects();
    } catch (e) {
      return shell(h("h1", {}, "Workspace"), notice("error", e.message), h("button", { class: "btn", onclick: pageWorkspace }, "Try again"));
    }
    if (location.hash !== "#/workspace") return;
  }
  const msg = h("div");
  const inWs = state.managed.map((k) => ({ key: k, name: projectName(k) }));
  const available = state.projects.filter((p) => !state.managed.includes(p.key));
  const toAdd = new Set();
  const toRemove = new Set();
  const search = h("input", { type: "search", placeholder: "Search Jira projects…", "aria-label": "Search Jira projects" });
  const availHost = h("div");
  const action = (label, working, next) => h("button", { class: "btn btn-primary", disabled: true, onclick: async (e) => {
      const d = busy(e.target, working);
      try {
        await saveManaged(next());
        toast("Workspace updated.");
        route();
      } catch (err) {
        put(msg, notice("error", err.message));
        d();
      }
    } }, label);
  const addBtn = action("Add selected", "Adding…", () => [...state.managed, ...toAdd]);
  const rmBtn = action("Remove selected", "Removing…", () => state.managed.filter((k) => !toRemove.has(k)));
  rmBtn.classList.replace("btn-primary", "btn-danger");
  const sync = () => {
    addBtn.disabled = !toAdd.size;
    addBtn.textContent = toAdd.size ? `Add ${plural(toAdd.size, "project")}` : "Add selected";
    rmBtn.disabled = !toRemove.size;
    rmBtn.textContent = toRemove.size ? `Remove ${plural(toRemove.size, "project")}` : "Remove selected";
  };
  const drawAvail = () => {
    const list = available.filter(matches(search.value.trim().toLowerCase()));
    put(availHost,
      list.length
        ? checklist(list, toAdd, (k, on) => { on ? toAdd.add(k) : toAdd.delete(k); sync(); }, "add")
        : h("p", { class: "muted" }, available.length ? "No match." : "Every Jira project is already in your workspace."),
    );
  };
  search.addEventListener("input", drawAvail);
  drawAvail();

  shell(
    h("h1", {}, "Workspace"),
    h("p", { class: "muted" }, "The Jira projects you work with. You pick from these on the Versions page."),
    msg,
    !state.managed.length && available.length
      ? notice("info", "Your workspace is empty. ",
          h("button", { class: "link", onclick: async (e) => { const d = busy(e.target, "Adding…"); try { await saveManaged(state.projects.map((p) => p.key)); route(); } catch (err) { put(msg, notice("error", err.message)); d(); } } }, `Add all ${available.length} projects`),
          " or pick some below.")
      : null,
    h("section", { class: "card" },
      h("div", { class: "card-head" },
        h("h2", {}, `Add from Jira (${available.length})`),
        h("button", { class: "btn btn-sm btn-ghost", onclick: async (e) => {
            const d = busy(e.target, "Refreshing…");
            try {
              await ensureProjects({ refresh: true });
              route();
            } catch (err) {
              put(msg, notice("error", err.message));
              d();
            }
          } }, "↻ Refresh from Jira"),
      ),
      h("div", { class: "toolbar" }, search),
      availHost,
      h("div", { class: "row" }, addBtn),
    ),
    h("section", { class: "card" },
      h("h2", {}, `In your workspace (${inWs.length})`),
      inWs.length
        ? checklist(inWs, toRemove, (k, on) => { on ? toRemove.add(k) : toRemove.delete(k); sync(); }, "remove")
        : h("p", { class: "muted" }, "Nothing yet."),
      h("div", { class: "row" }, rmBtn),
    ),
  );
}

// ---------------------------------------------------------------------- versions

async function pickProjects() {
  if (!state.projects) ensureProjects().catch(() => {}); // only for names; the keys are enough
  const picked = new Set(selectedList());
  const all = state.managed.map((k) => ({ key: k, name: projectName(k) })).sort((a, b) => a.key.localeCompare(b.key));
  const search = h("input", { type: "search", placeholder: "Filter projects…", "aria-label": "Filter projects", autofocus: true });
  const listHost = h("div");
  const count = h("span", { class: "muted small" });
  const visible = () => all.filter(matches(search.value.trim().toLowerCase()));
  const draw = () => {
    count.textContent = `${picked.size} of ${all.length} selected`;
    put(listHost, checklist(visible(), picked, (k, on) => { on ? picked.add(k) : picked.delete(k); count.textContent = `${picked.size} of ${all.length} selected`; }, "pick"));
  };
  const setAll = (on) => { for (const p of visible()) on ? picked.add(p.key) : picked.delete(p.key); draw(); };
  search.addEventListener("input", draw);
  draw();
  const ok = await dialog({
    title: "Choose projects",
    wide: true,
    body: [
      h("div", { class: "toolbar" }, search,
        h("button", { type: "button", class: "btn btn-sm", onclick: () => setAll(true) }, "All"),
        h("button", { type: "button", class: "btn btn-sm", onclick: () => setAll(false) }, "None"),
        count),
      listHost,
      h("p", { class: "muted small" }, "Missing one? ", h("a", { href: "#/workspace" }, "Add it to your workspace"), "."),
    ],
    buttons: [{ label: "Use these projects", value: true, primary: true }],
  });
  if (!ok) return;
  setSelection([...picked]);
  route();
}

// The selected projects, drawn as stations on one line: the batch actions stop at each of them.
function projectBar(keys) {
  return h("div", { class: "route-bar" },
    keys.length
      ? h("ol", { class: "route", "aria-label": "Selected projects" },
          keys.map((k) => h("li", { class: "station", title: projectName(k) }, h("span", { class: "stop", "aria-hidden": "true" }), h("span", { class: "station-key" }, k))))
      : h("p", { class: "muted" }, "No projects selected."),
    h("div", { class: "route-actions" },
      h("button", { class: "btn btn-sm", onclick: pickProjects }, keys.length ? "Change projects" : "Choose projects"),
      !state.guest && keys.length ? h("button", { class: "btn btn-sm btn-ghost", onclick: saveShortcut }, "Save selection") : null,
    ),
  );
}

/**
 * Versions × projects grid. rows: [{ name, keys }]. With onToggle, each row is a checkbox.
 */
function timetable(projects, rows, { picked, onToggle, sample = false } = {}) {
  const grid = h("div", { class: `timetable ${sample ? "is-sample" : ""}`, role: sample ? null : "group" });
  grid.style.setProperty("--cols", projects.length);
  grid.append(h("div", { class: "tt-head", "aria-hidden": "true" },
    h("span", {}), h("span", { class: "tt-name" }, "Version"),
    projects.map((k) => h("span", { class: "tt-col", title: projectName(k) || k }, k))));
  for (const r of rows) {
    const where = r.keys.length === projects.length ? `all ${projects.length} projects` : r.keys.join(", ");
    const on = projects.map((k) => r.keys.includes(k));
    // the line joins neighbouring stops only
    const cells = projects.map((k, i) => h("span", {
      class: ["tt-cell", on[i] && "on", on[i] && on[i - 1] && "join-l", on[i] && on[i + 1] && "join-r"].filter(Boolean).join(" "),
      title: on[i] ? `${k} has ${r.name}` : `Not in ${k}`,
    }));
    grid.append(onToggle
      ? h("label", { class: "version-row tt-row" },
          h("input", { type: "checkbox", name: "version", value: r.name, checked: picked.has(r.name), onchange: (e) => onToggle(r.name, e.target.checked) }),
          h("span", { class: "version-name" }, r.name, h("span", { class: "sr-only" }, ` (${where})`)),
          cells)
      : h("div", { class: "tt-row" }, h("span", {}), h("span", { class: "version-name" }, r.name), cells));
  }
  return grid;
}

function pageVersions() {
  const keys = selectedList();
  if (!state.managed.length) {
    return shell(h("h1", {}, "Versions"),
      h("div", { class: "card empty" },
        h("h2", {}, "Add your projects first"),
        h("p", {}, "Pick the Jira projects you work with. You'll choose from them here."),
        h("a", { class: "btn btn-primary", href: "#/workspace" }, "Set up workspace"),
      ));
  }
  if (!keys.length) {
    shell(h("h1", {}, "Versions"), projectBar(keys),
      h("div", { class: "card empty" }, h("p", {}, "Choose the projects to work on."), h("button", { class: "btn btn-primary", onclick: pickProjects }, "Choose projects")));
    return;
  }

  const freshness = h("div", { class: "freshness muted small" });
  const resultsHost = h("div");
  const problems = h("div");
  let errors = {};
  let loading = false;

  const tabs = {
    create: () => createTab(keys, resultsHost),
    status: () => statusTab(keys, resultsHost),
    rename: () => renameTab(keys, resultsHost),
    merge: () => mergeTab(keys, resultsHost),
  };
  const tab = tabs[state.versionsTab]();
  const refreshView = () => {
    const { byKey, missing, oldest } = state.jira.peekVersions(keys);
    const errs = Object.entries(errors);
    put(freshness,
      loading ? h("span", { class: "spinner" }, "Loading versions…") : oldest ? h("span", {}, `Updated ${ago(oldest)}`) : null,
      !loading ? h("button", { class: "btn btn-sm btn-ghost", onclick: () => load(0) }, "Refresh") : null,
    );
    put(problems, errs.length ? notice("error", `Couldn't load versions for ${errs.map(([k, m]) => `${k} (${m})`).join("; ")}`) : null);
    tab.refresh(byKey, missing.length > 0 && loading);
  };
  async function load(maxAge = VERSIONS_MAX_AGE_MS) {
    loading = true;
    refreshView();
    try {
      ({ errors } = await state.jira.versions(keys, { maxAge }));
    } catch (e) {
      errors = Object.fromEntries(keys.map((k) => [k, e.message]));
    }
    loading = false;
    if (tab.el.isConnected) refreshView();
  }

  shell(
    h("div", { class: "page-head" }, h("h1", {}, "Versions"), freshness),
    projectBar(keys),
    tabBar([["create", "Create"], ["status", "Release & archive"], ["rename", "Rename"], ["merge", "Merge"]], state.versionsTab, (t) => {
      state.versionsTab = t;
      route();
    }),
    problems,
    tab.el,
    resultsHost,
  );
  refreshView();
  const { missing, oldest } = state.jira.peekVersions(keys);
  if (missing.length || Date.now() - oldest > VERSIONS_MAX_AGE_MS) load();
}

/**
 * Shared flow for every batch action: read fresh versions, build the plan, preview it, run it.
 * plan(byKey) returns steps (see plan.js). Returns the steps that succeeded.
 */
async function runPlanned({ keys, title, verb, button, resultsHost, plan, after, warning, danger = false }) {
  const done = busy(button, "Checking Jira…");
  let loaded;
  try {
    loaded = await state.jira.versions(keys, { maxAge: 0 }); // act on what Jira has now
  } catch (e) {
    done();
    put(resultsHost, notice("error", e.message));
    return [];
  }
  done();
  const steps = plan(loaded.byKey);
  const todo = steps.filter((s) => s.request);
  const skipped = steps.filter((s) => s.skip);
  const failedReads = Object.entries(loaded.errors);

  const list = (items, cls) => h("ul", { class: `plan-list ${cls}` }, items.map((s) => h("li", {}, s.text, s.skip ? h("span", { class: "muted" }, ` — ${s.skip}`) : null)));
  if (!todo.length) {
    put(resultsHost, notice("info", "Nothing to do. ", skipped.length ? `${plural(skipped.length, "version")} skipped: ${skipped.map((s) => `${s.text} (${s.skip})`).join(", ")}.` : "None of the selected projects have these versions."));
    return [];
  }
  const ok = await dialog({
    title,
    wide: true,
    body: [
      h("p", {}, h("strong", {}, `${verb} ${plural(todo.length, "version")}`), ` in ${plural(new Set(todo.map((s) => s.key)).size, "project")}.`),
      list(todo, "plan-do"),
      skipped.length ? [h("p", { class: "muted" }, `Skipping ${skipped.length}:`), list(skipped, "plan-skip")] : null,
      warning ? notice("error", warning) : null,
      failedReads.length ? notice("error", `Couldn't read ${failedReads.map(([k]) => k).join(", ")}; they'll be left alone.`) : null,
    ],
    buttons: [{ label: `${verb} ${todo.length}`, value: true, primary: true, danger }],
  });
  if (!ok) return [];

  const panel = progressPanel(title, todo.length + failedReads.length);
  put(resultsHost, panel.el);
  panel.el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  for (const s of skipped) panel.add("skip", `${s.text} — ${s.skip}`);
  for (const [k, m] of failedReads) panel.add("fail", `${k}: couldn't read versions — ${m}`);
  const succeeded = [];
  await state.jira.run(todo, (s, r) => {
    if (r.ok) succeeded.push(s);
    const hint = r.ok ? "" : ` — ${r.error.message}`;
    panel.add(r.ok ? "ok" : "fail", s.text + hint);
  });
  panel.finish(after?.(succeeded));
  return succeeded;
}

function createTab(keys, resultsHost) {
  const f = state.create;
  const names = h("input", { name: "names", placeholder: "e.g. 2026Train1, 2026Train2", value: f.names, oninput: (e) => { f.names = e.target.value; sync(); } });
  const start = h("input", { name: "start", type: "date", value: f.start, oninput: (e) => (f.start = e.target.value) });
  const release = h("input", { name: "release", type: "date", value: f.release, oninput: (e) => (f.release = e.target.value) });
  const hint = h("div", { class: "hint" });
  const go = h("button", { class: "btn btn-primary", type: "submit" }, "Create");
  let byKey = {};
  const sync = () => {
    const wanted = splitList(f.names);
    go.disabled = !wanted.length;
    go.textContent = wanted.length ? `Create ${plural(wanted.length, "version")} in ${plural(keys.length, "project")}` : "Create";
    // live hint from the cache: which names already exist where
    put(hint, wanted.map((n) => {
      const have = keys.filter((k) => (byKey[k] || []).some((v) => v.name.toLowerCase() === n.toLowerCase()));
      return have.length
        ? h("div", { class: "muted small" }, `“${n}” already exists in ${have.length === keys.length ? "every project" : have.join(", ")}; those will be skipped.`)
        : null;
    }));
  };
  const el = h("form", { class: "card stack", onsubmit: async (e) => {
      e.preventDefault();
      const wanted = splitList(f.names);
      if (f.start && f.release && f.start > f.release) return put(resultsHost, notice("error", "The start date is after the release date."));
      const ok = await runPlanned({
        keys, title: "Create versions", verb: "Create", button: go, resultsHost,
        plan: (fresh) => planCreate(fresh, keys, wanted, { startDate: f.start || undefined, releaseDate: f.release || undefined, note }),
      });
      if (ok.length) byKey = state.jira.peekVersions(keys).byKey;
      sync();
    } },
    field("Version names", names, "Separate several with commas."),
    h("div", { class: "grid-2" }, field("Start date (optional)", start), field("Release date (optional)", release)),
    hint,
    h("div", { class: "row" }, go),
  );
  return { el, refresh(data) { byKey = data; sync(); } };
}

// Which versions each view lists, and what you can do to them there.
const STATUS_VIEWS = {
  open: { label: "Unreleased", include: (v) => !v.archived && !v.released, actions: ["release", "archive"], empty: "No unreleased versions." },
  released: { label: "Released", include: (v) => !v.archived && v.released, actions: ["unrelease", "archive"], empty: "No released versions." },
  archived: { label: "Archived", include: (v) => v.archived, actions: ["unarchive"], empty: "No archived versions." },
};
const STATUS_ACTIONS = {
  release: { verb: "Release", primary: true },
  unrelease: { verb: "Unrelease" },
  archive: { verb: "Archive" },
  unarchive: { verb: "Unarchive", primary: true },
};

function statusTab(keys, resultsHost) {
  const s = state.status;
  const view = STATUS_VIEWS[s.view] || STATUS_VIEWS.open;
  const search = h("input", { type: "search", placeholder: "Filter versions…", "aria-label": "Filter versions", value: s.search });
  const listHost = h("div");
  const count = h("span", { class: "muted small" });
  const buttons = view.actions.map((kind) => {
    const { verb, primary } = STATUS_ACTIONS[kind];
    const b = h("button", { class: `btn ${primary ? "btn-primary" : ""}` }, verb);
    b.addEventListener("click", act(kind));
    return [b, verb];
  });
  let rows = [];
  const sync = () => {
    for (const n of s.picked) if (!rows.some((r) => r.name === n)) s.picked.delete(n);
    for (const [b, verb] of buttons) {
      b.disabled = !s.picked.size;
      b.textContent = s.picked.size ? `${verb} ${plural(s.picked.size, "version")}` : verb;
    }
  };
  const visible = () => rows.filter((r) => !s.search || r.name.toLowerCase().includes(s.search.toLowerCase()));
  const draw = (loading) => {
    const list = visible();
    count.textContent = rows.length ? `${list.length} of ${rows.length}` : "";
    put(listHost,
      loading && !rows.length
        ? h("p", { class: "muted spinner" }, "Loading versions…")
        : list.length
          ? timetable(keys, list, { picked: s.picked, onToggle: (name, on) => { on ? s.picked.add(name) : s.picked.delete(name); sync(); } })
          : h("p", { class: "muted" }, rows.length ? "No match." : view.empty),
    );
    sync();
  };
  search.addEventListener("input", () => { s.search = search.value.trim(); draw(); });
  const setAll = (on) => { for (const r of visible()) on ? s.picked.add(r.name) : s.picked.delete(r.name); draw(); };

  function act(kind) {
    const { verb } = STATUS_ACTIONS[kind];
    return async (e) => {
      const names = [...s.picked];
      const ok = await runPlanned({
        keys, title: `${verb} versions`, verb, button: e.currentTarget, resultsHost,
        plan: (fresh) => planStatus(kind, fresh, keys, names, { today: today(), note }),
      });
      if (ok.length) {
        s.picked.clear();
        rows = versionIndex(state.jira.peekVersions(keys).byKey, keys, view.include);
        draw();
      }
    };
  }

  const el = h("div", { class: "card stack" },
    h("div", { class: "toolbar" },
      tabBar(Object.entries(STATUS_VIEWS).map(([id, v]) => [id, v.label]), s.view, (t) => {
        s.view = t;
        s.picked.clear();
        route();
      }, { small: true }),
      search,
      h("button", { class: "btn btn-sm", onclick: () => setAll(true) }, "All"),
      h("button", { class: "btn btn-sm", onclick: () => setAll(false) }, "None"),
      count,
    ),
    listHost,
    h("div", { class: "row" }, buttons.map(([b]) => b), h("span", { class: "muted small" }, "You'll see the full list before anything changes.")),
  );
  return { el, refresh(byKey, loading) { rows = versionIndex(byKey, keys, view.include); draw(loading); } };
}

function mergeTab(keys, resultsHost) {
  const m = state.merge;
  const fromSel = h("select", { "aria-label": "Merge", onchange: (e) => { m.from = e.target.value; sync(); } });
  const toSel = h("select", { "aria-label": "Into", onchange: (e) => { m.to = e.target.value; sync(); } });
  const go = h("button", { class: "btn btn-danger" }, "Merge");
  const hint = h("p", { class: "muted small" });
  let names = [];
  const options = (sel, value, placeholder) =>
    put(sel, h("option", { value: "" }, names.length ? placeholder : "Loading…"),
      names.map((n) => h("option", { value: n.name, selected: n.name === value }, `${n.name}  (${n.keys.length}/${keys.length})`)));
  const sync = () => {
    const where = (name) => names.find((n) => n.name === name)?.keys || [];
    const both = where(m.from).filter((k) => where(m.to).includes(k));
    go.disabled = !m.from || !m.to || m.from === m.to;
    go.textContent = go.disabled ? "Merge" : `Merge ${m.from} into ${m.to}`;
    hint.textContent = go.disabled ? "" :
      both.length ? `Both exist in ${both.length === keys.length ? "every project" : both.join(", ")}.${both.length < where(m.from).length ? ` Projects without "${m.to}" are skipped.` : ""}`
        : `No selected project has both versions, so nothing would change.`;
  };
  go.addEventListener("click", async () => {
    const { from, to } = m;
    await runPlanned({
      keys, title: "Merge versions", verb: "Merge", button: go, resultsHost, danger: true,
      warning: `Issues with fix version "${from}" move to "${to}", then "${from}" is deleted. This can't be undone.`,
      plan: (fresh) => planMerge(fresh, keys, from, to),
      after: (succeeded) => {
        if (!succeeded.length) return null;
        state.lastRenames = [{ from, to }];
        m.from = "";
        names = versionIndex(state.jira.peekVersions(keys).byKey, keys, (v) => !v.archived);
        options(fromSel, m.from, "Version to merge…");
        sync();
        return h("div", { class: "notice notice-info" },
          `Saved filters may still mention "${from}". `,
          h("a", { class: "btn btn-primary btn-sm", href: "#/filters" }, "Update filters"));
      },
    });
  });
  const el = h("div", { class: "card stack" },
    h("p", {}, "Move every issue from one version to another, then delete the first one, in each selected project. Jira's ", h("em", {}, "Merge"), ", across projects."),
    h("div", { class: "map-row merge-row" }, fromSel, h("span", { class: "arrow", "aria-hidden": "true" }, "into"), toSel),
    hint,
    h("div", { class: "row" }, go),
  );
  return {
    el,
    refresh(byKey) {
      names = versionIndex(byKey, keys, (v) => !v.archived); // archived versions can't be merged here
      options(fromSel, m.from, "Version to merge…");
      options(toSel, m.to, "Merge into…");
      sync();
    },
  };
}

function renameTab(keys, resultsHost) {
  const rows = state.renames;
  const rowsHost = h("div", { class: "stack" });
  const go = h("button", { class: "btn btn-primary" }, "Rename");
  let names = [];
  const active = () => rows.filter((r) => r.from && r.to.trim() && r.to.trim() !== r.from);
  const sync = () => {
    const n = active().length;
    go.disabled = !n;
    go.textContent = n ? `Rename ${plural(n, "version")}` : "Rename";
  };
  const draw = () => {
    put(rowsHost,
      rows.map((r) =>
        h("div", { class: "map-row" },
          h("select", { "aria-label": "Current name", onchange: (e) => { r.from = e.target.value; sync(); } },
            h("option", { value: "" }, names.length ? "Select a version…" : "Loading…"),
            r.from && !names.some((n) => n.name === r.from) ? h("option", { value: r.from, selected: true }, r.from) : null,
            names.map((n) => h("option", { value: n.name, selected: n.name === r.from }, `${n.name}  (${n.keys.length}/${keys.length})`)),
          ),
          h("span", { class: "arrow", "aria-hidden": "true" }, "→"),
          h("input", { "aria-label": "New name", placeholder: "New name", value: r.to, oninput: (e) => { r.to = e.target.value; sync(); } }),
          h("button", { class: "icon-btn", "aria-label": "Remove row", disabled: rows.length === 1, onclick: () => { rows.splice(rows.indexOf(r), 1); draw(); } }, "✕"),
        ),
      ),
    );
    sync();
  };
  go.addEventListener("click", async () => {
    const list = active().map((r) => ({ from: r.from, to: r.to.trim() }));
    const dupes = list.map((r) => r.to.toLowerCase()).filter((n, i, a) => a.indexOf(n) !== i);
    if (dupes.length) return put(resultsHost, notice("error", `Two rows rename to the same name: ${[...new Set(dupes)].join(", ")}`));
    await runPlanned({
      keys, title: "Rename versions", verb: "Rename", button: go, resultsHost,
      plan: (fresh) => planRename(fresh, keys, list, { note }),
      after: (succeeded) => {
        const done = list.filter((r) => succeeded.some((s) => s.text.endsWith(`${r.from} → ${r.to}`)));
        if (!done.length) return null;
        state.lastRenames = done;
        rows.splice(0, rows.length, { from: "", to: "" });
        names = versionIndex(state.jira.peekVersions(keys).byKey, keys, (v) => !v.archived);
        draw();
        return h("div", { class: "notice notice-info" },
          "Saved filters still use the old names. ",
          h("a", { class: "btn btn-primary btn-sm", href: "#/filters" }, "Update filters"));
      },
    });
  });
  const el = h("div", { class: "card stack" },
    rowsHost,
    h("div", { class: "row" },
      h("button", { class: "btn btn-sm", onclick: () => { rows.push({ from: "", to: "" }); draw(); } }, "＋ Add row"),
      go,
    ),
  );
  return { el, refresh(byKey) { names = versionIndex(byKey, keys, (v) => !v.archived); draw(); } };
}

// ---------------------------------------------------------------------- filters

function pageFilters() {
  // Mappings: from the last rename if there was one, else whatever was typed before.
  const rows = state.lastRenames.length
    ? state.lastRenames.map((r) => ({ old: r.from, new: r.to }))
    : (pageFilters.rows ||= [{ old: "", new: "" }]);
  pageFilters.rows = rows;
  state.lastRenames = [];
  const excluded = new Set(); // affected filters the user unticked
  const rowsHost = h("div", { class: "stack" });
  const listHost = h("div");
  const resultsHost = h("div");
  const review = h("button", { class: "btn btn-primary" }, "Review changes");
  const datalist = h("datalist", { id: "version-names" },
    versionIndex(state.jira.peekVersions(selectedList()).byKey, selectedList()).map((v) => h("option", { value: v.name })));

  const mappings = () => {
    const m = {};
    for (const r of rows) {
      const old = r.old.trim();
      const news = splitList(r.new);
      if (old && news.length) m[old] = [...new Set([...(m[old] || []), ...news])];
    }
    return m;
  };
  const changes = () => {
    const m = mappings();
    if (!Object.keys(m).length || !state.filters) return [];
    return state.filters.map((f) => ({ f, before: f.jql || "", after: applyMappings(f.jql || "", m) })).filter((c) => c.after !== c.before);
  };

  const drawRows = () =>
    put(rowsHost,
      rows.map((r) =>
        h("div", { class: "map-row" },
          h("input", { "aria-label": "Old version", placeholder: "Old version, e.g. 2026Train1", list: "version-names", value: r.old, oninput: (e) => { r.old = e.target.value; drawList(); } }),
          h("span", { class: "arrow", "aria-hidden": "true" }, "→"),
          h("input", { "aria-label": "New version(s)", placeholder: "New version(s), comma separated", list: "version-names", value: r.new, oninput: (e) => { r.new = e.target.value; drawList(); } }),
          h("button", { class: "icon-btn", "aria-label": "Remove row", disabled: rows.length === 1, onclick: () => { rows.splice(rows.indexOf(r), 1); drawRows(); drawList(); } }, "✕"),
        ),
      ),
    );

  function drawList() {
    if (!state.filters) return;
    const affected = changes();
    const ids = new Set(affected.map((c) => c.f.id));
    const others = state.filters.filter((f) => !ids.has(f.id));
    const chosen = affected.filter((c) => !excluded.has(c.f.id));
    review.disabled = !chosen.length;
    review.textContent = chosen.length ? `Review ${plural(chosen.length, "filter")}` : "Review changes";
    const item = (f, c) =>
      h("li", { class: c ? "affected" : "" },
        h("label", {},
          h("input", { type: "checkbox", disabled: !c, checked: c && !excluded.has(f.id), onchange: (e) => { e.target.checked ? excluded.delete(f.id) : excluded.add(f.id); drawList(); } }),
          h("strong", {}, f.name),
          f.owner?.displayName ? h("span", { class: "owner" }, f.owner.displayName) : null,
        ),
        h("code", { class: "jql" }, f.jql || ""),
      );
    put(listHost,
      Object.keys(mappings()).length
        ? affected.length
          ? h("ul", { class: "filter-list" }, affected.map((c) => item(c.f, c)))
          : h("p", { class: "muted" }, "None of these filters use those versions.")
        : h("p", { class: "muted" }, "Enter an old → new version above to see which filters use it."),
      others.length
        ? h("details", {}, h("summary", {}, `${plural(others.length, "filter")} not affected`), h("ul", { class: "filter-list" }, others.map((f) => item(f, null))))
        : null,
    );
  }

  async function loadFilters(refresh = false) {
    if (state.filters && !refresh) return drawList();
    put(listHost, h("p", { class: "muted spinner" }, "Loading your filters…"));
    try {
      const mine = await state.jira.myFilters();
      const extra = (state.filters || []).filter((f) => !mine.some((m) => m.id === f.id));
      state.filters = [...mine, ...extra];
      drawList();
    } catch (e) {
      put(listHost, notice("error", e.message), h("button", { class: "btn", onclick: () => loadFilters(true) }, "Try again"));
    }
  }

  const findInput = h("input", { type: "search", placeholder: "Exact filter name", "aria-label": "Add a filter by name" });
  const find = h("form", { class: "toolbar", onsubmit: async (e) => {
      e.preventDefault();
      const name = findInput.value.trim();
      if (!name) return;
      const done = busy(e.target.querySelector("button"), "Finding…");
      try {
        const f = await state.jira.filterByName(name);
        if (!f) toast(`No filter called "${name}" that you can see.`, "error");
        else {
          state.filters = [...(state.filters || []).filter((x) => x.id !== f.id), f];
          findInput.value = "";
          drawList();
        }
      } catch (err) {
        toast(err.message, "error");
      } finally {
        done();
      }
    } }, findInput, h("button", { class: "btn btn-sm", type: "submit" }, "Add filter"));

  review.addEventListener("click", async () => {
    const chosen = changes().filter((c) => !excluded.has(c.f.id));
    const ok = await dialog({
      title: "Update filters",
      wide: true,
      body: chosen.map((c) =>
        h("div", { class: "diff" },
          h("p", {}, h("strong", {}, c.f.name)),
          h("div", { class: "diff-old" }, h("code", {}, c.before)),
          h("div", { class: "diff-new" }, h("code", {}, c.after)),
        ),
      ),
      buttons: [{ label: `Update ${plural(chosen.length, "filter")}`, value: true, primary: true }],
    });
    if (!ok) return;
    const steps = chosen.map((c) => ({ text: c.f.name, c, request: { method: "PUT", path: `/rest/api/3/filter/${c.f.id}`, body: { name: c.f.name, jql: c.after } } }));
    const panel = progressPanel("Update filters", steps.length);
    put(resultsHost, panel.el);
    const done = busy(review, "Updating…");
    await state.jira.run(steps, (s, r) => {
      if (r.ok) s.c.f.jql = s.c.after;
      const hint = !r.ok && (r.error.status === 403 || r.error.status === 400) ? " (only the filter's owner can edit it)" : "";
      panel.add(r.ok ? "ok" : "fail", r.ok ? `${s.text}: updated` : `${s.text}: ${r.error.message}${hint}`);
    });
    panel.finish();
    done();
    drawList();
  });

  drawRows();
  shell(
    h("div", { class: "page-head" }, h("h1", {}, "Filters"), h("button", { class: "link small", onclick: () => loadFilters(true) }, "Reload filters")),
    h("p", { class: "muted" }, "Swap old fix versions for new ones in your saved filters' JQL. You'll see every change before it's applied."),
    datalist,
    h("section", { class: "card stack" },
      h("h2", {}, "Replace versions"),
      rowsHost,
      h("button", { class: "btn btn-sm", onclick: () => { rows.push({ old: "", new: "" }); drawRows(); } }, "＋ Add row"),
    ),
    h("section", { class: "card stack" },
      h("div", { class: "card-head" }, h("h2", {}, "Your filters"), review),
      h("p", { class: "muted small" }, "Filters you own or have starred. Someone else's? Add it by name:"),
      find,
      listHost,
    ),
    resultsHost,
  );
  loadFilters();
}

init().catch((e) => {
  console.error(e);
  renderFatal("The app couldn't start. Please reload the page.");
});
