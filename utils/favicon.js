/**
 * @param {string} domainOrUrl
 * @param {number} size
 * @returns {string}
 */
export function googleFaviconAPI(domainOrUrl, size = 32) {
  let domain;
  try {
    domain = new URL(domainOrUrl).hostname;
  } catch {
    domain = domainOrUrl;
  }
  return `https://s2.googleusercontent.com/s2/favicons?domain_url=https://${domain}&sz=${size}`;
}

/**
 * Gets a favicon for a search engine, with fallbacks.
 * @param {object} engine - The search engine object.
 * @returns {string} The URL of the favicon.
 */
export function getSearchEngineFavicon(engine) {
  const fallbackIcon = "chrome://browser/skin/search-glass.svg";
  if (engine?.iconURI?.spec) {
    return engine.iconURI.spec;
  }
  try {
    const submissionUrl = engine.getSubmission("test_query")?.uri.spec;
    if (submissionUrl) {
      return googleFaviconAPI(submissionUrl);
    }
  } catch {
    return fallbackIcon;
  }
  return fallbackIcon;
}

/**
 * Gets the browser's own icon for a search engine.
 * Current Firefox no longer has `iconURI`; engine icons are only available
 * through the async `getIconURL()`. Resolves to undefined when the engine has
 * no icon.
 * @param {object} engine - The search engine object.
 * @param {number} size - The preferred icon size in pixels.
 * @returns {Promise<string|undefined>} The URL of the engine's icon.
 */
export async function getSearchEngineIconURL(engine, size = 32) {
  try {
    if (typeof engine?.getIconURL === "function") {
      const url = await engine.getIconURL(size);
      if (url) return url;
    }
  } catch {
    // Fall back to the older property below.
  }
  return engine?.iconURI?.spec || undefined;
}

/**
 * Shows a search engine's icon in an image element.
 * If the icon is missing or broken, use a local magnifier. A favicon service
 * would receive the hostname even for a private or local search engine.
 * Engine icons can be `moz-extension:` or
 * `jar:` URLs, so pass a XUL `image` from `xulImage()`. A late answer is
 * ignored when the image was given another engine in the meantime or is no
 * longer in the document.
 * @param {Element} img - The XUL image to update.
 * @param {object} engine - The search engine object.
 * @param {number} size - The preferred icon size in pixels.
 */
export function setSearchEngineIcon(img, engine, size = 32) {
  const token = {};
  img._searchEngineIconToken = token;
  const fallback = "chrome://browser/skin/zen-icons/search-glass.svg";
  const isCurrent = () => img._searchEngineIconToken === token && img.isConnected;
  getSearchEngineIconURL(engine, size).then((url) => {
    if (!isCurrent()) return;
    img.setAttribute("src", url || fallback);
    // XUL images don't fire error events. Check the same URL in the owning window.
    if (url && url !== fallback) {
      const probe = new img.ownerDocument.defaultView.Image();
      probe.onerror = () => {
        if (isCurrent()) img.setAttribute("src", fallback);
      };
      probe.src = url;
    }
  });
}
