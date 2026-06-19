/**
 * Smart Bookmarks — background service worker (Chrome) / background script (Firefox)
 *
 * Responsibilities:
 *  - Own all reads/writes to chrome.storage (settings + per-bookmark metadata)
 *  - Talk to the user's chosen AI provider to categorize bookmarks
 *  - React to new bookmarks being created (optional auto-categorize)
 *  - Answer one-shot requests from popup.js / options.js via chrome.runtime.onMessage
 *
 * Design note: long-running "categorize everything" jobs are orchestrated by the
 * POPUP (one small batch per message), not by this file looping internally. That
 * keeps every message handler short-lived, which plays nicely with Manifest V3
 * service worker lifetimes in Chrome.
 */

const DEFAULT_SETTINGS = {
  provider: "openai", // "openai" | "anthropic" | "custom"
  apiKey: "",
  model: "",
  baseUrl: "", // only used when provider === "custom"; OpenAI-chat-completions-compatible
  autoCategorize: true,
  batchSize: 15,
  seedCategories: [], // optional hints, e.g. ["Work", "Recipes", "Finance"]
  maxCategories: 0, // 0 = no limit
};

const STORAGE_KEYS = {
  settings: "sb_settings",
  meta: "sb_meta", // { [bookmarkId]: { category, tags, manual, categorizedAt } }
};

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------

function getSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_KEYS.settings], (res) => {
      resolve({ ...DEFAULT_SETTINGS, ...(res[STORAGE_KEYS.settings] || {}) });
    });
  });
}

function saveSettings(partial) {
  return new Promise((resolve) => {
    getSettings().then((current) => {
      const next = { ...current, ...partial };
      chrome.storage.local.set({ [STORAGE_KEYS.settings]: next }, () => resolve(next));
    });
  });
}

function getMeta() {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_KEYS.meta], (res) => {
      resolve(res[STORAGE_KEYS.meta] || {});
    });
  });
}

function saveMeta(meta) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [STORAGE_KEYS.meta]: meta }, () => resolve(meta));
  });
}

async function patchMeta(patch) {
  // patch: { [bookmarkId]: {category, tags, manual, categorizedAt} }
  const meta = await getMeta();
  Object.assign(meta, patch);
  return saveMeta(meta);
}

// ---------------------------------------------------------------------------
// Bookmarks helpers
// ---------------------------------------------------------------------------

function getBookmarkTree() {
  return new Promise((resolve) => chrome.bookmarks.getTree((tree) => resolve(tree)));
}

function flattenBookmarks(nodes, pathParts = []) {
  let out = [];
  for (const node of nodes) {
    if (node.children) {
      const nextPath = node.title ? [...pathParts, node.title] : pathParts;
      out = out.concat(flattenBookmarks(node.children, nextPath));
    } else if (node.url) {
      out.push({
        id: node.id,
        title: node.title || node.url,
        url: node.url,
        dateAdded: node.dateAdded,
        folderPath: pathParts.join(" / "),
      });
    }
  }
  return out;
}

async function getAllBookmarksFlat() {
  const tree = await getBookmarkTree();
  return flattenBookmarks(tree);
}

// ---------------------------------------------------------------------------
// AI provider abstraction
// ---------------------------------------------------------------------------

function extractJson(text) {
  // Strip markdown code fences if the model wrapped its answer in them.
  let cleaned = text.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();
  // Grab the first [...] or {...} block as a fallback if there's stray prose.
  const arrayMatch = cleaned.match(/\[[\s\S]*\]/);
  const objMatch = cleaned.match(/\{[\s\S]*\}/);
  if (arrayMatch && (!objMatch || arrayMatch.index <= objMatch.index)) {
    cleaned = arrayMatch[0];
  } else if (objMatch) {
    cleaned = objMatch[0];
  }
  return JSON.parse(cleaned);
}

async function callOpenAI(settings, systemPrompt, userPrompt) {
  const model = settings.model || "gpt-4o-mini";
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${settings.apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: 0,
      response_format: { type: "json_object" },
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`OpenAI API error (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? "";
}

async function callOpenRouter(settings, systemPrompt, userPrompt) {
  // OpenRouter is OpenAI-compatible. Models are namespaced, e.g. "openai/gpt-4o-mini".
  const model = settings.model || "openai/gpt-4o-mini";
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${settings.apiKey}`,
      "X-Title": "Smart Bookmarks",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: 0,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`OpenRouter API error (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? "";
}

async function callAnthropic(settings, systemPrompt, userPrompt) {
  const model = settings.model || "claude-haiku-4-5-20251001";
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": settings.apiKey,
      "anthropic-version": "2023-06-01",
      // Allows this request to be made directly from a browser/extension context.
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model,
      max_tokens: 2000,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Anthropic API error (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = await res.json();
  return (data.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

async function callCustom(settings, systemPrompt, userPrompt) {
  if (!settings.baseUrl) throw new Error("No base URL configured for the custom provider.");
  const model = settings.model || "";
  const res = await fetch(settings.baseUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: 0,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Custom API error (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = await res.json();
  // Best-effort: support OpenAI-style chat completions response shape.
  return data.choices?.[0]?.message?.content ?? JSON.stringify(data);
}

function checkKeyMatchesProvider(settings) {
  const key = (settings.apiKey || "").trim();
  if (!key) return;
  if (settings.provider === "openai" && key.startsWith("sk-or-")) {
    throw new Error(
      "That looks like an OpenRouter key (sk-or-…), but the provider is set to OpenAI. Switch the provider to OpenRouter."
    );
  }
  if (settings.provider === "anthropic" && !key.startsWith("sk-ant-")) {
    throw new Error(
      "That doesn't look like an Anthropic key (expected sk-ant-…). Check the provider selection and the key."
    );
  }
}

async function callAI(settings, systemPrompt, userPrompt) {
  if (!settings.apiKey && settings.provider !== "custom") {
    throw new Error("No API key configured. Open the extension options to add one.");
  }
  checkKeyMatchesProvider(settings);
  if (settings.provider === "openai") return callOpenAI(settings, systemPrompt, userPrompt);
  if (settings.provider === "openrouter") return callOpenRouter(settings, systemPrompt, userPrompt);
  if (settings.provider === "anthropic") return callAnthropic(settings, systemPrompt, userPrompt);
  if (settings.provider === "custom") return callCustom(settings, systemPrompt, userPrompt);
  throw new Error(`Unknown provider: ${settings.provider}`);
}

// ---------------------------------------------------------------------------
// Categorization
// ---------------------------------------------------------------------------

function buildSystemPrompt() {
  return [
    "You are a careful librarian that organizes browser bookmarks into a SMALL, consistent set of broad categories.",
    "Always respond with ONLY a JSON object — no prose, no markdown fences.",
    'Shape: {"results": [{"index": 0, "category": "...", "tags": ["...", "..."]}, ...]}',
    "Rules:",
    "- One results entry per input item, same order, same index.",
    "- REUSE an existing category whenever it reasonably fits. Only invent a new category when NONE of the existing ones fit.",
    "- Prefer broad, general categories over narrow ones (e.g. 'Development' not 'React Hooks Tutorial'; 'Finance' not 'Stock Screeners').",
    "- category: 1-2 words, Title Case. Use a single canonical form per concept.",
    "- NEVER produce two categories that are synonyms, casing variants, or singular/plural variants of the same idea",
    "  (e.g. 'Recipe' vs 'Recipes', 'Tech' vs 'Technology', 'AI' vs 'Artificial Intelligence'). Pick ONE and reuse it.",
    "- When unsure between an existing category and a new one, choose the existing category.",
    "- tags: 0-3 short lowercase keywords for the specifics; keep the narrow detail in tags, not in the category.",
    "- Infer purpose from the title, URL, domain, and source folder. Never invent facts about content you can't see.",
  ].join("\n");
}

function buildUserPrompt(items, existingCategories, settings) {
  const lines = [];
  if (existingCategories.length) {
    lines.push(
      `EXISTING CATEGORIES — map every bookmark to one of these unless it truly fits none:\n${existingCategories
        .map((c) => `- ${c}`)
        .join("\n")}`
    );
  }
  if (settings.seedCategories?.length) {
    lines.push(`Preferred categories to use when they fit: ${settings.seedCategories.join(", ")}`);
  }
  if (settings.maxCategories > 0) {
    lines.push(
      `Keep the total number of DISTINCT categories at or below ${settings.maxCategories}, including the existing ones above.`
    );
  }
  lines.push("Bookmarks to categorize (JSON array):");
  lines.push(
    JSON.stringify(
      items.map((it, i) => ({
        index: i,
        title: it.title?.slice(0, 200) || "",
        url: it.url,
        folder: it.folderPath || undefined,
      }))
    )
  );
  return lines.join("\n\n");
}

function normalizeCategoryKey(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Map a freshly-returned category onto an already-known one when they're the
// same concept (case/whitespace/punctuation, or a simple singular/plural pair),
// so we don't accumulate redundant categories. Returns the canonical string to
// use, and registers a new one in `known` when nothing matches.
function canonicalizeCategory(raw, known) {
  const cleaned = String(raw || "Uncategorized").trim().slice(0, 40) || "Uncategorized";
  const key = normalizeCategoryKey(cleaned);
  for (const existing of known) {
    const ek = normalizeCategoryKey(existing);
    if (ek === key) return existing;
    // Treat "Recipe"/"Recipes" as one, but avoid short-word collisions (e.g. "New"/"News").
    const shorter = ek.length <= key.length ? ek : key;
    if (shorter.length >= 4 && (ek + "s" === key || key + "s" === ek)) return existing;
  }
  known.push(cleaned);
  return cleaned;
}

async function categorizeBatch(items, settings, existingCategories) {
  const system = buildSystemPrompt();
  const user = buildUserPrompt(items, existingCategories, settings);
  const raw = await callAI(settings, system, user);
  let parsed;
  try {
    parsed = extractJson(raw);
  } catch (e) {
    throw new Error(`Could not parse AI response as JSON: ${String(e.message || e)}`);
  }
  const results = Array.isArray(parsed) ? parsed : parsed.results;
  if (!Array.isArray(results)) throw new Error("AI response did not contain a results array.");

  const byIndex = new Map(results.map((r) => [Number(r.index), r]));
  // Seed with the categories already in use so this batch collapses onto them.
  const known = [...existingCategories];
  return items.map((item, i) => {
    const r = byIndex.get(i) || {};
    return {
      id: item.id,
      category: canonicalizeCategory(r.category, known),
      tags: Array.isArray(r.tags) ? r.tags.slice(0, 3).map((t) => String(t).slice(0, 30)) : [],
    };
  });
}

async function getExistingCategories() {
  const meta = await getMeta();
  const set = new Set(Object.values(meta).map((m) => m.category).filter(Boolean));
  return Array.from(set);
}

// ---------------------------------------------------------------------------
// Event listeners
// ---------------------------------------------------------------------------

chrome.bookmarks.onCreated.addListener(async (id, node) => {
  if (!node.url) return; // ignore folders
  try {
    const settings = await getSettings();
    if (!settings.autoCategorize || !settings.apiKey) return;
    const existingCategories = await getExistingCategories();
    const [result] = await categorizeBatch(
      [{ id, title: node.title, url: node.url }],
      settings,
      existingCategories
    );
    await patchMeta({ [id]: { ...result, manual: false, categorizedAt: Date.now() } });
  } catch (e) {
    console.warn("Smart Bookmarks: auto-categorize on create failed:", e);
  }
});

chrome.bookmarks.onRemoved.addListener(async (id) => {
  const meta = await getMeta();
  if (meta[id]) {
    delete meta[id];
    await saveMeta(meta);
  }
});

// ---------------------------------------------------------------------------
// Message handling (popup.js / options.js <-> background)
// ---------------------------------------------------------------------------

const handlers = {
  async getState() {
    const [bookmarks, meta, settings] = await Promise.all([getAllBookmarksFlat(), getMeta(), getSettings()]);
    const categories = Array.from(new Set(Object.values(meta).map((m) => m.category).filter(Boolean))).sort();
    return { bookmarks, meta, settings: redact(settings), categories };
  },

  async getSettings() {
    return redact(await getSettings());
  },

  async saveSettings(payload) {
    const next = await saveSettings(payload.settings || {});
    return redact(next);
  },

  async categorizeBatch(payload) {
    const ids = payload.ids || [];
    const settings = await getSettings();
    const allBookmarks = await getAllBookmarksFlat();
    const byId = new Map(allBookmarks.map((b) => [b.id, b]));
    const items = ids.map((id) => byId.get(id)).filter(Boolean);
    if (!items.length) return { results: [] };

    const existingCategories = await getExistingCategories();
    const results = await categorizeBatch(items, settings, existingCategories);
    const patch = {};
    const now = Date.now();
    for (const r of results) patch[r.id] = { category: r.category, tags: r.tags, manual: false, categorizedAt: now };
    await patchMeta(patch);
    return { results };
  },

  async updateMeta(payload) {
    // Manual edit from the popup: mark as manual so future "categorize all" runs skip it
    // unless the user explicitly forces a re-categorize.
    const { id, category, tags } = payload;
    await patchMeta({ [id]: { category, tags: tags || [], manual: true, categorizedAt: Date.now() } });
    return { ok: true };
  },

  async deleteBookmarks(payload) {
    const ids = payload.ids || [];
    await Promise.all(
      ids.map(
        (id) =>
          new Promise((resolve) => {
            chrome.bookmarks.remove(id, () => resolve());
          })
      )
    );
    const meta = await getMeta();
    for (const id of ids) delete meta[id];
    await saveMeta(meta);
    return { ok: true };
  },

  async testConnection(payload) {
    const settings = { ...DEFAULT_SETTINGS, ...(payload.settings || {}) };
    const raw = await callAI(
      settings,
      'Respond with ONLY this exact JSON: {"ok": true}',
      "Connection test. Respond now."
    );
    extractJson(raw); // throws if invalid — surfaces as an error to the caller
    return { ok: true };
  },

  async requestOrigin(payload) {
    const origin = payload.origin;
    return new Promise((resolve) => {
      chrome.permissions.request({ origins: [origin] }, (granted) => resolve({ granted: !!granted }));
    });
  },
};

function isConfigured(settings) {
  // A custom endpoint may not require an API key, so it counts as configured
  // once a base URL is set. Hosted providers need a key.
  if (settings.provider === "custom") return Boolean(settings.baseUrl);
  return Boolean(settings.apiKey);
}

function redact(settings) {
  // popup/options live in the same extension; echoing the key back lets the options
  // form pre-fill it. hasApiKey/configured drive the popup's "connected" state.
  return {
    ...settings,
    apiKey: settings.apiKey,
    hasApiKey: Boolean(settings.apiKey),
    configured: isConfigured(settings),
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const fn = handlers[message?.action];
  if (!fn) return false;
  fn(message.payload || {})
    .then((result) => sendResponse({ ok: true, data: result }))
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true; // keep the message channel open for the async response
});
