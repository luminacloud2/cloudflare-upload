import { UploadQueueManager } from "./uploader.js";
import {
  collectDroppedItems,
  encodeKeyForUrl,
  escapeAttr,
  escapeHtml,
  formatBytes,
  formatDuration,
  formatLinks,
  resolveDisplayUrl,
} from "./utils.js";

const STORAGE_KEYS = {
  authToken: "r2_vault_auth_token",
  customBaseUrl: "r2_vault_custom_base_url",
  concurrency: "r2_vault_concurrency",
  chunkSize: "r2_vault_chunk_size",
};

const MAX_RENDERED_QUEUE_ITEMS = 200;

const state = {
  config: {
    bucketBound: true,
    authRequired: false,
    authorized: true,
    publicBucketUrl: "",
  },
  authToken: localStorage.getItem(STORAGE_KEYS.authToken) || "",
  customBaseUrl: localStorage.getItem(STORAGE_KEYS.customBaseUrl) || "",
  queueFilter: "all",
  queueSearch: "",
  showAllQueue: false,
  sessionLinks: [], // Array<{ key, size, contentType, url }>
  explorer: {
    prefix: "",
    folders: [],
    files: [],
    truncated: false,
    cursor: null,
    search: "",
    selectedKeys: new Set(),
    loading: false,
  },
  renderScheduled: false,
};

// DOM Elements
const els = {
  bucketStatusPill: document.getElementById("bucket-status-pill"),
  authStatusBtn: document.getElementById("auth-status-btn"),
  setupWarning: document.getElementById("setup-warning"),
  settingsToggleBtn: document.getElementById("settings-toggle-btn"),
  settingsDrawer: document.getElementById("settings-drawer"),
  settingsCloseBtn: document.getElementById("settings-close-btn"),
  customBaseUrlInput: document.getElementById("custom-base-url-input"),
  concurrencySelect: document.getElementById("concurrency-select"),
  chunkSizeSelect: document.getElementById("chunk-size-select"),

  targetPrefixInput: document.getElementById("target-prefix-input"),
  syncExplorerPrefixBtn: document.getElementById("sync-explorer-prefix-btn"),
  conflictSelect: document.getElementById("conflict-select"),
  preserveFoldersCheckbox: document.getElementById("preserve-folders-checkbox"),

  dropZone: document.getElementById("drop-zone"),
  selectFilesBtn: document.getElementById("select-files-btn"),
  selectFolderBtn: document.getElementById("select-folder-btn"),
  fileInput: document.getElementById("file-input"),
  folderInput: document.getElementById("folder-input"),

  queueSummary: document.getElementById("queue-summary"),
  summaryCounts: document.getElementById("summary-counts"),
  summaryBytes: document.getElementById("summary-bytes"),
  summarySpeed: document.getElementById("summary-speed"),
  summaryEta: document.getElementById("summary-eta"),
  globalProgressFill: document.getElementById("global-progress-fill"),
  pauseAllBtn: document.getElementById("pause-all-btn"),
  resumeAllBtn: document.getElementById("resume-all-btn"),
  retryFailedBtn: document.getElementById("retry-failed-btn"),
  clearCompletedBtn: document.getElementById("clear-completed-btn"),
  cancelAllBtn: document.getElementById("cancel-all-btn"),
  filterTabs: document.querySelectorAll(".filter-tabs .tab"),
  queueSearchInput: document.getElementById("queue-search-input"),
  queueList: document.getElementById("queue-list"),
  queueOverflowNote: document.getElementById("queue-overflow-note"),

  sessionLinksCount: document.getElementById("session-links-count"),
  quickBaseUrlInput: document.getElementById("quick-base-url-input"),
  resetBaseUrlBtn: document.getElementById("reset-base-url-btn"),
  linkFormatSelect: document.getElementById("link-format-select"),
  copyAllSessionBtn: document.getElementById("copy-all-session-btn"),
  downloadLinksBtn: document.getElementById("download-links-btn"),
  clearSessionLinksBtn: document.getElementById("clear-session-links-btn"),
  sessionLinksEmpty: document.getElementById("session-links-empty"),
  sessionLinksBody: document.getElementById("session-links-body"),
  sessionLinksTextarea: document.getElementById("session-links-textarea"),
  sessionLinksList: document.getElementById("session-links-list"),

  copyFolderRecursiveBtn: document.getElementById("copy-folder-recursive-btn"),
  refreshExplorerBtn: document.getElementById("refresh-explorer-btn"),
  breadcrumbs: document.getElementById("breadcrumbs"),
  explorerSearchInput: document.getElementById("explorer-search-input"),
  selectionBar: document.getElementById("selection-bar"),
  selectionCount: document.getElementById("selection-count"),
  copySelectedBtn: document.getElementById("copy-selected-btn"),
  deleteSelectedBtn: document.getElementById("delete-selected-btn"),
  clearSelectionBtn: document.getElementById("clear-selection-btn"),
  selectAllCheckbox: document.getElementById("select-all-checkbox"),
  explorerTbody: document.getElementById("explorer-tbody"),
  explorerPagination: document.getElementById("explorer-pagination"),
  explorerCountLabel: document.getElementById("explorer-count-label"),
  loadMoreBtn: document.getElementById("load-more-btn"),
  loadAllBtn: document.getElementById("load-all-btn"),

  authModal: document.getElementById("auth-modal"),
  authForm: document.getElementById("auth-form"),
  authTokenInput: document.getElementById("auth-token-input"),
  authErrorMsg: document.getElementById("auth-error-msg"),
  toastContainer: document.getElementById("toast-container"),
};

function showToast(message, type = "ok") {
  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  els.toastContainer.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 3000);
}

function getEffectivePublicBase() {
  return state.customBaseUrl.trim() || state.config.publicBucketUrl || "";
}

function getDisplayUrl(key) {
  return resolveDisplayUrl(key, window.location.origin, getEffectivePublicBase());
}

async function copyText(text, successMsg = "Copied to clipboard!") {
  if (!text) {
    showToast("Nothing to copy.", "err");
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg, "ok");
    return true;
  } catch {
    const temp = document.createElement("textarea");
    temp.value = text;
    temp.style.position = "fixed";
    temp.style.opacity = "0";
    document.body.appendChild(temp);
    temp.select();
    const ok = document.execCommand("copy");
    temp.remove();
    if (ok) {
      showToast(successMsg, "ok");
      return true;
    }
    showToast("Clipboard permission denied.", "err");
    return false;
  }
}

async function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.authToken) {
    headers.set("Authorization", `Bearer ${state.authToken}`);
  }
  const res = await fetch(path, { ...options, headers });
  if (res.status === 401) {
    openAuthModal("Token missing or invalid.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

const queue = new UploadQueueManager({
  getAuthToken: () => state.authToken,
  onUpdate: () => scheduleQueueRender(),
  onFileCompleted: (fileInfo) => {
    const existingIdx = state.sessionLinks.findIndex((x) => x.key === fileInfo.key);
    const entry = {
      key: fileInfo.key,
      size: fileInfo.size,
      contentType: fileInfo.contentType,
      url: getDisplayUrl(fileInfo.key),
    };
    if (existingIdx >= 0) {
      state.sessionLinks[existingIdx] = entry;
    } else {
      state.sessionLinks.push(entry);
    }
    renderSessionLinks();
    if (queue.activeCount <= 1 && queue.items.every((i) => i.status === "completed" || i.status === "failed")) {
      loadExplorer(state.explorer.prefix);
    }
  },
  onAuthError: () => {
    openAuthModal("Access token expired or invalid.");
  },
});

function scheduleQueueRender() {
  if (state.renderScheduled) return;
  state.renderScheduled = true;
  requestAnimationFrame(() => {
    state.renderScheduled = false;
    renderQueue();
  });
}

function renderQueue() {
  const items = queue.items;
  if (items.length === 0) {
    els.queueSummary.classList.add("hidden");
    return;
  }

  els.queueSummary.classList.remove("hidden");
  const stats = queue.getStats();

  els.summaryCounts.textContent = `${stats.completedCount} / ${stats.totalCount} files`;
  els.summaryBytes.textContent = `${formatBytes(stats.uploadedBytes)} / ${formatBytes(stats.totalBytes)}`;
  els.summarySpeed.textContent = `${formatBytes(stats.speedBps)}/s`;
  els.summaryEta.textContent =
    stats.activeCount > 0 ? `ETA ${formatDuration(stats.etaSeconds)}` : stats.completedCount === stats.totalCount ? "Done" : "Idle";
  els.globalProgressFill.style.width = `${stats.overallPercent}%`;

  els.pauseAllBtn.classList.toggle("hidden", stats.isPausedAll || (stats.activeCount === 0 && stats.queuedCount === 0));
  els.resumeAllBtn.classList.toggle("hidden", !stats.isPausedAll && stats.pausedCount === 0);
  els.retryFailedBtn.classList.toggle("hidden", stats.failedCount === 0);

  const searchTerm = state.queueSearch.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (state.queueFilter === "uploading") {
      if (item.status !== "uploading" && item.status !== "queued" && item.status !== "paused") {
        return false;
      }
    } else if (state.queueFilter !== "all" && item.status !== state.queueFilter) {
      return false;
    }

    if (searchTerm && !item.key.toLowerCase().includes(searchTerm)) {
      return false;
    }
    return true;
  });

  const visibleLimit = state.showAllQueue ? filtered.length : MAX_RENDERED_QUEUE_ITEMS;
  const visibleItems = filtered.slice(0, visibleLimit);

  els.queueList.innerHTML = visibleItems
    .map((item) => {
      const statusLabel = item.status;
      const pct = item.status === "completed" ? 100 : item.progress;
      const mpNote = item.size >= queue.multipartThresholdBytes ? "Multipart" : "Single";
      const fileUrl = item.status === "completed" ? getDisplayUrl(item.result?.key || item.key) : "";

      let actionButtons = "";
      if (item.status === "uploading" || item.status === "queued") {
        actionButtons += `<button class="btn btn-ghost btn-xs" data-q-action="pause" data-id="${escapeAttr(item.id)}" type="button">Pause</button>`;
        actionButtons += `<button class="btn btn-danger btn-xs" data-q-action="cancel" data-id="${escapeAttr(item.id)}" type="button">Cancel</button>`;
      } else if (item.status === "paused") {
        actionButtons += `<button class="btn btn-secondary btn-xs" data-q-action="resume" data-id="${escapeAttr(item.id)}" type="button">Resume</button>`;
        actionButtons += `<button class="btn btn-danger btn-xs" data-q-action="cancel" data-id="${escapeAttr(item.id)}" type="button">Cancel</button>`;
      } else if (item.status === "failed") {
        actionButtons += `<button class="btn btn-secondary btn-xs" data-q-action="resume" data-id="${escapeAttr(item.id)}" type="button">Retry</button>`;
        actionButtons += `<button class="btn btn-danger btn-xs" data-q-action="cancel" data-id="${escapeAttr(item.id)}" type="button">Remove</button>`;
      } else if (item.status === "completed") {
        actionButtons += `<button class="btn btn-primary btn-xs" data-q-action="copy" data-url="${escapeAttr(fileUrl)}" type="button">Copy Link</button>`;
      }

      return `
        <div class="queue-item">
          <div class="queue-item-meta">
            <div class="queue-item-name" title="${escapeAttr(item.key)}">${escapeHtml(item.key)}</div>
            <div class="queue-item-sub">
              <span class="status-badge status-${escapeAttr(statusLabel)}">${escapeHtml(statusLabel)}</span>
              <span>${escapeHtml(formatBytes(item.uploadedBytes))} / ${escapeHtml(formatBytes(item.size))} (${pct}%)</span>
              <span>${mpNote}</span>
              ${item.error ? `<span class="error-text">${escapeHtml(item.error)}</span>` : ""}
            </div>
          </div>
          <div class="queue-item-actions">${actionButtons}</div>
          <div class="queue-item-progress">
            <div class="progress-track">
              <div class="progress-fill" style="width: ${pct}%"></div>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  if (filtered.length > visibleLimit) {
    els.queueOverflowNote.classList.remove("hidden");
    els.queueOverflowNote.innerHTML = `Showing first ${visibleLimit} of ${filtered.length} matching items. <button id="show-all-queue-btn" class="btn btn-ghost btn-xs" type="button">Show all</button>`;
    document.getElementById("show-all-queue-btn")?.addEventListener("click", () => {
      state.showAllQueue = true;
      renderQueue();
    });
  } else {
    els.queueOverflowNote.classList.add("hidden");
  }
}

function renderSessionLinks() {
  const normalizedItems = state.sessionLinks.map((item) => ({
    ...item,
    url: getDisplayUrl(item.key),
  }));

  const count = normalizedItems.length;
  els.sessionLinksCount.textContent = String(count);
  els.copyAllSessionBtn.disabled = count === 0;
  els.downloadLinksBtn.disabled = count === 0;
  els.clearSessionLinksBtn.disabled = count === 0;

  if (count === 0) {
    els.sessionLinksEmpty.classList.remove("hidden");
    els.sessionLinksBody.classList.add("hidden");
    els.sessionLinksTextarea.value = "";
    els.sessionLinksList.innerHTML = "";
    return;
  }

  els.sessionLinksEmpty.classList.add("hidden");
  els.sessionLinksBody.classList.remove("hidden");

  const format = els.linkFormatSelect.value;
  els.sessionLinksTextarea.value = formatLinks(normalizedItems, format);

  const previewItems = normalizedItems.slice(-100).reverse();
  els.sessionLinksList.innerHTML = previewItems
    .map(
      (item) => `
      <div class="mini-link-row">
        <a class="mini-link-url" href="${escapeAttr(item.url)}" target="_blank" rel="noopener" title="${escapeAttr(item.url)}">${escapeHtml(item.url)}</a>
        <button class="btn btn-ghost btn-xs" data-copy-url="${escapeAttr(item.url)}" type="button">Copy</button>
      </div>
    `,
    )
    .join("");
}

async function loadExplorer(prefix = state.explorer.prefix, append = false) {
  if (!state.config.bucketBound) {
    els.explorerTbody.innerHTML = `<tr><td colspan="5" class="table-empty">Bind R2 bucket 'BUCKET' to browse files.</td></tr>`;
    return;
  }
  if (state.config.authRequired && !state.config.authorized && !state.authToken) {
    return;
  }

  state.explorer.loading = true;
  if (!append) {
    state.explorer.prefix = prefix;
    state.explorer.folders = [];
    state.explorer.files = [];
    state.explorer.cursor = null;
    state.explorer.selectedKeys.clear();
    els.explorerTbody.innerHTML = `<tr><td colspan="5" class="table-empty">Loading...</td></tr>`;
  }

  try {
    const params = new URLSearchParams({
      prefix: state.explorer.prefix,
      limit: "500",
    });
    if (append && state.explorer.cursor) {
      params.set("cursor", state.explorer.cursor);
    }

    const data = await apiFetch(`/api/files?${params.toString()}`);
    if (append) {
      state.explorer.folders = Array.from(
        new Set([...state.explorer.folders, ...(data.folders || [])]),
      );
      state.explorer.files = [...state.explorer.files, ...(data.files || [])];
    } else {
      state.explorer.folders = data.folders || [];
      state.explorer.files = data.files || [];
    }
    state.explorer.truncated = Boolean(data.truncated);
    state.explorer.cursor = data.cursor || null;

    renderExplorer();
  } catch (err) {
    els.explorerTbody.innerHTML = `<tr><td colspan="5" class="table-empty error-text">${escapeHtml(err.message)}</td></tr>`;
  } finally {
    state.explorer.loading = false;
  }
}

async function loadAllPagesInExplorer() {
  while (state.explorer.truncated && state.explorer.cursor) {
    await loadExplorer(state.explorer.prefix, true);
  }
}

async function fetchAllFilesRecursive(prefix) {
  const allFiles = [];
  let cursor = null;
  let truncated = false;
  do {
    const params = new URLSearchParams({
      prefix,
      recursive: "true",
      limit: "1000",
    });
    if (cursor) params.set("cursor", cursor);
    const data = await apiFetch(`/api/files?${params.toString()}`);
    for (const file of data.files || []) {
      allFiles.push({
        ...file,
        url: getDisplayUrl(file.key),
      });
    }
    truncated = Boolean(data.truncated);
    cursor = data.cursor || null;
  } while (truncated && cursor);
  return allFiles;
}

function renderBreadcrumbs() {
  const prefix = state.explorer.prefix;
  const parts = prefix.split("/").filter(Boolean);
  let html = `<button class="crumb-btn" data-prefix="" type="button">Root</button>`;
  let running = "";
  for (const part of parts) {
    running += `${part}/`;
    html += `<span class="crumb-sep">/</span><button class="crumb-btn" data-prefix="${escapeAttr(running)}" type="button">${escapeHtml(part)}</button>`;
  }
  els.breadcrumbs.innerHTML = html;
}

function renderExplorer() {
  renderBreadcrumbs();
  const search = state.explorer.search.trim().toLowerCase();
  const prefixLen = state.explorer.prefix.length;

  const folders = state.explorer.folders.filter((f) => {
    const name = f.slice(prefixLen);
    return !search || name.toLowerCase().includes(search);
  });

  const files = state.explorer.files.filter((f) => {
    const name = f.key.slice(prefixLen);
    return !search || name.toLowerCase().includes(search) || f.key.toLowerCase().includes(search);
  });

  const selectedCount = state.explorer.selectedKeys.size;
  els.selectionBar.classList.toggle("hidden", selectedCount === 0);
  els.selectionCount.textContent = `${selectedCount} file${selectedCount === 1 ? "" : "s"} selected`;

  els.selectAllCheckbox.checked =
    files.length > 0 && files.every((f) => state.explorer.selectedKeys.has(f.key));

  if (folders.length === 0 && files.length === 0) {
    els.explorerTbody.innerHTML = `<tr><td colspan="5" class="table-empty">No files or folders found here.</td></tr>`;
  } else {
    const folderRows = folders
      .map((folderPrefix) => {
        const displayName = folderPrefix.slice(prefixLen) || folderPrefix;
        return `
          <tr>
            <td class="col-check">&mdash;</td>
            <td class="file-name-cell">
              <button class="folder-link" data-open-folder="${escapeAttr(folderPrefix)}" type="button">
                &#128193; ${escapeHtml(displayName)}
              </button>
            </td>
            <td class="col-size">Folder</td>
            <td class="col-date">&mdash;</td>
            <td class="col-actions">
              <div class="row-actions">
                <button class="btn btn-primary btn-xs" data-copy-folder="${escapeAttr(folderPrefix)}" type="button">Copy Links</button>
                <button class="btn btn-danger btn-xs" data-delete-folder="${escapeAttr(folderPrefix)}" type="button">Delete</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    const fileRows = files
      .map((file) => {
        const displayName = file.key.slice(prefixLen) || file.key;
        const url = getDisplayUrl(file.key);
        const downloadUrl = `${window.location.origin}/files/${encodeKeyForUrl(file.key)}?download=1`;
        const checked = state.explorer.selectedKeys.has(file.key) ? "checked" : "";
        const dateText = file.uploaded ? new Date(file.uploaded).toLocaleString() : "";

        return `
          <tr>
            <td class="col-check">
              <input type="checkbox" class="file-select-cb" data-key="${escapeAttr(file.key)}" ${checked} aria-label="Select ${escapeAttr(displayName)}" />
            </td>
            <td class="file-name-cell" title="${escapeAttr(file.key)}">${escapeHtml(displayName)}</td>
            <td class="col-size">${escapeHtml(formatBytes(file.size))}</td>
            <td class="col-date">${escapeHtml(dateText)}</td>
            <td class="col-actions">
              <div class="row-actions">
                <button class="btn btn-primary btn-xs" data-copy-url="${escapeAttr(url)}" type="button">Copy Link</button>
                <a class="btn btn-ghost btn-xs" href="${escapeAttr(url)}" target="_blank" rel="noopener">Open</a>
                <a class="btn btn-ghost btn-xs" href="${escapeAttr(downloadUrl)}" download>Save</a>
                <button class="btn btn-danger btn-xs" data-delete-key="${escapeAttr(file.key)}" type="button">Del</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    els.explorerTbody.innerHTML = folderRows + fileRows;
  }

  if (state.explorer.truncated) {
    els.explorerPagination.classList.remove("hidden");
    els.explorerCountLabel.textContent = `Loaded ${state.explorer.files.length} files (more available)`;
  } else {
    els.explorerPagination.classList.add("hidden");
  }
}

function openAuthModal(errorMessage = "") {
  els.authModal.classList.remove("hidden");
  if (errorMessage) {
    els.authErrorMsg.textContent = errorMessage;
    els.authErrorMsg.classList.remove("hidden");
  } else {
    els.authErrorMsg.classList.add("hidden");
  }
  els.authTokenInput.focus();
}

function closeAuthModal() {
  els.authModal.classList.add("hidden");
  els.authErrorMsg.classList.add("hidden");
}

function updateTopbarPills() {
  if (state.config.bucketBound) {
    els.bucketStatusPill.className = "pill pill-ok";
    els.bucketStatusPill.textContent = "R2 Connected";
    els.setupWarning.classList.add("hidden");
  } else {
    els.bucketStatusPill.className = "pill pill-err";
    els.bucketStatusPill.textContent = "R2 Not Bound";
    els.setupWarning.classList.remove("hidden");
  }

  if (state.config.authRequired) {
    els.authStatusBtn.className = state.config.authorized ? "pill pill-ok" : "pill pill-warn";
    els.authStatusBtn.textContent = state.config.authorized ? "Protected (Unlocked)" : "Locked";
  } else {
    els.authStatusBtn.className = "pill pill-warn";
    els.authStatusBtn.textContent = "Open Mode (No AUTH_TOKEN)";
  }
}

function syncPublicBaseUrlUI() {
  const effective = getEffectivePublicBase();
  const serverDefault = state.config.publicBucketUrl || `${window.location.origin}/files`;
  els.customBaseUrlInput.value = state.customBaseUrl;
  els.customBaseUrlInput.placeholder = serverDefault;
  els.quickBaseUrlInput.value = effective;
  els.quickBaseUrlInput.placeholder = serverDefault;
}

function updateCustomBaseUrl(value) {
  state.customBaseUrl = String(value || "").trim().replace(/\/+$/, "");
  if (state.customBaseUrl === state.config.publicBucketUrl) {
    state.customBaseUrl = "";
  }
  if (state.customBaseUrl) {
    localStorage.setItem(STORAGE_KEYS.customBaseUrl, state.customBaseUrl);
  } else {
    localStorage.removeItem(STORAGE_KEYS.customBaseUrl);
  }
  syncPublicBaseUrlUI();
  renderSessionLinks();
  renderExplorer();
  renderQueue();
}

async function initConfig() {
  try {
    const config = await apiFetch("/api/config");
    state.config = config;
    updateTopbarPills();
    syncPublicBaseUrlUI();

    if (config.authRequired && !config.authorized) {
      openAuthModal();
    } else {
      closeAuthModal();
      await loadExplorer("");
    }
  } catch (err) {
    showToast(`Failed to load config: ${err.message}`, "err");
  }
}

function handleNewEntries(entries) {
  if (!entries || entries.length === 0) return;
  const prefix = els.targetPrefixInput.value.trim();
  const preserveFolders = els.preserveFoldersCheckbox.checked;
  const conflict = els.conflictSelect.value;

  const added = queue.enqueueFiles(entries, {
    prefix,
    preserveFolders,
    conflict,
  });

  if (added.length > 0) {
    showToast(`Queued ${added.length} file${added.length === 1 ? "" : "s"} for upload.`, "ok");
  }
}

function bindEvents() {
  // Settings
  syncPublicBaseUrlUI();
  const savedConcurrency = localStorage.getItem(STORAGE_KEYS.concurrency);
  if (savedConcurrency) {
    els.concurrencySelect.value = savedConcurrency;
    queue.setSettings({ concurrency: Number(savedConcurrency) });
  }
  const savedChunk = localStorage.getItem(STORAGE_KEYS.chunkSize);
  if (savedChunk) {
    els.chunkSizeSelect.value = savedChunk;
    queue.setSettings({ chunkSizeBytes: Number(savedChunk) });
  }

  els.settingsToggleBtn.addEventListener("click", () => {
    els.settingsDrawer.classList.toggle("hidden");
  });
  els.settingsCloseBtn.addEventListener("click", () => {
    els.settingsDrawer.classList.add("hidden");
  });
  els.customBaseUrlInput.addEventListener("input", () => {
    updateCustomBaseUrl(els.customBaseUrlInput.value);
  });
  els.quickBaseUrlInput.addEventListener("input", () => {
    updateCustomBaseUrl(els.quickBaseUrlInput.value);
  });
  els.resetBaseUrlBtn.addEventListener("click", () => {
    state.customBaseUrl = "";
    localStorage.removeItem(STORAGE_KEYS.customBaseUrl);
    syncPublicBaseUrlUI();
    renderSessionLinks();
    renderExplorer();
    renderQueue();
    showToast("Reset to default public link domain.", "ok");
  });
  els.concurrencySelect.addEventListener("change", () => {
    const val = Number(els.concurrencySelect.value);
    localStorage.setItem(STORAGE_KEYS.concurrency, String(val));
    queue.setSettings({ concurrency: val });
  });
  els.chunkSizeSelect.addEventListener("change", () => {
    const val = Number(els.chunkSizeSelect.value);
    localStorage.setItem(STORAGE_KEYS.chunkSize, String(val));
    queue.setSettings({ chunkSizeBytes: val });
  });

  els.syncExplorerPrefixBtn.addEventListener("click", () => {
    els.targetPrefixInput.value = state.explorer.prefix.replace(/\/+$/, "");
    showToast("Prefix synced to current Explorer folder.", "ok");
  });

  // Auth
  els.authStatusBtn.addEventListener("click", () => {
    if (!state.config.authRequired) {
      showToast("Set AUTH_TOKEN secret in Cloudflare Dashboard to enable login protection.", "ok");
      return;
    }
    if (state.config.authorized) {
      if (confirm("Clear saved access token and lock this session?")) {
        state.authToken = "";
        localStorage.removeItem(STORAGE_KEYS.authToken);
        initConfig();
      }
    } else {
      openAuthModal();
    }
  });

  els.authForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const token = els.authTokenInput.value.trim();
    if (!token) return;
    state.authToken = token;
    try {
      await apiFetch("/api/auth/verify", { method: "POST" });
      localStorage.setItem(STORAGE_KEYS.authToken, token);
      els.authTokenInput.value = "";
      closeAuthModal();
      await initConfig();
      showToast("Unlocked!", "ok");
    } catch {
      state.authToken = "";
      localStorage.removeItem(STORAGE_KEYS.authToken);
      openAuthModal("Invalid access token.");
    }
  });

  // Pickers & Drag/Drop
  els.selectFilesBtn.addEventListener("click", () => els.fileInput.click());
  els.selectFolderBtn.addEventListener("click", () => els.folderInput.click());

  els.fileInput.addEventListener("change", () => {
    const entries = Array.from(els.fileInput.files || []).map((file) => ({
      file,
      relativePath: file.name,
    }));
    handleNewEntries(entries);
    els.fileInput.value = "";
  });

  els.folderInput.addEventListener("change", () => {
    const entries = Array.from(els.folderInput.files || []).map((file) => ({
      file,
      relativePath: file.webkitRelativePath || file.name,
    }));
    handleNewEntries(entries);
    els.folderInput.value = "";
  });

  ["dragenter", "dragover"].forEach((evName) => {
    els.dropZone.addEventListener(evName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      els.dropZone.classList.add("drag-over");
    });
  });

  ["dragleave", "drop"].forEach((evName) => {
    els.dropZone.addEventListener(evName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (evName === "dragleave" && els.dropZone.contains(e.relatedTarget)) {
        return;
      }
      els.dropZone.classList.remove("drag-over");
    });
  });

  els.dropZone.addEventListener("drop", async (e) => {
    try {
      const entries = await collectDroppedItems(e.dataTransfer);
      handleNewEntries(entries);
    } catch (err) {
      showToast(`Failed to read dropped items: ${err.message}`, "err");
    }
  });

  // Queue controls
  els.pauseAllBtn.addEventListener("click", () => queue.pauseAll());
  els.resumeAllBtn.addEventListener("click", () => queue.resumeAll());
  els.retryFailedBtn.addEventListener("click", () => queue.retryFailed());
  els.clearCompletedBtn.addEventListener("click", () => queue.clearCompleted());
  els.cancelAllBtn.addEventListener("click", async () => {
    await queue.cancelAll();
    showToast("Cancelled active/pending uploads.", "ok");
  });

  els.filterTabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      els.filterTabs.forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      state.queueFilter = tab.dataset.filter || "all";
      renderQueue();
    });
  });

  els.queueSearchInput.addEventListener("input", () => {
    state.queueSearch = els.queueSearchInput.value;
    renderQueue();
  });

  els.queueList.addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-q-action]");
    if (!btn) return;
    const action = btn.dataset.qAction;
    const id = btn.dataset.id;
    if (action === "pause") queue.pauseItem(id);
    else if (action === "resume") queue.resumeItem(id);
    else if (action === "cancel") await queue.cancelItem(id);
    else if (action === "copy") await copyText(btn.dataset.url, "File link copied!");
  });

  // Batch Links Controls
  els.linkFormatSelect.addEventListener("change", () => renderSessionLinks());

  els.copyAllSessionBtn.addEventListener("click", async () => {
    const text = els.sessionLinksTextarea.value;
    await copyText(
      text,
      `Copied ${state.sessionLinks.length} link${state.sessionLinks.length === 1 ? "" : "s"}!`,
    );
  });

  els.downloadLinksBtn.addEventListener("click", () => {
    const format = els.linkFormatSelect.value;
    const extMap = {
      urls: "txt",
      markdown: "md",
      "html-a": "html",
      "html-img": "html",
      json: "json",
      csv: "csv",
    };
    const ext = extMap[format] || "txt";
    const blob = new Blob([els.sessionLinksTextarea.value], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `r2-links.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  });

  els.clearSessionLinksBtn.addEventListener("click", () => {
    state.sessionLinks = [];
    renderSessionLinks();
  });

  els.sessionLinksList.addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-copy-url]");
    if (!btn) return;
    await copyText(btn.dataset.copyUrl, "Link copied!");
  });

  // Explorer Controls
  els.refreshExplorerBtn.addEventListener("click", () => loadExplorer(state.explorer.prefix));
  els.loadMoreBtn.addEventListener("click", () => loadExplorer(state.explorer.prefix, true));
  els.loadAllBtn.addEventListener("click", () => loadAllPagesInExplorer());

  els.explorerSearchInput.addEventListener("input", () => {
    state.explorer.search = els.explorerSearchInput.value;
    renderExplorer();
  });

  els.breadcrumbs.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-prefix]");
    if (!btn) return;
    loadExplorer(btn.dataset.prefix || "");
  });

  els.copyFolderRecursiveBtn.addEventListener("click", async () => {
    try {
      const files = await fetchAllFilesRecursive(state.explorer.prefix);
      if (files.length === 0) {
        showToast("No files found in this folder.", "err");
        return;
      }
      const formatted = formatLinks(files, els.linkFormatSelect.value);
      await copyText(formatted, `Copied all ${files.length} links!`);
    } catch (err) {
      showToast(`Failed to gather links: ${err.message}`, "err");
    }
  });

  els.selectAllCheckbox.addEventListener("change", () => {
    const checked = els.selectAllCheckbox.checked;
    const search = state.explorer.search.trim().toLowerCase();
    const prefixLen = state.explorer.prefix.length;
    for (const file of state.explorer.files) {
      const name = file.key.slice(prefixLen);
      if (search && !name.toLowerCase().includes(search) && !file.key.toLowerCase().includes(search)) {
        continue;
      }
      if (checked) state.explorer.selectedKeys.add(file.key);
      else state.explorer.selectedKeys.delete(file.key);
    }
    renderExplorer();
  });

  els.clearSelectionBtn.addEventListener("click", () => {
    state.explorer.selectedKeys.clear();
    renderExplorer();
  });

  els.copySelectedBtn.addEventListener("click", async () => {
    const selectedFiles = state.explorer.files
      .filter((f) => state.explorer.selectedKeys.has(f.key))
      .map((f) => ({ ...f, url: getDisplayUrl(f.key) }));
    const formatted = formatLinks(selectedFiles, els.linkFormatSelect.value);
    await copyText(formatted, `Copied ${selectedFiles.length} selected links!`);
  });

  els.deleteSelectedBtn.addEventListener("click", async () => {
    const keys = Array.from(state.explorer.selectedKeys);
    if (keys.length === 0) return;
    if (!confirm(`Delete ${keys.length} selected file(s) from R2 permanently?`)) return;
    try {
      await apiFetch("/api/files", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keys }),
      });
      state.explorer.selectedKeys.clear();
      showToast(`Deleted ${keys.length} file(s).`, "ok");
      await loadExplorer(state.explorer.prefix);
    } catch (err) {
      showToast(`Delete failed: ${err.message}`, "err");
    }
  });

  els.explorerTbody.addEventListener("change", (e) => {
    const cb = e.target.closest("input.file-select-cb");
    if (!cb) return;
    const key = cb.dataset.key;
    if (cb.checked) state.explorer.selectedKeys.add(key);
    else state.explorer.selectedKeys.delete(key);
    renderExplorer();
  });

  els.explorerTbody.addEventListener("click", async (e) => {
    const openFolderBtn = e.target.closest("button[data-open-folder]");
    if (openFolderBtn) {
      loadExplorer(openFolderBtn.dataset.openFolder);
      return;
    }

    const copyBtn = e.target.closest("button[data-copy-url]");
    if (copyBtn) {
      await copyText(copyBtn.dataset.copyUrl, "Link copied!");
      return;
    }

    const copyFolderBtn = e.target.closest("button[data-copy-folder]");
    if (copyFolderBtn) {
      const folderPrefix = copyFolderBtn.dataset.copyFolder;
      try {
        const files = await fetchAllFilesRecursive(folderPrefix);
        if (files.length === 0) {
          showToast("Folder is empty.", "err");
          return;
        }
        const formatted = formatLinks(files, els.linkFormatSelect.value);
        await copyText(formatted, `Copied ${files.length} links from ${folderPrefix}!`);
      } catch (err) {
        showToast(`Failed to copy folder links: ${err.message}`, "err");
      }
      return;
    }

    const deleteFolderBtn = e.target.closest("button[data-delete-folder]");
    if (deleteFolderBtn) {
      const folderPrefix = deleteFolderBtn.dataset.deleteFolder;
      if (!confirm(`Delete folder "${folderPrefix}" and ALL files inside it permanently?`)) {
        return;
      }
      try {
        const res = await apiFetch("/api/files", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prefix: folderPrefix }),
        });
        showToast(`Deleted ${res.deletedCount} file(s) from ${folderPrefix}.`, "ok");
        await loadExplorer(state.explorer.prefix);
      } catch (err) {
        showToast(`Failed to delete folder: ${err.message}`, "err");
      }
      return;
    }

    const deleteKeyBtn = e.target.closest("button[data-delete-key]");
    if (deleteKeyBtn) {
      const key = deleteKeyBtn.dataset.deleteKey;
      if (!confirm(`Delete "${key}" permanently?`)) return;
      try {
        await apiFetch("/api/files", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ keys: [key] }),
        });
        state.explorer.selectedKeys.delete(key);
        showToast("File deleted.", "ok");
        await loadExplorer(state.explorer.prefix);
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, "err");
      }
    }
  });
}

bindEvents();
initConfig();
