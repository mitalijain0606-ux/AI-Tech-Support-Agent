// Brightcart: a small online store with real, reproducible bugs, used to show that Operon can be
// installed on ANY website with one line. It knows nothing about Operon: like a store on a site
// builder, it has a "Custom code" setting where the owner pastes a snippet that is then rendered
// into the <head> of every page. That is where the Operon line goes, live, during the demo.
//
//   node demo-store/server.mjs [port]      (Render sets PORT)
//
// The custom code is kept in a cookie of the visitor's own browser (each visitor gets their own
// store), validated to be exactly one <script src="https://…"></script> tag with data-* attributes,
// and re-serialised with escaping: never pasted into the page as raw HTML.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" };
const CODE_COOKIE = "bc_head";
const BREAK_COOKIE = "bc_break";

export const PRODUCTS = [
  { sku: "BC-101", name: "Aurora Desk Lamp", price: 89, tag: "Lighting", hue: 38 },
  { sku: "BC-102", name: "Fold Linen Throw", price: 64, tag: "Textiles", hue: 160 },
  { sku: "BC-103", name: "Kettle No. 7", price: 120, tag: "Kitchen", hue: 12 },
  { sku: "BC-104", name: "Stoneware Mug Set", price: 42, tag: "Kitchen", hue: 205 },
  { sku: "BC-105", name: "Oak Wall Clock", price: 75, tag: "Decor", hue: 28 },
  { sku: "BC-106", name: "Cloud Floor Cushion", price: 58, tag: "Textiles", hue: 265 },
];

const escapeAttr = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Parses a pasted snippet. Accepts exactly one `<script src="…" data-…="…"></script>` (optionally
 * async/defer); returns a safe, re-serialised tag, or { error }.
 */
export function parseSnippet(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { error: "Paste the script tag first." };
  if (text.length > 1500) return { error: "That snippet is too long for a single script tag." };
  const m = /^<script\b([^>]*)>\s*<\/script>$/i.exec(text);
  if (!m) return { error: "Paste exactly one <script src=\"…\"></script> tag." };
  const attrs = {};
  const re = /\s+([a-zA-Z][a-zA-Z0-9-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let rest = m[1];
  let a;
  let consumed = "";
  while ((a = re.exec(rest))) {
    consumed += a[0];
    attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? "";
  }
  if (consumed.trim() !== rest.trim()) return { error: "The script tag has attributes this store can't read." };
  let src;
  try {
    src = new URL(attrs.src ?? "");
  } catch {
    return { error: "The script tag needs a full src URL (https://…)." };
  }
  const local = src.hostname === "localhost" || src.hostname === "127.0.0.1";
  if (src.protocol !== "https:" && !(local && src.protocol === "http:")) return { error: "Only https:// scripts can be added." };
  const parts = [`src="${escapeAttr(src.href)}"`];
  for (const [name, value] of Object.entries(attrs)) {
    if (name === "src") continue;
    if (name === "async" || name === "defer") parts.push(name);
    else if (name.startsWith("data-") && value.length <= 300) parts.push(`${name}="${escapeAttr(value)}"`);
    else if (name === "crossorigin" || name === "type") continue;
    else return { error: `The attribute "${name}" isn't allowed here.` };
  }
  return { tag: `<script ${parts.join(" ")}></script>`, host: src.host };
}

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
};

async function readBody(req, max = 8192) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > max) throw new Error("too large");
  }
  return body;
}

function cookieHeader(name, value, secure, maxAge = 60 * 60 * 24 * 7) {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${value ? maxAge : 0}; SameSite=Lax; HttpOnly${secure ? "; Secure" : ""}`;
}

export async function startStore({ port = 0, host = "127.0.0.1" } = {}) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const jar = cookies(req);
    const secure = req.headers["x-forwarded-proto"] === "https";
    try {
      if (url.pathname === "/health") return json(res, 200, { status: "ok" });
      if (url.pathname === "/api/products") return json(res, 200, { products: PRODUCTS });
      if (url.pathname === "/api/checkout" && req.method === "POST") {
        await readBody(req);
        if (jar[BREAK_COOKIE] === "payments") return json(res, 503, { error: "payment provider unavailable" });
        return json(res, 200, { order: `BC-${Date.now().toString(36).toUpperCase()}` });
      }
      if (url.pathname === "/api/custom-code") {
        if (req.method === "GET") {
          const parsed = jar[CODE_COOKIE] ? parseSnippet(jar[CODE_COOKIE]) : null;
          return json(res, 200, { installed: Boolean(parsed?.tag), tag: parsed?.tag ?? "", host: parsed?.host ?? "" });
        }
        if (req.method === "POST") {
          const body = JSON.parse((await readBody(req)) || "{}");
          if (!body.code) return json(res, 200, { installed: false }, { "set-cookie": cookieHeader(CODE_COOKIE, "", secure) });
          const parsed = parseSnippet(body.code);
          if (parsed.error) return json(res, 400, { error: parsed.error });
          return json(res, 200, { installed: true, tag: parsed.tag, host: parsed.host }, { "set-cookie": cookieHeader(CODE_COOKIE, body.code.trim(), secure) });
        }
      }
      if (url.pathname === "/api/demo" && req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        const value = body.payments === "down" ? "payments" : "";
        return json(res, 200, { payments: value ? "down" : "up" }, { "set-cookie": cookieHeader(BREAK_COOKIE, value, secure) });
      }
      if (url.pathname === "/api/demo") return json(res, 200, { payments: jar[BREAK_COOKIE] === "payments" ? "down" : "up" });

      const page = url.pathname === "/" || url.pathname === "/admin" || url.pathname === "/cart" ? "index.html" : url.pathname.slice(1);
      if (!/^[a-z0-9-]+\.(html|js|css|svg)$/.test(page)) return json(res, 404, { error: "not found" });
      let body = await readFile(path.join(PUBLIC, page), "utf-8");
      if (page === "index.html") {
        // The site builder's "custom code" slot: the owner's snippet, first thing in <head>.
        const parsed = jar[CODE_COOKIE] ? parseSnippet(jar[CODE_COOKIE]) : null;
        body = body.replace("<!--custom-code-->", parsed?.tag ? `<!-- Custom code (Settings → Custom code) -->\n  ${parsed.tag}` : "");
      }
      res.writeHead(200, { "content-type": TYPES[path.extname(page)] ?? "text/plain", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(body);
    } catch {
      json(res, 400, { error: "bad request" });
    }
  });
  await new Promise((r) => server.listen(port, host, r));
  return { url: `http://${host}:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || process.argv[2] || 4400);
  const store = await startStore({ port, host: process.env.PORT ? "0.0.0.0" : "127.0.0.1" });
  console.log(`Brightcart on ${process.env.PORT ? `:${port}` : store.url}`);
}
