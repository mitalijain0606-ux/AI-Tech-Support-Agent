// Buggy Cloud's own logic: bug definitions, activation, preferences, API
// helpers, server behaviour. Run with `node --test tests/`.
import assert from "node:assert/strict";
import test from "node:test";

import { activeBug, ensureStaleWorker, resetScenario, seedBug, wantsReset } from "../src/activate.js";
import { createApi } from "../src/api.js";
import { BUGS, PREFS_KEY, SETTINGS_KEY, bugById } from "../src/bugs.js";
import { DEFAULT_PREFS, RESETTABLE, formatDate, formatMoney, loadPrefs, resetPreference } from "../src/prefs.js";
import { hostedConfig, startBuggyCloud, startReportsApi } from "../server.mjs";

const memory = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k), m };
};

test("there are at least five bugs, uniquely numbered, each with a ground-truth diagnosis", () => {
  assert.ok(BUGS.length >= 5);
  assert.equal(new Set(BUGS.map((b) => b.id)).size, BUGS.length);
  for (const b of BUGS) {
    assert.ok(b.slug && b.title && b.symptom);
    assert.ok(b.expected.category);
    assert.equal(b.expected.action_id === null, b.expected.params === null);
  }
});

test("?bug=N selects exactly the defined bugs", () => {
  assert.equal(activeBug("?bug=2").slug, "invalid-timezone");
  for (const bad of ["", "?bug=", "?bug=0", "?bug=99", "?bug=abc", "?bug=1;2", "?bug=-1", "?other=1"]) assert.equal(activeBug(bad), null, bad);
  assert.equal(bugById(7).slug, "stale-service-worker");
});

test("seeding plants the bad value once, so a fix stays fixed", () => {
  const s = memory();
  const bug = bugById(1);
  assert.equal(seedBug(bug, s), true);
  assert.equal(s.getItem(SETTINGS_KEY), "{broken");
  assert.throws(() => JSON.parse(s.getItem(SETTINGS_KEY)));
  s.removeItem(SETTINGS_KEY); // the fix
  assert.equal(seedBug(bug, s), false); // reload with ?bug=1: not re-planted
  assert.equal(s.getItem(SETTINGS_KEY), null);
});

test("server-side bugs seed nothing", () => {
  for (const id of [4, 5, 6]) assert.equal(seedBug(bugById(id), memory()), false);
});

test("the invalid preferences really make Intl throw (nothing is faked)", () => {
  const tz = memory();
  seedBug(bugById(2), tz);
  assert.throws(() => formatDate("2026-10-01T00:00:00Z", loadPrefs(tz, PREFS_KEY)), /Invalid time zone/);
  const cur = memory();
  seedBug(bugById(3), cur);
  assert.throws(() => formatMoney(5, loadPrefs(cur, PREFS_KEY)), /Invalid currency/);
  assert.match(formatMoney(5, DEFAULT_PREFS), /\$5\.00/);
});

test("resetPreference fixes one preference and touches nothing else", () => {
  const s = memory();
  s.setItem(PREFS_KEY, JSON.stringify({ timezone: "Mars/Phobos", locale: "de-DE", currency: "EUR" }));
  s.setItem("unrelated", "keep");
  const out = resetPreference(s, PREFS_KEY, "timezone");
  assert.match(out.detail, /timezone/);
  assert.deepEqual(JSON.parse(s.getItem(PREFS_KEY)), { timezone: "UTC", locale: "de-DE", currency: "EUR" });
  assert.equal(s.getItem("unrelated"), "keep");
  assert.doesNotThrow(() => formatDate("2026-10-01T00:00:00Z", loadPrefs(s, PREFS_KEY)));
});

test("resetPreference refuses anything outside the allowlist", () => {
  const s = memory();
  for (const bad of ["password", "theme", "", null, undefined, ["timezone"], "__proto__"]) {
    assert.throws(() => resetPreference(s, PREFS_KEY, bad));
  }
  assert.equal(s.m.size, 0);
  assert.deepEqual([...RESETTABLE], ["timezone", "locale", "currency"]);
});

test("the stale worker is registered once and counts as present until removed", async () => {
  const regs = [];
  const nav = { serviceWorker: { register: async (u, o) => void regs.push({ u, o }), getRegistrations: async () => [...regs] } };
  const s = memory();
  assert.equal(await ensureStaleWorker(bugById(7), s, nav), true);
  assert.equal(regs.length, 1);
  assert.equal(await ensureStaleWorker(bugById(7), s, nav), true);
  assert.equal(regs.length, 1); // not re-registered
  regs.length = 0; // the fix: unregistered
  assert.equal(await ensureStaleWorker(bugById(7), s, nav), false);
  assert.equal(await ensureStaleWorker(bugById(1), memory(), nav), false);
});

test("API helpers call the right URLs and surface HTTP errors", async () => {
  const seen = [];
  const api = createApi({ reportsBase: "http://r.test", bug: bugById(4), fetchImpl: async (u) => (seen.push(u), { ok: false, status: 500, statusText: "Server Error" }) });
  await assert.rejects(api.projects(), /500/);
  await assert.rejects(api.reports(), /500/);
  assert.deepEqual(seen, ["/api/projects?bug=4", "http://r.test/api/reports?bug=4"]);
});

test("the server returns the documented failure for each server-side bug, and only for it", async () => {
  const app = await startBuggyCloud();
  try {
    const get = async (p, base = app.url) => fetch(base + p);
    assert.equal((await get("/api/projects")).status, 200);
    assert.equal((await get("/api/projects?bug=4")).status, 500);
    assert.equal((await get("/api/projects?bug=5")).status, 200);
    assert.equal((await get("/api/me?bug=5")).status, 401);
    assert.equal((await get("/api/me")).status, 200);
    const ok = await get("/api/reports", app.reportsUrl);
    assert.equal(ok.headers.get("access-control-allow-origin"), app.url);
    const blocked = await get("/api/reports?bug=6", app.reportsUrl);
    assert.equal(blocked.headers.get("access-control-allow-origin"), null);
    assert.equal((await get("/../backend/pyproject.toml")).status, 404); // no path escape
    assert.match(await (await get("/")).text(), new RegExp(app.reportsUrl.replace(/\./g, "\\.")));
  } finally {
    await app.close();
  }
});

test("API helpers look fetch up at call time, so a wrapper installed later (the SDK's network capture) sees the requests", async () => {
  const seen = [];
  const original = globalThis.fetch;
  const api = createApi({ reportsBase: "http://r.test", bug: null });
  globalThis.fetch = async (u) => (seen.push(u), { ok: true, json: async () => ({ projects: [] }) });
  try {
    await api.projects();
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(seen, ["/api/projects"]);
});

test("the Operon config endpoint exists only when the server was started with one (local testing)", async () => {
  const without = await startBuggyCloud();
  const withCfg = await startBuggyCloud({ operon: { backendUrl: "http://localhost:8000", token: "opk_local" } });
  try {
    // Unconfigured is "nothing here" (204, empty), not an error a diagnosis could mistake for the problem.
    const none = await fetch(`${without.url}/operon-config.json`);
    assert.equal(none.status, 204);
    assert.equal(await none.text(), "");
    const res = await fetch(`${withCfg.url}/operon-config.json`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { backendUrl: "http://localhost:8000", token: "opk_local" });
    assert.match(await (await fetch(`${withCfg.url}/sdk/redact.js`)).text(), /redactFreeText/); // the SDK's dependency is served
    assert.equal((await fetch(`${withCfg.url}/sdk/..%2fpackage.json`)).status, 404);
  } finally {
    await without.close();
    await withCfg.close();
  }
});

test("a scenario can be reset and run again: only Buggy Cloud's own state is removed", async () => {
  const s = memory();
  seedBug(bugById(2), s);
  s.setItem("other_app_key", "keep");
  const regs = [{ unregister: async () => true }, { unregister: async () => true }];
  const out = await resetScenario(s, { serviceWorker: { getRegistrations: async () => regs } });
  assert.equal(out.unregistered, 2);
  assert.equal(s.getItem(PREFS_KEY), null);
  assert.equal(s.getItem("buggycloud_seeded"), null);
  assert.equal(s.getItem("other_app_key"), "keep");
  assert.equal(seedBug(bugById(2), s), true); // seeds again, as on a first visit
  assert.deepEqual([wantsReset("?bug=2&reset=1"), wantsReset("?bug=2"), wantsReset("?reset=0")], [true, false, false]);
  assert.deepEqual(await resetScenario(memory(), {}), { unregistered: 0 }); // no service worker support is fine
});

test("seven screens, each reachable by its own hash route; unknown routes show the overview", async () => {
  const { ROUTES, routeOf } = await import("../src/ui.js");
  assert.deepEqual(ROUTES.map((r) => r.title), ["Overview", "Projects", "Reports", "Notifications", "Account", "Settings", "Help"]);
  for (const r of ROUTES) assert.equal(routeOf(r.hash), r);
  for (const bad of ["", "#", "#/nope", "#/projects/../settings", "javascript:alert(1)"]) assert.equal(routeOf(bad).title, "Overview", bad);
});

test("project search filters by text (name or owner) and status", async () => {
  const { filterProjects } = await import("../src/ui.js");
  const { PROJECTS } = await import("../src/mock-data.js");
  assert.equal(filterProjects(PROJECTS).length, 3);
  assert.deepEqual(filterProjects(PROJECTS, { text: "billing" }).map((p) => p.id), ["p2"]);
  assert.deepEqual(filterProjects(PROJECTS, { text: "lena" }).map((p) => p.id), ["p3"]);
  assert.deepEqual(filterProjects(PROJECTS, { status: "at_risk" }).map((p) => p.id), ["p2"]);
  assert.equal(filterProjects(PROJECTS, { text: "nothing like this" }).length, 0);
});

test("bug 8 plants unparseable saved search filters; reset removes them", async () => {
  const { SEARCH_KEY } = await import("../src/bugs.js");
  const s = memory();
  assert.equal(seedBug(bugById(8), s), true);
  assert.throws(() => JSON.parse(s.getItem(SEARCH_KEY)));
  await resetScenario(s, { serviceWorker: null });
  assert.equal(s.getItem(SEARCH_KEY), null);
});

test("switching to a different scenario starts clean; reopening the same one keeps its state", async () => {
  const { switchesScenario } = await import("../src/activate.js");
  const s = memory();
  seedBug(bugById(1), s);
  assert.equal(switchesScenario(bugById(1), s), false, "same scenario: a fix stays fixed");
  assert.equal(switchesScenario(bugById(2), s), true, "another scenario: clean slate first");
  assert.equal(switchesScenario(null, s), false, "no scenario selected: leave the browser as it is");
  assert.equal(switchesScenario(bugById(2), memory()), false, "nothing planted yet");
});

test("scenario status comes from the real application state, not from a label", async () => {
  const { scenarioStatus } = await import("../src/scenarios.js");
  const { SEARCH_KEY } = await import("../src/bugs.js");
  for (const id of [1, 2, 3, 8]) {
    const s = memory();
    assert.equal(scenarioStatus(id, s), "idle", `bug ${id} before planting`);
    seedBug(bugById(id), s);
    assert.equal(scenarioStatus(id, s), "active", `bug ${id} planted`);
  }
  const fixed = memory();
  seedBug(bugById(2), fixed);
  resetPreference(fixed, PREFS_KEY, "timezone"); // what Operon's approved fix does
  assert.equal(scenarioStatus(2, fixed), "fixed");
  const cleared = memory();
  seedBug(bugById(8), cleared);
  cleared.removeItem(SEARCH_KEY); // clear_storage_key
  assert.equal(scenarioStatus(8, cleared), "fixed");
  assert.equal(scenarioStatus(7, memory(), { workers: 1 }), "active");
  for (const id of [4, 5, 6]) assert.equal(scenarioStatus(id, memory()), "server");
});

test("the outcome log keeps ids and outcomes only, bounded", async () => {
  const { readOutcomes, recordOutcome } = await import("../src/scenarios.js");
  const s = memory();
  for (let i = 0; i < 40; i++) recordOutcome(s, { bug: 2, state: "resolved", session: `s${i}`, ticket: null });
  const log = readOutcomes(s);
  assert.equal(log.length, 30);
  assert.deepEqual(Object.keys(log[0]).sort(), ["at", "bug", "session", "state", "ticket"]);
  s.setItem("nexadesk_operon_outcomes", "{broken");
  assert.deepEqual(readOutcomes(s), []);
});

test("hosted mode: the app uses an external reports API and serves the widget config only when both values are set", async () => {
  const app = await startBuggyCloud({ reportsUrl: "https://reports.example" });
  try {
    const html = await (await fetch(`${app.url}/`)).text();
    assert.match(html, /content="https:\/\/reports\.example"/);
    assert.equal(app.reportsUrl, "https://reports.example");
    assert.equal((await fetch(`${app.url}/health`)).status, 200);
    assert.equal((await fetch(`${app.url}/operon-config.json`)).status, 204);
  } finally {
    await app.close();
  }
  const base = { PORT: "10000", REPORTS_API_URL: "https://r.example/" };
  assert.deepEqual(hostedConfig(base), { mode: "app", port: 10000, reportsUrl: "https://r.example", operon: null, warnings: [] });
  assert.equal(hostedConfig({ ...base, OPERON_BACKEND_URL: "https://api.example" }).operon, null, "no token → no widget");
  assert.deepEqual(hostedConfig({ ...base, OPERON_BACKEND_URL: "https://api.example/", OPERON_DEMO_TOKEN: "opk_t" }).operon, { backendUrl: "https://api.example", token: "opk_t" });
  // Hand-pasted values: spaces, quotes, no scheme, http for a public host.
  const pasted = hostedConfig({ ...base, OPERON_BACKEND_URL: '  "api.example/" ', OPERON_DEMO_TOKEN: " 'opk_t'\n" });
  assert.deepEqual(pasted.operon, { backendUrl: "https://api.example", token: "opk_t" });
  assert.equal(hostedConfig({ ...base, OPERON_BACKEND_URL: "http://api.example", OPERON_DEMO_TOKEN: "opk_t" }).operon.backendUrl, "https://api.example");
  const bad = hostedConfig({ ...base, OPERON_BACKEND_URL: "opk_secret value", OPERON_DEMO_TOKEN: "opk_t" });
  assert.equal(bad.operon, null, "a bad URL never crashes the service");
  assert.ok(bad.warnings.length > 0 && !bad.warnings.join(" ").includes("secret"), "warnings never echo the value");
  assert.equal(hostedConfig({ PORT: "1" }).reportsUrl, "", "without REPORTS_API_URL the app still starts");
  const solo = await startBuggyCloud({ reportsUrl: "" });
  try {
    assert.ok((await (await fetch(`${solo.url}/api/reports`)).json()).reports.length > 0);
  } finally {
    await solo.close();
  }
  assert.equal(hostedConfig({ PORT: "1", NEXADESK_MODE: "reports" }).appOrigin, null, "starts without APP_ORIGIN");
});

test("hosted mode: the standalone reports API keeps bug 6's missing CORS header", async () => {
  assert.deepEqual(hostedConfig({ PORT: "2", NEXADESK_MODE: "reports", APP_ORIGIN: "https://app.example/x" }), { mode: "reports", port: 2, appOrigin: "https://app.example", warnings: [] });
  const api = await startReportsApi({ appOrigin: "https://app.example" });
  try {
    const ok = await fetch(`${api.url}/api/reports`);
    assert.equal(ok.headers.get("access-control-allow-origin"), "https://app.example");
    assert.ok((await ok.json()).reports.length > 0);
    const broken = await fetch(`${api.url}/api/reports?bug=6`);
    assert.equal(broken.headers.get("access-control-allow-origin"), null);
    assert.equal((await fetch(`${api.url}/health`)).status, 200);
  } finally {
    await api.close();
  }
});
