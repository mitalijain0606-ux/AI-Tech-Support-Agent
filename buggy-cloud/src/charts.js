// Small SVG charts for NexaDesk, built from the app's own data (no library, no markup parsing).
// Every chart is decorative-plus: the same numbers are also shown as text next to it.
const SVG = "http://www.w3.org/2000/svg";
const node = (tag, attrs = {}) => {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
};
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return n;
};

export const PALETTE = ["#6d5efc", "#22d3ee", "#ec4899", "#f59e0b", "#10b981", "#a855f7"];

/** A donut of `segments` ({label, value, color}) with a big number in the middle. */
export function donut(segments, { center = "", caption = "", size = 132 } = {}) {
  const total = segments.reduce((s, x) => s + x.value, 0) || 1;
  const r = 15.9155; // circumference 100
  const svg = node("svg", { viewBox: "0 0 42 42", width: size, height: size, class: "chart-donut", role: "img", "aria-label": segments.map((s) => `${s.label}: ${s.value}`).join(", ") });
  svg.append(node("circle", { cx: 21, cy: 21, r, fill: "none", stroke: "#eef0f6", "stroke-width": 5.5 }));
  let offset = 25;
  segments.forEach((s, i) => {
    const pct = (s.value / total) * 100;
    if (!pct) return;
    const arc = node("circle", { cx: 21, cy: 21, r, fill: "none", stroke: s.color, "stroke-width": 5.5, "stroke-dasharray": `${Math.max(0, pct - 1.2)} ${100 - Math.max(0, pct - 1.2)}`, "stroke-dashoffset": offset, "stroke-linecap": "round", class: "arc" });
    arc.style.animationDelay = `${i * 0.12}s`;
    svg.append(arc);
    offset -= pct;
  });
  const wrap = el("div", { className: "donut" }, svg, el("div", { className: "donut-center" }, el("strong", { textContent: center }), el("span", { textContent: caption })));
  const legend = el("ul", { className: "legend" }, ...segments.map((s) => {
    const dot = el("i");
    dot.style.background = s.color;
    return el("div", { className: "legend-item" }, dot, el("span", { textContent: s.label }), el("b", { textContent: String(s.value) }));
  }));
  return el("div", { className: "donut-row" }, wrap, el("div", { className: "legend" }, ...legend.childNodes));
}

/** Horizontal bars: items {label, value, display, color}. */
export function bars(items) {
  const max = Math.max(...items.map((i) => i.value), 1);
  return el("div", { className: "hbars" }, ...items.map((it, i) => {
    const fill = el("span", { className: "hbar-fill" });
    fill.style.width = `${(it.value / max) * 100}%`;
    fill.style.background = `linear-gradient(90deg, ${it.color}, ${it.color2 ?? it.color})`;
    fill.style.animationDelay = `${i * 0.1}s`;
    return el("div", { className: "hbar" }, el("div", { className: "hbar-head" }, el("span", { textContent: it.label }), el("b", { textContent: it.display ?? String(it.value) })), el("div", { className: "hbar-track" }, fill));
  }));
}

/** A progress ring with the percentage in the middle. */
export function ring(pct, color, label) {
  const r = 15.9155;
  const svg = node("svg", { viewBox: "0 0 42 42", width: 76, height: 76, class: "chart-ring", "aria-hidden": "true" });
  svg.append(node("circle", { cx: 21, cy: 21, r, fill: "none", stroke: "#eef0f6", "stroke-width": 4 }),
    node("circle", { cx: 21, cy: 21, r, fill: "none", stroke: color, "stroke-width": 4, "stroke-linecap": "round", "stroke-dasharray": `${pct} ${100 - pct}`, "stroke-dashoffset": 25, class: "arc" }));
  return el("div", { className: "ring" }, el("div", { className: "ring-svg" }, svg, el("strong", { textContent: `${pct}%` })), el("span", { textContent: label }));
}
