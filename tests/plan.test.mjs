import { test } from "node:test";
import assert from "node:assert/strict";
import { planCreate, planStatus, planRename, versionIndex } from "../web/js/plan.js";

const byKey = {
  AL: [{ id: "1", name: "Train1", released: false, archived: false, description: "old" }],
  TLS: [
    { id: "2", name: "Train1", released: true, archived: false },
    { id: "3", name: "Train10", released: false, archived: false },
  ],
  CAS: [],
};
const keys = ["AL", "TLS", "CAS"];

test("planCreate skips names that exist (case-insensitive) and builds POSTs for the rest", () => {
  const steps = planCreate(byKey, keys, ["train1", "Train2"], { releaseDate: "2026-12-31", note: (s) => `${s}!` });
  assert.deepEqual(steps.filter((s) => s.skip).map((s) => s.key), ["AL", "TLS"]);
  const todo = steps.filter((s) => s.request);
  assert.equal(todo.length, 4); // train1 in CAS, Train2 everywhere
  assert.deepEqual(todo.find((s) => s.key === "CAS" && s.request.body.name === "Train2").request, {
    method: "POST", path: "/rest/api/3/version",
    body: { name: "Train2", project: "CAS", description: "Created!", releaseDate: "2026-12-31" },
  });
});

test("planStatus release: exact names only, skips released, leaves out projects without it", () => {
  const steps = planStatus("release", byKey, keys, ["Train1"], { today: "2026-12-10", note: (s) => s });
  assert.equal(steps.length, 2);
  assert.equal(steps.find((s) => s.key === "TLS").skip, "already released");
  const al = steps.find((s) => s.key === "AL");
  assert.equal(al.request.path, "/rest/api/3/version/1");
  assert.deepEqual(al.request.body, { released: true, releaseDate: "2026-12-10", description: "old\nReleased" });
});

test("planStatus archive", () => {
  const steps = planStatus("archive", byKey, keys, ["Train10"]);
  assert.deepEqual(steps.map((s) => [s.key, s.request.body.archived]), [["TLS", true]]);
});

test("planRename skips projects that already have the new name", () => {
  const data = { ...byKey, TLS: [...byKey.TLS, { id: "4", name: "Final", released: false, archived: false }] };
  const steps = planRename(data, keys, [{ from: "Train1", to: "final" }]);
  assert.equal(steps.find((s) => s.key === "TLS").skip, '"final" already exists');
  assert.equal(steps.find((s) => s.key === "AL").request.body.name, "final");
  assert.ok(!steps.some((s) => s.key === "CAS"));
});

test("versionIndex groups names across projects in natural order", () => {
  const idx = versionIndex(byKey, keys, (v) => !v.released);
  assert.deepEqual(idx, [{ name: "Train1", keys: ["AL"] }, { name: "Train10", keys: ["TLS"] }]);
});
