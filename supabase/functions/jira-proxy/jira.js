// Validation for the Jira proxy, kept separate so it can be tested in Node.

export const ALLOWED_METHODS = new Set(["GET", "POST", "PUT"]);
// Only the Jira endpoints the app uses: the proxy must not be a general-purpose relay.
const ALLOWED_PATH = /^\/rest\/api\/3\/(project|project\/search|project\/[A-Za-z0-9_~-]+\/versions|version|version\/\d+|version\/\d+\/mergeto\/\d+|filter\/search|filter\/my|filter\/\d+|myself)$/;

/**
 * Normalise a Jira base URL to "https://host". Throws on anything that isn't https on an allowed
 * host suffix (default ".atlassian.net"), so the proxy can't be pointed at internal addresses.
 */
export function normaliseBaseUrl(input, suffixes = [".atlassian.net"]) {
  let url;
  try {
    url = new URL(String(input || "").trim());
  } catch {
    throw new Error("Jira URL isn't a valid URL (expected https://yourcompany.atlassian.net)");
  }
  if (url.protocol !== "https:") throw new Error("Jira URL must start with https://");
  if (url.username || url.password || url.port) throw new Error("Jira URL can't contain a login or port");
  const host = url.hostname.toLowerCase();
  if (!suffixes.some((s) => host.endsWith(s.toLowerCase()) && host.length > s.length)) {
    throw new Error(`Jira URL must be a Jira Cloud site (${suffixes.join(", ")})`);
  }
  return `https://${host}`;
}

export function checkRequest(method, path) {
  const m = String(method || "GET").toUpperCase();
  if (!ALLOWED_METHODS.has(m)) throw new Error(`Method ${m} not allowed`);
  if (typeof path !== "string" || !ALLOWED_PATH.test(path)) throw new Error(`Path not allowed: ${path}`);
  return m;
}

export function buildJiraUrl(baseUrl, path, query) {
  const url = new URL(baseUrl + path);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  return url.toString();
}
