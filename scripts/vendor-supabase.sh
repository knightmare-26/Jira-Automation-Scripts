#!/usr/bin/env bash
# Rebuilds web/vendor/supabase.js: supabase-js bundled into one ES module, so the site doesn't
# depend on a CDN at runtime. Run after changing SUPABASE_JS_VERSION.
set -euo pipefail
SUPABASE_JS_VERSION="${SUPABASE_JS_VERSION:-2.120.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
npm init -y >/dev/null
npm install --silent "@supabase/supabase-js@${SUPABASE_JS_VERSION}" esbuild@0.25 >/dev/null
echo 'export { createClient } from "@supabase/supabase-js";' > entry.js
npx esbuild entry.js --bundle --format=esm --minify --target=es2020 --legal-comments=eof \
  --banner:js="/* @supabase/supabase-js ${SUPABASE_JS_VERSION} (MIT) — bundled by scripts/vendor-supabase.sh */" \
  --outfile="$ROOT/web/vendor/supabase.js"
ls -l "$ROOT/web/vendor/supabase.js"
