const api = typeof browser !== "undefined" ? browser : chrome;

const PROVIDER = location.hostname.includes("chat.deepseek.com") ? "deepseek" : "gemini";

// Centralized per-provider DOM selector registry
const SELECTORS_BY_PROVIDER = {
  gemini: {
    input: [
      "rich-textarea [contenteditable='true']",
      "rich-textarea [contenteditable]",
      "[contenteditable='true'][role='textbox']",
      "[contenteditable='true']",
      "textarea",
    ],
    send: [
      "button[aria-label*='Send message']",
      "button[aria-label*='Send']",
      "button[aria-label*='send']",
      "button[aria-label*='Envoyer']",
      "button[aria-label*='envoyer']",
    ],
    stop: [
      "button[aria-label*='Stop response']",
      "button[aria-label*='Stop generating']",
      "button[aria-label*='Stop']",
      "button[mattooltip*='Stop']",
    ],
    response: [
      ".response-container",
      "model-response",
    ],
    markdown: [
      "message-content .markdown",
      ".model-response-text .markdown",
      "message-content",
    ],
    thoughts: [
      "model-thoughts",
      ".thoughts-container",
      "[data-test-id*='thought']",
    ],
    newChat: [
      "a[href='/app']",
      "button[aria-label*='New chat']",
      "a[aria-label*='New chat']",
      "[data-test-id*='new-chat']",
    ],
    modelPill: [
      "[data-test-id='logo-pill-label-container']",
      "button[aria-label*='mode']",
      "button[aria-label*='model']",
    ],
    doneActions: [
      "button[aria-label*='Copy']",
      "button[aria-label*='Good response']",
      "button[aria-label*='Like']",
      "message-actions",
    ],
  },
  deepseek: {
    input: [
      "textarea#chat-input",
      "textarea[placeholder*='DeepSeek']",
      "textarea[placeholder*='Message']",
      "textarea",
    ],
    send: [
      "button[aria-label*='Send']",
      "div[role='button'].ds-icon-button[aria-disabled='false']",
      "path[d*='M8.3125 0.981587']",
      "div.ds-icon-button",
    ],
    stop: [
      "button[aria-label*='Stop']",
      "div[role='button'].ds-icon-button:has(rect)",
      "[class*='stop']",
    ],
    response: [
      ".ds-markdown",
      "[class*='message-content']",
    ],
    markdown: [
      ".ds-markdown",
      ".markdown-body",
    ],
    thoughts: [
      ".ds-think-content",
      "[class*='think']",
      "[class*='thought']",
    ],
    newChat: [
      "a[href='/']",
      "button[aria-label*='New']",
      "div[role='button'][aria-label*='New']",
    ],
    modelPill: [
      "div[role='button'].ds-button--outlined",
      "[class*='deepthink']",
    ],
    doneActions: [
      "div.ds-icon-button[aria-label*='Copy']",
      "button[aria-label*='Copy']",
    ],
  },
};

const SELECTORS = SELECTORS_BY_PROVIDER[PROVIDER];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isVisible(el) {
  if (!el) return false;
  if (el.offsetParent !== null) return true;
  const rect = el.getBoundingClientRect?.();
  return !!(rect && rect.width > 0 && rect.height > 0);
}

function queryFirst(keys, root = document, { requireVisible = false } = {}) {
  for (const sel of keys) {
    try {
      const nodes = root.querySelectorAll(sel);
      for (const el of nodes) {
        if (!requireVisible || isVisible(el)) return el;
      }
    } catch {}
  }
  return null;
}

function countMatches(keys, root = document) {
  const seen = new Set();
  for (const sel of keys) {
    try {
      for (const el of root.querySelectorAll(sel)) seen.add(el);
    } catch {}
  }
  return seen.size;
}

function isStopControl(el) {
  if (!el) return false;
  const label = (el.getAttribute?.("aria-label") || "").toLowerCase();
  if (label.includes("stop")) return true;
  if (PROVIDER === "deepseek" && el.querySelector?.("rect")) return true;
  return false;
}

function detectMode() {
  try {
    if (PROVIDER === "deepseek") {
      const pill = queryFirst(SELECTORS.modelPill);
      const txt = (pill?.textContent || "").toLowerCase();
      const selected = Boolean(
        pill?.getAttribute?.("aria-pressed") === "true" ||
        pill?.className?.toString?.().toLowerCase?.().includes("selected") ||
        pill?.className?.toString?.().toLowerCase?.().includes("active")
      );
      const extended = txt.includes("deepthink") || txt.includes("r1") ? selected : false;
      return { model: extended ? "DeepSeek-R1" : "DeepSeek", extendedThinking: extended };
    }

    const pill = queryFirst(SELECTORS.modelPill);
    const modelText = (pill?.textContent || "").trim();
    if (!modelText) return { model: "Neon/Web", extendedThinking: false };

    const primary = pill.querySelector(".picker-primary-text");
    const secondary = pill.querySelector(".picker-secondary-text");
    const model = primary?.textContent?.trim() || modelText.split(/\s+/)[0] || "unknown";
    const thinking = (secondary?.textContent || modelText).toLowerCase();

    return {
      model,
      extendedThinking: thinking.includes("extended") || thinking.includes("high") || thinking.includes("think"),
    };
  } catch {
    return { model: PROVIDER === "deepseek" ? "DeepSeek" : "unknown", extendedThinking: false };
  }
}

function runHealthCheck() {
  const selectors = {};
  for (const [key, list] of Object.entries(SELECTORS)) {
    selectors[key] = countMatches(list);
  }
  const missingCritical = ["input"].filter((k) => selectors[k] === 0);
  return {
    ok: missingCritical.length === 0,
    provider: PROVIDER,
    url: location.href,
    mode: detectMode(),
    selectors,
    missingCritical,
  };
}

function findInput() {
  return queryFirst(SELECTORS.input, document, { requireVisible: true });
}

function findSendButton() {
  if (PROVIDER === "deepseek") {
    for (const sel of SELECTORS.send) {
      try {
        const nodes = document.querySelectorAll(sel);
        // Prefer the last visible non-stop enabled button near input
        for (let i = nodes.length - 1; i >= 0; i--) {
          let el = nodes[i];
          if (el.tagName?.toLowerCase() === "path") {
            el = el.closest("button, div[role='button'], .ds-icon-button");
          }
          if (!el || !isVisible(el)) continue;
          if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
          if (isStopControl(el)) continue;
          return el;
        }
      } catch {}
    }
    return null;
  }

  const btn = queryFirst(SELECTORS.send, document, { requireVisible: true });
  if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") return btn;

  const area = document.querySelector("rich-textarea")?.closest("div[class*='container']");
  if (area) {
    const btns = [...area.querySelectorAll("button:not([disabled])")];
    for (let i = btns.length - 1; i >= 0; i--) {
      if (isVisible(btns[i]) && !isStopControl(btns[i])) return btns[i];
    }
  }
  return btn || null;
}

function isGenerating() {
  const stopBtn = queryFirst(SELECTORS.stop, document, { requireVisible: true });
  return Boolean(stopBtn && isStopControl(stopBtn));
}

function hasDoneActions(container) {
  const target = PROVIDER === "deepseek" ? (container.parentElement || container) : container;
  return Boolean(queryFirst(SELECTORS.doneActions, target, { requireVisible: true }));
}

function getResponseContainers() {
  for (const sel of SELECTORS.response) {
    const nodes = document.querySelectorAll(sel);
    if (nodes.length > 0) return [...nodes];
  }
  return [];
}

function extractFinalAnswer(container) {
  if (!container) return "";
  // On DeepSeek, container itself often matches .ds-markdown
  let markdown = null;
  if (SELECTORS.markdown.some((sel) => { try { return container.matches?.(sel); } catch { return false; } })) {
    markdown = container;
  } else {
    markdown = queryFirst(SELECTORS.markdown, container);
  }
  if (!markdown) return "";

  try {
    const clone = markdown.cloneNode(true);
    for (const sel of SELECTORS.thoughts) {
      for (const el of clone.querySelectorAll(sel)) el.remove();
    }
    const text = (clone.innerText ?? clone.textContent ?? "").trim();
    if (text) return text;
  } catch {}
  return (markdown.innerText || "").trim();
}

function extractLatestResponse() {
  const containers = getResponseContainers();
  if (containers.length > 0) {
    const last = containers[containers.length - 1];
    const clean = extractFinalAnswer(last);
    if (clean) return clean;
    const content = last.querySelector?.(".response-container-content");
    if (content) {
      const text = content.innerText?.trim();
      if (text) return text;
    }
  }
  return document.body.innerText.substring(Math.max(0, document.body.innerText.length - 5000));
}

async function startNewChatIfRequested(newChat) {
  if (!newChat) return;
  let btn = queryFirst(SELECTORS.newChat, document, { requireVisible: true });
  if (!btn) {
    for (const el of document.querySelectorAll("span, div, a, button")) {
      if ((el.textContent || "").trim().toLowerCase() === "new chat") {
        btn = el.closest("button, a, [role='button']") || el;
        break;
      }
    }
  }
  if (!btn) {
    console.warn(`[AI Bridge:${PROVIDER}] new_chat requested but New Chat button not found.`);
    return;
  }
  btn.click();
  for (let i = 0; i < 20; i++) {
    await sleep(300);
    if (findInput() && getResponseContainers().length === 0) {
      await sleep(300);
      return;
    }
  }
}

// Keep background script alive while AI tab is open
setInterval(() => {
  try { api.runtime.sendMessage({ action: "ping" }).catch(() => {}); } catch {}
}, 20_000);

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "inject") {
    executePrompt(message.prompt, message.requestId, Boolean(message.newChat));
  } else if (message.action === "getMode") {
    sendResponse(detectMode());
    return true;
  } else if (message.action === "healthCheck") {
    sendResponse(runHealthCheck());
    return true;
  }
});

async function executePrompt(prompt, requestId, newChat) {
  try {
    await doInject(prompt, requestId, newChat);
  } catch (e) {
    console.error(`[AI Bridge:${PROVIDER}] Error:`, e);
    api.runtime.sendMessage({
      action: "response",
      text: `Error (${PROVIDER}): ${e.message}`,
      requestId,
      provider: PROVIDER,
    });
  }
}

async function injectDeepSeekAndSend(inputEl, prompt) {
  inputEl.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (setter) setter.call(inputEl, prompt);
  else inputEl.value = prompt;
  inputEl.dispatchEvent(new Event("input", { bubbles: true }));
  inputEl.dispatchEvent(new Event("change", { bubbles: true }));
  await sleep(200);

  if ((inputEl.value || "").trim().length < Math.min(prompt.trim().length, 5)) {
    throw new Error("Prompt text was not accepted by DeepSeek textarea");
  }

  const btn = findSendButton();
  if (btn) {
    btn.click();
    return;
  }
  const enter = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
  inputEl.dispatchEvent(new KeyboardEvent("keydown", enter));
}

async function injectGeminiAndSend(inputEl, prompt) {
  inputEl.focus();
  try {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(inputEl);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {}

  let inserted = false;
  try {
    inserted = document.execCommand("insertText", false, prompt);
  } catch {}
  if (!inserted || (inputEl.textContent || "").trim().length < Math.min(prompt.trim().length, 10)) {
    inputEl.innerHTML = "";
    for (const line of prompt.split("\n")) {
      const p = document.createElement("p");
      if (line.length === 0) p.appendChild(document.createElement("br"));
      else p.textContent = line;
      inputEl.appendChild(p);
    }
  }
  inputEl.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  inputEl.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  await sleep(800);

  if ((inputEl.textContent || inputEl.value || "").trim().length < Math.min(prompt.trim().length, 5)) {
    throw new Error("Prompt text was not accepted by Gemini input box");
  }

  const sendBtn = findSendButton();
  if (!sendBtn) throw new Error("Send button not found");
  sendBtn.click();
}

async function doInject(prompt, requestId, newChat) {
  await startNewChatIfRequested(newChat);

  const mode = detectMode();
  const timeoutMs = mode.extendedThinking ? 1_200_000 : 360_000;
  console.log(`[AI Bridge:${PROVIDER}] Mode: ${mode.model}${mode.extendedThinking ? " + Extended" : ""}, newChat=${newChat}, timeout=${timeoutMs / 1000}s`);

  const inputEl = findInput();
  if (!inputEl) throw new Error(`${PROVIDER} input field not found`);

  const initialCount = getResponseContainers().length;

  if (PROVIDER === "deepseek") {
    await injectDeepSeekAndSend(inputEl, prompt);
  } else {
    await injectGeminiAndSend(inputEl, prompt);
  }

  const response = await waitForNewResponse(initialCount, timeoutMs);
  if (!response) throw new Error(`No response text extracted from ${PROVIDER}`);

  api.runtime.sendMessage({
    action: "response",
    text: response,
    requestId,
    mode,
    provider: PROVIDER,
  });
}

function hasUnclosedFence(text) {
  const matches = String(text || "").match(/```/g);
  return Boolean(matches && matches.length % 2 === 1);
}

async function waitForNewResponse(initialCount, timeoutMs) {
  return new Promise((resolve) => {
    let lastText = "";
    let lastChange = Date.now();
    let sawText = false;
    const startTime = Date.now();

    const finish = (text) => {
      clearInterval(pollTimer);
      resolve(text);
    };

    const pollTimer = setInterval(() => {
      if (Date.now() - startTime >= timeoutMs) {
        finish(extractLatestResponse());
        return;
      }

      const containers = getResponseContainers();
      if (containers.length <= initialCount) return;

      const latest = containers[containers.length - 1];
      const text = extractFinalAnswer(latest);

      // Hold completion while Stop button is visible (prevents early cutoff during >6s thinking pauses)
      if (isGenerating()) {
        if (text && text !== lastText) {
          sawText = true;
          lastText = text;
        }
        lastChange = Date.now();
        return;
      }

      if (!text) return;

      if (text !== lastText) {
        sawText = true;
        lastText = text;
        lastChange = Date.now();
        return;
      }

      if (!sawText) return;
      const stableMs = Date.now() - lastChange;
      // Hold slightly longer if a code fence looks mid-stream
      const neededMs = hasUnclosedFence(text)
        ? 8000
        : (hasDoneActions(latest) ? 2500 : 6000);
      if (stableMs >= neededMs) {
        finish(text);
      }
    }, 500);
  });
}
