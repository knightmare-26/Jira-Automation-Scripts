# Jira Version Manager

Batch-manage Jira fix versions across many projects: create, release, unrelease, archive, unarchive, rename and merge them, and update the saved filters that use them.

- **Site:** a static page on GitHub Pages (`web/`), plain HTML/JS, no build step.
- **Login and saved settings:** Supabase Auth and the existing `profiles` / `user_settings` tables, protected by row-level security.
- **Jira access:** the `jira-proxy` Supabase Edge Function (`supabase/functions/jira-proxy`). Jira Cloud doesn't accept calls from other websites, so the page calls the function and the function calls Jira. Signed-in users' API tokens are stored encrypted (Fernet) and are never sent back to the browser.
- **Guest mode:** no account needed. Settings stay in your browser, and the token is kept only until the tab closes.

The old Streamlit app is still in `Create-Release-Archive/` until the new site has replaced it. Jira tokens saved by it are not carried over: after the switch, everyone enters their API token once on the **Jira connection** page.

## One-time setup

### 1. Database rules (Supabase)
Supabase dashboard → **SQL Editor** → paste `supabase/migrations/20261210000000_github_pages_rls.sql` → **Run**. It's safe to run more than once. It turns on row-level security, so each user can only read and change their own rows. It also makes `jira_credentials` reachable only by the Edge Function.

### 2. Auth URLs (Supabase)
**Authentication → URL Configuration**: set **Site URL** to the Pages address, e.g. `https://knightmare-26.github.io/Jira-Automation-Scripts/`, and add it under **Redirect URLs**. Sign-up confirmation emails link back to it.

### 3. GitHub settings
**Settings → Secrets and variables → Actions**

| Kind | Name | Value |
|---|---|---|
| Secret | `SUPABASE_ACCESS_TOKEN` | Supabase dashboard → Account → Access Tokens |
| Secret | `ENCRYPTION_KEY` | A new key: run `python3 -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"` |
| Variable | `SUPABASE_PROJECT_REF` | The `abcd1234` in `https://abcd1234.supabase.co` |
| Variable | `SUPABASE_URL` | `https://abcd1234.supabase.co` |
| Variable | `SUPABASE_ANON_KEY` | Project Settings → API → `anon` `public` key (public by design) |
| Variable | `ALLOWED_ORIGINS` | `https://knightmare-26.github.io` (optional, limits which site may call the function) |

**Settings → Pages → Source: GitHub Actions.**

### 4. Deploy
Merging to `main` runs both workflows. You can also run them by hand from the Actions tab:
- **Deploy Supabase Edge Function** deploys `jira-proxy` and sets its secrets.
- **Deploy site to GitHub Pages** publishes `web/`.

Or deploy the function from your own machine:

```bash
supabase functions deploy jira-proxy --project-ref <ref> --no-verify-jwt
supabase secrets set --project-ref <ref> ENCRYPTION_KEY=<key> ALLOWED_ORIGINS=https://knightmare-26.github.io
```

## Local development

```bash
cp web/js/config.example.js web/js/config.js   # fill in SUPABASE_URL / SUPABASE_ANON_KEY
python3 -m http.server 8000 --directory web    # http://localhost:8000
```

## Tests

```bash
npm install --no-save playwright@1 && npx playwright install chromium
node --test tests/*.test.mjs && node tests/e2e.mjs && node tests/e2e-auth.mjs
```

- `tests/jql.test.mjs` covers filter JQL rewriting (`=`, `!=`, `in`, `not in`, quoting, no partial matches).
- `tests/fernet.test.mjs` checks token encryption against Python's `cryptography`, and that unreadable tokens count as not saved.
- `tests/proxy.test.mjs` checks the proxy only reaches `https://*.atlassian.net` and the endpoints the app uses.
- `tests/plan.test.mjs` checks what each batch action will do (and skip) before it runs.
- `tests/e2e.mjs` and `tests/e2e-auth.mjs` drive the site in Chromium against a mocked Supabase and Jira: the guest flow (with a count of server round trips), the signed-in flow, and the paused-database banner (shown only when the database is really down).

## How it stays fast

- **One round trip per action.** The Edge Function's `jira_batch` action runs up to 50 Jira requests (6 at a time) per call, so loading 30 projects' versions is one request from the browser, not 30.
- **Show the cache, refresh behind it.** Versions are kept in memory for a minute and your Jira project list in `localStorage`; pages draw at once from those and refresh in the background.
- **Writes plan against fresh data.** Before any create/release/archive/rename, the app re-reads the selected projects (one batch), shows the full plan with what will be skipped, and only then changes Jira. Jira's replies update the cache, so nothing reloads afterwards.

Code map: `web/js/api.js` (Supabase + the function), `web/js/jira.js` (batching and caches), `web/js/plan.js` (pure "what will change" builders, unit-tested), `web/js/ui.js` (DOM helpers, dialogs, toasts), `web/js/app.js` (pages).

## Free-tier note: keep-alive

Free Supabase projects pause after a week without activity. The **Keep Supabase awake** workflow (`.github/workflows/supabase-keepalive.yml`) runs every 3 days:

1. It asks the Supabase Management API for the project's status and calls **restore only if the project is paused** (`INACTIVE`). A healthy project is left alone.
2. It makes one small database read through the Edge Function's `health` action, so the project doesn't count as idle.
3. It re-enables its own schedule, which GitHub otherwise turns off after 60 days without commits.

It uses the `SUPABASE_ACCESS_TOKEN` secret and the `SUPABASE_PROJECT_REF`, `SUPABASE_URL` and `SUPABASE_ANON_KEY` variables you already set. Run it by hand from the Actions tab to wake the project right away.

In the site, a failed request only shows the "database isn't answering" banner if the health check confirms the database is down; otherwise you get an ordinary error message.
