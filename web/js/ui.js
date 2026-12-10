// Small UI toolkit: DOM helpers, modal dialogs (instead of the browser's confirm/prompt),
// toasts and a progress panel for batch actions.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else if (k === "checked") el.checked = !!v;
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  append(el, children);
  return el;
}
const clean = (kids) => kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false);
function append(el, kids) {
  for (const c of clean(kids)) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
}
/** Replace an element's children (skipping empty slots, which replaceChildren would print). */
export const put = (el, ...kids) => el.replaceChildren(...clean(kids));
export const $ = (sel, root = document) => root.querySelector(sel);
export const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
export const splitList = (s) => [...new Set(String(s || "").split(",").map((x) => x.trim()).filter(Boolean))];

export function ago(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

export function notice(kind, ...content) {
  return h("div", { class: `notice notice-${kind}`, role: kind === "error" ? "alert" : "status" }, ...content);
}

export function field(label, input, help) {
  input.id ||= `f-${Math.random().toString(36).slice(2, 9)}`;
  return h("div", { class: "field" }, h("label", { for: input.id }, label), input, help ? h("p", { class: "help" }, help) : null);
}

export function tabBar(items, active, onPick, { small = false } = {}) {
  return h("div", { class: `tabs ${small ? "tabs-sm" : ""}`, role: "tablist" },
    items.map(([id, label]) =>
      h("button", { type: "button", role: "tab", class: `tab ${id === active ? "active" : ""}`, "aria-selected": String(id === active), onclick: () => onPick(id) }, label),
    ),
  );
}

/** Disable a button and change its label while work runs. Returns the undo. */
export function busy(button, label) {
  const old = button.textContent;
  button.disabled = true;
  button.textContent = label;
  return () => {
    button.disabled = false;
    button.textContent = old;
  };
}

// ---------------------------------------------------------------- dialogs

/**
 * A modal dialog. buttons: [{ label, value, primary?, danger? }]. Resolves with the clicked
 * button's value, or null for Esc / Cancel. body can be built with a `close(value)` callback.
 */
export function dialog({ title, body, buttons = [{ label: "OK", value: true, primary: true }], wide = false }) {
  return new Promise((resolve) => {
    const dlg = h("dialog", { class: `dialog ${wide ? "dialog-wide" : ""}`, "aria-label": title });
    const close = (value) => {
      dlg.close();
      dlg.remove();
      resolve(value);
    };
    const content = typeof body === "function" ? body(close) : body;
    const primary = buttons.find((b) => b.primary);
    const form = h("form", { method: "dialog", onsubmit: (e) => { e.preventDefault(); if (primary && !primary.disabled) close(primary.value); } },
      h("h2", { class: "dialog-title" }, title),
      h("div", { class: "dialog-body" }, content),
      h("div", { class: "dialog-actions" },
        h("button", { type: "button", class: "btn btn-ghost", onclick: () => close(null) }, "Cancel"),
        buttons.map((b) =>
          h("button", { type: b.primary ? "submit" : "button", class: `btn ${b.primary ? "btn-primary" : ""} ${b.danger ? "btn-danger" : ""}`, disabled: b.disabled, onclick: b.primary ? null : () => close(b.value) }, b.label),
        ),
      ),
    );
    dlg.append(form);
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(null); });
    document.body.append(dlg);
    dlg.showModal();
    (dlg.querySelector("[autofocus]") || dlg.querySelector("input, select, .btn-primary"))?.focus();
  });
}

export const confirmDialog = (title, message, { ok = "OK", danger = false } = {}) =>
  dialog({ title, body: h("p", {}, message), buttons: [{ label: ok, value: true, primary: true, danger }] }).then(Boolean);

export function promptDialog(title, { label, value = "", ok = "Save", help } = {}) {
  const input = h("input", { value, required: true, autofocus: true });
  return dialog({
    title,
    body: field(label, input, help),
    buttons: [{ label: ok, value: "ok", primary: true }],
  }).then((v) => (v ? input.value.trim() || null : null));
}

// ---------------------------------------------------------------- toasts

export function toast(message, kind = "ok") {
  let host = $("#toasts");
  if (!host) document.body.append((host = h("div", { id: "toasts", class: "toasts", "aria-live": "polite" })));
  const el = h("div", { class: `toast toast-${kind}`, role: kind === "error" ? "alert" : "status" }, message);
  host.append(el);
  while (host.children.length > 3) host.firstElementChild.remove();
  setTimeout(() => el.remove(), kind === "error" ? 8000 : 4000);
}

// ---------------------------------------------------------------- progress

/** Per-step log with a progress bar and an honest summary. */
export function progressPanel(title, total) {
  const counts = { ok: 0, skip: 0, fail: 0 };
  const bar = h("progress", { max: String(Math.max(total, 1)), value: "0" });
  const summary = h("p", { class: "results-summary" }, `0 of ${total}…`);
  const list = h("ul", { class: "results-list" });
  const extra = h("div");
  const el = h("section", { class: "results card", "aria-live": "polite" }, h("h3", {}, title), bar, summary, list, extra);
  let done = 0;
  return {
    el,
    add(status, text) {
      counts[status]++;
      if (status !== "skip") bar.value = ++done;
      summary.textContent = `${done} of ${total}…`;
      const icon = { ok: "✓", skip: "–", fail: "✕" }[status];
      list.append(h("li", { class: `r-${status}` }, h("span", { class: "r-icon", "aria-hidden": "true" }, icon), text));
    },
    finish(...after) {
      bar.value = bar.max;
      const parts = [];
      if (counts.ok) parts.push(`${counts.ok} done`);
      if (counts.skip) parts.push(`${counts.skip} skipped`);
      if (counts.fail) parts.push(`${counts.fail} failed`);
      summary.textContent = parts.join(" · ") || "Nothing to do.";
      summary.className = `results-summary ${counts.fail ? "has-fail" : "all-ok"}`;
      put(extra, after);
      return counts;
    },
  };
}
