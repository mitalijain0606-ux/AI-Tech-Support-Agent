// Buggy Cloud's server: static files, a mock API on the app's origin, and a
// second "reports" API on another origin that sends no CORS headers unless the
// bug is off. Deterministic; keeps no state.
//
//   node server.mjs [port]        # app on port (default 4300), reports API on port+1
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ACCOUNT, PROJECTS, REPORTS } from "./src/mock-data.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SDK = path.resolve(HERE, "../sdk");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
};
const bugOf = (url) => Number(url.searchParams.get("bug") || 0);

/**
 * `operon` ({ backendUrl, token }) is for LOCAL TESTING ONLY: it makes the server hand the page
 * a ready-made Operon token at /operon-config.json. A real site mints a short-lived token in its
 * own backend and never puts a long-lived key in a page.
 */
/** The "reports" API, which must live on a different origin from the app (bug 6 is a CORS fault). */
function reportsHandler(getAppOrigin) {
  return (req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/health") return json(res, 200, { status: "ok" });
    if (url.pathname !== "/api/reports") return json(res, 404, { error: "not found" });
    // Bug 6: no Access-Control-Allow-Origin, so the browser blocks the response.
    const allowed = getAppOrigin();
    const cors = bugOf(url) === 6 || !allowed ? {} : { "access-control-allow-origin": allowed };
    json(res, 200, { reports: REPORTS }, cors);
  };
}

/** Hosted mode: the reports API alone, as its own service (it needs its own origin). */
export async function startReportsApi({ port = 0, host = "127.0.0.1", appOrigin }) {
  const server = createServer(reportsHandler(() => appOrigin));
  await new Promise((r) => server.listen(port, host, r));
  return { url: `http://${host}:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

/**
 * `reportsUrl` (hosted mode): the public origin of a separately running reports API; when it is
 * set, no local reports server is started. "" serves the reports API on the app's own origin
 * (scenario 6 then can't show a CORS fault): the fallback until the reports service exists.
 */
export async function startBuggyCloud({ port = 0, host = "127.0.0.1", operon = null, reportsUrl = null } = {}) {
  let reportsOrigin = reportsUrl ?? "";
  let appOrigin = "";

  const sameOriginReports = reportsUrl === "" ? reportsHandler(() => appOrigin) : null;
  const reportsServer = reportsUrl !== null ? null : createServer(reportsHandler(() => appOrigin));

  const appServer = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const bug = bugOf(url);
    if (url.pathname === "/api/projects") return bug === 4 ? json(res, 500, { error: "internal error" }) : json(res, 200, { projects: PROJECTS });
    // Not configured is an expected answer, not a failure: 204, so the page's optional check never
    // shows up as a failed request (Operon would otherwise see a 404 it did not cause).
    if (url.pathname === "/operon-config.json") {
      if (operon) return json(res, 200, operon);
      res.writeHead(204, { "cache-control": "no-store" });
      return res.end();
    }
    if (url.pathname === "/health") return json(res, 200, { status: "ok" });
    if (sameOriginReports && url.pathname === "/api/reports") return sameOriginReports(req, res);
    if (url.pathname === "/api/me") return bug === 5 ? json(res, 401, { error: "session expired" }) : json(res, 200, ACCOUNT);

    const file =
      url.pathname === "/" ? path.join(HERE, "index.html")
      : url.pathname === "/demo" ? path.join(HERE, "demo.html")
      : url.pathname.startsWith("/sdk/dist/") ? path.join(SDK, "dist", path.basename(url.pathname))
      : url.pathname.startsWith("/sdk/examples/") ? path.join(SDK, "examples", path.basename(url.pathname))
      : url.pathname.startsWith("/sdk/") ? path.join(SDK, path.basename(url.pathname))
      : url.pathname === "/sw.js" ? path.join(HERE, "sw.js")
      : url.pathname.startsWith("/src/") ? path.join(HERE, "src", path.basename(url.pathname))
      : null;
    if (!file) return json(res, 404, { error: "not found" });
    try {
      let body = await readFile(file, "utf-8");
      if (file.endsWith("index.html")) body = body.replace("__REPORTS_API__", reportsOrigin);
      res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "text/plain", "cache-control": "no-store" });
      res.end(body);
    } catch {
      json(res, 404, { error: "not found" });
    }
  });

  if (reportsServer) {
    await new Promise((r) => reportsServer.listen(port ? port + 1 : 0, host, r));
    reportsOrigin = `http://${host}:${reportsServer.address().port}`;
  }
  await new Promise((r) => appServer.listen(port, host, r));
  appOrigin = `http://${host}:${appServer.address().port}`;
  return {
    url: appOrigin,
    reportsUrl: reportsOrigin,
    close: () => Promise.all([new Promise((r) => appServer.close(r)), reportsServer && new Promise((r) => reportsServer.close(r))]),
  };
}

/**
 * Hosted mode (Render sets PORT). Two services run this file:
 *   NEXADESK_MODE=reports  APP_ORIGIN=https://<nexadesk host>          → the reports API only
 *   (default)              REPORTS_API_URL=https://<reports host>      → the app
 *                          OPERON_BACKEND_URL + OPERON_DEMO_TOKEN      → optional: shows the support widget.
 * The demo token is handed to every visitor, so use a short-lived user key of a demo-only tenant.
 */
export function hostedConfig(env) {
  // Values are pasted into a dashboard by hand: forgive stray spaces and quotes, a missing
  // "https://", or "http://" for a public host. Never crash on a bad value: warn (without
  // echoing it, it may be a token pasted into the wrong box) and run without it.
  const warnings = [];
  const clean = (v) => (v ?? "").trim().replace(/^["'`]+|["'`]+$/g, "").trim();
  const origin = (name) => {
    let raw = clean(env[name]);
    if (!raw) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
    let u;
    try {
      u = new URL(raw);
    } catch {
      warnings.push(`${name} is not a URL; ignored. Expected https://<host>.onrender.com`);
      return null;
    }
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol === "http:" && !local) {
      warnings.push(`${name} used http://; using https:// instead`);
      u.protocol = "https:";
    } else if (u.protocol !== "https:" && !local) {
      warnings.push(`${name} must be an https URL (got scheme '${u.protocol}'); ignored`);
      return null;
    }
    return u.origin;
  };
  const port = Number(env.PORT);
  if (env.NEXADESK_MODE === "reports") {
    const appOrigin = origin("APP_ORIGIN"); // null until set: the service runs, but sends no CORS header
    return { mode: "reports", port, appOrigin, warnings };
  }
  const reportsUrl = origin("REPORTS_API_URL") ?? ""; // "" → same-origin reports until the service is set
  const backendUrl = origin("OPERON_BACKEND_URL");
  const token = clean(env.OPERON_DEMO_TOKEN) || null;
  if (token && !token.startsWith("opk_")) warnings.push("OPERON_DEMO_TOKEN does not look like an Operon key (opk_…); the widget will be refused");
  if (backendUrl && !token) warnings.push("OPERON_BACKEND_URL is set but OPERON_DEMO_TOKEN is empty: support widget off");
  if (token && !backendUrl) warnings.push("OPERON_DEMO_TOKEN is set but OPERON_BACKEND_URL is missing or invalid: support widget off");
  return { mode: "app", port, reportsUrl, operon: backendUrl && token ? { backendUrl, token } : null, warnings };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.PORT) {
    const cfg = hostedConfig(process.env);
    for (const w of cfg.warnings) console.warn(`config warning: ${w}`);
    if (cfg.mode === "reports") {
      await startReportsApi({ port: cfg.port, host: "0.0.0.0", appOrigin: cfg.appOrigin });
      console.log(`NexaDesk reports API on :${cfg.port} (CORS for ${cfg.appOrigin ?? "nobody: APP_ORIGIN not set"})`);
    } else {
      await startBuggyCloud({ port: cfg.port, host: "0.0.0.0", reportsUrl: cfg.reportsUrl, operon: cfg.operon });
      console.log(`NexaDesk on :${cfg.port} · reports API ${cfg.reportsUrl || "same origin (REPORTS_API_URL not set)"} · support widget ${cfg.operon ? `→ ${cfg.operon.backendUrl}` : "off"}`);
    }
  } else {
    const app = await startBuggyCloud({ port: Number(process.argv[2] ?? 4300) });
    console.log(`Buggy Cloud on ${app.url}  (add ?bug=1..7)   reports API on ${app.reportsUrl}`);
  }
}
