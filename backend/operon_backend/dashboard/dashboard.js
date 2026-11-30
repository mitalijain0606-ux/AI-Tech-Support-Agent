// Operon support dashboard — escalation tickets and their triage.
//
// Viewing is open to any key that can see a ticket. Triage (acknowledge, close, reopen,
// priority, assignee, note) is offered only when the backend says this key may do it
// (`can_triage`) and goes through PATCH /api/tickets/{id}; the backend checks it again.
// Nothing here can reach a customer's browser.
//
// Security model: the page is static; ticket data comes from the API with the
// viewer's own key, which lives only in this tab's memory (never storage, never
// a URL). Every value is untrusted text from a customer's page or a model and is
// rendered with textContent / createElement (never as markup), so markup in a
// report shows up as text. The server's CSP forbids inline script anyway.
"use strict";

(function () {
  const $ = (id) => document.getElementById(id);
  let apiKey = "";
  let selectedRow = null;

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "class") node.className = v;
      else node.setAttribute(k, v);
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function text(value) {
    if (value === null || value === undefined || value === "") return "—";
    if (typeof value === "object") return JSON.stringify(value, null, 2);
    return String(value);
  }

  function setMessage(message, bad) {
    const node = $("message");
    node.textContent = message;
    node.className = bad ? "bad" : "muted";
  }

  async function api(path, method, body) {
    const headers = { Accept: "application/json" };
    if (apiKey) headers.Authorization = "Bearer " + apiKey;
    const init = { method: method || "GET", headers, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetch(path, init);
    if (!response.ok) {
      let detail = "";
      try { detail = String((await response.json()).detail || ""); } catch (_) { /* not JSON */ }
      const reason = response.status === 401 ? "the API key was not accepted"
        : response.status === 403 ? "this key may not change this ticket"
        : response.status === 404 ? "not found (or not visible to this key)"
        : response.status === 422 && detail && detail.length < 200 ? detail
        : response.status === 429 ? "rate limited, try again shortly"
        : "request failed (" + response.status + ")";
      throw new Error(reason);
    }
    return response.json();
  }

  const PRIORITIES = ["low", "medium", "high", "urgent"];

  // Triage controls, shown only when the backend says this key may change the ticket.
  function triagePanel(ticket) {
    if (!ticket.can_triage) {
      return el("p", { class: "muted triage-note", id: "triage-readonly" },
        "View only: this key can't change tickets. An admin key can (and, in the public sandbox, the site key that opened the ticket).");
    }
    const note = el("input", { id: "triage-note", type: "text", maxlength: "500", placeholder: "Note for the history (optional)", autocomplete: "off" });
    const status = el("p", { class: "muted", id: "triage-message", role: "status" });
    async function change(fields, label) {
      const payload = Object.assign({}, fields);
      if (note.value.trim()) payload.note = note.value.trim();
      try {
        status.textContent = "Saving…";
        const updated = await api("/api/tickets/" + encodeURIComponent(ticket.ticket_id), "PATCH", payload);
        const row = allTickets.find((t) => t.ticket_id === updated.ticket_id);
        if (row) Object.assign(row, { status: updated.status, priority: updated.priority, assigned_to: updated.assigned_to });
        showStats();
        showRows();
        renderDetail(updated);
        $("triage-message").textContent = label;
      } catch (error) {
        status.textContent = "Could not save: " + error.message;
        status.className = "bad";
      }
    }
    const buttons = el("div", { class: "triage-actions" });
    if (ticket.status === "open") {
      const ack = el("button", { type: "button", id: "triage-ack", class: "primary" }, "Acknowledge");
      ack.addEventListener("click", () => change({ status: "acknowledged" }, "Acknowledged."));
      buttons.append(ack);
    }
    if (ticket.status !== "closed") {
      const close = el("button", { type: "button", id: "triage-close" }, "Close ticket");
      close.addEventListener("click", () => change({ status: "closed" }, "Ticket closed."));
      buttons.append(close);
    } else {
      const reopen = el("button", { type: "button", id: "triage-reopen" }, "Reopen");
      reopen.addEventListener("click", () => change({ status: "open" }, "Ticket reopened."));
      buttons.append(reopen);
    }
    const priority = el("select", { id: "triage-priority" });
    for (const p of PRIORITIES) {
      const option = el("option", { value: p }, p.charAt(0).toUpperCase() + p.slice(1));
      if (p === (ticket.priority || "medium")) option.selected = true;
      priority.append(option);
    }
    priority.addEventListener("change", () => change({ priority: priority.value }, "Priority set to " + priority.value + "."));
    const assignee = el("input", { id: "triage-assignee", type: "text", maxlength: "64", placeholder: "Name of the agent", autocomplete: "off" });
    assignee.value = ticket.assigned_to || "";
    const assign = el("button", { type: "button", id: "triage-assign" }, "Assign");
    assign.addEventListener("click", () => change({ assigned_to: assignee.value.trim() }, assignee.value.trim() ? "Assigned to " + assignee.value.trim() + "." : "Unassigned."));
    return el("div", { class: "triage", id: "triage" },
      buttons,
      el("div", { class: "triage-row" },
        el("label", { class: "field" }, "Priority", priority),
        el("label", { class: "field grow" }, "Assigned to", el("div", { class: "triage-inline" }, assignee, assign))),
      el("label", { class: "field" }, "Note", note),
      status);
  }

  function dl(pairs) {
    const list = el("dl");
    for (const [label, value] of pairs) list.append(el("dt", {}, label), el("dd", {}, text(value)));
    return list;
  }

  function pre(value) {
    return el("pre", {}, text(value));
  }

  function evidenceSection(evidence) {
    const wrap = el("div");
    if (!evidence || !evidence.length) {
      wrap.append(el("p", { class: "muted" }, "No evidence was collected."));
      return wrap;
    }
    for (const bundle of evidence) {
      wrap.append(el("h3", {}, "Bundle " + text(bundle.bundle_id) + " · cycle " + text(bundle.cycle) + " · " + text(bundle.purpose)));
      wrap.append(dl([["URL", bundle.url], ["Collectors", (bundle.collectors || []).join(", ")], ["Collection errors", (bundle.collection_errors || []).join("; ")]]));
      for (const [kind, items] of Object.entries(bundle.items || {})) {
        if (!items || !items.length) continue;
        const details = el("details", {}, el("summary", {}, kind + " (" + items.length + ")"));
        for (const item of items) details.append(pre(item));
        wrap.append(details);
      }
    }
    return wrap;
  }

  function timeline(entries, render) {
    if (!entries || !entries.length) return el("p", { class: "muted" }, "None.");
    const list = el("ol", { class: "timeline" });
    for (const entry of entries) list.append(el("li", {}, render(entry)));
    return list;
  }

  function renderDetail(ticket) {
    const report = ticket.report || {};
    const escalation = report.escalation || {};
    const summary = report.summary || {};
    const node = $("detail");
    node.replaceChildren(
      el("h2", {}, "Ticket " + ticket.ticket_id),
      triagePanel(ticket),
      dl([
        ["Status", ticket.status],
        ["Priority", ticket.priority],
        ["Assigned to", ticket.assigned_to],
        ["Session", ticket.session_id],
        ["Opened", ticket.created_at],
        ["Raised for", ticket.created_by],
        ["Source", report.source],
      ]),
      el("h2", {}, "Why Operon stopped"),
      dl([
        ["Reason", escalation.reason],
        ["Outcome", escalation.resolution_state],
        ["From phase", escalation.from_phase],
        ["Guidance", escalation.guidance],
      ]),
      el("h2", {}, "User's message"),
      pre(report.user_message),
      el("h2", {}, "Diagnosis"),
      dl([
        ["Root cause", summary.root_cause],
        ["Category", summary.category],
        ["Engine", summary.engine],
        ["Model", summary.model],
        ["Prompt version", summary.prompt_version],
        ["Confidence", report.confidence],
        ["Cycles", summary.investigation_cycles],
        ["LLM calls", summary.llm_calls],
      ]),
      el("h3", {}, "All diagnoses"),
      timeline(report.diagnoses, (d) => "#" + text(d.seq) + " [" + text(d.engine || d.outcome) + (d.model ? " · " + d.model : "") + (d.prompt_version ? " · " + d.prompt_version : "") + "] " + text(d.category) + ": " + text(d.root_cause) + " — cites " + text((d.evidence_ids || []).join(", "))),
      el("h3", {}, "Hypotheses"),
      timeline(report.hypotheses, (h) => text(h.status) + " (" + text(h.confidence) + "): " + text(h.description)),
      el("h2", {}, "Actions"),
      el("h3", {}, "Policy decision"),
      pre(report.policy_decision),
      el("h3", {}, "Attempted actions"),
      timeline(report.attempted_actions, (a) => text(a.action_id) + " " + text(a.params) + " — " + (a.succeeded ? "ran" : "did not run") + ", verified: " + text(a.verified) + " — " + text(a.detail)),
      el("h3", {}, "Verification"),
      pre(report.verification),
      el("h2", {}, "Questions asked"),
      timeline(report.questions, (q) => text(q.question) + " → " + text(q.answer)),
      el("h2", {}, "Evidence"),
      evidenceSection(report.evidence),
      el("h2", {}, "Activity timeline"),
      timeline(report.activity, (a) => text(a.at) + " · " + text(a.kind) + " · " + text(a.summary)),
      el("h2", {}, "Triage history"),
      timeline(ticket.status_history, (s) => text(s.at) + " " + (s.field ? s.field + ": " : "") + (s.field === "note" ? "" : text(s.from) + " → " + text(s.to) + " ") + "by " + text(s.by) + (s.note ? " — " + s.note : "")),
    );
    node.hidden = false;
  }

  async function openTicket(id, row) {
    try {
      setMessage("Loading ticket…");
      const ticket = await api("/api/tickets/" + encodeURIComponent(id));
      if (selectedRow) selectedRow.classList.remove("selected");
      selectedRow = row;
      row.classList.add("selected");
      renderDetail(ticket);
      setMessage("");
    } catch (error) {
      setMessage("Could not load the ticket: " + error.message, true);
    }
  }

  let allTickets = [];

  function showRows() {
    const status = $("status-filter").value;
    const query = $("search").value.trim().toLowerCase();
    const body = $("tickets");
    const rows = allTickets.filter((t) =>
      (!status || t.status === status) &&
      (!query || [t.ticket_id, t.reason, t.category, t.user_message, t.resolution_state, t.assigned_to, t.priority].some((v) => String(v || "").toLowerCase().includes(query))));
    body.replaceChildren();
    for (const t of rows) {
      const row = el("tr", { tabindex: "0" },
        el("td", {}, text(t.created_at)),
        el("td", {}, el("span", { class: "badge " + text(t.status) }, text(t.status))),
        el("td", {}, el("span", { class: "prio " + text(t.priority || "medium") }, text(t.priority || "medium"))),
        el("td", {}, text(t.resolution_state)),
        el("td", {}, text(t.category)),
        el("td", {}, text(t.user_message)));
      row.addEventListener("click", () => openTicket(t.ticket_id, row));
      row.addEventListener("keydown", (e) => { if (e.key === "Enter") openTicket(t.ticket_id, row); });
      body.append(row);
    }
    $("empty").hidden = rows.length > 0 || allTickets.length === 0;
    return rows.length;
  }

  function showStats() {
    // Counts of what this key can actually see — computed from the tickets the API returned.
    const count = (s) => allTickets.filter((t) => t.status === s).length;
    $("stat-open").textContent = String(count("open"));
    $("stat-acknowledged").textContent = String(count("acknowledged"));
    $("stat-closed").textContent = String(count("closed"));
    $("stat-total").textContent = allTickets.length >= 200 ? "200+" : String(allTickets.length);
    $("stats").hidden = false;
    showCharts(count);
  }

  // Breakdown charts, computed from the same tickets (widths go through CSSOM, which the CSP allows).
  const COLORS = ["#2054e6", "#0f9d8a", "#e5a00d", "#0ea5e9", "#7c8cf8", "#94a3b8"];
  function tally(key) {
    const counts = new Map();
    for (const t of allTickets) counts.set(text(t[key]), (counts.get(text(t[key])) || 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  }
  function barChart(target, entries) {
    const max = Math.max(1, ...entries.map((e) => e[1]));
    $(target).replaceChildren(...entries.map(([label, n], i) => {
      const fill = el("span", { class: "fill" });
      fill.style.width = (n / max) * 100 + "%";
      fill.style.background = "linear-gradient(90deg, " + COLORS[i % COLORS.length] + ", " + COLORS[(i + 1) % COLORS.length] + ")";
      fill.style.animationDelay = i * 0.08 + "s";
      return el("div", { class: "bar" }, el("div", { class: "bar-head" }, el("span", {}, label), el("b", {}, String(n))), el("div", { class: "track" }, fill));
    }));
  }
  function showCharts(count) {
    const parts = [["open", "#e5a00d"], ["acknowledged", "#2054e6"], ["closed", "#0f9d8a"]];
    const total = Math.max(1, allTickets.length);
    $("chart-status").replaceChildren(...parts.filter(([s]) => count(s)).map(([s, color]) => {
      const seg = el("span", { title: s + ": " + count(s) });
      seg.style.width = (count(s) / total) * 100 + "%";
      seg.style.background = color;
      return seg;
    }));
    $("chart-status-legend").replaceChildren(...parts.map(([s, color]) => {
      const dot = el("i");
      dot.style.background = color;
      return el("span", {}, dot, s + " " + count(s));
    }));
    barChart("chart-category", tally("category"));
    barChart("chart-reason", tally("resolution_state"));
    $("charts").hidden = allTickets.length === 0;
  }

  async function loadTickets() {
    apiKey = $("api-key").value.trim();
    try {
      setMessage("Loading…");
      const data = await api("/api/tickets?limit=200");
      allTickets = data.tickets || [];
      $("detail").hidden = true;
      showStats();
      const shown = showRows();
      setMessage(shown + " ticket(s)" + (shown !== allTickets.length ? " of " + allTickets.length : ""));
    } catch (error) {
      allTickets = [];
      $("tickets").replaceChildren();
      $("stats").hidden = true;
      $("charts").hidden = true;
      setMessage("Could not load tickets: " + error.message, true);
    }
  }

  function refilter() {
    if (!allTickets.length && !apiKey) return;
    const shown = showRows();
    setMessage(shown + " ticket(s)" + (shown !== allTickets.length ? " of " + allTickets.length : ""));
  }

  document.addEventListener("DOMContentLoaded", () => {
    $("load").addEventListener("click", loadTickets);
    $("status-filter").addEventListener("change", refilter);
    $("search").addEventListener("input", refilter);
    $("api-key").addEventListener("keydown", (e) => { if (e.key === "Enter") loadTickets(); });
  });
})();
