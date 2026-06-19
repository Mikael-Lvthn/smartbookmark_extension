const els = {};
[
  "provider",
  "apiKey",
  "toggleKeyVisibility",
  "model",
  "modelHint",
  "baseUrlField",
  "baseUrl",
  "testConnectionBtn",
  "testStatus",
  "autoCategorize",
  "batchSize",
  "seedCategories",
  "maxCategories",
  "saveBtn",
  "saveStatus",
].forEach((id) => (els[id] = document.getElementById(id)));

const MODEL_HINTS = {
  openai: "Default if left blank: gpt-4o-mini. Use any chat-completions-capable model your account has access to.",
  anthropic: "Default if left blank: claude-haiku-4-5-20251001. Any current Claude model works.",
  openrouter:
    "Use a namespaced model, e.g. openai/gpt-4o-mini or anthropic/claude-3.5-haiku. Default if left blank: openai/gpt-4o-mini. Key starts with sk-or-.",
  custom: "Enter the model name your endpoint expects, if it requires one.",
};

function sendMessage(action, payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ action, payload }, (res) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!res) return reject(new Error("No response from background script."));
      if (!res.ok) return reject(new Error(res.error || "Unknown error"));
      resolve(res.data);
    });
  });
}

function updateProviderUI() {
  const provider = els.provider.value;
  els.baseUrlField.hidden = provider !== "custom";
  els.modelHint.textContent = MODEL_HINTS[provider] || "";
}

function setStatus(el, text, kind) {
  el.textContent = text;
  el.classList.remove("success", "error");
  if (kind) el.classList.add(kind);
}

// Snapshot of the last-saved form, used to detect unsaved changes.
let savedSnapshot = "";
const snapshot = () => JSON.stringify(readForm());
const isDirty = () => snapshot() !== savedSnapshot;
const markSaved = () => (savedSnapshot = snapshot());

function reflectDirty() {
  if (isDirty()) setStatus(els.saveStatus, "Unsaved changes — click Save settings.", null);
  else if (els.saveStatus.textContent === "Unsaved changes — click Save settings.")
    setStatus(els.saveStatus, "", null);
}

function readForm() {
  return {
    provider: els.provider.value,
    apiKey: els.apiKey.value,
    model: els.model.value.trim(),
    baseUrl: els.baseUrl.value.trim(),
    autoCategorize: els.autoCategorize.checked,
    batchSize: Math.max(1, Math.min(50, Number(els.batchSize.value) || 15)),
    seedCategories: els.seedCategories.value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    maxCategories: Math.max(0, Number(els.maxCategories.value) || 0),
  };
}

function populateForm(settings) {
  els.provider.value = settings.provider;
  els.apiKey.value = settings.apiKey || "";
  els.model.value = settings.model || "";
  els.baseUrl.value = settings.baseUrl || "";
  els.autoCategorize.checked = !!settings.autoCategorize;
  els.batchSize.value = settings.batchSize || 15;
  els.seedCategories.value = (settings.seedCategories || []).join(", ");
  els.maxCategories.value = settings.maxCategories || "";
  updateProviderUI();
}

async function ensureCustomOrigin(form) {
  if (form.provider !== "custom" || !form.baseUrl) return true;
  let origin;
  try {
    origin = new URL(form.baseUrl).origin + "/*";
  } catch {
    setStatus(els.saveStatus, "That endpoint URL doesn't look valid.", "error");
    return false;
  }
  const { granted } = await sendMessage("requestOrigin", { origin });
  if (!granted) {
    setStatus(els.saveStatus, "Permission for that endpoint was not granted, so it can't be called.", "error");
    return false;
  }
  return true;
}

els.provider.addEventListener("change", updateProviderUI);

els.toggleKeyVisibility.addEventListener("click", () => {
  const showing = els.apiKey.type === "text";
  els.apiKey.type = showing ? "password" : "text";
  els.toggleKeyVisibility.textContent = showing ? "Show" : "Hide";
});

els.saveBtn.addEventListener("click", async () => {
  const form = readForm();
  setStatus(els.saveStatus, "Saving…", null);
  const okOrigin = await ensureCustomOrigin(form);
  if (!okOrigin) return;
  try {
    await sendMessage("saveSettings", { settings: form });
    markSaved();
    setStatus(els.saveStatus, "Saved.", "success");
  } catch (err) {
    setStatus(els.saveStatus, `Could not save: ${err.message}`, "error");
  }
});

els.testConnectionBtn.addEventListener("click", async () => {
  const form = readForm();
  setStatus(els.testStatus, "Testing…", null);
  const okOrigin = await ensureCustomOrigin(form);
  if (!okOrigin) {
    setStatus(els.testStatus, "Grant permission above, then try again.", "error");
    return;
  }
  try {
    await sendMessage("testConnection", { settings: form });
    // Persist on success so a passing test can't leave the extension "not connected".
    await sendMessage("saveSettings", { settings: form });
    markSaved();
    setStatus(els.testStatus, "Connected — settings saved.", "success");
    setStatus(els.saveStatus, "", null);
  } catch (err) {
    setStatus(els.testStatus, `Failed: ${err.message}`, "error");
  }
});

// Surface unsaved changes as the user edits, and guard against closing the tab
// with edits that were never saved.
[
  "provider",
  "apiKey",
  "model",
  "baseUrl",
  "autoCategorize",
  "batchSize",
  "seedCategories",
  "maxCategories",
].forEach((id) => {
  els[id].addEventListener("input", reflectDirty);
  els[id].addEventListener("change", reflectDirty);
});

window.addEventListener("beforeunload", (e) => {
  if (isDirty()) e.preventDefault();
});

(async function init() {
  try {
    const settings = await sendMessage("getSettings");
    populateForm(settings);
    markSaved();
  } catch (err) {
    setStatus(els.saveStatus, `Could not load settings: ${err.message}`, "error");
  }
})();
