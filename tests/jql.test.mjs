import { test } from "node:test";
import assert from "node:assert/strict";
import { updateJqlVersion as u, applyMappings } from "../web/js/jql.js";

test("equality, quoted and unquoted", () => {
  assert.equal(u('project = AL AND fixVersion = "2026Train1"', "2026Train1", ["2026Train2"]), 'project = AL AND fixVersion = "2026Train2"');
  assert.equal(u("fixVersion = 2026Train1 ORDER BY rank", "2026Train1", ["2026Train2"]), 'fixVersion = "2026Train2" ORDER BY rank');
  assert.equal(u("fixversion='a b'", "a b", ["c"]), 'fixversion="c"');
});

test("does not match a longer version name (the old bug)", () => {
  const q = "fixVersion = 2026Train10";
  assert.equal(u(q, "2026Train1", ["X"]), q);
  assert.equal(u('fixVersion in (2026Train10, "2026Train1-hotfix")', "2026Train1", ["X"]), 'fixVersion in (2026Train10, "2026Train1-hotfix")');
});

test("equality to several versions becomes IN / NOT IN", () => {
  assert.equal(u("fixVersion = A", "A", ["B", "C"]), 'fixVersion in ("B", "C")');
  assert.equal(u("fixVersion != A", "A", ["B", "C"]), 'fixVersion not in ("B", "C")');
  assert.equal(u("fixVersion != A", "A", ["B"]), 'fixVersion != "B"');
});

test("in / not in lists, with dedupe and odd characters", () => {
  assert.equal(u('fixVersion in (A, "B", C)', "B", ["D"]), 'fixVersion in (A, "D", C)');
  assert.equal(u("fixVersion IN (A,B)", "A", ["B", "E"]), 'fixVersion IN ("B", "E")');
  assert.equal(u('fixVersion not in ("x (old)", y)', "x (old)", ["z"]), 'fixVersion not in ("z", y)');
  assert.equal(u('fixVersion in ("a, b")', "a, b", ["c"]), 'fixVersion in ("c")');
});

test("leaves string literals and other fields alone", () => {
  const q = 'summary ~ "fixVersion = A" AND affectedVersion = A';
  assert.equal(u(q, "A", ["B"]), q);
  assert.equal(u('"fixVersion" = A', "A", ["B"]), '"fixVersion" = "B"');
  assert.equal(u("fixVersion in releasedVersions()", "A", ["B"]), "fixVersion in releasedVersions()");
  assert.equal(u("fixVersion = earliestUnreleasedVersion(AL)", "earliestUnreleasedVersion", ["B"]), "fixVersion = earliestUnreleasedVersion(AL)");
});

test("escapes quotes in new names; several clauses; mappings", () => {
  assert.equal(u("fixVersion = A", "A", ['say "hi"']), 'fixVersion = "say \\"hi\\""');
  assert.equal(u("fixVersion = A OR (project = X AND fixVersion in (A, B))", "A", ["N"]), 'fixVersion = "N" OR (project = X AND fixVersion in ("N", B))');
  assert.equal(applyMappings("fixVersion in (A, B)", { A: ["A2"], B: ["B2", "B3"] }), 'fixVersion in ("A2", "B2", "B3")');
});
