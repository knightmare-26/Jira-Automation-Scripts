// Fernet (https://github.com/fernet/spec) with WebCrypto, so tokens encrypted by the old
// Streamlit app (Python `cryptography.fernet`) still decrypt, and new ones stay readable by it.
// Plain JS so it runs in Supabase Edge Functions (Deno) and in Node for the tests.

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_");
}

async function keys(keyB64) {
  const raw = b64urlToBytes(keyB64.trim());
  if (raw.length !== 32) throw new Error("ENCRYPTION_KEY must be a 32-byte url-safe base64 Fernet key");
  const signing = await crypto.subtle.importKey("raw", raw.slice(0, 16), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const encryption = await crypto.subtle.importKey("raw", raw.slice(16), { name: "AES-CBC" }, false, ["encrypt", "decrypt"]);
  return { signing, encryption };
}

export async function fernetEncrypt(keyB64, plaintext) {
  const { signing, encryption } = await keys(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, encryption, enc.encode(plaintext)));
  const body = new Uint8Array(1 + 8 + 16 + ct.length);
  body[0] = 0x80;
  new DataView(body.buffer).setBigUint64(1, BigInt(Math.floor(Date.now() / 1000)));
  body.set(iv, 9);
  body.set(ct, 25);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", signing, body));
  const token = new Uint8Array(body.length + 32);
  token.set(body);
  token.set(mac, body.length);
  return bytesToB64url(token);
}

export async function fernetDecrypt(keyB64, token) {
  const { signing, encryption } = await keys(keyB64);
  const data = b64urlToBytes(token.trim());
  if (data.length < 1 + 8 + 16 + 16 + 32 || data[0] !== 0x80) throw new Error("not a Fernet token");
  const body = data.slice(0, data.length - 32);
  const mac = data.slice(data.length - 32);
  if (!(await crypto.subtle.verify("HMAC", signing, mac, body))) throw new Error("Fernet signature mismatch");
  const iv = body.slice(9, 25);
  const ct = body.slice(25);
  return dec.decode(await crypto.subtle.decrypt({ name: "AES-CBC", iv }, encryption, ct));
}

/**
 * The saved token, or null when it can't be read with this key (for example a token saved by the
 * old Streamlit app under a different key). Null means "no usable token": the user enters it again.
 */
export async function decryptStoredToken(keyB64, stored) {
  if (!stored || !keyB64) return null;
  try {
    return await fernetDecrypt(keyB64, stored);
  } catch {
    return null;
  }
}
