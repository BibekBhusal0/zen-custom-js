import { getSearchEngineFavicon } from "../utils/favicon.js";
import { startupFinish } from "../utils/startup-finish.js";
import { parseElement, escapeXmlAttribute } from "../utils/parse.js";
import { PREFS } from "./utils/prefs.js";
import { addPrefListener, removePrefListener } from "../utils/pref.js";
import { getVisibleEngines, getEngineByName, getDefaultEngine } from "../utils/search-service.js";
import { openLink } from "../utils/open-link.js";
import { setupCommandPaletteIntegration } from "./command-palette.js";

const SearchEngineSwitcher = {
  _container: null,
  _engineSelect: null,
  _engineOptions: null,
  _selectionFade: null,
  _dragHandle: null,
  _closeBtn: null,
  _dismissedBrowsers: new WeakSet(),
  _engineCache: [],
  _currentSearchInfo: null,
  _isDragging: false,
  _startY: 0,
  _initialTop: 0,
  _preferredTop: null,
  _pane: null,
  _positionTimer: null,
  _dragBounds: null,
  _dragMoved: false,
  _containerObserver: null,
  _sizeListener: null,
  _boundListeners: {},
  _progressListener: null,
  _resizeObserver: null,

  async init() {
    if (!PREFS.enabled) {
      PREFS.debugLog("Initialization aborted: feature is disabled.");
      return;
    }
    PREFS.debugLog("Initializing...");
    await this.buildEngineRegexCache();
    this.createUI();
    this.attachEventListeners();
    this.updateSwitcherVisibility();
  },

  destroy() {
    this._hide();
    this._pane = null;
    this._container?.remove();
    this.removeEventListeners();
    this._container = null;
    this._engineSelect = null;
    this._engineOptions = null;
    this._dragHandle = null;
    this._closeBtn = null;
    PREFS.debugLog("Destroyed successfully.");
  },

  async buildEngineRegexCache() {
    PREFS.debugLog("Building engine regex cache...");
    this._engineCache = [];
    const engines = await getVisibleEngines();
    const PLACEHOLDER = "SEARCH_TERM_PLACEHOLDER_E6A8D";

    for (const engine of engines) {
      try {
        const submission = engine.getSubmission(PLACEHOLDER);
        if (!submission) continue;

        let regexString = submission.uri.spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const placeholderRegex = PLACEHOLDER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        regexString = regexString.replace(placeholderRegex, "([^&]*)");

        this._engineCache.push({
          engine,
          regex: new RegExp(`^${regexString}`),
        });
      } catch (e) {
        PREFS.debugError(`Failed to process engine ${engine.name}`, e);
      }
    }
  },

  matchUrl(url) {
    if (!url) return null;
    for (const item of this._engineCache) {
      const match = url.match(item.regex);
      if (match && match[1]) {
        try {
          const term = decodeURIComponent(match[1].replace(/\+/g, " "));
          PREFS.debugLog(`Matched: Engine='${item.engine.name}', Term='${term}'`);
          return { engine: item.engine, term };
        } catch {
          continue;
        }
      }
    }
    return this.matchGenericSearchUrl(url);
  },

  /**
   * Fallback for search pages whose engine isn't among the known/visible
   * engines: extract the term from common search query params and
   * best-effort match the hostname against known engine names.
   * `engine` may be null when no known engine matches.
   */
  matchGenericSearchUrl(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }

    let term = null;
    const searchParams = ["q", "query", "search", "text", "p", "wd"];
    for (const key of searchParams) {
      const value = parsed.searchParams.get(key);
      if (value && value.trim()) {
        term = value.trim();
        break;
      }
    }
    if (!term) return null;

    const host = parsed.hostname.toLowerCase().replace(/[^a-z0-9]/g, "");
    let engine = null;
    for (const { engine: candidate } of this._engineCache) {
      const nameKey = candidate.name.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (nameKey && host.includes(nameKey)) {
        engine = candidate;
        break;
      }
    }

    PREFS.debugLog(`Generic match: Engine='${engine?.name ?? "unknown"}', Term='${term}'`);
    return { engine, term, host: parsed.hostname };
  },

  updateSwitcherVisibility() {
    const url = gBrowser.selectedBrowser.currentURI.spec;
    const newSearchInfo = this.matchUrl(url);

    if (newSearchInfo) {
      this._currentSearchInfo = newSearchInfo;
      if (this._dismissedBrowsers.has(gBrowser.selectedBrowser)) {
        this._hide();
        return;
      }
      this._show();
    } else {
      this._currentSearchInfo = null;
      this._hide();
    }
  },

  _show() {
    if (!this._container) return;
    if (this._dismissedBrowsers.has(gBrowser.selectedBrowser)) return;
    this._container.style.display = "flex";
    // Keep the old label until the switcher has folded away.
    if (!this._selectionFade) this.updateSelectedEngineDisplay();
    this.updatePosition();
  },

  _hide() {
    if (!this._container) return;
    this._container.style.display = "none";
    this.cancelDrag();
    clearTimeout(this._positionTimer);
    this.hideOptionsOnClickOutside();
  },

  updateSelectedEngineDisplay() {
    if (!this._currentSearchInfo || !this._engineSelect) return;
    const { engine, host } = this._currentSearchInfo;
    const img = parseElement("<img>");
    img.src = engine
      ? getSearchEngineFavicon(engine)
      : "chrome://browser/skin/zen-icons/search-glass.svg";
    const label = engine ? engine.name : host || "Unknown search";
    const nameSpan = parseElement(`<span>${escapeXmlAttribute(label)}</span>`);
    this._engineSelect.replaceChildren(img, nameSpan);
    this._engineOptions?.querySelectorAll(".ses-engine-option").forEach((opt) => {
      const optLabel = opt.querySelector("span")?.textContent;
      opt.dataset.current = optLabel === label ? "true" : "false";
    });
  },

  handleEnabledChange(pref) {
    if (pref.value) this.init();
    else this.destroy();
  },

  handleTabSelect() {
    this._hide();
    this.updateSwitcherVisibility();
    this.observeSelectedBrowser();
    // Zen fires GlanceOpen once the Glance animation has finished (handled in
    // attachEventListeners). The timer covers Zen versions without that event.
    if (gBrowser.selectedTab?.hasAttribute("zen-glance-tab")) {
      this.schedulePosition();
    }
  },

  onLocationChange(browser) {
    if (browser === gBrowser.selectedBrowser) {
      this.updateSwitcherVisibility();
    }
  },

  schedulePosition() {
    clearTimeout(this._positionTimer);
    if (this._container?.style.display === "flex") {
      this._positionTimer = setTimeout(() => this.updatePosition(), 500);
    }
  },

  observeSelectedBrowser() {
    // Reposition the UI whenever the active pane's size changes for any reason
    // (splitter drag, window resize, sidebar toggle, compact mode, ...).
    try {
      this._resizeObserver?.disconnect();
    } catch {
      // ignore
    }
    const browser = typeof gBrowser !== "undefined" ? gBrowser.selectedBrowser : null;
    if (!browser || !this._resizeObserver) return;
    try {
      this._resizeObserver.observe(browser);
    } catch (e) {
      PREFS.debugError("Failed to observe selected browser for repositioning.", e);
    }
  },

  updatePosition() {
    const container = this._container;
    if (container?.style.display !== "flex") return;
    // All split layouts can move the active page. Expanding a Glance can
    // also change the browser's bounds without selecting another tab.
    const inPane = window.gZenViewSplitter?.currentView >= 0 ||
      gBrowser.selectedTab?.hasAttribute("zen-glance-tab");
    const rect = inPane && gBrowser.selectedBrowser?.getBoundingClientRect();
    this._dragBounds = null;
    if (rect?.width && rect.height) {
      this._pane = rect;
      container.classList.add("in-split-view");
      container.style.setProperty("--ses-pane-x", `${rect.x}px`);
      container.style.setProperty("--ses-pane-width", `${rect.width}px`);
    } else if (this._pane) {
      this._pane = null;
      container.classList.remove("in-split-view");
      container.style.removeProperty("--ses-pane-x");
      container.style.removeProperty("--ses-pane-width");
    }
    this.applyPosition();
    if (this._engineOptions.style.display === "block") this.positionOptions();
  },

  async handleURLBarKey(event) {
    if (event.key !== "Enter") return;

    let engine;
    const term = gURLBar.value.trim();
    if (!term) return;

    try {
      const engineName = document
        .getElementById("urlbar-search-mode-indicator-title")
        .innerText.trim();
      engine = await getEngineByName(engineName);
    } catch {
      PREFS.debugLog("Search indicator not found. Using default engine.");
      engine = await getDefaultEngine();
    }

    if (engine && term) {
      PREFS.debugLog(`URL bar search detected. Engine: ${engine.name}, Term: ${term}`);
      this._currentSearchInfo = { engine, term };
      this._show();
    }
  },

  handleEngineClick(event, newEngine) {
    event.preventDefault();
    event.stopPropagation();

    if (this._selectionFade) return;
    if (newEngine.name === this._currentSearchInfo?.engine?.name) {
      PREFS.debugLog(`Clicked on same engine ('${newEngine.name}'). Closing menu.`);
      return this.closeAfterSelection(event.currentTarget);
    }

    if (!this._currentSearchInfo?.term) return;

    const term = this._currentSearchInfo.term;
    const newUrl = newEngine.getSubmission(term).uri.spec;

    let where = null;
    if (event.button === 0 && event.ctrlKey && !event.altKey && !event.shiftKey) {
      where = "vsplit";
    } else if (event.button === 0 && event.altKey) {
      where = "glance";
    } else if (event.button === 1) {
      where = "background tab";
    } else if (event.button === 0) {
      where = "current tab";
    }

    if (!where) return this.hideOptionsOnClickOutside();

    PREFS.debugLog(`Action: ${where}`);
    this.closeAfterSelection(event.currentTarget);
    // Start the search immediately. The location change supplies the next label.
    return openLink(newUrl, where);
  },

  closeAfterSelection(option) {
    const menu = this._engineOptions;
    if (!menu.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return this.hideOptionsOnClickOutside();
    }

    const dy = menu.classList.contains("popup-above") ? 4 : -4;
    let fade;
    try {
      fade = menu.animate([
        { opacity: 1, transform: "translateY(0)" },
        { opacity: 0, transform: `translateY(${dy}px)` },
      ], { delay: 55, duration: 200, easing: "ease-in-out", fill: "both" });
    } catch {
      return this.hideOptionsOnClickOutside();
    }
    this._selectionFade = { fade, option, search: this._currentSearchInfo };
    option.classList.add("is-picked");
    menu.inert = true;
    this._container.classList.remove("options-visible");
    fade.onfinish = fade.oncancel = () => {
      if (this._selectionFade?.fade === fade) this.hideOptionsOnClickOutside();
    };
  },

  positionOptions() {
    const rect = this._container.getBoundingClientRect();
    if (!rect.height) return;
    let above = rect.top - (this._pane?.top ?? 0);
    let below = (this._pane?.bottom ?? window.innerHeight) - rect.bottom;
    // A very short pane may not fit even two choices.
    if (Math.max(above, below) < 96) {
      above = rect.top;
      below = window.innerHeight - rect.bottom;
    }
    // The list scales with the switcher. Leave room for its 8px margin.
    const scale = rect.height / this._container.offsetHeight;
    const height = Math.max(0, (Math.max(above, below) - 6) / scale - 8);
    this._engineOptions.style.maxHeight = `min(50vh, ${height}px)`;
    this._engineOptions.classList.toggle("popup-below", below > above);
    this._engineOptions.classList.toggle("popup-above", above >= below);
  },

  toggleOptions(event) {
    event.stopPropagation();
    if (this._selectionFade) this.hideOptionsOnClickOutside();
    else if (this._engineOptions.style.display === "block") return this.hideOptionsOnClickOutside();
    this.positionOptions();
    this._engineOptions.style.display = "block";
    this._container.classList.add("options-visible");
  },

  hideOptionsOnClickOutside(event) {
    if (this._selectionFade) {
      // Ignore the click that follows the mousedown on the chosen row.
      if (event) return;
      const { fade, option, search } = this._selectionFade;
      this._selectionFade = null;
      fade.cancel();
      this._engineOptions.inert = false;
      option.classList.remove("is-picked");
      if (search !== this._currentSearchInfo && this._container.style.display === "flex") {
        this.updateSelectedEngineDisplay();
      }
    }
    this._engineOptions.style.display = "none";
    this._container.classList.remove("options-visible");
  },

  handleClose(event) {
    event.preventDefault();
    event.stopPropagation();
    this._dismissedBrowsers.add(gBrowser.selectedBrowser);
    this._hide();
    PREFS.debugLog("Switcher dismissed for this tab.");
  },

  // Limits for style.top that keep the whole switcher 10px inside the active pane.
  // The stylesheet centres the switcher on its top value (translateY(-50%)) and
  // scales it, so measure that offset instead of treating top as its top edge.
  // Returns null while the switcher has no size (hidden, e.g. in fullscreen).
  topBounds() {
    const rect = this._container.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const shift = rect.top - this._container.offsetTop;
    const min = (this._pane?.top ?? 0) + 10 - shift;
    const bottom = this._pane?.bottom ?? window.innerHeight;
    return { min, max: Math.max(min, bottom - rect.height - 10 - shift) };
  },

  // Show the remembered position, clamped to the current window. The saved
  // preference is left as it is, so the switcher goes back there once the
  // window is large enough again.
  applyPosition() {
    if (!this._container || this._isDragging || this._container.style.display !== "flex") return;
    let top = this._preferredTop;
    if (this._pane && top.endsWith("%")) {
      top = `${this._pane.top + this._pane.height * parseFloat(top) / 100}px`;
    }
    const px = /^(-?\d+(?:\.\d+)?)px$/.exec(top);
    if (px) {
      const bounds = this.topBounds();
      // Hidden by CSS: the container observer calls this again once it shows.
      if (!bounds) return;
      top = `${Math.min(Math.max(Number(px[1]), bounds.min), bounds.max)}px`;
    }
    if (this._container.style.top !== top) this._container.style.top = top;
  },

  createUI() {
    this._preferredTop = PREFS.yCoor;
    const container = parseElement(`
      <div id="search-engine-switcher-container" style="top: ${PREFS.yCoor};">
        <div id="ses-engine-select"></div>
        <div id="ses-drag-handle"></div>
        <div id="ses-close-btn" title="Hide switcher for this tab"><img src="chrome://browser/skin/zen-icons/close.svg"></div>
        <div id="ses-engine-options"></div>
      </div>
    `);
    this._container = container;
    this._engineSelect = container.querySelector("#ses-engine-select");
    this._dragHandle = container.querySelector("#ses-drag-handle");
    this._closeBtn = container.querySelector("#ses-close-btn");
    this._engineOptions = container.querySelector("#ses-engine-options");
    document.documentElement.append(this._container);
    this.populateEngineList();
  },

  async populateEngineList() {
    this._engineOptions.innerHTML = "";
    const engines = await getVisibleEngines();
    const currentName = this._currentSearchInfo?.engine?.name;
    engines.forEach((engine) => {
      const option = parseElement(`
        <div class="ses-engine-option" data-current="${engine.name === currentName}" title="Search with ${escapeXmlAttribute(engine.name)}">
          <span>${escapeXmlAttribute(engine.name)}</span>
        </div>
      `);
      const img = parseElement("<img>");
      img.src = getSearchEngineFavicon(engine);
      option.prepend(img);
      option.addEventListener("mousedown", (e) => this.handleEngineClick(e, engine));
      this._engineOptions.append(option);
    });
  },

  startDrag(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    this.hideOptionsOnClickOutside();
    this._isDragging = true;
    this._container.classList.add("is-dragging");
    this._dragHandle.style.cursor = "grabbing";
    this._startY = e.clientY;
    this._initialTop = this._container.offsetTop;
    // Measured once per drag; a window resize or a size change clears them.
    this._dragBounds = this.topBounds();
    this._dragMoved = false;
    document.addEventListener("mousemove", this._boundListeners.doDrag);
    document.addEventListener("mouseup", this._boundListeners.stopDrag);
  },

  doDrag(e) {
    if (!this._isDragging) return;
    e.preventDefault();
    this._dragBounds ??= this.topBounds();
    if (!this._dragBounds) return;
    const { min, max } = this._dragBounds;
    let newTop = this._initialTop + (e.clientY - this._startY);
    newTop = Math.max(min, Math.min(newTop, max));
    if (newTop !== this._initialTop) this._dragMoved = true;
    this._container.style.top = `${newTop}px`;
  },

  cancelDrag() {
    if (!this._isDragging) return;
    this._dragMoved = false;
    this.stopDrag();
    this.applyPosition();
  },

  stopDrag() {
    if (!this._isDragging) return;
    this._isDragging = false;
    this._container.classList.remove("is-dragging");
    this._dragHandle.style.cursor = "grab";
    this._dragBounds = null;
    // A click on the handle without moving keeps the remembered position, even
    // when the switcher is shown clamped in a small window.
    if (this._dragMoved) {
      // The window or the size may have changed during the drag. If the
      // switcher can't be measured now (hidden, e.g. in fullscreen), keep the
      // remembered position; it is shown clamped again when it reappears.
      const bounds = this.topBounds();
      const px = /^(-?\d+(?:\.\d+)?)px$/.exec(this._container.style.top);
      if (bounds && px) {
        const top = Math.min(Math.max(Number(px[1]), bounds.min), bounds.max);
        this._container.style.top = `${top}px`;
        this._preferredTop = this._container.style.top;
        if (PREFS.rememberPosition) {
          PREFS.yCoor = this._container.style.top;
        }
      }
    }
    this._dragMoved = false;
    document.removeEventListener("mousemove", this._boundListeners.doDrag);
    document.removeEventListener("mouseup", this._boundListeners.stopDrag);
  },

  attachEventListeners() {
    this._progressListener = {
      onLocationChange: this.onLocationChange.bind(this),
      QueryInterface: ChromeUtils.generateQI([
        "nsIWebProgressListener",
        "nsISupportsWeakReference",
      ]),
    };

    this._boundListeners.handleTabSelect = this.handleTabSelect.bind(this);
    this._boundListeners.handleURLBarKey = this.handleURLBarKey.bind(this);
    this._boundListeners.toggleOptions = this.toggleOptions.bind(this);
    this._boundListeners.hideOptionsOnClickOutside = this.hideOptionsOnClickOutside.bind(this);
    this._boundListeners.handleClose = this.handleClose.bind(this);
    this._boundListeners.startDrag = this.startDrag.bind(this);
    this._boundListeners.doDrag = this.doDrag.bind(this);
    this._boundListeners.stopDrag = this.stopDrag.bind(this);
    this._boundListeners.cancelDrag = this.cancelDrag.bind(this);
    this._boundListeners.onSplitViewActivated = this.updatePosition.bind(this);
    this._boundListeners.onSplitViewDeactivated = this.updatePosition.bind(this);
    this._boundListeners.onCompactModeToggled = this.updatePosition.bind(this);
    this._boundListeners.onResize = this.updatePosition.bind(this);
    this._boundListeners.onGlanceOpen = this.updatePosition.bind(this);
    this._boundListeners.onTabClose = () => {
      this.updatePosition();
      this.schedulePosition();
    };
    this._resizeObserver = new ResizeObserver(() => this.updatePosition());
    this.observeSelectedBrowser();
    // Clamp again when the switcher shows after being hidden by CSS (fullscreen):
    // its box goes from no size to its real size.
    this._containerObserver = new ResizeObserver(() => this.applyPosition());
    this._containerObserver.observe(this._container);
    // The size setting only changes a CSS transform, which the observer above
    // doesn't see, so clamp again after the new size has been drawn.
    this._sizeListener = addPrefListener(PREFS.SIZE, () => {
      this._dragBounds = null;
      requestAnimationFrame(() => this.updatePosition());
    });
    // Preference observers outlive the window, so remove this one when it closes.
    this._boundListeners.onUnload = () => {
      removePrefListener(this._sizeListener);
      this._sizeListener = null;
    };
    window.addEventListener("unload", this._boundListeners.onUnload, { once: true });

    gBrowser.tabContainer.addEventListener("TabSelect", this._boundListeners.handleTabSelect);
    gBrowser.addTabsProgressListener(this._progressListener);
    gURLBar.inputField.addEventListener("keydown", this._boundListeners.handleURLBarKey);
    this._engineSelect.addEventListener("click", this._boundListeners.toggleOptions);
    this._closeBtn.addEventListener("click", this._boundListeners.handleClose);
    document.addEventListener("click", this._boundListeners.hideOptionsOnClickOutside);
    this._dragHandle.addEventListener("mousedown", this._boundListeners.startDrag);
    gBrowser.tabContainer.addEventListener("TabClose", this._boundListeners.onTabClose);

    window.addEventListener(
      "ZenViewSplitter:SplitViewActivated",
      this._boundListeners.onSplitViewActivated
    );
    window.addEventListener(
      "ZenViewSplitter:SplitViewDeactivated",
      this._boundListeners.onSplitViewDeactivated
    );
    window.addEventListener("ZenCompactMode:Toggled", this._boundListeners.onCompactModeToggled);
    window.addEventListener("blur", this._boundListeners.cancelDrag);
    window.addEventListener("resize", this._boundListeners.onResize);
    window.addEventListener("GlanceOpen", this._boundListeners.onGlanceOpen);
  },

  removeEventListeners() {
    gBrowser.tabContainer.removeEventListener("TabSelect", this._boundListeners.handleTabSelect);
    if (this._progressListener) {
      gBrowser.removeTabsProgressListener(this._progressListener);
      this._progressListener = null;
    }
    gURLBar.inputField.removeEventListener("keydown", this._boundListeners.handleURLBarKey);
    this._engineSelect?.removeEventListener("click", this._boundListeners.toggleOptions);
    this._closeBtn?.removeEventListener("click", this._boundListeners.handleClose);
    document.removeEventListener("click", this._boundListeners.hideOptionsOnClickOutside);
    this._dragHandle?.removeEventListener("mousedown", this._boundListeners.startDrag);
    document.removeEventListener("mousemove", this._boundListeners.doDrag);
    document.removeEventListener("mouseup", this._boundListeners.stopDrag);
    gBrowser.tabContainer.removeEventListener("TabClose", this._boundListeners.onTabClose);

    window.removeEventListener(
      "ZenViewSplitter:SplitViewActivated",
      this._boundListeners.onSplitViewActivated
    );
    window.removeEventListener(
      "ZenViewSplitter:SplitViewDeactivated",
      this._boundListeners.onSplitViewDeactivated
    );
    window.removeEventListener("ZenCompactMode:Toggled", this._boundListeners.onCompactModeToggled);
    window.removeEventListener("blur", this._boundListeners.cancelDrag);
    window.removeEventListener("resize", this._boundListeners.onResize);
    window.removeEventListener("GlanceOpen", this._boundListeners.onGlanceOpen);
    window.removeEventListener("unload", this._boundListeners.onUnload);
    try {
      this._resizeObserver?.disconnect();
    } catch {
      // ignore
    }
    this._resizeObserver = null;
    this._containerObserver?.disconnect();
    this._containerObserver = null;
    removePrefListener(this._sizeListener);
    this._sizeListener = null;

    this._boundListeners = {};
  },
};

function init() {
  const handleEnabledChange = (pref) => {
    SearchEngineSwitcher.handleEnabledChange(pref);
  };

  PREFS.setInitialPrefs();

  if (PREFS.enabled) SearchEngineSwitcher.init();
  setupCommandPaletteIntegration(() => SearchEngineSwitcher._currentSearchInfo);

  addPrefListener(PREFS.ENABLED, handleEnabledChange);
}
startupFinish(init);
