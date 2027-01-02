const api = typeof browser !== "undefined" ? browser : chrome;

function getStatus() {
  document.getElementById("error-text").textContent = "";
  api.runtime.sendMessage({ action: "getStatus" }).then((status) => {
    render(status || {});
  }).catch((err) => {
    document.getElementById("error-text").textContent = "Error: " + err.message;
  });
}

function render(status) {
  renderServerStatus(status);
  renderTokenHint(status);
  renderProvidersHealth(status);
  renderTabList(status);
  renderGlobalStatus(status);
}

function renderServerStatus(status) {
  const dot = document.getElementById("server-dot");
  const text = document.getElementById("server-text");

  if (status.connected) {
    dot.className = "dot green";
    text.textContent = "Connected & authenticated (127.0.0.1:8085)";
  } else if (status.authState === "missing_token") {
    dot.className = "dot yellow";
    text.textContent = "Token required — paste below & Save";
  } else if (status.authState === "auth_error") {
    dot.className = "dot red";
    text.textContent = "Invalid token — check ~/.antigravity-gemini-mcp/token";
  } else if (status.authState === "connecting") {
    dot.className = "dot yellow";
    text.textContent = "Connecting...";
  } else {
    dot.className = "dot red";
    text.textContent = "Disconnected — Make sure server.js is running";
  }
}

function renderTokenHint(status) {
  const hint = document.getElementById("token-hint");
  if (status.authState === "auth_error") {
    hint.textContent = status.authError || "Token rejected by server";
    hint.style.color = "#f87171";
  } else if (status.hasToken) {
    hint.textContent = `Saved: ${status.tokenPreview || "configured"}`;
    hint.style.color = "#4ade80";
  } else {
    hint.textContent = "File: ~/.antigravity-gemini-mcp/token";
    hint.style.color = "#8892b0";
  }
}

function renderProvidersHealth(status) {
  const container = document.getElementById("providers-health");
  container.innerHTML = "";
  const focused = status.focusedByProvider || {};
  const modes = status.modeByProvider || {};
  const healths = status.healthByProvider || {};

  for (const p of ["gemini", "deepseek"]) {
    const row = document.createElement("div");
    row.className = "health-line";

    const dot = document.createElement("span");
    const badge = document.createElement("span");
    badge.className = `provider-badge ${p}`;
    badge.textContent = p;

    const info = document.createElement("span");
    info.style.flex = "1";
    const h = healths[p];
    const m = modes[p];
    if (!focused[p]) {
      dot.className = "dot yellow";
      info.textContent = "No tab open";
      info.style.color = "#8892b0";
    } else if (!h) {
      dot.className = "dot red";
      info.textContent = "Refresh tab (F5)";
    } else if (h.ok) {
      dot.className = "dot green";
      const label = m?.model ? `${m.model}${m.extendedThinking ? " (Ext)" : ""}` : "Ready";
      const s = h.selectors || {};
      info.textContent = `${label} · in:${s.input ?? 0} resp:${s.response ?? 0}`;
    } else {
      dot.className = "dot red";
      info.textContent = `Missing: ${(h.missingCritical || []).join(", ")}`;
    }

    row.appendChild(dot);
    row.appendChild(badge);
    row.appendChild(info);
    container.appendChild(row);
  }
}

function renderTabList(status) {
  const container = document.getElementById("tab-list");
  container.innerHTML = "";
  if (!status.tabs || status.tabs.length === 0) {
    container.innerHTML = '<div class="empty-state">No Gemini or DeepSeek tabs open.</div>';
    return;
  }
  for (const tab of status.tabs) {
    const p = tab.provider || "gemini";
    const div = document.createElement("div");
    div.className = "tab-item" + (tab.focused ? " focused" : "");

    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = `tab-${p}`;
    radio.checked = !!tab.focused;
    radio.addEventListener("change", () => { if (radio.checked) focusTab(tab.tabId, p); });

    const badge = document.createElement("span");
    badge.className = `provider-badge ${p}`;
    badge.textContent = p === "deepseek" ? "DS" : "GM";

    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = tab.title || `${p} tab`;
    title.title = tab.title || "";

    div.appendChild(radio);
    div.appendChild(badge);
    div.appendChild(title);
    if (tab.focused) {
      const f = document.createElement("span");
      f.className = "focus-badge";
      f.textContent = "FOCUS";
      div.appendChild(f);
    }
    div.addEventListener("click", (e) => {
      if (e.target !== radio) {
        radio.checked = true;
        focusTab(tab.tabId, p);
      }
    });
    container.appendChild(div);
  }
}

function renderGlobalStatus(status) {
  const el = document.getElementById("global-status");
  const hasTabs = status.tabs && status.tabs.length > 0;

  if (status.connected && hasTabs) {
    el.className = "global-status ok";
    el.textContent = "✓ Ready (Gemini + DeepSeek bridge)";
  } else if (status.authState === "missing_token" || status.authState === "auth_error") {
    el.className = "global-status warn";
    el.textContent = "⚠ Paste valid Auth Token above and click Save";
  } else if (!status.connected) {
    el.className = "global-status err";
    el.textContent = "✗ Server disconnected — Start server.js";
  } else {
    el.className = "global-status warn";
    el.textContent = "⚠ Open gemini.google.com or chat.deepseek.com";
  }
}

function focusTab(tabId, provider) {
  api.runtime.sendMessage({ action: "focusTab", tabId, provider }).then(getStatus).catch((err) => {
    document.getElementById("error-text").textContent = "Error: " + err.message;
  });
}

document.getElementById("save-token-btn").addEventListener("click", () => {
  const token = document.getElementById("token-input").value.trim();
  api.runtime.sendMessage({ action: "saveToken", token }).then(() => {
    document.getElementById("token-input").value = "";
    setTimeout(getStatus, 600);
  }).catch((err) => {
    document.getElementById("error-text").textContent = "Error: " + err.message;
  });
});

document.getElementById("refresh-btn").addEventListener("click", getStatus);
getStatus();
