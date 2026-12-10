// Copy to config.js for local testing. On GitHub Pages, the deploy workflow writes config.js
// from the repository variables SUPABASE_URL and SUPABASE_ANON_KEY.
// Both values are public by design: the anon key only grants what the database's
// row-level security rules allow (see supabase/migrations).
export default {
  SUPABASE_URL: "https://YOUR-PROJECT-REF.supabase.co",
  SUPABASE_ANON_KEY: "YOUR-ANON-KEY",
};
