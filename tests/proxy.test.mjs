import { test } from "node:test";
import assert from "node:assert/strict";
import { normaliseBaseUrl, checkRequest, buildJiraUrl } from "../supabase/functions/jira-proxy/jira.js";

test("only https Jira Cloud sites are accepted", () => {
  assert.equal(normaliseBaseUrl("https://Acme.atlassian.net/jira/your-work"), "https://acme.atlassian.net");
  for (const bad of ["http://acme.atlassian.net", "https://atlassian.net", "https://evil.com", "https://acme.atlassian.net.evil.com",
    "https://user:pw@acme.atlassian.net", "https://acme.atlassian.net:8443", "https://169.254.169.254", "not a url", ""]) {
    assert.throws(() => normaliseBaseUrl(bad), undefined, bad);
  }
  assert.equal(normaliseBaseUrl("https://jira.corp.example", [".corp.example"]), "https://jira.corp.example");
});

test("only the endpoints the app uses are proxied", () => {
  for (const [m, p] of [["GET", "/rest/api/3/myself"], ["GET", "/rest/api/3/project/search"], ["GET", "/rest/api/3/project/AL/versions"],
    ["POST", "/rest/api/3/version"], ["PUT", "/rest/api/3/version/123"], ["PUT", "/rest/api/3/version/1/mergeto/2"], ["GET", "/rest/api/3/filter/search"], ["GET", "/rest/api/3/filter/my"], ["PUT", "/rest/api/3/filter/77"]]) {
    assert.equal(checkRequest(m, p), m);
  }
  for (const [m, p] of [["DELETE", "/rest/api/3/version/1"], ["GET", "/rest/api/3/user/search"], ["GET", "/rest/api/3/project/../../admin"],
    ["GET", "/rest/api/3/version/1?x=1"], ["GET", "https://evil.com/rest/api/3/myself"], ["POST", "/rest/api/3/issue"], ["PUT", "/rest/api/3/version/1/mergeto/x"]]) {
    assert.throws(() => checkRequest(m, p), undefined, `${m} ${p}`);
  }
});

test("query strings are encoded, never spliced into the path", () => {
  assert.equal(buildJiraUrl("https://a.atlassian.net", "/rest/api/3/filter/search", { filterName: "a&b=c", startAt: 0, x: "" }),
    "https://a.atlassian.net/rest/api/3/filter/search?filterName=a%26b%3Dc&startAt=0");
});
