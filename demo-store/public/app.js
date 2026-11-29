// Brightcart's storefront. Deliberately ordinary code with ordinary bugs; it knows nothing about Operon.
//
// Bug 1 (fixable in the browser): the saved cart in localStorage ("brightcart_cart") is truncated
//   JSON, as if a write was cut off. Reading it throws a SyntaxError: the cart, the cart count and
//   checkout all break. A first visit starts in this state (see seed()).
// Bug 2 (not fixable in the browser): with payments switched off in Settings → Demo tools, the
//   checkout API answers 503. Only the store's team can fix that.

const CART_KEY = "brightcart_cart";
const PREFS_KEY = "brightcart_prefs";
const SEEDED_KEY = "brightcart_seeded";
const BROKEN_CART = '{"items":[{"sku":"BC-103","qty":1},{"sku":"BC-104","qty":2},{"sku":"BC-1';

const app = document.getElementById("app");
const money = (n) => `$${n.toFixed(2)}`;
const h = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return node;
};
const swatch = (hue) => `linear-gradient(145deg, hsl(${hue} 70% 82%), hsl(${hue + 25} 55% 62%))`;

function seed() {
  if (localStorage.getItem(SEEDED_KEY)) return;
  localStorage.setItem(PREFS_KEY, JSON.stringify({ currency: "USD", newsletter: true }));
  localStorage.setItem(CART_KEY, BROKEN_CART);
  localStorage.setItem(SEEDED_KEY, JSON.stringify({ at: new Date().toISOString().slice(0, 10) }));
}

// The bug: no guard around JSON.parse.
function readCart() {
  const raw = localStorage.getItem(CART_KEY);
  if (raw === null) return { items: [] };
  return JSON.parse(raw);
}
function writeCart(cart) {
  localStorage.setItem(CART_KEY, JSON.stringify(cart));
}

let products = [];
let cartError = null;
let cart = { items: [] };
let checkoutMessage = null;

function loadCart() {
  try {
    cart = readCart();
    cartError = null;
  } catch (err) {
    cartError = err;
    cart = { items: [] };
    console.error("[Brightcart] Could not read the saved cart:", err);
  }
}

function toast(text) {
  document.querySelector(".toast")?.remove();
  const t = h("div", { className: "toast", textContent: text });
  document.body.append(t);
  setTimeout(() => t.remove(), 2600);
}

function addToCart(sku) {
  try {
    const current = readCart();
    const line = current.items.find((i) => i.sku === sku);
    if (line) line.qty += 1;
    else current.items.push({ sku, qty: 1 });
    writeCart(current);
    loadCart();
    toast("Added to your cart");
    render();
  } catch (err) {
    console.error("[Brightcart] Could not update the cart:", err);
    toast("Sorry, we couldn't update your cart.");
  }
}

function count() {
  return cart.items.reduce((n, i) => n + i.qty, 0);
}

function header(route) {
  const countBadge = h("span", { className: `count${cartError ? " bad" : ""}`, textContent: cartError ? "!" : String(count()) });
  const link = (href, text) => {
    const a = h("a", { href, textContent: text, className: route === href ? "on" : "" });
    return a;
  };
  return h("div", {},
    h("div", { className: "announce", textContent: "Free shipping on orders over $100 · 30-day returns" }),
    h("header", { className: "top" }, h("div", { className: "bar" },
      h("a", { className: "logo", href: "/" }, h("img", { src: "/favicon.svg", alt: "" }), "Brightcart"),
      h("nav", { className: "links" }, link("/", "Shop"), h("a", { href: "/#new", textContent: "New in" }), h("a", { href: "/#journal", textContent: "Journal" })),
      h("span", { className: "spacer" }),
      h("a", { className: "admin-link", href: "/admin", textContent: "Store settings" }),
      h("a", { className: "cart-btn", href: "/cart", id: "cart-link" }, "Cart", countBadge))));
}

function cartAlert() {
  if (!cartError) return null;
  return h("div", { className: "alert", id: "cart-error", role: "alert" },
    h("span", { className: "ico", textContent: "!" }),
    h("div", {}, h("strong", { textContent: "We couldn't load your cart." }), h("p", { textContent: "Checkout is unavailable right now. Refreshing the page doesn't help." })));
}

function shopPage() {
  const grid = h("div", { className: "grid", id: "products" }, ...products.map((p) => {
    const btn = h("button", { className: "btn dark small", type: "button", textContent: "Add to cart" });
    btn.addEventListener("click", () => addToCart(p.sku));
    const pic = h("div", { className: "pic" }, h("span", { className: "tag", textContent: p.tag }));
    pic.style.background = swatch(p.hue);
    return h("article", { className: "card" }, pic, h("div", { className: "info" }, h("div", { className: "row" }, h("h3", { textContent: p.name }), h("span", { className: "price", textContent: money(p.price) })), btn));
  }));
  return h("main", {},
    cartAlert(),
    h("section", { className: "hero" },
      h("div", {}, h("h1", { textContent: "Objects for slow mornings." }), h("p", { textContent: "Small-batch homeware from independent makers. Designed to be used every day and kept for years." }), h("a", { className: "btn primary", href: "#products", textContent: "Shop the collection" })),
      h("div", { className: "art" })),
    h("div", { className: "section-head" }, h("h2", { textContent: "Bestsellers" }), h("span", { textContent: `${products.length} products` })),
    grid);
}

function cartPage() {
  const lines = cart.items.map((i) => ({ ...i, product: products.find((p) => p.sku === i.sku) })).filter((l) => l.product);
  const subtotal = lines.reduce((n, l) => n + l.product.price * l.qty, 0);
  const checkout = h("button", { className: "btn primary", type: "button", id: "checkout", textContent: "Checkout", disabled: Boolean(cartError) || lines.length === 0 });
  checkout.style.width = "100%";
  checkout.addEventListener("click", async () => {
    checkout.disabled = true;
    try {
      const res = await fetch("/api/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items: cart.items }) });
      if (!res.ok) throw new Error(`Checkout failed: the payment service answered ${res.status}`);
      const { order } = await res.json();
      writeCart({ items: [] });
      loadCart();
      checkoutMessage = { ok: true, text: `Order ${order} is confirmed. Thank you!` };
    } catch (err) {
      console.error("[Brightcart]", err);
      checkoutMessage = { ok: false, text: "Payment failed. Your card was not charged; please try again later." };
    }
    render();
  });
  const message = checkoutMessage
    ? h("div", { className: `alert${checkoutMessage.ok ? " ok" : ""}`, id: "checkout-message" }, h("span", { className: "ico", textContent: checkoutMessage.ok ? "✓" : "!" }), h("div", {}, h("strong", { textContent: checkoutMessage.ok ? "Order placed" : "Payment failed" }), h("p", { textContent: checkoutMessage.text })))
    : null;
  checkoutMessage = null;
  const list = cartError
    ? h("div", { className: "empty" }, "Your cart can't be shown.")
    : lines.length
      ? h("div", {}, ...lines.map((l) => {
          const sw = h("span", { className: "sw" });
          sw.style.background = swatch(l.product.hue);
          return h("div", { className: "line" }, sw, h("div", { className: "grow" }, h("strong", { textContent: l.product.name }), h("div", { className: "muted", textContent: `Qty ${l.qty}` })), h("strong", { textContent: money(l.product.price * l.qty) }));
        }))
      : h("div", { className: "empty" }, "Your cart is empty. ", h("a", { href: "/", textContent: "Continue shopping" }));
  return h("main", {}, cartAlert(), message,
    h("div", { className: "section-head" }, h("h2", { textContent: "Your cart" }), h("span", { textContent: cartError ? "" : `${count()} item${count() === 1 ? "" : "s"}` })),
    h("div", { className: "cart-layout" },
      h("section", { className: "panel" }, list),
      h("aside", { className: "panel" }, h("div", { className: "sum" }, h("span", { textContent: "Subtotal" }), h("span", { textContent: cartError ? "—" : money(subtotal) })), h("div", { className: "sum" }, h("span", { textContent: "Shipping" }), h("span", { textContent: subtotal >= 100 || !subtotal ? "Free" : money(8) })), h("div", { className: "sum total" }, h("span", { textContent: "Total" }), h("span", { textContent: cartError ? "—" : money(subtotal + (subtotal >= 100 || !subtotal ? 0 : 8)) })), h("div", { style: "margin-top:16px" }, checkout))));
}

async function adminPage() {
  const state = await fetch("/api/custom-code", { cache: "no-store" }).then((r) => r.json()).catch(() => ({ installed: false }));
  const demo = await fetch("/api/demo", { cache: "no-store" }).then((r) => r.json()).catch(() => ({ payments: "up" }));
  const box = h("textarea", { className: "code-box", id: "custom-code", spellcheck: false, placeholder: '<script src="https://…" data-key="…"></script>' });
  const err = h("span", { className: "err", id: "custom-code-error" });
  const save = h("button", { className: "btn primary", type: "button", id: "save-code", textContent: "Save and publish" });
  const remove = h("button", { className: "btn", type: "button", id: "remove-code", textContent: "Remove", hidden: !state.installed });
  save.addEventListener("click", async () => {
    err.textContent = "";
    const res = await fetch("/api/custom-code", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: box.value }) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) return (err.textContent = out.error ?? "That code couldn't be saved.");
    location.href = "/?published=1";
  });
  remove.addEventListener("click", async () => {
    await fetch("/api/custom-code", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "" }) });
    location.reload();
  });
  const breakCart = h("button", { className: "btn small", type: "button", id: "break-cart", textContent: "Corrupt the saved cart" });
  breakCart.addEventListener("click", () => {
    localStorage.setItem(CART_KEY, BROKEN_CART);
    location.href = "/";
  });
  const payments = h("button", { className: "btn small", type: "button", id: "toggle-payments", textContent: demo.payments === "down" ? "Bring payments back online" : "Take payments offline" });
  payments.addEventListener("click", async () => {
    await fetch("/api/demo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payments: demo.payments === "down" ? "up" : "down" }) });
    location.reload();
  });
  const resetAll = h("button", { className: "btn small", type: "button", id: "reset-store", textContent: "Reset this store" });
  resetAll.addEventListener("click", async () => {
    for (const k of [CART_KEY, PREFS_KEY, SEEDED_KEY]) localStorage.removeItem(k);
    await fetch("/api/demo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payments: "up" }) });
    location.href = "/";
  });
  return h("main", {}, h("div", { className: "admin" },
    h("nav", { className: "side" }, h("span", { textContent: "General" }), h("span", { textContent: "Payments" }), h("span", { textContent: "Shipping" }), h("span", { className: "on", textContent: "Custom code" }), h("span", { textContent: "Domains" })),
    h("div", {},
      h("h1", { textContent: "Custom code" }),
      h("p", { className: "lead", textContent: "Add a third-party script to the <head> of every page of your store, like analytics, chat or support tools. Paste the snippet the tool gives you." }),
      h("section", { className: "panel" },
        h("label", { htmlFor: "custom-code", style: "display:block;font-weight:600;margin-bottom:8px", textContent: "Code in <head>" }),
        box,
        h("div", { className: "actions" }, save, remove, err),
        state.installed ? h("div", { className: "installed", id: "custom-code-installed" }, h("strong", { textContent: "Live on every page:" }), h("code", { textContent: state.tag })) : null),
      h("section", { className: "panel demo-tools" },
        h("h2", { textContent: "Demo tools" }),
        h("p", { className: "muted", textContent: `Break the store on purpose to try a support tool on it. Payments are ${demo.payments === "down" ? "OFFLINE (checkout answers 503)" : "online"}.` }),
        h("div", { className: "actions" }, breakCart, payments, resetAll)))));
}

async function render() {
  const route = location.pathname;
  const page = route === "/cart" ? cartPage() : route === "/admin" ? await adminPage() : shopPage();
  const published = new URLSearchParams(location.search).get("published") === "1" && route === "/"
    ? h("div", { className: "alert ok", id: "published" }, h("span", { className: "ico", textContent: "✓" }), h("div", {}, h("strong", { textContent: "Custom code published" }), h("p", { textContent: "It now runs in the <head> of every page of your store." })))
    : null;
  if (published) page.prepend(published);
  app.replaceChildren(header(route), page, h("footer", { textContent: "© 2026 Brightcart Homeware Ltd · A demo store for trying support tools on a real, broken site." }));
}

// Re-runs the code path that reads the cart: a support tool can call this after a fix.
window.brightcartReload = () => {
  loadCart();
  return render();
};

seed();
products = await fetch("/api/products").then((r) => r.json()).then((b) => b.products).catch(() => []);
loadCart();
await render();
