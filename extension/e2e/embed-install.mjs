// The one-line install, end to end, in a real browser against the real backend process:
//   Get started page → create a site key → paste the line into Brightcart's "Custom code" →
//   the page turns "live" → Operon's widget finds the corrupted cart → approve → the backend
//   verifies (via the hidden re-check frame) → after a reload the store works.
// Then: a payment outage is escalated with a ticket (nothing runs), and a key of an ordinary
// tenant is refused on a website that is not allowed (403), while the site key works from anywhere.
// The backend runs with NO CORS_ALLOW_ORIGINS: the store's origin is not configured anywhere.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { chromium } from "playwright-core";
import { startStore } from "../../demo-store/server.mjs";
import { REPO_ROOT, startBackend } from "./lib/harness.mjs";

execFileSync(process.execPath, [path.join(REPO_ROOT, "sdk/scripts/build-embed.mjs")], { stdio: "ignore" });
const backend = await startBackend({ env: { EMBEDDING_RETRY_COOLDOWN_SECONDS: "3600" } });
const store = await startStore();
console.log(`backend ${backend.url} · Brightcart ${store.url} (no CORS configured for it)\n`);

const browser = await chromium.launch(process.env.OPERON_CHROMIUM ? { executablePath: process.env.OPERON_CHROMIUM } : {});
const panelState = (page) => page.evaluate(() => document.querySelector("operon-widget")?.shadowRoot?.querySelector("#operon-panel")?.dataset.state ?? null);
const settled = (page) =>
  page.waitForFunction(() => {
    const s = document.querySelector("operon-widget")?.shadowRoot?.querySelector("#operon-panel")?.dataset.state;
    return s && s !== "working";
  }, null, { timeout: 180_000 });
let failures = 0;
async function step(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures++;
    console.log(`  ✗ ${name}\n    ${String(err?.stack ?? err).split("\n").slice(0, 4).join("\n    ")}`);
  }
}

try {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  const gs = await ctx.newPage();
  const page = await ctx.newPage();
  let snippet = "";
  let sessionId = "";

  await step("Get started hands out a site key and the one-line snippet", async () => {
    await gs.goto(`${backend.url}/get-started`);
    await gs.click("#create-key");
    await gs.waitForSelector("#key-box:not([hidden])");
    snippet = (await gs.textContent("#snippet")).trim();
    assert.match(snippet, /^<script src="http:\/\/localhost:\d+\/embed\/operon\.js" data-key="opk_[\w-]+"><\/script>$/);
    assert.match(await gs.textContent("#live-text"), /Listening/);
  });

  await step("Brightcart is broken before anything is installed", async () => {
    await page.goto(store.url);
    await page.waitForSelector("#cart-error");
    assert.equal(await page.locator("operon-widget").count(), 0);
  });

  await step("pasting the line into Custom code installs Operon and Get started turns live", async () => {
    await page.goto(`${store.url}/admin`);
    await page.fill("#custom-code", snippet);
    await page.click("#save-code");
    await page.waitForURL(/published=1/);
    await page.waitForFunction(() => window.Operon && document.querySelector("operon-widget")?.shadowRoot?.querySelector("#operon-launcher"));
    await gs.waitForSelector("#live.ok", { timeout: 15_000 });
    assert.match(await gs.textContent("#live-text"), /live on 127\.0\.0\.1:\d+ \(“Brightcart/);
  });

  await step("the widget lives in a Shadow DOM: the store's CSS and Operon's do not mix", async () => {
    assert.equal(await page.evaluate(() => document.querySelectorAll(".op-panel, #operon-panel").length), 0);
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).fontFamily.includes("Inter")), true);
  });

  await step("the hidden re-check frame reports the page's real errors", async () => {
    const got = await page.evaluate(() => new Promise((resolve) => {
      const seen = [];
      addEventListener("message", (e) => {
        if (e.data?.operonProbe !== "e2e") return;
        seen.push(e.data);
        if (e.data.kind === "settled") resolve(seen);
      });
      const f = Object.assign(document.createElement("iframe"), { name: "operon-probe:e2e", src: location.href });
      f.style.display = "none";
      document.body.append(f);
      setTimeout(() => resolve(seen), 10_000);
    }));
    assert.ok(got.some((m) => m.kind === "console" && /Could not read the saved cart: SyntaxError/.test(m.text)), JSON.stringify(got));
  });

  await step("Operon diagnoses the corrupted cart and proposes clearing exactly that key", async () => {
    await page.evaluate(() => window.Operon.open());
    const w = page.locator("operon-widget");
    await w.locator("#operon-issue").fill("My cart won't load and checkout is unavailable");
    await w.locator("#operon-diagnose").click();
    await settled(page);
    assert.equal(await panelState(page), "proposal");
    sessionId = await page.evaluate(() => document.querySelector("operon-widget").shadowRoot.querySelector("#operon-panel").dataset.session);
    assert.match(await w.locator("#operon-detail").innerText(), /clear_storage_key \{"key":"brightcart_cart"\}/);
  });

  await step("approving runs the fix and the BACKEND verifies it", async () => {
    const w = page.locator("operon-widget");
    await w.locator("#operon-approve").click();
    await settled(page);
    assert.equal(await panelState(page), "resolved");
    const key = snippet.match(/data-key="([^"]+)"/)[1];
    const s = await backend.session(sessionId, key);
    assert.equal(s.resolution_state, "resolved");
    assert.equal(s.verification_state?.outcome, "passed");
    assert.equal(await page.evaluate(() => localStorage.getItem("brightcart_cart")), null);
  });

  await step("after “Reload page to see the fix” the store works and the widget says so", async () => {
    await page.locator("operon-widget").locator("#operon-reload").click();
    await page.waitForLoadState("load");
    await page.waitForFunction(() => document.querySelector("operon-widget")?.shadowRoot?.querySelector("#operon-panel")?.dataset.state === "resolved");
    assert.equal(await page.locator("#cart-error").count(), 0);
  });

  await step("a payment outage is escalated with a ticket and nothing is run", async () => {
    await page.evaluate(() => localStorage.setItem("brightcart_cart", JSON.stringify({ items: [{ sku: "BC-103", qty: 1 }] })));
    await page.evaluate(() => fetch("/api/demo", { method: "POST", body: JSON.stringify({ payments: "down" }) }));
    await page.goto(`${store.url}/cart`);
    await page.click("#checkout");
    await page.waitForSelector("#checkout-message");
    await page.evaluate(() => window.Operon.open());
    const w = page.locator("operon-widget");
    await w.locator("#operon-new").click().catch(() => {});
    await w.locator("#operon-issue").fill("Checkout says payment failed");
    await w.locator("#operon-diagnose").click();
    await settled(page);
    assert.equal(await panelState(page), "escalated");
    assert.match(await w.locator("#operon-ticket").innerText(), /^tkt_[0-9a-f]+$/);
  });

  await step("a key of an ordinary tenant is refused from a website that is not allowed", async () => {
    const res = await page.evaluate(async ({ url, token }) => {
      const r = await fetch(`${url}/api/sessions`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ user_issue: "x", provider_capabilities: ["inspect_page"] }) });
      return r.status;
    }, { url: backend.url, token: backend.tokens.user });
    assert.equal(res, 403);
  });
} finally {
  await browser.close();
  await store.close();
  backend.stop();
}

console.log(failures ? `\n${failures} step(s) failed` : "\nAll embed-install steps passed");
process.exit(failures ? 1 : 0);
