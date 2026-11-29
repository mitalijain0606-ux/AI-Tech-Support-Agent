import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSnippet, startStore } from "../server.mjs";

const OPERON = '<script src="https://operon-backend.example/embed/operon.js" data-key="opk_abc123"></script>';

test("accepts exactly one https script tag with data attributes, re-serialised", () => {
  const out = parseSnippet(`  ${OPERON}\n`);
  assert.equal(out.tag, OPERON);
  assert.equal(out.host, "operon-backend.example");
  assert.ok(parseSnippet('<script async src="http://localhost:8000/embed/operon.js" data-key="k"></script>').tag);
});

test("refuses anything that is not a single, plain script tag", () => {
  for (const bad of [
    "",
    "<script>alert(1)</script>",
    '<script src="http://evil.example/x.js"></script>',
    '<script src="javascript:alert(1)"></script>',
    `${OPERON}${OPERON}`,
    '<script src="https://a.example/x.js" onload="alert(1)"></script>',
    '<img src=x onerror=alert(1)>',
    '<script src="https://a.example/x.js" data-x="a"b></script>',
  ]) assert.ok(parseSnippet(bad).error, bad);
});

test("escapes attribute values", () => {
  const out = parseSnippet(`<script src="https://a.example/x.js" data-k='a" onload="x&y'></script>`);
  assert.equal(out.tag, '<script src="https://a.example/x.js" data-k="a&quot; onload=&quot;x&amp;y"></script>');
  assert.ok(parseSnippet(`<script src="https://a.example/x.js" data-k='a"><img src=x onerror=1>'></script>`).error);
});

test("serves the store, renders saved custom code into <head>, and fails checkout only on demand", async () => {
  const store = await startStore();
  try {
    const plain = await (await fetch(store.url)).text();
    assert.ok(!plain.includes("operon.js"));
    const save = await fetch(`${store.url}/api/custom-code`, { method: "POST", body: JSON.stringify({ code: OPERON }) });
    assert.equal(save.status, 200);
    const cookie = save.headers.get("set-cookie").split(";")[0];
    const page = await (await fetch(store.url, { headers: { cookie } })).text();
    assert.ok(page.indexOf(OPERON) > -1 && page.indexOf(OPERON) < page.indexOf("<title>"), "snippet comes first in <head>");
    assert.equal((await fetch(`${store.url}/api/custom-code`, { method: "POST", body: JSON.stringify({ code: "<script>x</script>" }) })).status, 400);
    assert.equal((await fetch(`${store.url}/api/checkout`, { method: "POST", body: "{}" })).status, 200);
    assert.equal((await fetch(`${store.url}/api/checkout`, { method: "POST", body: "{}", headers: { cookie: "bc_break=payments" } })).status, 503);
    assert.equal((await fetch(`${store.url}/../server.mjs`)).status, 404);
    assert.equal((await fetch(`${store.url}/health`)).status, 200);
  } finally {
    await store.close();
  }
});
