const api = typeof browser !== "undefined" ? browser : chrome;

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "inject") {
    executeGeminiPrompt(message.prompt, message.requestId);
  }
  if (message.action === "getMode") {
    sendResponse(detectGeminiMode());
    return true;
  }
});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Keep Firefox MV3 event page & WebSocket alive while a Gemini tab is open
setInterval(() => {
  try { api.runtime.sendMessage({ action: "ping" }).catch(() => {}); } catch {}
}, 20_000);

function detectGeminiMode() {
  try {
    const pill = document.querySelector('[data-test-id="logo-pill-label-container"], button[aria-label*="mode"], button[aria-label*="model"]');
    const modelText = (pill?.textContent || '').trim();
    if (!modelText) return { model: 'Neon/Web', extendedThinking: false };

    const primary = pill.querySelector('.picker-primary-text');
    const secondary = pill.querySelector('.picker-secondary-text');

    const model = primary?.textContent?.trim() || modelText.split(/\s+/)[0] || 'unknown';
    const thinking = (secondary?.textContent || modelText).toLowerCase();

    return {
      model,
      extendedThinking: thinking.includes('extended') || thinking.includes('high') || thinking.includes('think')
    };
  } catch {
    return { model: 'unknown', extendedThinking: false };
  }
}

async function executeGeminiPrompt(prompt, requestId) {
  try {
    await doInject(prompt, requestId);
  } catch (e) {
    console.error("[Gemini Bridge] Error:", e);
    api.runtime.sendMessage({ action: "response", text: `Error: ${e.message}`, requestId });
  }
}

async function doInject(prompt, requestId) {
  const mode = detectGeminiMode();
  const timeoutMs = mode.extendedThinking ? 1_200_000 : 360_000;
  console.log(`[Gemini Bridge] Mode: ${mode.model}${mode.extendedThinking ? ' + Extended' : ''}, timeout: ${timeoutMs / 1000}s`);

  // 1. Find input field
  const inputEl = findInput();
  if (!inputEl) throw new Error("Input field not found");

  // 2. Count existing response containers before sending
  const initialCount = document.querySelectorAll(".response-container").length;

  // 3. Insert prompt cleanly on Firefox + Gemini Quill editor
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

  // 4. Click send button
  const sendBtn = findSendButton();
  if (!sendBtn) throw new Error("Send button not found");
  sendBtn.click();

  // 5. Wait for new response container to appear and stabilize
  const response = await waitForNewResponse(initialCount, timeoutMs);
  if (!response) throw new Error("No response text extracted");

  api.runtime.sendMessage({
    action: "response",
    text: response,
    requestId,
    mode
  });
}

function findInput() {
  const selectors = [
    "rich-textarea [contenteditable]",
    "[contenteditable='true']",
    "textarea",
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el && el.offsetParent !== null) return el;
  }
  return null;
}

function findSendButton() {
  const selectors = [
    "button[aria-label*='Envoyer']",
    "button[aria-label*='envoyer']",
    "button[aria-label*='Send']",
    "button[aria-label*='send']",
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el && el.offsetParent !== null) return el;
  }
  // Fallback: last visible non-stop button near the input area
  const area = document.querySelector("rich-textarea")?.closest("div[class*='container']");
  if (area) {
    const btns = [...area.querySelectorAll("button:not([disabled])")];
    for (let i = btns.length - 1; i >= 0; i--) {
      if (btns[i].offsetParent !== null &&
          !btns[i].ariaLabel?.toLowerCase().includes("stop")) return btns[i];
    }
  }
  return null;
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

    // Poll every 500ms instead of unthrottled MutationObserver (prevents freezing Firefox)
    const pollTimer = setInterval(() => {
      if (Date.now() - startTime >= timeoutMs) {
        finish(extractLatestResponse());
        return;
      }

      const containers = document.querySelectorAll(".response-container");
      if (containers.length <= initialCount) return;

      const latest = containers[containers.length - 1];
      const markdown = latest.querySelector("message-content .markdown, .model-response-text .markdown");
      if (!markdown) return;

      const text = markdown.innerText?.trim() || "";
      if (!text) return;

      if (text !== lastText) {
        sawText = true;
        lastText = text;
        lastChange = Date.now();
      } else if (sawText && Date.now() - lastChange >= 6000) {
        finish(text);
      }
    }, 500);
  });
}

function extractLatestResponse() {
  const containers = document.querySelectorAll(".response-container");
  if (containers.length > 0) {
    const last = containers[containers.length - 1];
    const markdown = last.querySelector("message-content .markdown, .model-response-text .markdown");
    if (markdown) {
      const text = markdown.innerText?.trim();
      if (text) return text;
    }
    const content = last.querySelector(".response-container-content");
    if (content) {
      const text = content.innerText?.trim();
      if (text) return text;
    }
  }

  return document.body.innerText.substring(Math.max(0, document.body.innerText.length - 5000));
}
