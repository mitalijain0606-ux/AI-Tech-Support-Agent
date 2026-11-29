// Operon one-line embed: the whole support widget from a single script tag.
//
//   <script src="https://<operon backend>/embed/operon.js" data-key="opk_…"></script>
//
// Put it in <head>, before the site's own scripts, so errors from the first render are captured.
// It starts the Operon SDK (sdk/operon-sdk.js) at once, then mounts the widget inside a Shadow DOM
// when the page is ready, so the host site's CSS cannot break the widget and the widget cannot
// restyle the site. Everything the SDK guarantees still holds: redacted, opt-in evidence; a closed
// list of actions; nothing runs without the person's approval; the BACKEND verifies the fix.
//
// Optional attributes:
//   data-storage-keys="a,b"   localStorage keys Operon may inspect (shape only) and clear.
//                             Default: the keys this site has saved when the page loads (max 25).
//   data-site-name="Shop"     the name shown in the widget (default: the page's host name).
//   data-open="true"          open the panel straight away instead of showing the launcher.
//   data-reobserve="fnName"   a global function that re-runs the failing code path after a fix.
//                             Default: Operon reloads this page in a hidden frame and watches it.
//
// Build: `node sdk/scripts/build-embed.mjs` bundles this file, the widget and the SDK into
// backend/operon_backend/embed/operon.js (one classic script, no dependencies).
import { init } from "../operon-sdk.js";
import { mountWidget } from "./widget.js";

const PROBE_PREFIX = "operon-probe:";
const OWN_KEY_PREFIX = "operon";

function settings(script) {
  const data = script?.dataset ?? {};
  const src = script?.src ? new URL(script.src, location.href) : null;
  return {
    backendUrl: (data.backend || (src ? src.origin : "")).replace(/\/+$/, ""),
    key: (data.key || "").trim(),
    storageKeys: (data.storageKeys || "").split(",").map((k) => k.trim()).filter(Boolean),
    siteName: (data.siteName || "").slice(0, 60),
    open: data.open === "true",
    reobserve: data.reobserve || "",
  };
}

// ---- probe mode: this page is the hidden re-check frame of the page that runs the widget ----------
// It only reports what happens while it loads (errors, failed requests) to its parent, which feeds
// them to the SDK's normal capture. It never talks to the backend and never shows anything.
function runProbe(nonce) {
  const send = (entry) => {
    try {
      window.parent.postMessage({ operonProbe: nonce, ...entry }, location.origin);
    } catch {
      /* the parent is gone */
    }
  };
  for (const level of ["error", "warn"]) {
    const original = console[level];
    console[level] = function (...args) {
      try {
        send({ kind: "console", level, text: args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === "string" ? a : safeJson(a))).join(" ").slice(0, 1000) });
      } catch {
        /* never break the page's own logging */
      }
      return original.apply(this, args);
    };
  }
  window.addEventListener("error", (e) => send({ kind: "console", level: "error", text: String(e.message ?? "error").slice(0, 1000), uncaught: true }));
  window.addEventListener("unhandledrejection", (e) => send({ kind: "console", level: "error", text: `Unhandled rejection: ${e.reason?.message ?? e.reason}`.slice(0, 1000), uncaught: true }));
  if (typeof window.fetch === "function") {
    const original = window.fetch;
    window.fetch = async function (input, init) {
      const url = typeof input === "string" ? input : input?.url ?? String(input);
      const method = String(init?.method ?? input?.method ?? "GET").toUpperCase();
      try {
        const res = await original.call(this, input, init);
        if (res.status >= 400) send({ kind: "network", method, url: new URL(url, location.href).href, status: res.status });
        return res;
      } catch (err) {
        send({ kind: "network", method, url: new URL(url, location.href).href, status: 0 });
        throw err;
      }
    };
  }
  window.addEventListener("load", () => setTimeout(() => send({ kind: "settled" }), 900));
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * The default re-check after a fix: load this same page in a hidden, same-origin frame and replay
 * what it reports into this page, where the SDK's capture records it. Errors are replayed with their
 * exact text (so the backend can tell whether the SAME errors came back); failed GET requests are
 * simply made again from this page. A site that sets X-Frame-Options/CSP frame-ancestors gets
 * "reobserve_failed", which the backend treats as inconclusive — never as fixed.
 */
function frameReobserve() {
  return new Promise((resolve, reject) => {
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const frame = document.createElement("iframe");
    frame.name = PROBE_PREFIX + nonce;
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.style.cssText = "position:fixed;left:-10000px;top:0;width:1024px;height:768px;opacity:0;pointer-events:none;border:0;";
    const replays = [];
    let finished = false;
    const finish = (ok) => {
      if (finished) return;
      finished = true;
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
      Promise.allSettled(replays).then(() => {
        frame.remove();
        ok ? resolve() : reject(new Error("the page could not be re-checked"));
      });
    };
    const onMessage = (event) => {
      if (event.origin !== location.origin || event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.operonProbe !== nonce) return;
      if (msg.kind === "settled") return finish(true);
      if (msg.kind === "console") {
        if (msg.uncaught) window.dispatchEvent(new ErrorEvent("error", { message: msg.text }));
        else (msg.level === "warn" ? console.warn : console.error)(msg.text);
      } else if (msg.kind === "network" && msg.method === "GET") {
        replays.push(fetch(msg.url, { credentials: "same-origin", cache: "no-store" }).catch(() => {}));
      }
    };
    window.addEventListener("message", onMessage);
    const timer = setTimeout(() => finish(false), 12_000);
    frame.addEventListener("error", () => finish(false));
    frame.src = location.href;
    document.body.append(frame);
  });
}

function discoverStorageKeys(listed) {
  if (listed.length) return listed.slice(0, 25);
  const keys = [];
  try {
    for (let i = 0; i < localStorage.length && keys.length < 25; i++) {
      const k = localStorage.key(i);
      if (k && !k.toLowerCase().startsWith(OWN_KEY_PREFIX) && k.length <= 200) keys.push(k);
    }
  } catch {
    /* storage blocked: nothing to inspect */
  }
  return keys;
}

/** "Brightcart · Objects for…" → "Brightcart"; else og:site_name; else the host name. */
function siteNameOf(doc) {
  const og = doc.querySelector('meta[property="og:site_name"]')?.content?.trim();
  if (og) return og.slice(0, 60);
  const first = String(doc.title || "").split(/\s+[·|–—-]\s+/)[0].trim();
  return (first && first.length <= 40 ? first : location.hostname || "this site").slice(0, 60);
}

function whenReady(fn) {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn, { once: true });
  else fn();
}

function start() {
  if (window.name.startsWith(PROBE_PREFIX)) {
    let sameOriginParent = false;
    try {
      sameOriginParent = window.parent !== window && window.parent.location.origin === location.origin;
    } catch {
      /* cross-origin parent */
    }
    if (sameOriginParent) return runProbe(window.name.slice(PROBE_PREFIX.length));
  }
  if (window.__operonEmbedLoaded) return;
  window.__operonEmbedLoaded = true;

  const cfg = settings(document.currentScript);
  if (!cfg.key) {
    console.warn("[Operon] The embed script needs data-key=\"opk_…\". Get one at", `${cfg.backendUrl}/get-started`);
    return;
  }
  const storageKeys = discoverStorageKeys(cfg.storageKeys);
  const custom = cfg.reobserve && typeof window[cfg.reobserve] === "function" ? () => window[cfg.reobserve]() : null;

  let client;
  try {
    client = init({
      backendUrl: cfg.backendUrl,
      token: cfg.key,
      appId: "operon-embed",
      storageKeys,
      capture: { console: true, network: true },
      builtinActions: storageKeys.length ? ["clear_storage_key", "unregister_service_worker"] : ["unregister_service_worker"],
      reobserve: () => (custom ? custom() : frameReobserve()),
    });
  } catch (err) {
    console.warn("[Operon] Could not start:", err?.code ?? err?.message ?? err);
    return;
  }

  whenReady(() => {
    // Tell the backend the snippet is live on this site (the Get started page shows it). Best effort.
    fetch(`${cfg.backendUrl}/api/embed/hello`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ title: String(document.title || "").slice(0, 120) }),
      credentials: "omit",
      keepalive: true,
    }).catch(() => {});
    const widget = mountWidget({ client, siteName: cfg.siteName || siteNameOf(document), open: cfg.open, backendUrl: cfg.backendUrl });
    window.Operon = Object.freeze({ open: widget.open, close: widget.close, version: "embed-1" });
  });
}

start();
