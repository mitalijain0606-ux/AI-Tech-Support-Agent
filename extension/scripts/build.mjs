import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, cpSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const target = process.argv[2];
if (!target) {
  console.error("Usage: node scripts/build.mjs <target>   (e.g. github)");
  process.exit(1);
}

const targetConfigPath = path.join(root, "targets", `${target}.json`);
if (!existsSync(targetConfigPath)) {
  console.error(`No target config found at targets/${target}.json`);
  process.exit(1);
}

const targetConfig = JSON.parse(readFileSync(targetConfigPath, "utf-8"));
// A hosted target's address is only known after deploying: "match_from_env" names the env var
// that holds its https origin (e.g. OPERON_TARGET_ORIGIN=https://nexadesk.onrender.com).
if (targetConfig.match_from_env) {
  const raw = process.env[targetConfig.match_from_env];
  let origin;
  try {
    const u = new URL(raw ?? "");
    if (u.protocol !== "https:") throw new Error("must be https");
    origin = u.origin;
  } catch (err) {
    console.error(`Target "${target}" needs ${targetConfig.match_from_env}=https://<host> (${err.message})`);
    process.exit(1);
  }
  targetConfig.match = `${origin}/*`;
  targetConfig.domain = new URL(origin).hostname;
}
if (!targetConfig.match) {
  console.error(
    `Target "${target}" has no "match" configured yet (targets/${target}.json) — not ready to build.`,
  );
  process.exit(1);
}

// Where the extension's backend lives. Resolved at build time so a
// production build never needs a source edit:
//   OPERON_BACKEND_URL env var  >  targets/<target>.json "backend_url"  >  local dev default.
const DEFAULT_BACKEND_URL = "http://localhost:8000";
const backendUrlRaw = process.env.OPERON_BACKEND_URL || targetConfig.backend_url || DEFAULT_BACKEND_URL;
let backendUrl;
try {
  const parsed = new URL(backendUrlRaw);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("must be http(s)");
  if (parsed.search || parsed.hash) throw new Error("must not contain a query string or fragment");
  backendUrl = backendUrlRaw.replace(/\/+$/, "");
} catch (err) {
  console.error(`Invalid backend URL "${backendUrlRaw}": ${err.message}`);
  process.exit(1);
}
if (backendUrl.startsWith("http:") && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(backendUrl)) {
  console.warn(`Warning: backend URL ${backendUrl} is plain http — use https for anything but local development.`);
}

// OPERON_BUILD_OUT (used by tests) writes elsewhere, so a test build never overwrites the dist/<target> you loaded in Chrome.
const outDir = process.env.OPERON_BUILD_OUT ? path.resolve(process.env.OPERON_BUILD_OUT) : path.join(root, "dist", target);
mkdirSync(path.join(outDir, "popup"), { recursive: true });

await build({
  entryPoints: {
    background: path.join(root, "src/background.ts"),
    content: path.join(root, "src/content.ts"),
    "popup/popup": path.join(root, "src/popup/popup.tsx"),
  },
  bundle: true,
  minify: true,
  format: "iife",
  target: "chrome110",
  jsx: "automatic",
  outdir: outDir,
  define: {
    "process.env.NODE_ENV": '"production"',
    __OPERON_BACKEND_URL__: JSON.stringify(backendUrl),
  },
});

execFileSync(
  path.join(root, "node_modules/.bin/tailwindcss"),
  [
    "-i", path.join(root, "src/popup/styles.css"),
    "-o", path.join(outDir, "popup/popup.css"),
    "--minify",
  ],
  { stdio: "inherit" },
);

cpSync(path.join(root, "src/popup/popup.html"), path.join(outDir, "popup/popup.html"));

const manifestTemplate = readFileSync(path.join(root, "manifest.template.json"), "utf-8");
// The extension may call exactly one other origin: its own backend. Listing it in
// host_permissions is what lets the service worker reach it without the
// backend enabling CORS for the whole web.
const backendMatch = `${new URL(backendUrl).origin}/*`;
// "match" is one match pattern or a list of them (e.g. every hosted demo site).
const targetMatches = Array.isArray(targetConfig.match) ? targetConfig.match : [targetConfig.match];
writeFileSync(
  path.join(outDir, "manifest.json"),
  manifestTemplate
    .replaceAll('"__TARGET_MATCH__"', targetMatches.map((m) => JSON.stringify(m)).join(", "))
    .replaceAll("__BACKEND_MATCH__", backendMatch),
);

console.log(`Built ${path.relative(root, outDir) || outDir}/ for ${targetConfig.domain} (backend: ${backendUrl})`);
