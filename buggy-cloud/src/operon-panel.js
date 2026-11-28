// NexaDesk's Operon support widget, built on the Operon SDK (sdk/operon-sdk.js). The SDK does
// the work — evidence collection, the backend investigation, policy, approval, execution and the
// backend's verification; this file is only the interface around it.
//
// Honesty rules this widget follows:
//   - every status shown comes from the backend's actual answer or the SDK's real progress events;
//   - "Resolved" only after the BACKEND verified the fix; a fix that ran but was not verified is
//     shown as not confirmed;
//   - a ticket number is shown only when the backend returned one.
// Everything that came from the backend or the model is untrusted text and is only ever set with
// textContent. The panel appears only when the server provides /operon-config.json (local testing;
// 204 otherwise); a real deployment would obtain a short-lived token from the site's own backend.
//
// Test/automation contract (kept stable): #operon-panel[data-ready|data-state|data-session|
// data-progress], #operon-diagnose, #operon-approve, #operon-reject, #operon-status, #operon-detail.
import { init } from "/sdk/operon-sdk.js";
import { activeBug } from "./activate.js";
import { PREFS_KEY, SEARCH_KEY, SETTINGS_KEY } from "./bugs.js";
import { resetPreference } from "./prefs.js";
import { recordOutcome } from "./scenarios.js";

const SESSION_KEY = "operon.session.nexadesk"; // the session id only — never evidence or tokens
const DEFAULT_ISSUE = "Something is wrong on this page.";
const SUGGESTIONS = ["Dates are missing and an error banner appears", "The project list never loads", "Project search is unavailable", "I'm shown as signed out"];

// Operon's mark (an orbit around a core), built as static SVG nodes — no markup parsing.
const SVG_NS = "http://www.w3.org/2000/svg";
function logoMark() {
  const node = (tag, attrs) => {
    const n = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    return n;
  };
  const svg = node("svg", { viewBox: "0 0 32 32", fill: "none", "aria-hidden": "true" });
  const grad = node("linearGradient", { id: "op-mark-grad", x1: "4", y1: "4", x2: "28", y2: "28", gradientUnits: "userSpaceOnUse" });
  grad.append(node("stop", { "stop-color": "#a5b4fc" }), node("stop", { offset: "0.55", "stop-color": "#8b5cf6" }), node("stop", { offset: "1", "stop-color": "#22d3ee" }));
  const defs = node("defs", {});
  defs.append(grad);
  svg.append(
    defs,
    node("circle", { cx: "16", cy: "16", r: "10.5", stroke: "url(#op-mark-grad)", "stroke-width": "2.6" }),
    node("ellipse", { cx: "16", cy: "16", rx: "14", ry: "5.2", transform: "rotate(-32 16 16)", stroke: "#fff", "stroke-opacity": ".55", "stroke-width": "1.2" }),
    node("circle", { cx: "16", cy: "16", r: "3.4", fill: "#fff" }),
    node("circle", { cx: "27.4", cy: "9.2", r: "1.7", fill: "#22d3ee" }),
  );
  return svg;
}

const svgNode = (tag, attrs = {}) => {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
};

// Confidence as an animated ring gauge plus bars for what it rests on — all from the backend's session.
function confidenceViz(session, proposal) {
  const pct = Math.max(0, Math.min(100, Math.round((Number(session?.confidence) || 0) * 100)));
  const r = 18, c = 2 * Math.PI * r;
  const gauge = svgNode("svg", { viewBox: "0 0 44 44", class: "op-gauge", "aria-hidden": "true" });
  const defs = svgNode("defs");
  const grad = svgNode("linearGradient", { id: "op-gauge-grad", x1: "0", y1: "0", x2: "1", y2: "1" });
  grad.append(svgNode("stop", { offset: "0", "stop-color": "#22d3ee" }), svgNode("stop", { offset: "1", "stop-color": pct >= 75 ? "#10b981" : pct >= 50 ? "#6d5efc" : "#f59e0b" }));
  defs.append(grad);
  gauge.append(defs, svgNode("circle", { cx: 22, cy: 22, r, fill: "none", stroke: "#eef0f6", "stroke-width": 5 }),
    svgNode("circle", { class: "val", cx: 22, cy: 22, r, fill: "none", stroke: "url(#op-gauge-grad)", "stroke-width": 5, "stroke-linecap": "round", "stroke-dasharray": c.toFixed(1), "stroke-dashoffset": (c * (1 - pct / 100)).toFixed(1) }));
  const ev = Array.isArray(proposal?.evidence_ids) ? proposal.evidence_ids.length : 0;
  const kb = Array.isArray(session?.knowledge_references) ? session.knowledge_references.length : 0;
  const cyc = Number(session?.investigation_cycle) || 1;
  const max = Math.max(ev, kb, cyc, 1);
  const bar = (label, value, kind) => {
    const fill = el("span", { className: `op-stat-fill ${kind}` });
    fill.style.width = value ? `${Math.max(8, (value / max) * 100)}%` : "0";
    return el("div", { className: "op-stat" }, el("span", { className: "op-stat-label", textContent: label }), el("span", { className: "op-stat-track" }, fill), el("span", { className: "op-stat-val", textContent: String(value) }));
  };
  return el("div", { className: "op-viz", id: "operon-confidence" },
    el("div", { className: "op-gauge-wrap" }, gauge, el("span", { className: "op-gauge-num", textContent: `${pct}%` })),
    el("div", { className: "op-stats" }, el("p", { className: "op-stats-head", textContent: "Confidence · based on" }), bar("Evidence", ev, "a"), bar("Knowledge", kb, "b"), bar("Cycles", cyc, "c")));
}

// A one-shot confetti burst over the panel when the backend verified a fix.
function burst(panel) {
  const colors = ["#6d5efc", "#22d3ee", "#ec4899", "#10b981", "#f59e0b", "#a855f7"];
  const layer = el("div", { className: "op-burst", ariaHidden: "true" });
  for (let i = 0; i < 28; i++) {
    const a = (i / 28) * Math.PI * 2, d = 70 + (i % 4) * 22;
    const bit = el("i");
    bit.style.background = colors[i % colors.length];
    bit.style.setProperty("--x", `${Math.round(Math.cos(a) * d)}px`);
    bit.style.setProperty("--y", `${Math.round(Math.sin(a) * d * 0.8)}px`);
    bit.style.setProperty("--r", `${(i * 67) % 360}deg`);
    bit.style.animationDelay = `${(i % 5) * 0.03}s`;
    layer.append(bit);
  }
  panel.append(layer);
  setTimeout(() => layer.remove(), 1600);
}

const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return node;
};

// Plain-language descriptions of the closed action set.
export function describeAction(actionId, params = {}) {
  switch (actionId) {
    case "clear_storage_key":
      return { title: "Remove one corrupted saved value", body: `Deletes the saved value "${params.key}" that NexaDesk keeps in this browser. Nothing else is touched; the app recreates it with defaults.`, changes: true };
    case "reset_user_preference":
      return { title: `Reset your ${params.preference} preference`, body: `Sets your ${params.preference} preference back to its default. Your other preferences stay as they are.`, changes: true };
    case "unregister_service_worker":
      return { title: "Remove an outdated background script", body: `Unregisters the service worker for "${params.scope}", so the next load uses the current version of NexaDesk.`, changes: true };
    case "reload":
      return { title: "Reload the page", body: "Reloads this page once.", changes: false };
    case "inspect_page":
      return { title: "Inspect the page", body: "Looks at the page without changing anything.", changes: false };
    default:
      return { title: actionId, body: "", changes: true };
  }
}
const VERIFY = {
  storage_recheck: "Operon re-reads that saved value and confirms it is gone or valid.",
  reobserve_cited: "Operon watches the page again and confirms the same errors no longer appear.",
  sw_recheck: "Operon checks that the outdated service worker is no longer registered.",
};
const STAGES = { investigate: "Collecting diagnostic information", classify: "Investigating the problem", diagnose: "Investigating the problem", plan: "Preparing a possible solution", verify: "Checking whether the fix worked" };

function sessionStore() {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export async function mountOperon({ root, reobserve }) {
  let config;
  try {
    const res = await fetch("/operon-config.json", { cache: "no-store" });
    if (res.status !== 200) return null; // 204: the support widget is not configured on this server
    config = await res.json();
  } catch {
    return null;
  }

  const client = init({
    backendUrl: config.backendUrl,
    token: config.token,
    appId: "buggy-cloud",
    storageKeys: [SETTINGS_KEY, PREFS_KEY, SEARCH_KEY],
    capture: { console: true, network: true },
    actions: { reset_user_preference: ({ preference }) => resetPreference(localStorage, PREFS_KEY, preference) },
    builtinActions: ["clear_storage_key", "unregister_service_worker"],
    reobserve,
  });

  // ---- structure ----
  const pill = el("span", { className: "op-pill", textContent: "Ready" });
  const minimize = el("button", { type: "button", className: "op-icon-btn", id: "operon-minimize", ariaLabel: "Minimise the support assistant", textContent: "–" });
  const issue = el("textarea", { id: "operon-issue", rows: 3, maxLength: 1000, placeholder: "Describe what is going wrong, e.g. \"Dates are missing on my account page\"", ariaLabel: "Describe the problem" });
  const chips = el("div", { className: "op-chips" }, ...SUGGESTIONS.map((t) => {
    const chip = el("button", { type: "button", className: "op-chip", textContent: t });
    chip.addEventListener("click", () => {
      issue.value = t;
      issue.focus();
    });
    return chip;
  }));
  const diagnose = el("button", { id: "operon-diagnose", type: "button", className: "btn primary op-wide", textContent: "Start investigation" });
  const orb = el("div", { className: "op-orb", ariaHidden: "true" }, el("span", { className: "orbit" }), el("span", { className: "orbit b" }), el("span", { className: "core" }));
  const intro = el("div", { id: "operon-intro", className: "op-intro" },
    el("div", { className: "op-hello" }, orb, el("div", {}, el("strong", { className: "op-hello-title", textContent: "How can I help?" }), el("span", { className: "op-hello-sub", textContent: "Evidence-based fixes, only with your approval" }))),
    el("p", { className: "op-lead", textContent: "Hi! I'm Operon. Tell me what isn't working — I'll look at what this page is doing, explain the problem, and suggest a fix. Nothing changes without your approval." }),
    issue, chips, diagnose);
  const status = el("p", { id: "operon-status", className: "op-status", role: "status", textContent: "Operon is ready." });
  const scan = el("div", { className: "op-scan", ariaHidden: "true" }, el("span", { className: "sweep" }), el("span", { className: "blip" }), el("span", { className: "blip" }), el("span", { className: "blip" }), el("span", { className: "op-scan-core" }, logoMark()));
  const steps = el("ol", { id: "operon-steps", className: "op-steps" });
  const detail = el("div", { id: "operon-detail", className: "op-detail" });
  const approve = el("button", { id: "operon-approve", type: "button", className: "btn primary", textContent: "Approve fix", hidden: true });
  const reject = el("button", { id: "operon-reject", type: "button", className: "btn", textContent: "Reject", hidden: true });
  const decision = el("div", { className: "op-actions" }, approve, reject);
  const answerBox = el("textarea", { id: "operon-answer", rows: 2, maxLength: 1000, ariaLabel: "Your answer" });
  const sendAnswer = el("button", { id: "operon-send-answer", type: "button", className: "btn primary", textContent: "Send answer" });
  const answerForm = el("div", { id: "operon-answer-form", className: "op-form", hidden: true }, answerBox, sendAnswer);
  const cont = el("button", { id: "operon-continue", type: "button", className: "btn primary", textContent: "I reproduced it — continue", hidden: true });
  const retry = el("button", { id: "operon-retry", type: "button", className: "btn", textContent: "Try again", hidden: true });
  const fresh = el("button", { id: "operon-new", type: "button", className: "btn", textContent: "Report another problem", hidden: true });
  const devInfo = el("dl", { className: "op-dev-props" });
  const dev = el("details", { id: "operon-dev", className: "op-dev" }, el("summary", { textContent: "Developer details" }), devInfo);
  const body = el("div", { className: "op-body" }, intro, el("div", { className: "op-status-row" }, pill, status), scan, steps, detail, answerForm, el("div", { className: "op-actions" }, cont, retry, fresh), dev);
  const panel = el("section", { id: "operon-panel", className: "op-panel", "aria-label": "Operon support assistant" },
    el("header", { className: "op-head" }, el("div", { className: "op-aurora", ariaHidden: "true" }, el("span"), el("span"), el("span")), el("span", { className: "op-logo" }, logoMark()), el("div", { className: "op-titles" }, el("h2", { textContent: "Operon Support" }), el("span", { className: "op-sub", textContent: "AI troubleshooting for NexaDesk" })), minimize),
    body, decision);
  const launcher = el("button", { type: "button", id: "operon-launcher", className: "op-launcher", hidden: true }, el("span", { className: "op-logo" }, logoMark()), "Need help?");
  document.body.append(panel, launcher);
  document.body.classList.add("operon-docked");

  const show = (open) => {
    panel.hidden = !open;
    launcher.hidden = open;
    document.body.classList.toggle("operon-docked", open);
    if (open) (intro.hidden ? panel : issue).focus?.();
  };
  minimize.addEventListener("click", () => show(false));
  launcher.addEventListener("click", () => show(true));
  window.addEventListener("operon:open", () => show(true));

  // ---- state rendering ----
  let lastAction = null;
  const store = sessionStore();
  const PILL = { working: ["Working", "info"], proposal: ["Needs your approval", "warn"], resolved: ["Resolved", "ok"], escalated: ["Escalated", "warn"], declined: ["No change made", ""], needs_answer: ["Question for you", "info"], needs_evidence: ["Needs more information", "info"], error: ["Problem", "bad"], unverified: ["Not confirmed", "bad"], not_executed: ["Not applied", "bad"], ready: ["Ready", ""] };
  const say = (text, state) => {
    status.textContent = text;
    panel.dataset.state = state ?? "";
    const [label, kind] = PILL[(state || "ready").split(":")[0]] ?? PILL.ready;
    pill.textContent = label;
    pill.className = `op-pill ${kind}`.trim();
    if (state === "resolved" && !panel.querySelector(".op-burst")) burst(panel);
  };
  const busy = (on) => {
    for (const b of [diagnose, approve, reject, sendAnswer, cont, retry, fresh]) b.disabled = on;
    issue.disabled = on;
    panel.setAttribute("aria-busy", String(on));
  };
  const section = (title, ...kids) => el("div", { className: "op-section" }, el("h3", { textContent: title }), ...kids);
  const setDev = (result) => {
    const s = result?.session;
    devInfo.replaceChildren(
      el("dt", { textContent: "Session" }), el("dd", { textContent: s?.session_id ?? "—" }),
      el("dt", { textContent: "Backend phase" }), el("dd", { textContent: s?.phase ?? "—" }),
      el("dt", { textContent: "Outcome" }), el("dd", { textContent: s?.resolution_state ?? "—" }),
      el("dt", { textContent: "Widget state" }), el("dd", { textContent: panel.dataset.state || "—" }),
    );
  };
  const remember = (result) => {
    const sid = result?.session?.session_id;
    if (!store || !sid) return;
    if (["proposal", "needs_answer", "needs_evidence"].includes(result.state)) store.setItem(SESSION_KEY, sid);
    else store.removeItem(SESSION_KEY);
  };
  const log = (result) => {
    if (!["resolved", "escalated", "declined"].includes(result.state)) return;
    const ticket = result.session?.escalation_state?.ticket_id;
    try {
      recordOutcome(localStorage, { bug: activeBug(location.search)?.id ?? null, state: result.state, session: result.session?.session_id ?? null, ticket: typeof ticket === "string" && /^tkt_[0-9a-f]{1,32}$/.test(ticket) ? ticket : null });
    } catch {
      /* storage unavailable: the outcome is still shown */
    }
  };
  const reset = (to) => {
    intro.hidden = to !== "intro";
    approve.hidden = reject.hidden = true;
    answerForm.hidden = cont.hidden = retry.hidden = fresh.hidden = true;
  };

  // The backend answered, so every stage it reported has ended (its own progress events can arrive
  // after the answer and are then missed).
  const settleSteps = (to) => {
    for (const li of steps.children) if (li.className === "active") li.className = to;
  };

  function render(result) {
    settleSteps("done");
    panel.dataset.session = result.session?.session_id ?? "";
    reset("none");
    const p = result.proposal;
    if (result.state === "proposal" && p) {
      say("Operon found the cause and proposes a fix. Nothing has been changed yet.", "proposal");
      const action = describeAction(p.action_id, p.parameters ?? {});
      const cited = Array.isArray(p.evidence_ids) ? p.evidence_ids.length : 0;
      detail.replaceChildren(
        section("What's wrong", el("span", { className: "op-found", textContent: "Root cause found" }), el("p", { textContent: p.diagnosis ?? "" }), confidenceViz(result.session, p)),
        section("Proposed fix", el("p", {}, el("strong", { textContent: action.title })), el("p", { textContent: action.body }), el("p", { className: "op-mono", textContent: `${p.action_id} ${JSON.stringify(p.parameters ?? {})}` })),
        section("Why", el("p", { textContent: p.rationale || p.expected_effect || "" }), cited ? el("p", { className: "op-muted", textContent: `Based on ${cited} piece${cited === 1 ? "" : "s"} of evidence collected from this page.` }) : null),
        section("Before you decide", el("ul", { className: "op-facts" },
          el("li", { textContent: action.changes ? "This changes data stored in your browser for NexaDesk." : "This does not change any data." }),
          el("li", { textContent: "It runs only if you approve it, and only on this page." }),
          el("li", { textContent: `Afterwards: ${VERIFY[p.verification?.strategy] ?? "Operon checks that the problem is gone."}` }))),
      );
      approve.hidden = reject.hidden = false;
    } else if (result.state === "escalated" && result.session?.escalation_state?.resolution_state === "expired_idle") {
      say("This investigation expired because nothing happened for a long time.", "escalated");
      detail.replaceChildren(section("What you can do", el("p", { textContent: "Nothing was changed. If the problem is still there, start a new investigation." })));
      fresh.hidden = false;
    } else if (result.state === "escalated") {
      const esc = result.session?.escalation_state ?? {};
      const ticket = typeof esc.ticket_id === "string" && /^tkt_[0-9a-f]{1,32}$/.test(esc.ticket_id) ? esc.ticket_id : null;
      say("Operon couldn't fix this safely from your browser, so it handed the problem to the support team.", "escalated");
      detail.replaceChildren(
        section("What Operon found", el("p", { textContent: esc.guidance && esc.guidance !== esc.reason ? esc.guidance : esc.reason ?? "" })),
        ticket ? section("Support ticket", el("p", {}, "A support ticket was opened with everything Operon collected: ", el("strong", { id: "operon-ticket", textContent: ticket }), "."), el("p", { className: "op-muted", textContent: "Keep this reference if you contact support." })) : section("Support ticket", el("p", { className: "op-muted", textContent: "No ticket reference was returned." })),
        section("What you can do", el("p", { textContent: "Nothing was changed. If the problem is on our servers it may clear up on its own; otherwise support can take it from here." })),
      );
      fresh.hidden = false;
    } else if (result.state === "needs_answer") {
      say("Operon has a question before it can continue.", "needs_answer");
      detail.replaceChildren(section("Question", el("p", { textContent: result.question ?? "" })));
      answerForm.hidden = false;
      answerBox.value = "";
    } else if (result.state === "needs_evidence") {
      say("Operon needs more information to investigate this.", "needs_evidence");
      detail.replaceChildren(section("What to do", el("p", { textContent: result.session?.evidence_request?.reason ?? "Reproduce the problem on this page, then continue." })));
      cont.hidden = false;
    } else if (result.state === "resolved") {
      say("Fixed and verified by the Operon backend.", "resolved");
      detail.replaceChildren(el("div", { className: "op-win", ariaHidden: "true" }, el("span", { className: "op-win-badge", textContent: "✓" })), section("Result", el("p", { textContent: result.session?.verification_state?.message ?? "The problem is gone." })));
      fresh.hidden = false;
    } else if (result.state === "declined") {
      say("You rejected the fix. Nothing was changed.", "declined");
      detail.replaceChildren();
      fresh.hidden = false;
    } else {
      say("Operon is still working on this.", "working");
    }
    const others = (result.session?.additional_issues ?? []).filter((i) => typeof i?.text === "string").slice(0, 5);
    if (others.length && ["proposal", "resolved", "escalated", "declined"].includes(result.state)) {
      detail.append(section("Other problems to report separately",
        el("ul", { id: "operon-other-issues" }, ...others.map((i) => el("li", { textContent: i.text }))),
        el("p", { className: "op-muted", textContent: "Operon handles one problem at a time. Start a new investigation for each of these." })));
    }
    remember(result);
    log(result);
    setDev(result);
  }

  const fail = (err) => {
    const friendly = {
      network_error: "Operon can't reach its service right now. Check your connection and try again.",
      unauthorized: "Operon isn't authorised on this workspace. Ask your administrator to check the support configuration.",
      rate_limited: "Operon is handling a lot of requests. Please wait a moment and try again.",
      timeout: "Operon took too long to answer. You can try again.",
    }[err?.code] ?? "Something went wrong while talking to Operon. You can try again.";
    settleSteps("failed");
    say(friendly, `error:${err?.code ?? "unknown"}`);
    retry.hidden = false;
    setDev(null);
    busy(false);
  };

  client.on("progress", (p) => {
    panel.dataset.progress = `${p.stage}:${p.status}`;
    const label = STAGES[p.stage];
    if (!label) return;
    let item = [...steps.children].find((li) => li.dataset.label === label);
    if (!item) {
      item = el("li", { textContent: label });
      item.dataset.label = label;
      steps.append(item);
    }
    item.className = p.status === "finished" ? "done" : p.status === "failed" ? "failed" : "active";
    if (panel.dataset.state === "working") status.textContent = `${label}…`;
  });

  async function run(kind, fn) {
    lastAction = { kind, fn };
    busy(true);
    reset("none");
    steps.replaceChildren();
    detail.replaceChildren();
    try {
      return await fn();
    } catch (err) {
      fail(err);
      return null;
    } finally {
      if (panel.dataset.state && !panel.dataset.state.startsWith("error")) busy(false);
    }
  }

  diagnose.addEventListener("click", () => run("diagnose", async () => {
    say("Receiving your issue…", "working");
    const out = await client.diagnose(issue.value.trim() || DEFAULT_ISSUE);
    render(out);
    return out;
  }));

  const decide = (yes) => () => run("decide", async () => {
    say(yes ? "Applying the approved fix…" : "Recording your decision…", "working");
    const out = await client.decide(yes);
    render(out);
    if (yes && out.executed) {
      const v = out.verification;
      say(v?.passed ? "Fixed and verified by the Operon backend." : `The fix ran, but Operon could not confirm the problem is gone: ${v?.message ?? "verification did not pass"}`, v?.passed ? "resolved" : `unverified:${v?.outcome ?? "none"}`);
      if (!v?.passed) fresh.hidden = false;
    } else if (yes && !out.executed) {
      say(`The fix was not applied (${out.reason}).`, `not_executed:${out.reason}`);
      fresh.hidden = false;
    }
    setDev(out);
    return out;
  });
  approve.addEventListener("click", decide(true));
  reject.addEventListener("click", decide(false));
  sendAnswer.addEventListener("click", () => run("answer", async () => {
    const text = answerBox.value.trim();
    if (!text) {
      answerForm.hidden = false;
      return null;
    }
    say("Sending your answer…", "working");
    await client.answer(text);
    const out = await client.continue();
    render(out);
    return out;
  }));
  cont.addEventListener("click", () => run("continue", async () => {
    say("Collecting diagnostic information…", "working");
    const out = await client.continue();
    render(out);
    return out;
  }));
  retry.addEventListener("click", () => lastAction && run(lastAction.kind, lastAction.fn));
  fresh.addEventListener("click", () => {
    store?.removeItem(SESSION_KEY);
    panel.dataset.session = "";
    steps.replaceChildren();
    detail.replaceChildren();
    say("Operon is ready.", "");
    reset("intro");
    issue.value = "";
    issue.focus();
  });

  // ---- pick up an investigation from before a page reload ----
  const saved = store?.getItem(SESSION_KEY);
  if (saved) {
    reset("none");
    say("Picking up your earlier investigation…", "working");
    try {
      const out = await client.resume(saved);
      render(out);
      panel.dataset.resumed = "true";
    } catch {
      store?.removeItem(SESSION_KEY);
      say("Operon is ready.", "");
      reset("intro");
    }
  }

  // On a phone the widget would cover the page: start minimised there (the launcher opens it).
  if (window.matchMedia?.("(max-width: 820px)").matches && !saved) show(false);
  panel.dataset.ready = "true";
  window.__operonWidget = { open: () => show(true), close: () => show(false) };
  return client;
}
