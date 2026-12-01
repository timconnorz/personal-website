// Run with `npm test` (node's built-in runner; Node 22.6+ strips the TS types).
import { test } from "node:test";
import assert from "node:assert/strict";
import { runChecks, envCheck, listmonkCheck, ENDPOINT_FAILED } from "../lib/health.ts";

const fullEnv = {
  LISTMONK_URL: "https://listmonk.example",
  LISTMONK_USERNAME: "u",
  LISTMONK_PASSWORD: "p",
  NEWSLETTER_LIST_ID: "3",
};
const okFetch = async () => Response.json({ data: true });
const SECRET = "postgres://admin:hunter2@db.internal:5432/prod";
const quiet = (t) => t.mock.method(console, "error", () => {});

// Every string the endpoint returns is one plain-English sentence for a push notification.
const assertPlainEnglish = (s) => {
  assert.match(s, /^[A-Z]/, `capital first letter: ${s}`);
  assert.match(s, /\.$/, `ends with a period: ${s}`);
  assert.doesNotMatch(s, /^[a-z]+: /i, `no component prefix: ${s}`);
  assert.ok(s.length <= 100, `under 100 characters (${s.length}): ${s}`);
};
const assertErrors = (res, expected) => {
  assert.deepEqual(res.body, { errors: expected });
  res.body.errors.forEach(assertPlainEnglish);
};

test("healthy: 200 with no errors", async () => {
  const res = await runChecks([envCheck(fullEnv), listmonkCheck(fullEnv, okFetch)]);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { errors: [] });
});

test("missing env var: 503 naming the var, never its value", async () => {
  const env = { ...fullEnv, LISTMONK_PASSWORD: undefined };
  const res = await runChecks([envCheck(env), listmonkCheck(env, okFetch)]);
  assert.equal(res.status, 503);
  assertErrors(res, ["The LISTMONK_PASSWORD setting is missing on Railway."]);
});

test("two missing env vars: plural, joined with and", async () => {
  const env = { ...fullEnv, LISTMONK_URL: undefined, NEWSLETTER_LIST_ID: "" };
  const res = await runChecks([envCheck(env)]);
  assert.equal(res.status, 503);
  assertErrors(res, ["The LISTMONK_URL and NEWSLETTER_LIST_ID settings are missing on Railway."]);
});

test("three missing env vars: comma list", async () => {
  const res = await runChecks([envCheck({ LISTMONK_URL: "https://listmonk.example" })]);
  assertErrors(res, [
    "The LISTMONK_USERNAME, LISTMONK_PASSWORD and NEWSLETTER_LIST_ID settings are missing on Railway.",
  ]);
});

test("every env var missing: counted rather than listed", async () => {
  const res = await runChecks([envCheck({}), listmonkCheck({}, okFetch)]);
  assert.equal(res.status, 503);
  assertErrors(res, ["All 4 newsletter settings are missing on Railway, so signups will fail."]);
});

test("listmonk rejects credentials: 503 login rejected", async () => {
  const res = await runChecks([listmonkCheck(fullEnv, async () => new Response("", { status: 401 }))]);
  assert.equal(res.status, 503);
  assertErrors(res, ["Listmonk rejected the login, so newsletter signups will fail."]);
});

// A Listmonk where /api/health is fine and the given paths return the given statuses.
const listmonkWith = (statuses, calls = []) => async (url) => {
  const path = new URL(url).pathname;
  calls.push(path);
  return statuses[path] ? new Response("", { status: statuses[path] }) : Response.json({ data: true });
};

test("bad credentials are reported once, without the list or subscriber checks", async () => {
  const calls = [];
  const res = await runChecks([listmonkCheck(fullEnv, listmonkWith({ "/api/health": 403 }, calls))]);
  assertErrors(res, ["Listmonk rejected the login, so newsletter signups will fail."]);
  assert.deepEqual(calls, ["/api/health"]);
});

test("healthy run checks the newsletter list and subscriber access", async () => {
  const calls = [];
  const res = await runChecks([listmonkCheck(fullEnv, listmonkWith({}, calls))]);
  assert.equal(res.status, 200);
  assert.deepEqual(calls.sort(), ["/api/health", "/api/lists/3", "/api/subscribers"]);
});

for (const status of [400, 404]) {
  test(`newsletter list missing (${status}): 503 list not found`, async () => {
    const res = await runChecks([listmonkCheck(fullEnv, listmonkWith({ "/api/lists/3": status }))]);
    assert.equal(res.status, 503);
    assertErrors(res, ["Listmonk can't find the newsletter list, so newsletter signups will fail."]);
  });
}

test("API user can't read the newsletter list", async () => {
  const res = await runChecks([listmonkCheck(fullEnv, listmonkWith({ "/api/lists/3": 403 }))]);
  assert.equal(res.status, 503);
  assertErrors(res, ["Listmonk won't let the site see the newsletter list, so newsletter signups will fail."]);
});

test("API user can't read subscribers", async () => {
  const res = await runChecks([listmonkCheck(fullEnv, listmonkWith({ "/api/subscribers": 403 }))]);
  assert.equal(res.status, 503);
  assertErrors(res, ["Listmonk won't let the site access subscribers, so newsletter signups will fail."]);
});

// List and subscriber problems found together are combined into one sentence.
const combined = [
  [{ "/api/lists/3": 403, "/api/subscribers": 403 },
    "Listmonk won't let the site see the newsletter list or subscribers, so signups will fail."],
  [{ "/api/lists/3": 404, "/api/subscribers": 403 },
    "Listmonk can't find the newsletter list and won't allow subscriber access, so signups will fail."],
  [{ "/api/lists/3": 404, "/api/subscribers": 500 },
    "Listmonk can't find the newsletter list and is responding with errors, so signups will fail."],
  [{ "/api/lists/3": 403, "/api/subscribers": 500 },
    "Listmonk is having errors and won't let the site see the newsletter list, so signups will fail."],
  [{ "/api/lists/3": 500, "/api/subscribers": 403 },
    "Listmonk is having errors and won't let the site access subscribers, so signups will fail."],
  [{ "/api/lists/3": 500, "/api/subscribers": 502 },
    "Listmonk is responding with errors, so newsletter signups may fail."],
];
for (const [statuses, expected] of combined) {
  test(`list ${statuses["/api/lists/3"]} + subscribers ${statuses["/api/subscribers"]}: one combined sentence`, async (t) => {
    quiet(t);
    const res = await runChecks([listmonkCheck(fullEnv, listmonkWith(statuses))]);
    assert.equal(res.status, 503);
    assertErrors(res, [expected]);
  });
}

test("subscribers endpoint 500: responding with errors, body never echoed", async (t) => {
  quiet(t);
  const fetchImpl = async (url) =>
    new URL(url).pathname === "/api/subscribers" ? new Response(SECRET, { status: 500 }) : Response.json({ data: true });
  const res = await runChecks([listmonkCheck(fullEnv, fetchImpl)]);
  assertErrors(res, ["Listmonk is responding with errors, so newsletter signups may fail."]);
});

test("listmonk /api/health says it is not healthy (200, data false)", async (t) => {
  quiet(t);
  const res = await runChecks([listmonkCheck(fullEnv, async () => Response.json({ data: false }))]);
  assert.equal(res.status, 503);
  assertErrors(res, ["Listmonk is responding with errors, so newsletter signups may fail."]);
});

test("missing NEWSLETTER_LIST_ID skips the list request (env check reports it)", async () => {
  const calls = [];
  const env = { ...fullEnv, NEWSLETTER_LIST_ID: undefined };
  const res = await runChecks([envCheck(env), listmonkCheck(env, listmonkWith({}, calls))]);
  assertErrors(res, ["The NEWSLETTER_LIST_ID setting is missing on Railway."]);
  assert.ok(!calls.includes("/api/lists/undefined"));
});

test("listmonk 500: 503 responding with errors", async (t) => {
  quiet(t);
  const res = await runChecks([listmonkCheck(fullEnv, async () => new Response(SECRET, { status: 500 }))]);
  assertErrors(res, ["Listmonk is responding with errors, so newsletter signups may fail."]);
});

test("hanging dependency times out without blocking the response", async () => {
  const start = Date.now();
  const res = await runChecks([["listmonk", () => new Promise(() => {})], envCheck(fullEnv)], 50);
  assert.ok(Date.now() - start < 1000);
  assertErrors(res, ["The Listmonk newsletter check timed out after 0.05 seconds."]);
});

test("timeouts use the check's plain name, with singular and plural seconds", async () => {
  const hang = () => new Promise(() => {});
  // Exercise the real 3-second default without waiting for it: make timers fire immediately.
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realSetTimeout(fn, 0);
  try {
    const res = await runChecks([["env", hang], ["listmonk", hang], ["db", hang]]);
    assertErrors(res, [
      "The Railway settings check timed out after 3 seconds.",
      "The Listmonk newsletter check timed out after 3 seconds.",
      "One of the health checks timed out after 3 seconds.",
    ]);
    const one = await runChecks([["listmonk", hang]], 1000);
    assertErrors(one, ["The Listmonk newsletter check timed out after 1 second."]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("unexpected throw in a known check: plain name, details only in logs", async (t) => {
  const logged = quiet(t);
  const boom = async () => { throw new Error(SECRET); };
  const res = await runChecks([["env", boom], ["listmonk", boom]]);
  assert.equal(res.status, 503);
  assertErrors(res, [
    "The Railway settings check failed unexpectedly. Details are in the Railway logs.",
    "The Listmonk newsletter check failed unexpectedly. Details are in the Railway logs.",
  ]);
  assert.match(logged.mock.calls[0].arguments[0], /"env"/); // code identifier kept for logs
  assert.match(logged.mock.calls[1].arguments[0], /"listmonk"/);
});

test("endpoint-level fallback (app/health/route.ts) is a fixed plain-English sentence", () => {
  assert.equal(ENDPOINT_FAILED, "The health check failed unexpectedly. Details are in the Railway logs.");
  assertPlainEnglish(ENDPOINT_FAILED);
});

test("leak: a thrown secret never reaches the response", async (t) => {
  const logged = quiet(t);
  const res = await runChecks([["db", async () => { throw new Error(SECRET); }]]);
  const body = JSON.stringify(res.body);
  for (const s of ["hunter2", "admin", "db.internal", "5432"]) assert.ok(!body.includes(s), s);
  assert.equal(res.status, 503);
  assertErrors(res, ["One of the health checks failed unexpectedly. Details are in the Railway logs."]);
  assert.equal(logged.mock.callCount(), 1); // still logged server-side
});

test("leak: a fetch error carrying a secret becomes a fixed string", async (t) => {
  quiet(t);
  const res = await runChecks([listmonkCheck(fullEnv, async () => { throw new TypeError(SECRET); })]);
  const body = JSON.stringify(res.body);
  for (const s of ["hunter2", "admin", "db.internal", "5432"]) assert.ok(!body.includes(s), s);
  assertErrors(res, ["Listmonk can't be reached, so newsletter signups will fail."]);
});
