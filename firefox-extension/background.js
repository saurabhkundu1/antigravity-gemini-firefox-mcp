const api = typeof browser !== "undefined" ? browser : chrome;

let ws = null;
let reconnectTimer = null;
let keepaliveTimer = null;
let wsUrlIndex = 0;
const WS_URLS = ["ws://127.0.0.1:8085", "ws://localhost:8085"];

let bridgeToken = "";
let authState = "disconnected"; // disconnected | connecting | ok | missing_token | auth_error
let authError = "";

// Per-provider tab registries
const PROVIDERS = {
  gemini: "https://gemini.google.com",
  deepseek: "https://chat.deepseek.com",
};
const tabMap = { gemini: new Set(), deepseek: new Set() };
const focusedByProvider = { gemini: null, deepseek: null };
const modeByProvider = { gemini: null, deepseek: null };

function normalizeProvider(val) {
  return String(val || "").toLowerCase() === "deepseek" ? "deepseek" : "gemini";
}

function detectProvider(url) {
  if (!url) return null;
  if (url.startsWith(PROVIDERS.gemini)) return "gemini";
  if (url.startsWith(PROVIDERS.deepseek)) return "deepseek";
  return null;
}

// ── Storage helpers ─────────────────────────────────────────────

async function loadToken() {
  try {
    const res = await api.storage.local.get(["bridgeToken"]);
    bridgeToken = String(res?.bridgeToken || "").trim();
  } catch {
    bridgeToken = "";
  }
  return bridgeToken;
}

async function saveUnackedResponse(respObj) {
  try {
    await api.storage.local.set({ unackedResponse: { ...respObj, ts: Date.now() } });
  } catch (e) {
    console.warn("[Bridge BG] Failed to buffer unackedResponse:", e);
  }
}

async function getUnackedResponse() {
  try {
    const res = await api.storage.local.get(["unackedResponse"]);
    const item = res?.unackedResponse;
    if (!item || typeof item.text !== "string" || !item.requestId) return null;
    if (Date.now() - (item.ts || 0) > 24 * 60 * 60 * 1000) {
      await api.storage.local.remove(["unackedResponse"]);
      return null;
    }
    return item;
  } catch {
    return null;
  }
}

async function clearUnackedResponse(requestId) {
  try {
    const cur = await getUnackedResponse();
    if (cur && (!requestId || cur.requestId === requestId)) {
      await api.storage.local.remove(["unackedResponse"]);
    }
  } catch {}
}

async function replayUnackedIfAny() {
  const buffered = await getUnackedResponse();
  if (buffered && ws?.readyState === WebSocket.OPEN && authState === "ok") {
    console.log("[Bridge BG] Replaying unacked response for req", buffered.requestId);
    ws.send(JSON.stringify({
      text: buffered.text,
      requestId: buffered.requestId,
      mode: buffered.mode || null,
      provider: buffered.provider || "gemini",
    }));
  }
}

// ── Tab management ──────────────────────────────────────────────

function untrackTab(tabId) {
  for (const p of Object.keys(tabMap)) {
    if (tabMap[p].has(tabId)) {
      tabMap[p].delete(tabId);
      if (focusedByProvider[p] === tabId) {
        focusedByProvider[p] = tabMap[p].values().next().value ?? null;
      }
    }
  }
}

function trackTab(tabId, url) {
  const provider = detectProvider(url);
  for (const p of Object.keys(tabMap)) {
    if (p === provider) {
      if (!tabMap[p].has(tabId)) {
        tabMap[p].add(tabId);
        if (focusedByProvider[p] === null) focusedByProvider[p] = tabId;
      }
    } else if (tabMap[p].has(tabId)) {
      tabMap[p].delete(tabId);
      if (focusedByProvider[p] === tabId) {
        focusedByProvider[p] = tabMap[p].values().next().value ?? null;
      }
    }
  }
}

api.tabs.onCreated.addListener((tab) => {
  if (tab.url) trackTab(tab.id, tab.url);
});

api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || tab.url;
  if (url) trackTab(tabId, url);
});

api.tabs.onRemoved.addListener((tabId) => {
  untrackTab(tabId);
});

for (const [p, origin] of Object.entries(PROVIDERS)) {
  api.tabs.query({ url: `${origin}/*` }).then((tabs) => {
    for (const tab of tabs) {
      tabMap[p].add(tab.id);
      if (focusedByProvider[p] === null) focusedByProvider[p] = tab.id;
    }
  }).catch(() => {});
}

function pickTargetTabId(provider = "gemini") {
  const p = normalizeProvider(provider);
  let tabId = focusedByProvider[p];
  if (tabId === null || !tabMap[p].has(tabId)) {
    const ids = [...tabMap[p]];
    tabId = ids.length ? ids[ids.length - 1] : null;
    if (tabId !== null) focusedByProvider[p] = tabId;
  }
  return tabId;
}

// ── WebSocket connection ────────────────────────────────────────

function startKeepalive() {
  stopKeepalive();
  keepaliveTimer = setInterval(() => {
    if (ws?.readyState === WebSocket.OPEN && authState === "ok") {
      try { ws.send(JSON.stringify({ action: "ping" })); } catch {}
    }
  }, 15_000);
}

function stopKeepalive() {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

function scheduleReconnect(delayMs = 3000) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delayMs);
}

function forceReconnect() {
  stopKeepalive();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    try { ws.close(); } catch {}
    ws = null;
  }
  connect();
}

async function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  await loadToken();
  if (!bridgeToken) {
    authState = "missing_token";
    authError = "Paste auth token from ~/.antigravity-gemini-mcp/token";
    return;
  }

  authState = "connecting";
  authError = "";
  const url = WS_URLS[wsUrlIndex % WS_URLS.length];
  try {
    ws = new WebSocket(url);
  } catch (e) {
    authState = "disconnected";
    authError = e.message;
    wsUrlIndex++;
    scheduleReconnect(3000);
    return;
  }

  ws.onopen = () => {
    console.log("[Bridge BG] WebSocket connected to", url, "— sending identify");
    ws.send(JSON.stringify({ action: "identify", role: "extension", token: bridgeToken }));
  };

  ws.onmessage = async (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }

    if (data.action === "auth_ok") {
      authState = "ok";
      authError = "";
      console.log("[Bridge BG] Authenticated with local server");
      startKeepalive();
      await replayUnackedIfAny();
      return;
    }

    if (data.action === "auth_error") {
      authState = "auth_error";
      authError = data.error || "Invalid auth token";
      console.warn("[Bridge BG] Auth rejected:", authError);
      stopKeepalive();
      return;
    }

    if (data.action === "ack") {
      await clearUnackedResponse(data.requestId);
      return;
    }

    if (data.action === "health_check") {
      const p = normalizeProvider(data.provider);
      const tabId = pickTargetTabId(p);
      if (!tabId) {
        ws.send(JSON.stringify({
          action: "health_result",
          requestId: data.requestId,
          health: {
            provider: p,
            tabCount: 0,
            focusedTabId: null,
            providerTabs: { gemini: tabMap.gemini.size, deepseek: tabMap.deepseek.size },
            error: `No ${p} tab open (${PROVIDERS[p]})`,
          },
        }));
        return;
      }
      api.tabs.sendMessage(tabId, { action: "healthCheck" })
        .then((health) => {
          ws.send(JSON.stringify({
            action: "health_result",
            requestId: data.requestId,
            health: {
              provider: p,
              tabCount: tabMap[p].size,
              focusedTabId: tabId,
              providerTabs: { gemini: tabMap.gemini.size, deepseek: tabMap.deepseek.size },
              ...health,
            },
          }));
        })
        .catch((err) => {
          ws.send(JSON.stringify({
            action: "health_result",
            requestId: data.requestId,
            health: {
              provider: p,
              tabCount: tabMap[p].size,
              focusedTabId: tabId,
              providerTabs: { gemini: tabMap.gemini.size, deepseek: tabMap.deepseek.size },
              error: `${err.message}. Refresh ${p} tab.`,
            },
          }));
        });
      return;
    }

    if (data.action === "ask") {
      const p = normalizeProvider(data.provider);
      const tabId = pickTargetTabId(p);
      if (!tabId) {
        const resp = {
          text: `Error: No ${p} tab open. Open ${PROVIDERS[p]} first.`,
          requestId: data.requestId,
          provider: p,
        };
        await saveUnackedResponse(resp);
        ws.send(JSON.stringify(resp));
        return;
      }

      api.tabs.sendMessage(tabId, {
        action: "inject",
        prompt: data.prompt,
        requestId: data.requestId,
        newChat: Boolean(data.newChat),
      }).catch(async (err) => {
        console.error("[Bridge BG] Message send error:", err);
        const resp = {
          text: `Error sending to ${p} content script: ${err.message}. Please refresh the ${p} tab.`,
          requestId: data.requestId,
          provider: p,
        };
        await saveUnackedResponse(resp);
        if (ws?.readyState === WebSocket.OPEN && authState === "ok") {
          ws.send(JSON.stringify(resp));
        }
      });
    }
  };

  ws.onclose = (ev) => {
    console.log(`[Bridge BG] WebSocket disconnected from ${url} (code=${ev.code}), reconnecting...`);
    stopKeepalive();
    ws = null;
    if (authState !== "auth_error" && authState !== "missing_token") {
      authState = "disconnected";
      wsUrlIndex++;
      scheduleReconnect(3000);
    }
  };

  ws.onerror = () => {
    try { ws?.close(); } catch {}
  };
}

// ── Runtime messages ────────────────────────────────────────────

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "ping") {
    if (authState !== "auth_error" && authState !== "missing_token" && (!ws || ws.readyState !== WebSocket.OPEN)) {
      connect();
    }
    return;
  }

  if (message.action === "saveToken") {
    const token = String(message.token || "").trim();
    api.storage.local.set({ bridgeToken: token }).then(() => {
      bridgeToken = token;
      authError = "";
      authState = token ? "connecting" : "missing_token";
      forceReconnect();
      sendResponse({ ok: true });
    }).catch((err) => {
      sendResponse({ ok: false, error: err.message });
    });
    return true;
  }

  if (message.action === "response") {
    const p = normalizeProvider(message.provider || detectProvider(sender?.tab?.url));
    if (message.mode) modeByProvider[p] = message.mode;
    const respMsg = {
      text: message.text,
      requestId: message.requestId,
      mode: message.mode || null,
      provider: p,
    };
    saveUnackedResponse(respMsg).then(() => {
      if (ws?.readyState === WebSocket.OPEN && authState === "ok") {
        ws.send(JSON.stringify(respMsg));
      } else {
        console.log("[Bridge BG] Socket not ready — buffered response for replay:", message.requestId);
        if (authState !== "auth_error" && authState !== "missing_token") connect();
      }
    });
    return;
  }

  if (message.action === "getStatus") {
    const entries = [];
    for (const p of Object.keys(tabMap)) {
      for (const tabId of tabMap[p]) {
        entries.push({ provider: p, tabId });
      }
    }

    const tabs = [];
    const finish = async () => {
      const healthByProvider = {};
      for (const p of Object.keys(PROVIDERS)) {
        const tId = pickTargetTabId(p);
        if (tId) {
          const h = await api.tabs.sendMessage(tId, { action: "healthCheck" }).catch(() => null);
          if (h?.mode) modeByProvider[p] = h.mode;
          healthByProvider[p] = h;
        } else {
          healthByProvider[p] = null;
        }
      }
      sendResponse({
        connected: !!(ws && ws.readyState === WebSocket.OPEN && authState === "ok"),
        authState,
        authError,
        hasToken: Boolean(bridgeToken),
        tokenPreview: bridgeToken ? `${bridgeToken.slice(0, 6)}…${bridgeToken.slice(-4)}` : "",
        tabs,
        focusedByProvider: { ...focusedByProvider },
        modeByProvider: { ...modeByProvider },
        healthByProvider,
        // Backward-compatible top-level aliases (gemini)
        focusedTabId: focusedByProvider.gemini,
        mode: modeByProvider.gemini,
        health: healthByProvider.gemini,
      });
    };

    if (entries.length === 0) {
      finish();
      return true;
    }

    Promise.all(entries.map(({ provider, tabId }) =>
      api.tabs.get(tabId).then((tab) => {
        tabs.push({
          provider,
          tabId,
          title: tab.title,
          focused: tabId === focusedByProvider[provider],
        });
      }).catch(() => untrackTab(tabId))
    )).then(finish);
    return true;
  }

  if (message.action === "focusTab") {
    const tabId = message.tabId;
    const p = message.provider
      ? normalizeProvider(message.provider)
      : (tabMap.deepseek.has(tabId) ? "deepseek" : "gemini");
    if (tabMap[p].has(tabId)) {
      focusedByProvider[p] = tabId;
      api.tabs.update(tabId, { active: true }).catch(() => {});
    }
    sendResponse({ success: true });
    return;
  }
});

connect();
