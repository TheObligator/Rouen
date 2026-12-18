// @ts-check
(function radioMix() {
  "use strict";
  const panel = /** @type {HTMLDetailsElement} */ (document.getElementById("radio-mix"));
  if (!panel) return;
  panel.insertAdjacentHTML("beforeend", `
    <form style="padding:0 0 12px">
      <p style="color:var(--text-dim);font-size:14px;line-height:1.45">Shared across all zones in Rouen and Roon’s extension settings. Roon’s own Radio is separate.</p>
      <fieldset disabled style="border:0;padding:0;margin:0;min-width:0">
        <div data-gaps></div>
        <p style="color:var(--text-dim);font-size:14px;line-height:1.45">For each repeat, whichever comes first wins. For example, 7 days or 5 other albums queued by radio. Turn either limit off to use just the other. If nothing qualifies, the artist limit relaxes first.</p>
        <div class="settings-block-title">Discovery and similarity</div>
        <div data-odds></div>
        <p style="color:var(--text-dim);font-size:14px;line-height:1.45">Discovery streams an album by an artist outside your library based on listening history. Higher distance favours fewer connections to your favourite artists. If unavailable, radio picks from your library. Each chance rolls separately. Similar listeners uses MusicBrainz and ListenBrainz. Missing matches leave the pick random.</p>
        <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap">
          <button type="submit" class="settings-update-btn">Save mix</button>
          <button type="button" style="color:var(--accent-text);background:none;border:0;font:inherit;cursor:pointer">Reset to defaults</button>
        </div>
      </fieldset>
      <div role="status" class="settings-token-status"></div>
    </form>`);
  const form = panel.querySelector("form");
  const group = form.querySelector("fieldset");
  const status = form.querySelector('[role="status"]');
  const gaps = group.querySelector("[data-gaps]");
  const odds = group.querySelector("[data-odds]");
  let saving = false, generation = 0;
  function paint({ fields, values }) {
    gaps.replaceChildren();
    odds.replaceChildren();
    for (const f of fields) {
      const label = document.createElement("label");
      label.className = "settings-row settings-label";
      label.style.margin = "10px 0";
      label.textContent = f.title;
      const wrap = document.createElement("span");
      wrap.className = "settings-select-wrap";
      const select = document.createElement("select");
      select.className = "settings-select";
      select.name = f.key;
      for (const o of f.options) select.add(new Option(o.title, String(o.value)));
      select.value = String(values[f.key]);
      select.dataset.initial = f.initial;
      const caret = document.createElement("span");
      caret.className = "settings-caret";
      caret.setAttribute("aria-hidden", "true");
      caret.textContent = "⌄";
      wrap.append(select, caret);
      label.append(wrap);
      (["fans", "genre", "discovery", "distance"].includes(f.key) ? odds : gaps).append(label);
    }
  }
  async function sync(body = null) {
    if (saving) return;
    const id = ++generation;
    saving = !!body;
    group.disabled = true;
    status.textContent = saving ? "Saving…" : "Loading…";
    try {
      const response = await fetch("/api/radio/mix", body ? {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      } : { cache: "no-store" });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (id !== generation) return;
      paint(data);
      group.disabled = false;
      status.textContent = body ? "Saved for the next pick." : "";
    } catch {
      if (id !== generation) return;
      group.disabled = !body;
      status.textContent = body ? "Couldn’t save. Try again." : "Couldn’t load. Reopen to retry.";
    } finally { if (id === generation) saving = false; }
  }
  panel.addEventListener("toggle", () => { if (panel.open) sync(); });
  if (panel.open) sync();
  form.addEventListener("change", () => { status.textContent = "Unsaved changes"; });
  group.querySelector('button[type="button"]').addEventListener("click", () => {
    for (const select of group.querySelectorAll("select")) select.value = select.dataset.initial;
    status.textContent = "Defaults selected. Save to apply.";
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    sync(Object.fromEntries(Array.from(group.querySelectorAll("select"), s => [s.name, Number(s.value)])));
  });
})();
