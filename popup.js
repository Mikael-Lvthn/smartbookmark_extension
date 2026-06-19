/**
 * Smart Bookmarks — popup script.
 *
 * Owns UI state (search, active category filter, sort, selection) and renders
 * from a local copy of {bookmarks, meta, settings, categories} fetched from
 * the background script. Also orchestrates "categorize all" / bulk re-categorize
 * by sending one small batch at a time to the background script — see the note
 * at the top of background.js for why the loop lives here rather than there.
 */

// Inline SVG icons (Lucide-style) used for in-row action buttons.
const ICONS = {
  sparkles:
    '<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"></path><path d="M19 14l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"></path></svg>',
  trash:
    '<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>',
  folder:
    '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>',
};

const els = {};
[
  "openOptions",
  "searchInput",
  "sortSelect",
  "categoryTabs",
  "categorizeAllBtn",
  "progressText",
  "progressBarTrack",
  "progressBarFill",
  "noKeyNotice",
  "noKeyOpenOptions",
  "bulkBar",
  "bulkCount",
  "bulkRecategorize",
  "bulkDelete",
  "bulkClear",
  "listContainer",
  "bookmarkList",
  "emptyState",
  "footerCount",
].forEach((id) => (els[id] = document.getElementById(id)));

const state = {
  bookmarks: [],
  meta: {},
  settings: null,
  categories: [],
  search: "",
  activeCategory: "all", // "all" | "uncategorized" | <category name>
  sort: "dateDesc",
  selected: new Set(),
  busy: false,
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

async function loadState() {
  const data = await sendMessage("getState");
  state.bookmarks = data.bookmarks;
  state.meta = data.meta;
  state.settings = data.settings;
  state.categories = data.categories;
  render();
}

// ---------------------------------------------------------------------------
// Derived data
// ---------------------------------------------------------------------------

function categoryCounts() {
  const counts = { all: state.bookmarks.length, uncategorized: 0 };
  for (const b of state.bookmarks) {
    const cat = state.meta[b.id]?.category;
    if (!cat) counts.uncategorized += 1;
    else counts[cat] = (counts[cat] || 0) + 1;
  }
  return counts;
}

function getFilteredSorted() {
  const q = state.search.trim().toLowerCase();
  let list = state.bookmarks.filter((b) => {
    const cat = state.meta[b.id]?.category || "";
    if (state.activeCategory === "uncategorized" && cat) return false;
    if (state.activeCategory !== "all" && state.activeCategory !== "uncategorized" && cat !== state.activeCategory)
      return false;
    if (!q) return true;
    return (
      b.title.toLowerCase().includes(q) ||
      b.url.toLowerCase().includes(q) ||
      cat.toLowerCase().includes(q) ||
      (b.folderPath || "").toLowerCase().includes(q)
    );
  });

  list = list.slice().sort((a, b) => {
    if (state.sort === "dateDesc") return (b.dateAdded || 0) - (a.dateAdded || 0);
    if (state.sort === "dateAsc") return (a.dateAdded || 0) - (b.dateAdded || 0);
    if (state.sort === "titleAsc") return a.title.localeCompare(b.title);
    if (state.sort === "category") {
      const ca = state.meta[a.id]?.category || "\uffff";
      const cb = state.meta[b.id]?.category || "\uffff";
      return ca.localeCompare(cb) || a.title.localeCompare(b.title);
    }
    return 0;
  });

  return list;
}

function idsNeedingCategorization(ids) {
  return ids.filter((id) => {
    const m = state.meta[id];
    return !m || !m.category; // never-categorized only; manual edits & prior AI runs are left alone
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render() {
  renderNoKeyNotice();
  renderCategoryTabs();
  renderList();
  renderBulkBar();
  renderFooter();
}

function isConfigured() {
  // Fall back to hasApiKey for older background versions that didn't send `configured`.
  return state.settings?.configured ?? state.settings?.hasApiKey ?? false;
}

function renderNoKeyNotice() {
  els.noKeyNotice.hidden = isConfigured();
  els.categorizeAllBtn.disabled = !isConfigured() || state.busy;
}

function renderCategoryTabs() {
  const counts = categoryCounts();
  const tabs = [
    { key: "all", label: "All" },
    { key: "uncategorized", label: "Uncategorized" },
    ...state.categories.map((c) => ({ key: c, label: c })),
  ];

  els.categoryTabs.innerHTML = "";
  for (const tab of tabs) {
    if (tab.key !== "all" && tab.key !== "uncategorized" && !counts[tab.key]) continue;
    const btn = document.createElement("button");
    btn.className = "category-tab";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(state.activeCategory === tab.key));
    btn.innerHTML = `${escapeHtml(tab.label)}<span class="tab-count">${counts[tab.key] || 0}</span>`;
    btn.addEventListener("click", () => {
      state.activeCategory = tab.key;
      render();
    });
    els.categoryTabs.appendChild(btn);
  }
}

function faviconUrl(pageUrl) {
  try {
    const url = new URL(chrome.runtime.getURL("/_favicon/"));
    url.searchParams.set("pageUrl", pageUrl);
    url.searchParams.set("size", "32");
    return url.toString();
  } catch {
    return "";
  }
}

function renderList() {
  const list = getFilteredSorted();
  els.bookmarkList.innerHTML = "";
  els.emptyState.hidden = list.length !== 0;

  for (const b of list) {
    const meta = state.meta[b.id];
    const li = document.createElement("li");
    li.className = "bookmark-row" + (state.selected.has(b.id) ? " selected" : "");

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "row-checkbox";
    checkbox.checked = state.selected.has(b.id);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) state.selected.add(b.id);
      else state.selected.delete(b.id);
      render();
    });

    const favicon = document.createElement("img");
    favicon.className = "row-favicon";
    favicon.src = faviconUrl(b.url);
    favicon.alt = "";
    favicon.addEventListener("error", () => {
      favicon.removeAttribute("src");
    });

    const main = document.createElement("div");
    main.className = "row-main";

    const link = document.createElement("a");
    link.className = "row-title-link";
    link.href = b.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = b.title;

    const urlLine = document.createElement("span");
    urlLine.className = "row-url";
    urlLine.textContent = b.url;

    const metaRow = document.createElement("div");
    metaRow.className = "row-meta";

    const badge = document.createElement("button");
    badge.className = "badge" + (meta?.category ? "" : " uncategorized");
    badge.textContent = meta?.category || "Uncategorized";
    badge.title = "Click to change category";
    badge.addEventListener("click", () => openCategoryEditor(b.id, badge, metaRow));

    metaRow.appendChild(badge);
    for (const tag of meta?.tags || []) {
      const pill = document.createElement("span");
      pill.className = "tag-pill";
      pill.textContent = tag;
      metaRow.appendChild(pill);
    }

    if (b.folderPath) {
      const folder = document.createElement("span");
      folder.className = "folder-chip";
      folder.title = `Bookmark folder: ${b.folderPath}`;
      folder.innerHTML = ICONS.folder;
      const folderText = document.createElement("span");
      folderText.className = "folder-chip-text";
      // Show only the deepest folder to save space; full path is in the tooltip.
      folderText.textContent = b.folderPath.split(" / ").pop();
      folder.appendChild(folderText);
      metaRow.appendChild(folder);
    }

    main.append(link, urlLine, metaRow);

    const actions = document.createElement("div");
    actions.className = "row-actions";

    const recatBtn = document.createElement("button");
    recatBtn.className = "row-action-btn";
    recatBtn.title = "Re-categorize with AI";
    recatBtn.setAttribute("aria-label", "Re-categorize with AI");
    recatBtn.innerHTML = ICONS.sparkles;
    recatBtn.addEventListener("click", () => runCategorization([b.id], { force: true }));

    const delBtn = document.createElement("button");
    delBtn.className = "row-action-btn danger";
    delBtn.title = "Delete bookmark";
    delBtn.setAttribute("aria-label", "Delete bookmark");
    delBtn.innerHTML = ICONS.trash;
    delBtn.addEventListener("click", () => deleteBookmarks([b.id]));

    actions.append(recatBtn, delBtn);

    li.append(checkbox, favicon, main, actions);
    els.bookmarkList.appendChild(li);
  }
}

function openCategoryEditor(id, badgeEl, metaRow) {
  const existing = metaRow.querySelector(".category-edit-select");
  if (existing) {
    existing.remove();
    return;
  }
  const select = document.createElement("select");
  select.className = "category-edit-select";
  const opts = [...state.categories, "+ New category…"];
  for (const opt of opts) {
    const o = document.createElement("option");
    o.value = opt;
    o.textContent = opt;
    select.appendChild(o);
  }
  select.value = state.meta[id]?.category || opts[0];
  select.addEventListener("change", async () => {
    let category = select.value;
    if (category === "+ New category…") {
      category = window.prompt("New category name:", "")?.trim();
      if (!category) {
        select.remove();
        return;
      }
    }
    await sendMessage("updateMeta", { id, category, tags: state.meta[id]?.tags || [] });
    state.meta[id] = { ...(state.meta[id] || {}), category, manual: true };
    if (!state.categories.includes(category)) state.categories = [...state.categories, category].sort();
    render();
  });
  badgeEl.insertAdjacentElement("afterend", select);
  select.focus();
}

function renderBulkBar() {
  const n = state.selected.size;
  els.bulkBar.hidden = n === 0;
  els.bulkCount.textContent = `${n} selected`;
}

function renderFooter() {
  const total = state.bookmarks.length;
  const shown = getFilteredSorted().length;
  els.footerCount.textContent =
    shown === total ? `${total} bookmark${total === 1 ? "" : "s"}` : `${shown} of ${total} bookmarks shown`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function setBusy(busy) {
  state.busy = busy;
  els.categorizeAllBtn.disabled = busy || !isConfigured();
}

async function runCategorization(ids, { force = false } = {}) {
  const targetIds = force ? ids : idsNeedingCategorization(ids);
  if (!targetIds.length) return;

  setBusy(true);
  els.progressText.hidden = false;
  els.progressBarTrack.hidden = false;

  const batchSize = Math.max(1, Math.min(50, state.settings?.batchSize || 15));
  let done = 0;

  try {
    for (let i = 0; i < targetIds.length; i += batchSize) {
      const batch = targetIds.slice(i, i + batchSize);
      els.progressText.textContent = `Categorizing ${done + 1}–${Math.min(done + batch.length, targetIds.length)} of ${targetIds.length}…`;
      const { results } = await sendMessage("categorizeBatch", { ids: batch });
      for (const r of results) {
        state.meta[r.id] = { category: r.category, tags: r.tags, manual: false, categorizedAt: Date.now() };
        if (!state.categories.includes(r.category)) state.categories.push(r.category);
      }
      state.categories.sort();
      done += batch.length;
      els.progressBarFill.style.width = `${Math.round((done / targetIds.length) * 100)}%`;
      render();
    }
    els.progressText.textContent = `Done — categorized ${done} bookmark${done === 1 ? "" : "s"}.`;
  } catch (err) {
    els.progressText.textContent = `Stopped: ${err.message}`;
  } finally {
    setBusy(false);
    setTimeout(() => {
      els.progressText.hidden = true;
      els.progressBarTrack.hidden = true;
      els.progressBarFill.style.width = "0%";
    }, 2500);
  }
}

async function deleteBookmarks(ids) {
  if (!ids.length) return;
  const label = ids.length === 1 ? "this bookmark" : `these ${ids.length} bookmarks`;
  if (!window.confirm(`Delete ${label}? This cannot be undone from this popup.`)) return;
  await sendMessage("deleteBookmarks", { ids });
  state.bookmarks = state.bookmarks.filter((b) => !ids.includes(b.id));
  for (const id of ids) {
    state.selected.delete(id);
    delete state.meta[id];
  }
  render();
}

// ---------------------------------------------------------------------------
// Wire up static controls
// ---------------------------------------------------------------------------

els.openOptions.addEventListener("click", () => chrome.runtime.openOptionsPage());
els.noKeyOpenOptions.addEventListener("click", () => chrome.runtime.openOptionsPage());

els.searchInput.addEventListener("input", (e) => {
  state.search = e.target.value;
  render();
});

els.sortSelect.addEventListener("change", (e) => {
  state.sort = e.target.value;
  render();
});

els.categorizeAllBtn.addEventListener("click", () => {
  const visibleIds = getFilteredSorted().map((b) => b.id);
  const targets = idsNeedingCategorization(visibleIds);
  if (!targets.length) {
    els.progressText.hidden = false;
    els.progressText.textContent = "Everything in view is already categorized.";
    setTimeout(() => (els.progressText.hidden = true), 2200);
    return;
  }
  runCategorization(targets, { force: false });
});

els.bulkRecategorize.addEventListener("click", () => {
  runCategorization(Array.from(state.selected), { force: true });
});

els.bulkDelete.addEventListener("click", () => {
  deleteBookmarks(Array.from(state.selected));
});

els.bulkClear.addEventListener("click", () => {
  state.selected.clear();
  render();
});

function showSkeleton() {
  els.bookmarkList.innerHTML = '<li class="skeleton-row"></li>'.repeat(5);
}

showSkeleton();
loadState().catch((err) => {
  els.bookmarkList.innerHTML = "";
  els.footerCount.textContent = `Error loading bookmarks: ${err.message}`;
});
