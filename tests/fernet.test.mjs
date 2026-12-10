import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fernetEncrypt, fernetDecrypt, decryptStoredToken } from "../supabase/functions/jira-proxy/fernet.js";

const py = (code, ...args) => execFileSync("python3", ["-c", code, ...args]).toString().trim();
const KEY = py("from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())");

test("decrypts a token made by Python's cryptography (compatibility with Fernet.generate_key keys)", async () => {
  const tok = py("import sys; from cryptography.fernet import Fernet; print(Fernet(sys.argv[1].encode()).encrypt(b'ATATT-secret').decode())", KEY);
  assert.equal(await fernetDecrypt(KEY, tok), "ATATT-secret");
});

test("Python can decrypt what we encrypt", async () => {
  const tok = await fernetEncrypt(KEY, "héllo token");
  assert.equal(py("import sys; from cryptography.fernet import Fernet; print(Fernet(sys.argv[1].encode()).decrypt(sys.argv[2].encode()).decode())", KEY, tok), "héllo token");
});

test("wrong key fails; unreadable or old plaintext tokens count as not saved", async () => {
  const other = py("from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())");
  const tok = await fernetEncrypt(KEY, "x");
  await assert.rejects(fernetDecrypt(other, tok));
  assert.equal(await decryptStoredToken(KEY, "plain-old-token"), null);
  assert.equal(await decryptStoredToken(other, tok), null);
  assert.equal(await decryptStoredToken(KEY, tok), "x");
});
