// Operon "Get started": create a site key, show the one-line snippet, and turn green when the
// snippet loads on a website (the embed reports itself to /api/embed/hello). Everything is built
// with textContent; the key is kept in this tab's sessionStorage only, so a reload keeps it.
(() => {
  const $ = (id) => document.getElementById(id);
  const origin = location.origin;
  const STORE = "operon.getStarted.key";
  let key = null;
  let tab = "html";
  let poll = null;

  const store = (() => {
    try {
      return window.sessionStorage;
    } catch {
      return null;
    }
  })();

  function snippet() {
    const k = key?.key ?? "opk_your_site_key";
    const tag = `<script src="${origin}/embed/operon.js" data-key="${k}"></script>`;
    if (tab === "react") {
      return [
        "// Next.js: app/layout.tsx (or pages/_document.tsx)",
        "<head>",
        `  <script src="${origin}/embed/operon.js" data-key="${k}" />`,
        "</head>",
        "",
        "// Any other React app: public/index.html, first line of <head>",
        tag,
      ].join("\n");
    }
    return tag;
  }

  function renderSnippet() {
    $("snippet").textContent = snippet();
    $("builder-note").hidden = tab !== "builder";
    for (const b of document.querySelectorAll(".tab")) {
      const on = b.dataset.tab === tab;
      b.classList.toggle("on", on);
      b.setAttribute("aria-selected", String(on));
    }
  }

  function renderKey() {
    $("key-box").hidden = !key;
    if (!key) return;
    $("key-value").textContent = key.key;
    $("key-expiry").textContent = `Expires ${new Date(key.expires_at).toLocaleString()}`;
    $("create-key").textContent = "Create another key";
  }

  function setLive(state, text) {
    $("live").className = `live ${state}`;
    $("live-text").textContent = text;
  }

  async function checkLive() {
    if (!key) return;
    try {
      const res = await fetch("/api/embed/status", { headers: { Authorization: `Bearer ${key.key}` }, cache: "no-store" });
      if (res.status === 401) {
        setLive("waiting", "This site key has expired. Create a new one.");
        return stopPolling();
      }
      if (!res.ok) return;
      const s = await res.json();
      if (s.installed) {
        setLive("ok", `Operon is live on ${s.host}${s.title ? ` (“${s.title}”)` : ""}. Open its “Need help?” button.`);
        stopPolling(15000);
      }
    } catch {
      /* offline for a moment: keep listening */
    }
  }

  function stopPolling(slowMs) {
    clearInterval(poll);
    poll = slowMs ? setInterval(checkLive, slowMs) : null;
  }

  function startPolling() {
    clearInterval(poll);
    setLive("listening", "Listening… paste the line into a site and open it.");
    checkLive();
    poll = setInterval(checkLive, 2500);
  }

  $("create-key").addEventListener("click", async () => {
    const btn = $("create-key");
    btn.disabled = true;
    $("key-message").textContent = "Creating…";
    try {
      const res = await fetch("/api/public/site-keys", { method: "POST" });
      if (res.status === 429) throw new Error("Too many keys were requested just now. Wait a minute and try again.");
      if (!res.ok) throw new Error("Couldn't create a key right now. Try again in a moment.");
      key = await res.json();
      store?.setItem(STORE, JSON.stringify(key));
      $("key-message").textContent = "Your key is in the snippet below.";
      renderKey();
      renderSnippet();
      startPolling();
    } catch (err) {
      $("key-message").textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  for (const b of document.querySelectorAll(".tab")) {
    b.addEventListener("click", () => {
      tab = b.dataset.tab;
      renderSnippet();
    });
  }

  $("copy").addEventListener("click", async () => {
    const text = tab === "react" ? snippet() : `<script src="${origin}/embed/operon.js" data-key="${key?.key ?? "opk_your_site_key"}"></script>`;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const r = document.createRange();
      r.selectNodeContents($("snippet"));
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
    }
    const c = $("copy");
    c.textContent = "Copied";
    c.classList.add("done");
    setTimeout(() => {
      c.textContent = "Copy";
      c.classList.remove("done");
    }, 1800);
  });

  fetch("/api/public/info", { cache: "no-store" })
    .then((r) => r.json())
    .then((info) => {
      $("ttl").textContent = String(info.site_key_ttl_hours ?? 24);
      $("demo-site").href = `${String(info.demo_site_url).replace(/\/+$/, "")}/admin`;
      $("ext-download").href = info.extension_download_url;
      if (!info.site_keys) {
        $("create-key").disabled = true;
        $("key-message").textContent = "Site keys are switched off on this server.";
      }
    })
    .catch(() => {});

  try {
    const saved = JSON.parse(store?.getItem(STORE) ?? "null");
    if (saved?.key && new Date(saved.expires_at) > new Date()) key = saved;
  } catch {
    /* ignore a bad saved value */
  }
  renderKey();
  renderSnippet();
  if (key) startPolling();
})();
