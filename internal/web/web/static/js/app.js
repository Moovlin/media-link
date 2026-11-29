/* Media Link web UI logic: routing, filtering, editing, tags, stats.
   The API client lives in api.js. */
(function () {
  "use strict";

  var API = window.MediaLinkAPI;
  var MEDIA_LINK = window.MediaLink || {};
  var BASE = MEDIA_LINK.UIBase || "";
  var META_FETCH = !!MEDIA_LINK.MetaFetch;
  var STATUS_OPTIONS = ["planned", "in_progress", "done", "archived"];
  var MEDIA_TYPES = ["book", "movie", "tv_show", "youtube_video", "article", "podcast", "audio", "website", "other"];
  var mediaTypes = MEDIA_TYPES.slice();

  var MEDIA_TYPE_COLORS = {
    book:          "#a78bfa",
    movie:         "#f472b6",
    tv_show:       "#fb7185",
    youtube_video: "#f87171",
    article:       "#38bdf8",
    podcast:       "#34d399",
    audio:         "#fbbf24",
    website:       "#60a5fa",
    other:         "#94a3b8"
  };

  function colorForMediaType(type) {
    if (MEDIA_TYPE_COLORS[type]) return MEDIA_TYPE_COLORS[type];
    var hash = 0;
    for (var i = 0; i < (type || "").length; i++) {
      hash = ((hash << 5) - hash) + type.charCodeAt(i);
      hash |= 0;
    }
    var colors = ["#e879f9", "#fb923c", "#a855f7", "#22c55e", "#ec4899", "#06b6d4", "#84cc16", "#d946ef"];
    return colors[Math.abs(hash) % colors.length];
  }
  var NO_URL_TYPES = MEDIA_LINK.NoURLTypes || ["book", "movie", "tv_show"];

  var state = {
    q: "",
    types: [],
    statuses: [],
    min_rating: "",
    max_rating: "",
    sort: "created_at",
    order: "desc",
    cursor: "",
    limit: 20,
    tag: ""
  };
  // PAGE_SIZE is how many items the API returns per request. The list grows in
  // pages of this size as the user scrolls; pagination is invisible to them.
  var PAGE_SIZE = 20;
  // How many thumbnail metadata fetches may be in flight at once. The server
  // rate-limits metadata fetches per principal, so the client spreads them out
  // instead of firing one request per item at the same moment.
  var THUMB_FETCH_CONCURRENCY = 2;
  var editing = null;
  var statsByType = [];
  var deletingId = null;
  var tagsList = [];
  // Items currently rendered (list cards or detail view), keyed by id. Used
  // by the delete dialog to name the item being removed.
  var itemsById = {};
  var loadMoreCursor = null;
  // True while a page request is in flight. Guards against the scroll
  // observer firing a second request for the same page.
  var listLoading = false;
  // Scopes handed to refresh() while a list request is in flight. renderList()
  // ignores a reload started mid-request (it returns false and does nothing),
  // so a refresh requested at that moment is parked here and replayed by
  // drainRefresh once the in-flight load settles. Without this, a mutation that
  // lands while the list is loading would be silently lost.
  var pendingRefresh = null;
  // True when the API said another page exists.
  var hasMore = false;
  // The observer that watches the sentinel below the list to trigger the next
  // page. Created lazily because IntersectionObserver is not available in
  // every environment (older browsers, jsdom).
  var scrollObserver = null;
  // Items already auto-fetched, so a re-render never refetches them.
  var autoFetched = {};
  // Items currently being auto-fetched, to avoid duplicate in-flight requests.
  var autoFetching = {};
  // Items waiting for an automatic thumbnail fetch, and the number of
  // requests currently in flight.
  var thumbQueue = [];
  var thumbActive = 0;
  var principal = null;
  var createMetaTimer = null;
  var createMetaSeq = 0;
  var createMetaUrl = "";
  var createSuggestionTimer = null;
  var createSuggestionSeq = 0;
  var createSuggestionUrl = "";
  var createTitleAuto = "";
  var createDescriptionAuto = "";
  var createTitleTouched = false;
  var createDescriptionTouched = false;
  var createOnEmptyPending = false;
  var createOnEmptyQuery = "";
  var NEW_ITEM_DEFAULT_LABEL = "+ New item";
  var NEW_ITEM_LABEL_MAX = 35;
  var newItemLabelSeq = 0;
  var newItemLabelQuery = "";
  var metadataByURL = {};

  // ---- helpers ----
  function esc(s) {
    if (s === undefined || s === null) return "";
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function val(id) { var el = document.getElementById(id); return el ? el.value : ""; }
  // multi collects the values of a multi-valued control. It handles both
  // shapes the UI uses: a <select multiple> (whose options carry the value)
  // and a group of checkboxes (the tag picker). Reading only options meant
  // the checkbox group always came back empty.
  function multi(id) {
    var el = document.getElementById(id);
    if (!el) return [];
    var values = Array.from(el.querySelectorAll("option:checked")).map(function (o) { return o.value; });
    if (values.length) return values;
    return Array.from(el.querySelectorAll("input[type=checkbox]:checked")).map(function (i) { return i.value; });
  }
  // Chips use aria-pressed to mark the currently-selected values.

  function setVal(id, v) {
    var el = document.getElementById(id);
    if (el) el.value = v === "" ? "" : v;
  }
  function toast(msg, type) {
    type = type || "";
    var t = document.createElement("div");
    t.className = "toast " + type;
    t.textContent = msg;
    var c = document.getElementById("toast-container");
    if (!c) { c = document.createElement("div"); c.id = "toast-container"; c.className = "toast-container"; document.body.appendChild(c); }
    if (c && !c.classList.contains("toast-container")) c.classList.add("toast-container");
    c.appendChild(t);
    setTimeout(function () {
      t.style.transition = "opacity .3s";
      t.style.opacity = "0";
      setTimeout(function () { t.remove(); }, 300);
    }, 4000);
  }
  function getMetaFetch() {
    return (window.MediaLink && window.MediaLink.MetaFetch !== undefined) ? window.MediaLink.MetaFetch : META_FETCH;
  }
  function starsHTML(n) {
    n = n || 0;
    var full = "", empty = "";
    for (var i = 1; i <= 5; i++) { full += i <= n ? "\u2605" : "\u2606"; }
    return '<span class="stars">' + full + '<span class="empty">' + empty + "</span></span>";

  }
  function badgeClass(status) {
    return STATUS_OPTIONS.indexOf(status) !== -1 ? status : "other";
  }
  function cancelCreateMetadataFetch() {
    if (createMetaTimer) {
      clearTimeout(createMetaTimer);
      createMetaTimer = null;
    }
    createMetaSeq++;   // invalidate in-flight response
    createMetaUrl = "";
  }

  function lastAutoValue(input, autoValue) {
    return !!input && !!(autoValue && input.value === autoValue);
  }
  function normalizeSearchURL(raw) {
    raw = (raw || "").trim();
    if (!raw) return "";
    if (isScrapeableURL(raw)) return raw;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return "";
    var candidate = "https://" + raw.replace(/^\/+/, "");
    return isScrapeableURL(candidate) ? candidate : "";
  }
  function normalizeSearchURL(raw) {
    raw = (raw || "").trim();
    if (!raw) return "";
    if (isScrapeableURL(raw)) return raw;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return "";
    var candidate = "https://" + raw.replace(/^\/+/, "");
    return isScrapeableURL(candidate) ? candidate : "";
  }

  // truncatedCreateLabel builds the "Create …" button caption. The whole
  // caption (prefix included) stays within NEW_ITEM_LABEL_MAX characters.
  function truncatedCreateLabel(text) {
    text = (text || "").trim().replace(/\s+/g, " ");
    var prefix = "Create ";
    var room = NEW_ITEM_LABEL_MAX - prefix.length;
    if (text.length <= room) return prefix + text;
    return prefix + text.slice(0, Math.max(0, room - 1)) + "\u2026";
  }

  // getMetadata shares one request per URL between the button label and the
  // create form, so a search that opens the modal does not fetch twice.
  // `force` bypasses the cache for the explicit "Fetch" button.
  function getMetadata(url, force) {
    if (!getMetaFetch() || !API.fetchMetadata) return Promise.resolve(null);
    if (force) delete metadataByURL[url];
    if (!metadataByURL[url]) {
      metadataByURL[url] = API.fetchMetadata({ url: url }).then(function (res) {
        return (res && res.ok) ? (res.data || {}) : null;
      }).catch(function () {
        delete metadataByURL[url];
        return null;
      });
    }
    return metadataByURL[url];
  }

  // setNewItemLabel turns the button into "Create <query>" when a search has
  // no results, and back into "+ New item" otherwise. URL-like queries use
  // the fetched page title; stale responses are discarded via a sequence.
  function setNewItemLabel(query) {
    var btn = document.getElementById("new-item");
    if (!btn) return;

    var seq = ++newItemLabelSeq;
    newItemLabelQuery = (query || "").trim();
    var label = newItemLabelQuery ? truncatedCreateLabel(newItemLabelQuery) : NEW_ITEM_DEFAULT_LABEL;
    btn.textContent = label;
    btn.setAttribute("aria-label", label);
    if (!newItemLabelQuery) return;

    var url = normalizeSearchURL(newItemLabelQuery);
    if (!url) return;
    getMetadata(url).then(function (meta) {
      if (seq !== newItemLabelSeq) return;
      var title = meta && (meta.title || meta.site_name);
      if (!title) return;
      var fetchedLabel = truncatedCreateLabel(title);
      btn.textContent = fetchedLabel;
      btn.setAttribute("aria-label", fetchedLabel);
    }).catch(function () { /* keep the query-based label */ });
  }

  function scheduleCreateMetadataFetch() {
    if (createMetaTimer) {
      clearTimeout(createMetaTimer);
      createMetaTimer = null;
    }
    if (!getMetaFetch() || !API.fetchMetadata) return;

    var modal = document.getElementById("create-modal");
    var input = document.getElementById("c-url");
    var wrap = document.getElementById("c-url-field");
    if (!modal || modal.hidden || !input || (wrap && wrap.hidden)) return;

    var raw = input.value.trim();
    if (!raw) {
      cancelCreateMetadataFetch();
      return;
    }
    if (raw === createMetaUrl) return;

    createMetaTimer = setTimeout(function () {
      console.log("Timeout fired");
      createMetaTimer = null;
      var current = input.value.trim();
      if (current !== raw) return;
      if (!isScrapeableURL(current)) return;
      if (current === createMetaUrl) return;
      fetchMetadataForCreate(current, { silent: true });
    }, 500);
  }

  function urlProblem(raw) {
    var s = (raw || "").trim();
    if (!s) return "URL is required.";
    if (s.length > 2048) return "URL is too long.";

    var u;
    try { u = new URL(s); } catch (e) {
      return "URL must be absolute, e.g. https://example.com/page.";
    }

    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return "URL must start with http:// or https://.";
    }
    if (u.username || u.password) {
      return "URL must not include a username or password.";
    }
    if (u.port && u.port !== "80" && u.port !== "443") {
      return "URL port must be 80 or 443.";
    }

    var h = u.hostname.toLowerCase();
    if (!h || h === "localhost") {
      return "URL must use a public hostname.";
    }
    if (isPrivateIPv4(h) || isPrivateIPv6(h)) {
      return "URL must not point to a private or local address.";
    }

    if (!isIPv4(h) && h.charAt(0) !== "[") {
      if (h.indexOf(".") === -1) return "URL host must include a domain, e.g. example.com.";
      if (h.charAt(0) === "." || h.charAt(h.length - 1) === ".") return "URL host is malformed.";
      var labels = h.split(".");
      if (labels.some(function (l) { return !l; })) return "URL host is malformed.";
      if (labels[labels.length - 1].length < 2) return "URL host is malformed.";
      if (/\.(local|internal|lan|home|localhost)$/.test(h)) {
        return "URL must use a public hostname.";
      }
    }
    return "";
  }

  function isScrapeableURL(raw) {
    return urlProblem(raw) === "";
  }

  function isIPv4(host) {
    var parts = host.split(".");
    if (parts.length !== 4) return false;
    return parts.every(function (p) {
      return /^\d{1,3}$/.test(p) && Number(p) <= 255;
    });
  }

  function isPrivateIPv4(host) {
    if (!isIPv4(host)) return false;
    var p = host.split(".").map(Number);
    return p[0] === 0 || p[0] === 10 || p[0] === 127 ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168);
  }

  function isPrivateIPv6(host) {
    if (host.charAt(0) !== "[") return false;
    var s = host.slice(1, -1).toLowerCase();
    if (s === "::" || s === "::1") return true;
    if (/^f[cd]/.test(s) || /^fe[89ab]/.test(s)) return true;

    // IPv4-mapped addresses are canonicalized to [::ffff:7f00:1].
    var m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
    if (m) {
      var hi = parseInt(m[1], 16);
      var lo = parseInt(m[2], 16);
      return isPrivateIPv4([hi >> 8, hi & 255, lo >> 8, lo & 255].join("."));
    }
    return false;
  }
  function scheduleCreateMetadataFetch() {
    if (createMetaTimer) {
      clearTimeout(createMetaTimer);
      createMetaTimer = null;
    }
    if (!getMetaFetch() || !API.fetchMetadata) return;

    var modal = document.getElementById("create-modal");
    var input = document.getElementById("c-url");
    var wrap = document.getElementById("c-url-field");
    if (!modal || modal.hidden || !input || (wrap && wrap.hidden)) return;

    var raw = input.value.trim();
    if (!raw) {
      cancelCreateMetadataFetch();
      return;
    }
    if (raw === createMetaUrl) return;

    createMetaTimer = setTimeout(function () {
      console.log("Timeout fired");
      createMetaTimer = null;
      var current = input.value.trim();
      if (current !== raw) return;
      if (!isScrapeableURL(current)) return;
      if (current === createMetaUrl) return;
      fetchMetadataForCreate(current, { silent: true });
    }, 500);
  }

  // mediaTypeSelect rebuilds a <select> from MEDIA_TYPES (the same categories as
  // the filter chips) and sets its value. An item whose stored media_type is not
  // in the list keeps its value via a temporary option, so editing never
  // rewrites the stored type.
  function addMediaOption(sel, value, text) {
    var opt = document.createElement("option");
    opt.value = value;
    opt.textContent = text;
    sel.appendChild(opt);
  }
  function mediaTypeSelect(id, value) {
    var sel = document.getElementById(id);
    if (!sel) return;
    sel.innerHTML = "";
    mediaTypes.forEach(function (v) { addMediaOption(sel, v, v); });
    if (mediaTypes.indexOf(value) === -1) {
      addMediaOption(sel, value, "other (" + value + ")");
    }
    sel.value = value;
  }
  // loadMediaTypes enriches mediaTypes with any media type present in the
  // database (from /api/v1/stats by_type) that is not in the canonical base
  // list, then refreshes both selects. It never errors the page: on failure it
  // simply keeps the base list.
  function loadMediaTypes() {
    if (typeof API.stats !== "function") return;
    API.stats().then(function (res) {
      if (!res.ok || !res.data || !Array.isArray(res.data.by_type)) return;
      statsByType = res.data.by_type.filter(function (b) {
        return b && typeof b.value === "string" && b.value && typeof b.count === "number";
      });
      res.data.by_type.forEach(function (b) {
        var v = b && b.value;
        if (typeof v === "string" && v && mediaTypes.indexOf(v) === -1) {
          mediaTypes.push(v);
        }
      });
      refreshMediaTypeSelects();
      renderTypeBar();
    }).catch(function () { /* keep the base list */ });
  }

  function renderTypeBar() {
    var bar = document.getElementById("type-bar");
    var legend = document.getElementById("type-bar-legend");
    if (!bar) return;

    var total = statsByType.reduce(function (n, b) { return n + (b.count || 0); }, 0);
    if (total <= 0) {
      bar.innerHTML = "";
      if (legend) legend.innerHTML = "";
      return;
    }

    var html = "";
    var legendHtml = "";
    var used = 0;
    statsByType.forEach(function (b, i) {
      var count = b.count || 0;
      if (count <= 0) return;
      var isLast = i === statsByType.length - 1;
      var pct = (count / total) * 100;
      var width = isLast ? (100 - used) : pct;
      used += pct;
      var color = colorForMediaType(b.value);
      html += '<button type="button" class="type-bar-seg" ' +
        'data-type="' + esc(b.value) + '" data-media-type="' + esc(b.value) + '" ' +
        'style="width:' + width.toFixed(2) + '%;background:' + color + '" ' +
        'title="' + esc(b.value) + ': ' + count + ' (' + pct.toFixed(1) + '%)" ' +
        'aria-label="' + esc(b.value) + ', ' + count + ' items"></button>';
      legendHtml += '<button type="button" class="type-bar-legend-item" ' +
        'data-type="' + esc(b.value) + '" data-media-type="' + esc(b.value) + '">' +
        '<span class="type-bar-swatch" style="background:' + color + '"></span>' +
        esc(b.value) + ' <span class="count">' + count + '</span></button>';
    });
    bar.innerHTML = html;
    if (legend) legend.innerHTML = legendHtml;
    syncTypeBarActive();
  }

  // Mark the segment/legend entry that matches the active media-type filter.
  function syncTypeBarActive() {
    var active = val("f-type");
    document.querySelectorAll("#type-bar .type-bar-seg, #type-bar-legend .type-bar-legend-item")
      .forEach(function (btn) {
        btn.setAttribute("aria-pressed", String(btn.getAttribute("data-type") === active));
      });
  }

  window.renderTypeBar = renderTypeBar;
  window.renderMediaTypeBar = renderTypeBar;
  window.MEDIA_TYPE_COLORS = MEDIA_TYPE_COLORS;
  window.colorForMediaType = colorForMediaType;
  // refreshMediaTypeSelects rebuilds the create and edit selects from mediaTypes
  // while preserving their current selection (including any legacy temp option).
  function refreshFilterTypeSelect() {
    var sel = document.getElementById("f-type");
    if (!sel) return;
    var current = sel.value;
    sel.innerHTML = '<option value="">All media types</option>';
    mediaTypes.forEach(function (v) { addMediaOption(sel, v, v); });
    sel.value = current;
  }

  function refreshMediaTypeSelects() {
    var c = document.getElementById("c-media-type");
    var e = document.getElementById("e-media-type");
    var cv = c ? c.value : "other";
    var ev = e ? e.value : "other";
    mediaTypeSelect("c-media-type", cv === "" ? "other" : cv);
    mediaTypeSelect("e-media-type", ev === "" ? "other" : ev);
    refreshFilterTypeSelect();
    syncCreateURL();
    syncEditURL();
  }
  // validateCreate checks the required fields before posting. The form carries
  // novalidate so the submit event always fires and we can show a toast rather
  // than the browser's native validation bubble.
  function validateCreate() {
    var title = val("c-title").trim();
    var url = val("c-url").trim();
    var typeSel = document.getElementById("c-media-type");
    var needs = needsURL(typeSel ? typeSel.value : "other");
    var missing = [];
    if (!title) missing.push("Title");
    if (needs && !url) missing.push("URL");
    if (missing.length) {
      toast(missing.join(" and ") + " " + (missing.length === 1 ? "is" : "are") + " required.", "error");
      var first = document.getElementById(!title ? "c-title" : "c-url");
      if (first && first.focus) first.focus();
      return false;
    }
    var urlEl = document.getElementById("c-url");
    if (needs && urlEl) {
      var problem = urlProblem(urlEl.value);
      if (problem) {
        toast(problem, "error");
        urlEl.focus();
        return false;
      }
    }
    var statusEl = document.getElementById("c-status");
    var ratingEl = document.getElementById("c-rating");
    if (statusEl && statusEl.value === "done" && ratingEl && ratingEl.checkValidity && !ratingEl.checkValidity()) {
      toast("Rating must be between 1 and 5.", "error");
      ratingEl.focus();
      return false;
    }
    return true;
  }
  // syncCreateRating shows the rating input only for items marked done, and
  // clears any stale value when switching away so it cannot be submitted.
  function syncCreateRating() {
    var wrap = document.getElementById("c-rating-field");
    var statusEl = document.getElementById("c-status");
    if (!wrap || !statusEl) return;
    var show = statusEl.value === "done";
    wrap.hidden = !show;
    if (!show) setVal("c-rating", "");
  }
  function needsURL(mediaType) {
    return NO_URL_TYPES.indexOf(mediaType) === -1;
  }
  // syncCreateURL hides the link input for types that don't need one and clears
  // any stale value so it cannot be submitted with the item.
  function syncCreateURL() {
    var wrap = document.getElementById("c-url-field");
    var input = document.getElementById("c-url");
    var typeSel = document.getElementById("c-media-type");
    var fetchBtn = document.getElementById("c-fetch-meta");
    if (!wrap || !input || !typeSel) return;
    var show = needsURL(typeSel.value);
    wrap.hidden = !show;
    input.required = show;
    if (fetchBtn) fetchBtn.hidden = !show || !getMetaFetch();
    if (!show) {
      input.value = "";
      cancelCreateMetadataFetch();
    }
  }
  // syncEditURL mirrors syncCreateURL for the edit modal. Disabled inputs are
  // skipped by native form validation, so switching a book to no-link mode
  // cannot block saving with a stale required empty URL field.
  function syncEditURL() {
    var wrap = document.getElementById("e-url-field");
    var input = document.getElementById("e-url");
    var typeSel = document.getElementById("e-media-type");
    if (!wrap || !input || !typeSel) return;
    var show = needsURL(typeSel.value);
    wrap.hidden = !show;
    input.required = show;
    input.disabled = !show;
    if (!show) input.value = "";
  }

  // ---- init ----
  function bindEvents() {
    var f = document.getElementById("filter-form");
    if (f) {
      ["f-status", "f-type", "f-min-rating", "f-max-rating", "f-sort"].forEach(function (id) {
        var el = document.getElementById(id);
        if (el) el.addEventListener("change", applyFilters);
      });
      
      var qInput = document.getElementById("f-q");
      if (qInput) {
        qInput.addEventListener("keydown", function (e) {
          if (e.key === "Enter") {
            createOnEmptyPending = true;
            createOnEmptyQuery = qInput.value.trim();
          }
        });
        qInput.addEventListener("input", function() {
          clearTimeout(searchTimer);
          searchTimer = setTimeout(applyFilters, 250);
        });
        qInput.addEventListener("search", applyFilters);
      }
      
      f.addEventListener("submit", function (e) {
        e.preventDefault();
        createOnEmptyPending = true;
        createOnEmptyQuery = val("f-q").trim();
        applyFilters();
      });
      
      var toggle = document.getElementById("f-toggle");
      if (toggle) toggle.addEventListener("click", toggleFilters);
      
      var clear = document.getElementById("f-clear");
      if (clear) clear.addEventListener("click", clearFilters);
    }
    var newItemBtn = document.getElementById("new-item");
    if (newItemBtn) newItemBtn.addEventListener("click", function () {
      // When the caption reflects a search, clicking creates from that query.
      openCreate(newItemLabelQuery);
    });
    document.getElementById("c-url") && document
      .getElementById("c-url").addEventListener("input", function () {
        scheduleCreateMetadataFetch();
        scheduleCreateTagSuggestions();
      });
    document.getElementById("c-title") && document
      .getElementById("c-title").addEventListener("input", function () {
      createTitleTouched = true;
    });
    document.getElementById("c-description") && document
      .getElementById("c-description").addEventListener("input", function () {
      createDescriptionTouched = true;
    });
    document.getElementById("new-tag") && document
      .getElementById("new-tag").addEventListener("click", function () { openTagModal(""); });
    document.getElementById("load-more") && document
      .getElementById("load-more").addEventListener("click", loadMore);
    document.getElementById("create-form") && document
      .getElementById("create-form").addEventListener("submit", function (e) { e.preventDefault(); saveCreate(); });
    document.getElementById("c-status") && document
      .getElementById("c-status").addEventListener("change", syncCreateRating);
    document.getElementById("c-media-type") && document
      .getElementById("c-media-type").addEventListener("change", onCreateMediaTypeChange);
    document.getElementById("c-fetch-meta") && document
      .getElementById("c-fetch-meta").addEventListener("click", function () {
      var input = document.getElementById("c-url");
      var url = input ? input.value.trim() : "";
      if (!url) { toast("Enter a URL first.", "error"); return; }
      fetchMetadataForCreate(url, { silent: false, force: true });
    });
    document.getElementById("edit-form") && document
      .getElementById("edit-form").addEventListener("submit", function (e) { e.preventDefault(); saveEdit(); });
    document.getElementById("e-media-type") && document
      .getElementById("e-media-type").addEventListener("change", syncEditURL);
    document.getElementById("delete-confirm") && document
      .getElementById("delete-confirm").addEventListener("click", confirmDelete);
    document.getElementById("items") && document
      .getElementById("items").addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-action]") : null;
      if (!btn) return;
      var action = btn.getAttribute("data-action");
      var id = btn.getAttribute("data-id");
      if (action === "edit") { openEdit(JSON.parse(btn.getAttribute("data-json"))); }
      else if (action === "delete") { openDelete(id); }
      else if (action === "fetch") { fetchMetadataForItem(JSON.parse(btn.getAttribute("data-json"))); }
      else if (action === "details") { navigate("item/" + id); }
    });
    // The detail page has its own delete button; reuse the same confirmation.
    document.getElementById("item-view") && document
      .getElementById("item-view").addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest('[data-action="delete"]') : null;
      if (btn) openDelete(btn.getAttribute("data-id"));
    });
    document.getElementById("tag-form") && document
      .getElementById("tag-form").addEventListener("submit", function (e) { e.preventDefault(); saveTag(); });
    document.getElementById("tags-body") && document
      .getElementById("tags-body").addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-action]") : null;
      if (!btn) return;
      var action = btn.getAttribute("data-action");
      var id = btn.getAttribute("data-id");
      if (action === "rename") { openTagModal(id); }
      else if (action === "delete") { deleteTagRow(id); }
    });
    document.getElementById("stats-view") && document
      .getElementById("stats-view").addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-action]") : null;
      if (btn && btn.getAttribute("data-action") === "refresh") { renderStats(); }
    });
    document.getElementById("session-form") && document
      .getElementById("session-form").addEventListener("submit", function (e) { e.preventDefault(); signIn(); });
    // The inbox queue: applying a card's tags writes them and advances to the
    // next card; the Done button takes the card out of the inbox; the Add
    // button creates a new tag and ticks it on that card.
    document.getElementById("inbox-queue") && document
      .getElementById("inbox-queue").addEventListener("click", function (e) {
        var btn = e.target.closest
          ? e.target.closest("[data-inbox-apply], [data-inbox-done], [data-inbox-add-tag]")
          : null;
        if (!btn) return;
        var applyId = btn.getAttribute("data-inbox-apply");
        if (applyId) { applyInboxTags(applyId); return; }
        var doneId = btn.getAttribute("data-inbox-done");
        if (doneId) { doneInbox(doneId); return; }
        var addId = btn.getAttribute("data-inbox-add-tag");
        if (addId) { addInboxTag(addId); return; }
      });
    // Enter in the new-tag field adds the tag, like pressing Add.
    document.getElementById("inbox-queue") && document
      .getElementById("inbox-queue").addEventListener("keydown", function (e) {
        if (e.key !== "Enter") return;
        var input = e.target.closest ? e.target.closest("[data-inbox-new-tag]") : null;
        if (!input) return;
        e.preventDefault();
        addInboxTag(input.getAttribute("data-inbox-new-tag"));
      });
    document.getElementById("inbox-review-list") && document
      .getElementById("inbox-review-list").addEventListener("click", function (e) {
        var btn = e.target.closest ? e.target.closest("[data-inbox-revert]") : null;
        if (!btn) return;
        revertInboxChange(btn.getAttribute("data-inbox-revert"));
      });
    document.getElementById("inbox-review-toggle") && document
      .getElementById("inbox-review-toggle").addEventListener("click", function () {
        inboxReviewOpen = !inboxReviewOpen;
        updateInboxReviewUI();
      });
    document.addEventListener("click", function (e) {
      var chip = e.target.closest ? e.target.closest(".tag-suggestions .chip[data-suggest-name]") : null;
      if (chip) {
        var name = chip.getAttribute("data-suggest-name");
        var container = chip.closest ? chip.closest(".tag-suggestions") : null;
        var pickerId = container && container.id === "c-suggestions" ? "c-tags" : "e-tags";
        toggleSuggestion(name, pickerId);
        return;
      }
      var closer = e.target.closest ? e.target.closest("[data-close]") : null;
      if (closer) {
        var target = closer.getAttribute("data-close");
        if (target) hide(target);
      }
      var clearToken = e.target.closest ? e.target.closest("[data-clear-token]") : null;
      if (clearToken) {
        localStorage.removeItem("medialink-token");
        principal = null;
        // No session, nothing to sync: tear the poller down instead of letting
        // it keep hitting an endpoint that now answers 401.
        stopChangePolling();
        renderPrincipal();
        goToSignIn();
      }
      if (e.target.classList && e.target.classList.contains("modal-overlay")) {
        hide(e.target.id);
      }
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        document.querySelectorAll(".modal-overlay:not([hidden])").forEach(hide);
        if (!document.querySelector(".modal-overlay:not([hidden])") && !document.getElementById("filter-advanced").hidden) {
          setFiltersOpen(false);
          document.getElementById("f-toggle").focus();
        }
      }
    });
    window.addEventListener("popstate", route);

    // type-bar click-to-filter (delegated; works even without the wrapper id)
    document.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-type]") : null;
      if (!btn) return;
      var container = btn.closest ? btn.closest("#type-bar, #type-bar-legend, #type-bar-section, .type-bar, .type-bar-legend") : null;
      if (!container) return;
      var type = btn.getAttribute("data-type");
      var sel = document.getElementById("f-type");
      if (!sel) return;
      if (Array.prototype.indexOf.call(sel.options, sel.querySelector('option[value="' + type + '"]')) === -1) {
        var opt = document.createElement("option");
        opt.value = type; opt.textContent = type; sel.appendChild(opt);
      }
      // Clicking the already-active type clears the filter instead of
      // re-applying it, so the bar acts as a two-way toggle.
      sel.value = sel.value === type ? "" : type;
      applyFilters();
    });
  }

  function hide(id) {
    if (id === "create-modal") {
      cancelCreateMetadataFetch();
      cancelCreateTagSuggestions();
      createOnEmptyPending = false;
      createOnEmptyQuery = "";
    }
    // Closing the review panel has to be remembered: the next refresh would
    // otherwise open it again over the user's work.
    if (id === "inbox-review") inboxReviewOpen = false;
    var el = document.getElementById(id);
    if (el) el.hidden = true;
  }

  // ---- routing ----
  function stripBase(p) {
    if (!BASE) return p;
    if (p === BASE || p.indexOf(BASE + "/") === 0) {
      return p.slice(BASE.length);
    }
    return p;
  }

  function navigate(path) {
    path = (path || "").replace(/^\/+/, "");
    // pushState resolves relative URLs against the current page, so an empty
    // target would keep /item/{id}. Always navigate to an absolute path.
    var target = BASE ? BASE + "/" + path : "/" + path;
    history.pushState({}, "", target);
    route();
  }

  function renderSession() {
    // Carry the return URL into the OIDC flow so passkey users land where
    // they were headed, just like token users do.
    var target = redirectParam();
    if (target) {
      document.querySelectorAll('a[href*="/auth/oidc/login"]').forEach(function (link) {
        var original = link.getAttribute("data-login-href");
        if (!original) {
          original = link.getAttribute("href") || "";
          link.setAttribute("data-login-href", original);
        }
        link.setAttribute("href", original + (original.indexOf("?") === -1 ? "?" : "&") +
          "redirect=" + encodeURIComponent(target));
      });
    }
    // Already signed in? Skip the sign-in form and return to where the user
    // was headed. The boot-time /me check calls this again once it resolves.
    if (principal && principal.subject) goFromSignIn();
  }

  function route() {
    var path = stripBase(location.pathname);
    if (path === "/session") { renderSession(); return; }
    if (path === "/tags") { renderTags(); return; }
    if (path === "/stats") { renderStats(); return; }
    if (path === "/inbox") { renderInbox(); return; }
    var m = /^\/item\/([^/?#]+)$/.exec(path);
    if (m) { renderItem(m[1]); return; }
    renderList();
  }

  function logoutURL() {
    return MEDIA_LINK.OIDCLogoutURL || (BASE + "/auth/oidc/logout");
  }

  function signInURL() {
    return (MEDIA_LINK.UIBase || "") + "/session";
  }

  // Only accept local paths from the "redirect" query parameter so the
  // sign-in page cannot be used as an open redirect.
  function localPath(value) {
    if (!value || value.charAt(0) !== "/" || value.indexOf("//") === 0) return "";
    // Some browsers treat backslashes as slashes when resolving a URL, which
    // could turn "/\evil.example" into a protocol-relative off-site link.
    if (value.indexOf("\\") !== -1) return "";
    return value;
  }

  function redirectParam() {
    var m = /[?&]redirect=([^&]*)/.exec(location.search || "");
    if (!m) return "";
    try { return localPath(decodeURIComponent(m[1].replace(/\+/g, " "))); }
    catch (e) { return ""; }
  }

  function destinationURL() {
    return redirectParam() || (BASE ? BASE + "/" : "/");
  }

  function signInPageURL() {
    if (stripBase(location.pathname) === "/session") return "";
    var back = location.pathname + (location.search || "");
    return signInURL() + "?redirect=" + encodeURIComponent(back);
  }

  function goToSignIn() {
    var url = signInPageURL();
    if (!url) return;
    try { location.replace(url); } catch (e) { /* jsdom without navigation */ }
  }

  // Navigating with history (instead of a document request) after a token
  // sign-in matters: the token lives in localStorage, so a fresh page request
  // would not be authenticated and would bounce back to the sign-in page.
  function goFromSignIn() {
    var target = destinationURL();
    try {
      history.replaceState({}, "", target);
      route();
    } catch (e) {
      try { location.replace(target); } catch (e2) { /* jsdom without navigation */ }
    }
  }

  function renderPrincipal() {
    var signedIn = !!(principal && principal.subject);
    document.querySelectorAll("[data-sign-in-link]").forEach(function (link) {
      link.hidden = signedIn;
    });

    // Signed-out visitors get the sign-in controls in the header; signed-in
    // visitors get a clean header and sign out from the hamburger menu.
    var authBar = document.querySelector(".auth-bar");
    if (authBar) authBar.hidden = signedIn;

    var drawerUser = document.getElementById("drawer-user");
    if (drawerUser) {
      drawerUser.hidden = !signedIn;
      if (signedIn) {
        var subject = drawerUser.querySelector(".drawer-subject");
        if (subject) subject.textContent = principal.subject;
        var source = drawerUser.querySelector(".drawer-source");
        if (source) source.textContent = "(" + (principal.source || "token") + ")";
      }
    }
    var drawerAuth = document.getElementById("drawer-auth");
    if (drawerAuth) {
      drawerAuth.hidden = !signedIn;
      if (signedIn) {
        if (principal.source === "oidc") {
          drawerAuth.innerHTML = '<form class="auth-form" method="post" action="' + esc(logoutURL()) + '">' +
            '<button class="btn btn-small" type="submit">Sign out</button></form>';
        } else {
          drawerAuth.innerHTML = '<button class="btn btn-small" type="button" data-clear-token>Sign out</button>';
        }
      } else {
        drawerAuth.innerHTML = "";
      }
    }

    var el = document.querySelector(".auth");
    if (!el) return;
    if (signedIn) {
      el.innerHTML = "";
    } else if (MEDIA_LINK.OIDCEnabled) {
      var login = MEDIA_LINK.OIDCLoginURL || (BASE + "/auth/oidc/login");
      el.innerHTML = '<a class="btn btn-small primary" href="' + esc(login) + '">Sign in with Pocket ID</a>';
    } else if (MEDIA_LINK.ShowSignIn) {
      el.innerHTML = '<a class="btn btn-small" href="' + BASE + '/session">Sign in</a>';
    }
  }

  // ---- list ----
  var searchTimer = null;

  function setFiltersOpen(open) {
    var panel = document.getElementById("filter-advanced");
    var toggle = document.getElementById("f-toggle");
    if (!panel || !toggle) return;
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
  }

  function toggleFilters() {
    var toggle = document.getElementById("f-toggle");
    if (!toggle) return;
    setFiltersOpen(toggle.getAttribute("aria-expanded") !== "true");
  }

  function updateFilterBadge() {
    var count = document.getElementById("f-count");
    var toggle = document.getElementById("f-toggle");
    if (!count || !toggle) return;
    var n = 0;
    if (val("f-type")) n++;
    if (val("f-min-rating")) n++;
    if (val("f-max-rating")) n++;
    if (val("f-sort") !== "created_at:desc") n++;
    count.hidden = n === 0;
    count.textContent = String(n);
    toggle.classList.toggle("is-active", n > 0);
  }

  function clearFilters() {
    setVal("f-q", "");
    setVal("f-status", "");
    setVal("f-type", "");
    setVal("f-min-rating", "");
    setVal("f-max-rating", "");
    setVal("f-sort", "created_at:desc");
    applyFilters();
  }

  function applyFilters() {
    state.q = val("f-q").trim();

    var status = val("f-status");
    var type = val("f-type");
    state.statuses = status ? [status] : [];
    state.types = type ? [type] : [];

    state.min_rating = val("f-min-rating");
    state.max_rating = val("f-max-rating");
    if (state.min_rating && state.max_rating &&
        parseInt(state.min_rating, 10) > parseInt(state.max_rating, 10)) {
      var swap = state.min_rating;
      state.min_rating = state.max_rating;
      state.max_rating = swap;
      setVal("f-min-rating", state.min_rating);
      setVal("f-max-rating", state.max_rating);
    }

    var sort = val("f-sort").split(":");
    state.sort = sort[0] || "created_at";
    state.order = sort[1] || "desc";

    state.cursor = "";
    refresh({ list: true });
    updateFilterBadge();
    syncTypeBarActive();
  }

  function syncFilterInputs() {
    setVal("f-q", state.q);
    setVal("f-status", state.statuses[0] || "");
    setVal("f-type", state.types[0] || "");
    setVal("f-min-rating", state.min_rating);
    setVal("f-max-rating", state.max_rating);
    setVal("f-sort", state.sort + ":" + state.order);
    updateFilterBadge();
    syncTypeBarActive();
    if (state.types.length || state.min_rating || state.max_rating ||
        state.sort !== "created_at" || state.order !== "desc") {
      setFiltersOpen(true);
    }
  }

  // renderList loads a page of items. With reset (the default) it replaces
  // the list; without it the page is appended, which is how the next page
  // joins the items already on screen. It returns false when a request was
  // already in flight, so the caller can undo any state it changed.
  // external marks a reload caused by another tab: when there are cards on
  // screen the new page is diffed in place so unchanged cards keep their node
  // and only the actual difference animates. The first load has nothing to
  // diff against, and pagination always appends as before.
  function renderList(reset, external) {
    var el = document.getElementById("items");
    if (!el) return false;
    if (listLoading) return false;
    listLoading = true;
    var append = reset === false;
    state.limit = PAGE_SIZE;
    // A reset starts the list over from the first page, so any cursor left
    // over from a previous scroll must be dropped. Otherwise the refresh
    // would fetch a later page and the user would see a random subset.
    if (!append) state.cursor = "";
    updateLoadMoreUI();

    API.listItems(state).then(function (res) {
      listLoading = false;
      if (!res.ok) { toast("Failed to load items.", "error"); return; }
      var data = res.data || {};
      var items = Array.isArray(data.items) ? data.items : [];
      var html = "";
      if (!append) itemsById = {};
      items.forEach(function (item) {
        itemsById[item.id] = item;
        html += renderCard(item);
      });

      if (append) {
        // Append the new page after the existing cards.
        var holder = document.createElement("div");
        holder.innerHTML = html;
        while (holder.firstChild) el.appendChild(holder.firstChild);
      } else if (external && el.querySelector(".item-card")) {
        // itemsById was cleared and refilled just above, so it now holds the
        // NEW page; the old cards carry their old signatures as attributes.
        diffRender(el, items);
      } else {
        el.innerHTML = html || (state.q ? '<p class="empty">No items match that search.</p>' : '<p class="empty">No items yet. Create your first one!</p>');
      }

      initThumbnails();
      setNewItemLabel(!append && items.length === 0 ? state.q : "");

      // The API paginates with a cursor: next_cursor points at the following
      // page and has_more says whether one exists.
      loadMoreCursor = data.next_cursor || data.cursor || "";
      hasMore = !!(loadMoreCursor || data.has_more);
      updateLoadMoreUI();

      // Only the newly loaded page is eligible for automatic thumbnail
      // fetching; items already on screen were handled when they arrived.
      // A reset drops the queue and the "already attempted" marks so the
      // fresh result set is reconsidered from scratch.
      if (!append) {
        autoFetched = {};
        thumbQueue = [];
      }
      queueThumbnailFetches(items);

      if (createOnEmptyPending) {
        var pendingQuery = createOnEmptyQuery;
        createOnEmptyPending = false;
        createOnEmptyQuery = "";
        if (pendingQuery && items.length === 0) openCreate(pendingQuery);
      }
    }).catch(function () {
      listLoading = false;
      toast("Network error.", "error");
    }).then(function () {
      // Reaches here on every settled path (success, the !res.ok early return,
      // and the catch), once listLoading is back to false. Replays any refresh
      // that had to wait out this request.
      drainRefresh();
    });
    return true;
  }

  // ---- list diffing (cross-tab changes) ----
  // A change made in another tab has to reach this one. The naive way — throw
  // the list away and rebuild it — makes every card blink out and back in, so
  // instead the new page is diffed against the cards that are on screen:
  //
  //   - a card whose id is new enters with a fade-and-slide,
  //   - a card whose id is gone exits with a fade before it is removed,
  //   - a card whose content changed pulses,
  //   - a card that did not change keeps its DOM node, so it does not flicker,
  //     lose its hover state or restart its thumbnail fade.
  //
  // The diff only runs on the external-change path. The tab's own writes keep
  // their existing feedback (modal, toast) and do not gain a second animation.
  var CARD_EXIT_MS = 280; // must match --t-slow in app.css

  // renderedCards returns the cards currently on screen, keyed by item id.
  function renderedCards(el) {
    var out = {};
    var cards = el.querySelectorAll(".item-card");
    for (var i = 0; i < cards.length; i++) {
      var id = cards[i].getAttribute("data-card-id");
      if (id) out[id] = cards[i];
    }
    return out;
  }

  // itemSignature is the set of item fields that are visible on a card. It
  // decides whether a card counts as changed, so it must cover everything
  // renderCard draws: title, url, status, rating, tags, dates, description,
  // thumbnail and the media type (which the badge colours by).
  function itemSignature(item) {
    if (!item) return "";
    return [
      item.title || "",
      item.url || "",
      item.status || "",
      item.rating === null || item.rating === undefined ? "" : String(item.rating),
      item.media_type || "",
      item.thumbnail_url || "",
      item.description || "",
      item.created_at || "",
      item.updated_at || "",
      (item.tags || []).join(",")
    ].join("\u0001");
  }

  // updateCardBody swaps the contents of a card that changed in another tab.
  // The card node itself is kept, so the pulse animates on the card the user
  // was already looking at instead of a replacement appearing in its place.
  function updateCardBody(card, node) {
    var media = card.querySelector(".card-media");
    var newMedia = node.querySelector(".card-media");
    if (media && newMedia) media.replaceWith(newMedia);
    else if (media) media.remove();
    else if (newMedia) card.insertBefore(newMedia, card.firstChild);

    var body = card.querySelector(".card-body");
    var newBody = node.querySelector(".card-body");
    if (body && newBody) body.replaceWith(newBody);
  }

  // The stars inside a card have their own .empty span, so only a direct child
  // of the list can be the list's empty-state message.
  function listMessage(el) {
    for (var i = 0; i < el.children.length; i++) {
      if (el.children[i].classList.contains("empty")) return el.children[i];
    }
    return null;
  }

  // diffRender replaces the contents of the list with the new page, animating
  // the difference. It is the external-change counterpart of the plain
  // innerHTML swap in renderList.
  //
  // The DOM is edited in place rather than replaced wholesale: cards that
  // leave are marked for exit and taken out once their animation has run, so
  // the cards below them slide up into the gap instead of jumping. That only
  // works if the leaving cards are never destroyed by an innerHTML swap, so
  // this function never assigns to el.innerHTML.
  function diffRender(el, items) {
    var old = renderedCards(el);

    // Build the new page in a detached holder, so the live DOM is untouched
    // until the whole page is ready.
    var holder = document.createElement("div");
    holder.innerHTML = items.map(function (item) { return renderCard(item); }).join("");
    var nodes = holder.querySelectorAll(".item-card");

    // The empty-state message is not a card, so it is handled separately: if
    // the new page is empty the list shows the message and every card leaves.
    if (!nodes.length) {
      // Reuse or create the message in place. An innerHTML swap here would also
      // destroy the cards that are still fading out, cutting their exit short.
      var emptyMessage = listMessage(el);
      if (!emptyMessage) {
        emptyMessage = document.createElement("p");
        emptyMessage.className = "empty";
        el.insertBefore(emptyMessage, el.firstChild);
      }
      emptyMessage.textContent = state.q
        ? "No items match that search."
        : "No items yet. Create your first one!";
      Object.keys(old).forEach(function (id) { exitCard(el, old[id]); });
      return;
    }

    // The message from a previous empty state is replaced by the new cards.
    var message = listMessage(el);
    if (message) message.remove();

    var kept = {};
    var cursor = null; // the last card placed in the new order

    // Walk the new page in order and put each card in its place. Cards that
    // did not change keep their node; cards that changed have their contents
    // swapped in place and pulse; cards that are new are built from the
    // detached holder and enter.
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var id = node.getAttribute("data-card-id");
      var existing = old[id];
      var card = existing;
      if (existing) {
        kept[id] = true;
        // An earlier poll may have started this card leaving and a later one
        // brought it back before the timer fired: cancel that removal.
        if (existing.__exitTimer) {
          window.clearTimeout(existing.__exitTimer);
          existing.__exitTimer = null;
          existing.classList.remove("card-exit");
        }
        // The card still carries the OLD signature while itemsById was
        // refilled with the NEW page before the diff, so this is old vs new.
        var changed = existing.getAttribute("data-card-signature") !== itemSignature(itemsById[id]);
        if (changed) {
          updateCardBody(existing, node);
          existing.classList.add("card-pulse");
          // The signature is refreshed so a second external change to the same
          // item is recognised as a change again.
          existing.setAttribute("data-card-signature", itemSignature(itemsById[id]));
        }
      } else {
        card = node;
        node.classList.add("card-enter");
      }
      // Insert after the previous card, not before a fixed anchor: putting
      // every card before the old first one reverses the list. Cards that are
      // leaving stay in the DOM for now and are simply pushed aside.
      el.insertBefore(card, cursor ? cursor.nextSibling : el.firstChild);
      cursor = card;
    }

    // Everything that is left on screen is no longer in the list: it was
    // deleted in the other tab, or it fell out of the current filter.
    Object.keys(old).forEach(function (id) {
      if (kept[id]) return;
      exitCard(el, old[id]);
    });
  }

  // exitCard marks a card for the exit animation and removes it once the
  // animation has run. The card stays in the DOM in the meantime, so it fades
  // out in place and the cards below it slide up into the gap.
  function exitCard(el, card) {
    if (!card || card.classList.contains("card-exit")) return;
    card.classList.add("card-exit");
    card.__exitTimer = window.setTimeout(function () {
      card.__exitTimer = null;
      if (card.parentNode) card.parentNode.removeChild(card);
    }, CARD_EXIT_MS);
  }

  // refresh() is the single place every mutation declares what it changed,
  // instead of hand-listing its own reload calls. Scopes:
  //   list  — the item list (renderList, always a reset so cards are replaced,
  //           not appended; a mutation restarts pagination at page one)
  //   item  — an open item detail page; the value is the item id and it only
  //           acts when that page is actually showing (renderItemIfOpen)
  //   tags  — the tag cache, the tags table, the editor's tag picker and the
  //           tag chips on the list cards
  //   types — media type selects + the type bar (loadMediaTypes)
  //   stats — the stats page (renderStats)
  // external is not a scope but a flag: only a change from another tab carries
  // it, so only that path diffs the list instead of replacing it wholesale.
  // Each scope is a no-op when its target element is not in the DOM, because
  // the renderers bail out on a missing container, so a mutation can request a
  // broad scope safely regardless of the page the user is on.
  function refresh(scope) {
    scope = scope || {};
    // renderList() drops a reload issued while a page is in flight, so a scope
    // that touches the list must not run now: park it and let drainRefresh()
    // replay it when the current load settles. Scopes that never touch the list
    // (item alone, types, stats) have no such collision and run at once.
    if ((scope.list || scope.tags) && listLoading) {
      pendingRefresh = mergeScope(pendingRefresh, scope);
      return;
    }
    // The inbox queue has the same problem: a reload issued while its page is
    // in flight would be dropped, so it is parked the same way.
    if (scope.inbox && inboxLoading) {
      pendingRefresh = mergeScope(pendingRefresh, scope);
      return;
    }
    applyRefresh(scope);
  }

  // applyRefresh performs the work behind a scope. It never queues, so it is
  // safe to call directly from drainRefresh() without a reload looping back.
  function applyRefresh(scope) {
    if (scope.item) renderItemIfOpen(scope.item);
    // A tag change is only visible on the cards after the list reloads (chips
    // are drawn from each item's tag names, which the server keeps current), so
    // the tags scope refreshes the table/picker AND asks for a list reload.
    if (scope.tags) renderTags();
    // The inbox has its own queue, so it reloads through its own renderer
    // rather than the list. It must not run at the same time as the tags
    // scope's picker refresh, or the card's checkboxes would be redrawn from
    // a stale item list.
    if (scope.inbox) renderInbox();
    // Pass undefined, not false: a refresh is always a reset so pagination
    // starts over at page one. The flag only selects the diff path.
    if (scope.list || scope.tags) renderList(undefined, !!scope.external);
    if (scope.types) loadMediaTypes();
    if (scope.stats) renderStats();
  }

  // renderItemIfOpen only hits the network when the detail page for this id is
  // genuinely open. Off that page there is no #item-view and renderItem() would
  // throw, and a mutation elsewhere should not trigger a needless fetch. The
  // path is compared with stripBase so it stays correct under a UI base path,
  // matching how route() picks the item view.
  function renderItemIfOpen(id) {
    if (id && stripBase(location.pathname) === "/item/" + id) renderItem(id);
  }

  // mergeScope folds a newly requested scope into one already queued. Booleans
  // just switch on, and the latest id wins for the scalar item scope, so
  // several refreshes queued during one load collapse into a single reload that
  // keeps every part the user touched.
  function mergeScope(base, add) {
    var out = base || {};
    Object.keys(add).forEach(function (key) { out[key] = add[key]; });
    // Once any refresh in the batch came from another tab the whole batch
    // stays external: diffing is the careful path, so an extra animation is
    // harmless, whereas rebuilding would flicker for that first change.
    // Normalise here so local mutations never leave an undefined flag behind.
    out.external = !!(out.external || add.external);
    return out;
  }

  // drainRefresh runs whatever a prior refresh queued while the last load was
  // in flight. Clearing the pending set before running is what makes this
  // converge: a reload started here does not immediately re-run the same work,
  // and with no further mutations the queue simply empties.
  function drainRefresh() {
    var scope = pendingRefresh;
    if (!scope) return;
    pendingRefresh = null;
    applyRefresh(scope);
  }

  // ---- cross-tab sync ----
  // A change made in one tab has to show up in the others. There is no push
  // channel here (no SSE, no WebSocket, no build step), so the UI polls a
  // server-side change token every few seconds and reloads through the funnel
  // above when it moves. The token is global — "something changed anywhere" —
  // because per-user attribution is out of scope, and in a self-hosted library
  // every open tab belongs to someone who wants to see the change anyway.
  var CHANGE_POLL_MS = 3000;
  // The token this tab's DOM is known to reflect. null until the first sample
  // arrives: the poller never guesses at a baseline it has not actually seen.
  var changeToken = null;
  // The interval handle plus the three guards that keep the poller from racing
  // the tab's own writes (see pollChanges and adoptMutationToken).
  var pollTimer = null;
  var pollInFlight = false;   // at most one /changes request outstanding
  var mutationTick = 0;       // bumped whenever this tab mutates something
  var adoptNextToken = false; // ignore the next difference (no-token fallback)

  // visibleScope maps the page the user is looking at onto the refresh scope it
  // needs, with the same path checks route() uses so the two cannot disagree.
  // The sign-in page has nothing data-backed on it, so it reports no scope.
  function visibleScope() {
    var path = stripBase(location.pathname);
    if (path === "/session") return null;
    if (path === "/tags") return { tags: true };
    if (path === "/stats") return { stats: true };
    if (path === "/inbox") return { inbox: true, tags: true };
    var m = /^\/item\/([^/?#]+)$/.exec(path);
    if (m) return { item: m[1], list: true, types: true };
    return { list: true, types: true };
  }

  // pollChanges asks the server whether anything moved. Every failure path
  // leaves the baseline untouched, so a blip on the wire cannot turn into a
  // reload the moment the connection comes back.
  function pollChanges() {
    if (pollInFlight) return;
    pollInFlight = true;
    // Sampled before the request goes out: if a local mutation lands while it is
    // in flight, that response carries a newer baseline than this sample can, so
    // the sample is dropped rather than moving the baseline backwards.
    var tickAtRequest = mutationTick;

    var pending;
    try {
      pending = API.changes();
    } catch (e) {
      pollInFlight = false;
      return;
    }
    if (!pending || typeof pending.then !== "function") {
      pollInFlight = false;
      return;
    }

    pending.then(function (res) {
      pollInFlight = false;
      if (!pollTimer || mutationTick !== tickAtRequest) return;
      // Anything that is not a clean token — a 500, a proxy returning HTML, a
      // truncated body — is treated as "no information", not as "no change".
      if (!res || !res.ok || !res.data || typeof res.data.token !== "string") return;
      var token = res.data.token;
      if (changeToken === null) {
        changeToken = token; // the first sample only seeds the baseline
        return;
      }
      if (token === changeToken) return;
      changeToken = token;
      if (adoptNextToken) {
        // This tab wrote something and the server did not report the resulting
        // token, so the difference is (probably) ours and the mutation already
        // refreshed the UI. Swallow it once.
        adoptNextToken = false;
        return;
      }
      var scope = visibleScope();
      if (scope) {
        // Only a genuinely foreign change gets here: this tab's own write
        // either adopted the exact token above or was swallowed once.
        scope.external = true;
        refresh(scope);
      }
    }).catch(function () {
      pollInFlight = false;
      /* network error: keep the baseline, retry on the next tick */
    });
  }

  // startChangePolling begins polling once there is a principal. Anonymous
  // visitors get a 401 from every API route, so a poller would only add failing
  // requests to the page. Note the check is for a principal, not for a subject:
  // /api/v1/me answers subject "" for a plain API token, and those sessions must
  // sync too. The first sample is taken immediately (it only seeds the baseline)
  // so an external change is noticed one interval after the page loads at the
  // latest, not two.
  function startChangePolling() {
    if (pollTimer) return;
    if (!principal) return;
    // No endpoint (older api.js, or a stubbed test double) means no sync, and it
    // also keeps environments that should not start timers from starting one.
    if (typeof API.changes !== "function") return;
    pollTimer = window.setInterval(pollChanges, CHANGE_POLL_MS);
    pollChanges();
  }

  // stopChangePolling tears the poller down on sign-out, so a stale session
  // cannot keep hitting an endpoint that now answers 401.
  function stopChangePolling() {
    if (pollTimer) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    changeToken = null;
    adoptNextToken = false;
  }

  // adoptMutationToken runs after every successful mutation, with that
  // mutation's response. It is what keeps a tab from reloading itself for its
  // own write:
  //
  //   - The server stamps X-Change-Token on every successful write (api.js
  //     surfaces it as res.changeToken), so the baseline becomes exactly the
  //     state the mutation's own refresh rendered. No extra round trip, no
  //     window where the poller can mistake our write for someone else's, and a
  //     poll already in flight is discarded by the mutationTick check.
  //   - When a response carries no stamp the exact value is unknown (the token
  //     may have moved while the request was in flight), so the next observed
  //     difference is swallowed once instead. That covers an older server and
  //     stubbed APIs; the cost is that a genuine foreign change landing in the
  //     same instant waits for the following change to be picked up.
  function adoptMutationToken(res) {
    mutationTick++;
    if (res && typeof res.changeToken === "string" && res.changeToken) {
      changeToken = res.changeToken;
      adoptNextToken = false;
      return;
    }
    if (pollTimer) adoptNextToken = true;
  }

  // updateLoadMoreUI reflects whether another page exists. The button stays
  // in the DOM as a keyboard-accessible fallback for the automatic scrolling.
  function updateLoadMoreUI() {
    var wrap = document.getElementById("load-more-wrap");
    var btn = document.getElementById("load-more");
    if (wrap) wrap.hidden = !hasMore;
    if (btn) {
      btn.style.display = hasMore ? "" : "none";
      btn.disabled = listLoading;
      btn.textContent = listLoading ? "Loading…" : "Load more";
    }
  }

  // loadMore fetches the next page and appends it. It is a no-op while a
  // request is in flight or when the last page was reached.
  function loadMore() {
    if (listLoading || !hasMore || !loadMoreCursor) return;
    var cursor = loadMoreCursor;
    state.cursor = cursor;
    if (renderList(false) === false) {
      // The request could not start, so the cursor must not advance or a
      // page would be skipped.
      state.cursor = "";
    }
  }

  // setupScrollObserver watches the sentinel below the list and loads the
  // next page when it scrolls into view. Environments without
  // IntersectionObserver keep the explicit "Load more" button instead.
  function setupScrollObserver() {
    var sentinel = document.getElementById("list-sentinel");
    if (!sentinel) return;
    if (typeof IntersectionObserver === "undefined") return;
    if (scrollObserver) return;
    scrollObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) loadMore();
      });
    }, { rootMargin: "200px 0px" });
    scrollObserver.observe(sentinel);
  }

  // cardLinkAttrs returns the attributes for a link that opens the item's own
  // URL in a new tab. Items without a URL (books, movies, ...) have nowhere to
  // go, so their title opens the editor instead.
  function cardLinkAttrs(item) {
    if (!item.url) return null;
    return ' href="' + esc(item.url) + '" target="_blank" rel="noopener"';
  }

  function renderCard(item) {
    // The API returns tags as names; tag_ids are only for the editor. Using
    // tag_ids here would render raw UUIDs when the tags list isn't loaded.
    var tags = item.tags || [];
    // The title and the thumbnail both point at the item's own URL when it has
    // one. Without a URL the title becomes an edit control instead.
    var linkAttrs = cardLinkAttrs(item);
    // Only items with a thumbnail get a media slot (and its loading shimmer).
    var media = item.thumbnail_url
      ? '<div class="card-media"><div class="skeleton"></div>' +
        (linkAttrs
          ? '<a class="thumb-link"' + linkAttrs + '><img class="thumbnail" src="' + esc(item.thumbnail_url) + '" alt="" loading="lazy"></a>'
          : '<img class="thumbnail" src="' + esc(item.thumbnail_url) + '" alt="" loading="lazy">') +
        "</div>"
      : "";
    // Without a URL there is nothing to open, so the title opens the editor.
    var title = linkAttrs
      ? '<h3><a' + linkAttrs + '>' + esc(item.title) + "</a></h3>"
      : '<h3><button type="button" class="title-link" data-action="edit" data-json="' +
        esc(JSON.stringify(item)) + '">' + esc(item.title) + "</button></h3>";
    var parts = [
      title,
      '<div class="meta"><div class="row">' +
      '<span class="badge ' + esc(badgeClass(item.status)) + '">' + esc(item.status) + '</span>' +
      starsHTML(item.rating) +
      '<span class="muted">' + esc(item.created_at) + '</span>' +
      "</div></div>" +
      (tags.length ? '<div class="row tags">' + tags.map(function (t) {
        return '<span class="chip" data-tag="' + esc(t) + '" title="Filter by tag">' + esc(t) + '</span>';
      }).join("") + "</div>" : "") +
      (item.url ? '<div class="url"><a href="' + esc(item.url) + '" target="_blank" rel="noopener">' + esc(item.url) + '</a></div>' : ""),
      item.description ? '<div class="description">' + esc(item.description) + "</div>" : "",
      '<div class="item-actions">' +
      '<button class="btn btn-small" data-action="edit" data-id="' + esc(item.id) +
        '" data-json="' + esc(JSON.stringify(item)) + '">Edit</button>' +
      '<button class="btn btn-small" data-action="delete" data-id="' + esc(item.id) + '">Delete</button>' +
      (META_FETCH && item.url ? '<button class="btn btn-small" data-action="fetch" data-id="' + esc(item.id) +
        '" data-json="' + esc(JSON.stringify(item)) + '">Fetch</button>' : "") +
      // The title and thumbnail now go to the item's own URL, so the detail
      // view (notes, metadata) needs its own way in. It is a button so the
      // app can route to it client-side, like the rest of the UI.
      '<button class="btn btn-small" data-action="details" data-id="' + esc(item.id) + '">Details</button>' +
      "</div>"
    ];
    // The identity and signature live on the card so a later cross-tab poll can
    // match it to the new data without rebuilding the node the user is looking
    // at. itemSignature is hoisted from the diff section below.
    return '<div class="item-card" data-card-id="' + esc(item.id) +
      '" data-card-signature="' + esc(itemSignature(item)) + '">' + media +
      '<div class="card-body">' + parts.filter(Boolean).join("") + "</div></div>";
  }

  function wireCardActions() { /* delegation handles clicks on #items */ }

  // ---- thumbnail auto-fetch ----
  // Items that have never been fetched (fetched_at is null) and have a URL
  // can have their thumbnail retrieved from the page's metadata. Newly loaded
  // pages trigger this automatically so thumbnails fill in as the user
  // scrolls, without them having to press "Fetch" on every card.
  function needsThumbnailFetch(item) {
    if (!item || !item.url) return false;
    if (item.fetched_at) return false;          // a fetch already happened
    if (item.thumbnail_url) return false;       // already has an image
    if (!getMetaFetch() || !API.fetchMetadata) return false;
    if (autoFetched[item.id] || autoFetching[item.id]) return false;
    return true;
  }

  // queueThumbnailFetches schedules a metadata fetch for every eligible item
  // in the page. Requests are issued a few at a time with a small gap so a
  // full page of items does not arrive at the server's metadata rate limit
  // all at once.
  function queueThumbnailFetches(items) {
    if (!getMetaFetch() || !API.fetchMetadata) return;
    var pending = [];
    (items || []).forEach(function (item) {
      if (needsThumbnailFetch(item)) pending.push(item);
    });
    if (!pending.length) return;
    pending.forEach(function (item) { thumbQueue.push(item); });
    pumpThumbQueue();
  }

  // pumpThumbQueue starts queued fetches while fewer than
  // THUMB_FETCH_CONCURRENCY are in flight.
  function pumpThumbQueue() {
    while (thumbActive < THUMB_FETCH_CONCURRENCY && thumbQueue.length) {
      var item = thumbQueue.shift();
      if (!needsThumbnailFetch(item)) continue;
      thumbActive++;
      autoFetchThumbnail(item, pumpThumbQueue);
    }
  }

  // autoFetchThumbnail fetches metadata for one item and updates its card in
  // place so the thumbnail appears without a full list reload. Failures are
  // silent: the card still works, it just has no image.
  function autoFetchThumbnail(item, done) {
    if (!needsThumbnailFetch(item)) {
      if (done) done();
      return;
    }
    autoFetching[item.id] = true;
    API.fetchMetadata({ url: item.url, item_id: item.id }).then(function (res) {
      delete autoFetching[item.id];
      thumbActive--;
      // Mark as attempted either way so a failing page is not retried on
      // every scroll.
      autoFetched[item.id] = true;
      // The server wrote fetched_at/thumbnail onto the item, so take the token it
      // reported: the card is updated in place below, and a poll that fired for
      // this write would reload the whole list for nothing.
      if (res && res.ok) adoptMutationToken(res);
      if (res.ok && res.data) applyFetchedItem(item.id, res.data);
      if (done) done();
    }).catch(function () {
      delete autoFetching[item.id];
      thumbActive--;
      autoFetched[item.id] = true;
      if (done) done();
    });
  }

  // findCard locates the rendered card for an item id.
  function findCard(id) {
    var items = document.getElementById("items");
    if (!items) return null;
    var cards = items.querySelectorAll(".item-card");
    for (var i = 0; i < cards.length; i++) {
      var btn = cards[i].querySelector('[data-action="edit"]');
      if (btn && btn.getAttribute("data-id") === id) return cards[i];
    }
    return null;
  }

  // applyThumbnail inserts the image into a card that had no media slot and
  // wires up the load/error handlers.
  function applyThumbnail(card, thumbnailURL, itemURL) {
    if (!card || !thumbnailURL) return;
    var media = card.querySelector(".card-media");
    if (!media) {
      media = document.createElement("div");
      media.className = "card-media";
      // The thumbnail is a link to the item's URL, exactly as in the markup
      // the card was rendered with.
      var img = '<img class="thumbnail" src="' + esc(thumbnailURL) + '" alt="" loading="lazy">';
      media.innerHTML = '<div class="skeleton"></div>' +
        (itemURL ? '<a class="thumb-link" href="' + esc(itemURL) + '" target="_blank" rel="noopener">' + img + "</a>" : img);
      card.insertBefore(media, card.firstChild);
    }
    initThumbnails();
  }

  // ---- item ----
  function renderItem(id) {
    API.getItem(id).then(function (res) {
      if (!res.ok) { toast("Item not found.", "error"); navigate("/"); return; }
      var item = res.data;
      itemsById[item.id] = item;
      var el = document.getElementById("item-view");
      el.innerHTML = renderDetail(item);
    }).catch(function () { toast("Network error.", "error"); });
  }

  function renderDetail(item) {
    var tags = item.tags || [];
    var md = item.metadata || {};
    var chip = tags.map(function (t) { return '<span class="chip">' + esc(t) + '</span>'; }).join("");
    return '<div class="item-detail">' +
      '<div class="item-main">' +
      '<h1 class="item-title">' + esc(item.title) + '</h1>' +
      (item.url ? '<p class="url"><a href="' + esc(item.url) + '" target="_blank" rel="noopener">' + esc(item.url) + '</a></p>' : "") +
      (item.description ? '<section class="prose"><h3>Description</h3><p>' + esc(item.description) + '</p></section>' : "") +
      (item.notes ? '<section class="prose"><h3>Notes</h3><p>' + esc(item.notes) + '</p></section>' : "") +
      (Object.keys(md).length ? '<section class="prose"><h3>Metadata</h3><pre>' + esc(JSON.stringify(md, null, 2)) + '</pre></section>' : "") +
      '</div>' +
      '<aside class="item-aside">' +
      '<div class="meta-row">' +
      '<span class="badge ' + esc(badgeClass(item.status)) + '">' + esc(item.status) + '</span>' +
      starsHTML(item.rating) +
      '<span class="muted">' + esc(item.created_at) + '</span>' +
      '</div>' +
      (chip ? '<div class="tags">' + chip + '</div>' : "") +
      '<div class="item-actions">' +
      '<button type="button" class="btn" data-action="edit" data-json="' + esc(JSON.stringify(item)) + '">Edit</button>' +
      (META_FETCH && item.url ? '<button type="button" class="btn" data-action="fetch" data-json="' + esc(JSON.stringify(item)) + '">Fetch metadata</button>' : "") +
      '<button type="button" class="btn danger" data-action="delete" data-id="' + esc(item.id) + '">Delete</button>' +
      '</div>' +
      '</aside>' +
      '</div>';
  }

  function fetchMetadataForItem(item) {
    if (!getMetaFetch() || !item.url) return;
    API.fetchMetadata({ url: item.url, item_id: item.id }).then(function (res) {
      if (!res.ok) { toast(res.text || "Fetch failed.", "error"); return; }
      // Saving metadata onto an item is a write: adopt its token so the poller
      // does not read this tab's own fetch as someone else's change.
      adoptMutationToken(res);
      toast("Metadata updated.", "success");
      // Refresh the detail page only if it is the one that is open; on a list
      // card the fetch updates in place below so the pages the user already
      // scrolled through are preserved (no full list reload).
      refresh({ item: item.id });
      // Update the card in place so the list keeps the pages the user has
      // already scrolled through.
      applyFetchedItem(item.id, res.data);
    }).catch(function () { toast("Network error.", "error"); });
  }

  // applyFetchedItem merges a freshly fetched item into the rendered list and
  // refreshes its card, without reloading the whole list.
  function applyFetchedItem(id, updated) {
    if (!updated) return;
    var cached = itemsById[id];
    if (cached) {
      cached.thumbnail_url = updated.thumbnail_url || cached.thumbnail_url;
      cached.title = updated.title || cached.title;
      cached.description = updated.description || cached.description;
    }
    var card = findCard(id);
    if (!card) return;
    // The title is a link for items with a URL and a button for items without
    // one, so both shapes have to be covered when the text changes.
    var title = card.querySelector(".card-body > h3 a, .card-body > h3 button");
    if (title && updated.title) title.textContent = updated.title;
    var desc = card.querySelector(".card-body > .description");
    if (desc && updated.description) desc.textContent = updated.description;
    if (updated.thumbnail_url) applyThumbnail(card, updated.thumbnail_url, (cached || {}).url);
  }

  // fetchMetadataForCreate pre-fills the create form without saving anything
  // so the user can review or correct the scraped title and description.
  function fetchMetadataForCreate(url, opts) {
    opts = opts || {};
    var silent = !!opts.silent;
    if (!getMetaFetch() || !API.fetchMetadata) return;

    url = (url || "").trim();
    var problem = urlProblem(url);
    if (problem) {
      if (!silent) toast(problem, "error");
      return;
    }

    var seq = ++createMetaSeq;
    createMetaUrl = url;

    getMetadata(url, !!opts.force).then(function (meta) {
      if (seq !== createMetaSeq) return;

      var modal = document.getElementById("create-modal");
      var input = document.getElementById("c-url");
      var wrap = document.getElementById("c-url-field");
      if (!modal || modal.hidden || !input ||
          (wrap && wrap.hidden) || input.value.trim() !== url) {
        return;
      }

      if (!meta) {
        if (!silent) toast("Fetch failed.", "error");
        return;
      }
      applyCreateMetadata(meta);
      if (!silent) toast("Metadata fetched. Review before creating.", "success");
    }).catch(function () {
      if (seq === createMetaSeq && !silent) toast("Fetch failed.", "error");
    });
  }

  function applyCreateMetadata(meta) {
    var titleInput = document.getElementById("c-title");
    var descInput = document.getElementById("c-description");

    if (titleInput && meta.title &&
        ((!titleInput.value.trim() && !createTitleTouched) ||
         lastAutoValue(titleInput, createTitleAuto))) {
      titleInput.value = meta.title;
      createTitleAuto = meta.title;
    }

    if (descInput && meta.description &&
        ((!descInput.value.trim() && !createDescriptionTouched) ||
         lastAutoValue(descInput, createDescriptionAuto))) {
      descInput.value = meta.description;
      createDescriptionAuto = meta.description;
    }

    var typeSel = document.getElementById("c-media-type");
    if (typeSel && typeSel.value === "other" && meta.suggested_type) {
      var option = Array.from(typeSel.options).filter(function (o) {
        return o.value === meta.suggested_type;
      })[0];
      if (option) {
        typeSel.value = option.value;
        syncCreateURL();
      }
    }
  }

  function openCreate(initialQuery) {
    if (initialQuery && typeof initialQuery !== "string") initialQuery = "";
    cancelCreateMetadataFetch();
    createTitleAuto = "";
    createDescriptionAuto = "";
    createTitleTouched = false;
    createDescriptionTouched = false;

    var el = document.getElementById("create-modal");
    if (el) el.hidden = false;
    setVal("c-title", "");
    setVal("c-url", "");
    mediaTypeSelect("c-media-type", "other");
    syncCreateURL();
    setVal("c-status", "planned");
    setVal("c-rating", "");
    renderCreateTagPicker([]);
    clearCreateSuggestions();
    setVal("c-notes", "");
    setVal("c-description", "");
    setVal("c-metadata", "");
    syncCreateRating();
    document.getElementById("c-title").focus();

    // The picker needs the tag list to offer anything; load it in the
    // background and redraw once it arrives. The user's choices are preserved.
    if (!tagsLoaded) {
      ensureTags().then(function () {
        var modal = document.getElementById("create-modal");
        if (modal && !modal.hidden) renderCreateTagPicker(getPickerIds("c-tags"));
      });
    }

    var query = (initialQuery || "").trim();
    if (query) {
      var url = normalizeSearchURL(query);
      if (url) {
        setVal("c-url", url);
        if (getMetaFetch() && API.fetchMetadata) {
          fetchMetadataForCreate(url, { silent: true });
        }
        scheduleCreateTagSuggestions();
      } else {
        setVal("c-title", query);
      }
    }
  }

  function saveCreate() {
    if (!validateCreate()) return;
    var status = val("c-status") || "planned";
    var rating = status === "done" ? val("c-rating").trim() : "";
    var type = val("c-media-type").trim() || "other";
    // The picker works in tag ids, but the API's tags field takes names: the
    // store looks a tag up by name and creates it when it is missing, so
    // sending an id would create a tag literally named after the UUID.
    //
    // The tag list may not be in the cache yet (it is fetched when the modal
    // opens, and the user can save before it lands), so the names are
    // resolved after making sure it is loaded.
    var ids = multi("c-tags");
    var body = {
      title: val("c-title").trim(),
      url: needsURL(type) ? val("c-url").trim() : "",
      media_type: type,
      status: status,
      rating: rating === "" ? null : parseInt(rating, 10),
      notes: val("c-notes"),
      description: val("c-description"),
      metadata: {}
    };
    ensureTags().then(function () {
      body.tags = tagNamesFromIds(ids);
      return API.createItem(body);
    }).then(function (res) {
      if (!res) return;
      if (!res.ok) { toast("Could not create item.", "error"); return; }
      adoptMutationToken(res);
      hide("create-modal");
      toast("Item created.", "success");
      // A new item lands in the list (and may introduce a media type), so clear
      // any active search and reload. applyFilters routes the list reload through
      // the funnel; the type bar needs its own scope.
      setVal("f-q", "");
      applyFilters();
      refresh({ types: true });
    }).catch(function () { toast("Network error.", "error"); });
  }

  function openEdit(item) {
    editing = item;
    setVal("e-title", item.title);
    setVal("e-url", item.url);
    mediaTypeSelect("e-media-type", item.media_type);
    syncEditURL();
    setVal("e-status", item.status);
    setVal("e-rating", item.rating ? String(item.rating) : "");
    setVal("e-notes", item.notes);
    setVal("e-description", item.description);
    setVal("e-metadata", JSON.stringify(item.metadata || {}, null, 2));
    renderTagPicker(item.tag_ids || [], "e-tags");
    clearEditSuggestions();
    fetchItemTagSuggestions(item.id);
    var editEl = document.getElementById("edit-modal");
    if (editEl) editEl.hidden = false;
    // The picker draws tag ids but the write needs names, so the tag list has
    // to be in the cache. On the tags page it already is; elsewhere it is
    // fetched here and the picker is redrawn with the names.
    if (!tagsLoaded) {
      ensureTags().then(function () {
        if (editing === item) renderTagPicker(item.tag_ids || [], "e-tags");
      });
    }
  }

  // renderTagPicker draws the tag checkboxes into a container element. It is
  // shared by the edit modal and the inbox cards, so the container is a
  // parameter rather than a hardcoded id. The checkbox values are tag ids,
  // which is what the API's tags-only PATCH expects.
  //
  // The item's current tags are drawn checked. Without this the picker always
  // reads as empty, and saving the item (which sends the checked ids) would
  // drop every tag the item had.
  function renderTagPicker(tagIds, container) {
    var el = typeof container === "string" ? document.getElementById(container) : container;
    if (!el) return;
    var html = "";
    (tagIds || []).forEach(function (id) {
      var name = (tagsList || []).filter(function (t) { return t.id === id; })[0];
      html += '<label class="chip"><input type="checkbox" value="' + esc(id) + '" checked>' +
        (name ? esc(name.name) : "?") + "</label>";
    });
    el.innerHTML = html || '<span class="muted">No tags</span>';
  }

  // renderCreateTagPicker draws the create modal's tag picker. Unlike the edit
  // modal, the create modal has no existing item, so it lists every known tag
  // (the same approach as the inbox picker) and ticks the ones the user has
  // already chosen. This makes adding a tag one click instead of requiring the
  // user to type it.
  function renderCreateTagPicker(selectedIds) {
    var el = document.getElementById("c-tags");
    if (!el) return;
    var html = "";
    (tagsList || []).forEach(function (tag) {
      html += '<label class="chip"><input type="checkbox" value="' + esc(tag.id) + '"' +
        ((selectedIds || []).indexOf(tag.id) !== -1 ? " checked" : "") + ">" +
        esc(tag.name) + "</label>";
    });
    el.innerHTML = html || '<span class="muted">No tags yet</span>';
  }

  // getPickerIds reads the currently checked tag ids from a picker container.
  function getPickerIds(containerId) {
    var el = document.getElementById(containerId);
    if (!el) return [];
    return Array.from(el.querySelectorAll("input[type=checkbox]:checked")).map(function (i) {
      return i.value;
    });
  }

  // tagNamesFromIds turns tag ids into the tag names the API expects.
  //
  // The API's `tags` field takes NAMES, not ids: the store looks a tag up by
  // name and creates it when it is missing. Sending an id would create a new
  // tag literally named after the UUID. The pickers work in ids (that is what
  // identifies a tag on the wire), so every write has to translate on the way
  // out.
  //
  // An id with no name in the tag list cannot be translated, so it is dropped
  // rather than sent as a bogus name.
  function tagNamesFromIds(ids) {
    return (ids || []).map(function (id) {
      var tag = (tagsList || []).filter(function (t) { return t.id === id; })[0];
      return tag ? tag.name : null;
    }).filter(function (name) { return !!name; });
  }

  function saveEdit() {
    var rating = val("e-rating").trim();
    var metaText = val("e-metadata").trim();
    var type = val("e-media-type").trim() || "other";
    var body = {
      title: val("e-title").trim(),
      url: needsURL(type) ? val("e-url").trim() : "",
      media_type: type,
      status: val("e-status") || "planned",
      rating: rating === "" ? null : parseInt(rating, 10),
      notes: val("e-notes"),
      description: val("e-description"),
      metadata: metaText ? JSON.parse(metaText) : null
    };
    // The picker works in tag ids, but the API's tags field takes names: the
    // store looks a tag up by name and creates it when it is missing, so
    // sending an id would create a tag named after the UUID.
    //
    // The tag list may not be in the cache yet (it is fetched when the modal
    // opens, and the user can save before it lands), so the names are
    // resolved after making sure it is loaded. Resolving them without it
    // would drop the item's tags.
    var ids = multi("e-tags");
    ensureTags().then(function () {
      body.tags = tagNamesFromIds(ids);
      return API.patchItem(editing.id, body);
    }).then(function (res) {
      if (!res) return;
      if (!res.ok) { toast("Could not save item.", "error"); return; }
      adoptMutationToken(res);
      hide("edit-modal");
      toast("Item saved.", "success");
      // Refresh the open detail page (only if this item is the one being
      // viewed) and reload the list. The funnel turns the raw pathname check
      // into a base-path-aware one.
      refresh({ item: editing.id, list: true });
    }).catch(function () { toast("Network error.", "error"); });
  }

  function openDelete(id) {
    var item = itemsById[id] || {};
    var idEl = document.getElementById("delete-id");
    var targetEl = document.getElementById("delete-target");
    deletingId = id;
    if (idEl) idEl.value = id;
    if (targetEl) targetEl.textContent = item.title || id;
    var deleteEl = document.getElementById("delete-modal");
    if (deleteEl) deleteEl.hidden = false;
  }

  function confirmDelete() {
    if (!deletingId) return;
    var id = deletingId;
    API.deleteItem(id).then(function (res) {
      if (!res.ok) { toast("Could not delete item.", "error"); return; }
      adoptMutationToken(res);
      hide("delete-modal");
      deletingId = null;
      delete itemsById[id];
      toast("Item deleted.", "success");
      if (stripBase(location.pathname) === "/item/" + id) {
        // Deleting the item you are viewing has to leave the detail page:
        // routing home re-renders the list, so only the type bar still needs a
        // refresh here.
        navigate("/");
        refresh({ types: true });
      } else {
        refresh({ list: true, types: true });
      }
    }).catch(function () { toast("Network error.", "error"); });
  }

  // ---- tags ----
  // loadTags refreshes the cached tag list (tagsList) and resolves once it is
  // in. tagsList is the cache the tag pickers read names from, and the pickers
  // need NAMES to write with (the API's tags field takes names, not ids), so
  // every page that can edit tags has to have it loaded.
  //
  // It resolves rather than rejects on failure: a missing tag list must not
  // break the page, it only means the pickers cannot resolve names.
  function loadTags() {
    if (typeof API.listTags !== "function") return Promise.resolve(tagsList);
    return API.listTags().then(function (res) {
      if (res.ok && Array.isArray(res.data)) tagsList = res.data;
      return tagsList;
    }).catch(function () { return tagsList; });
  }

  // ensureTags resolves once the tag list is in the cache, loading it only if
  // it is not there yet. Concurrent callers share one request, so opening the
  // editor and saving straight away does not fire two list requests.
  //
  // A tag list that is already cached but empty is ambiguous: it can mean
  // "there are no tags" or "it has not been loaded yet". The cache is only
  // trusted after a load has completed, which tagsLoaded records.
  var tagsLoaded = false;
  var tagsPending = null;
  function ensureTags() {
    if (tagsLoaded) return Promise.resolve(tagsList);
    if (tagsPending) return tagsPending;
    tagsPending = loadTags().then(function (list) {
      tagsLoaded = true;
      tagsPending = null;
      return list;
    });
    return tagsPending;
  }

  // ---- tag suggestions ----
  // clearCreateSuggestions and clearEditSuggestions empty the suggestion rows.
  function clearCreateSuggestions() {
    var el = document.getElementById("c-suggestions");
    if (el) el.innerHTML = "";
  }
  function clearEditSuggestions() {
    var el = document.getElementById("e-suggestions");
    if (el) el.innerHTML = "";
  }

  // cancelCreateTagSuggestions tears down any in-flight create-modal suggestion
  // fetch, so a closed modal does not render suggestions into a hidden form.
  function cancelCreateTagSuggestions() {
    if (createSuggestionTimer) {
      clearTimeout(createSuggestionTimer);
      createSuggestionTimer = null;
    }
    createSuggestionSeq++;
    createSuggestionUrl = "";
  }

  // isTagInPicker returns true when a tag name is currently checked in the
  // picker. It needs the tag list to map a name to an id.
  function isTagInPicker(name, pickerId) {
    var tag = (tagsList || []).filter(function (t) { return t.name === name; })[0];
    if (!tag) return false;
    var el = document.getElementById(pickerId);
    if (!el) return false;
    var inputs = el.querySelectorAll("input[type=checkbox]");
    for (var i = 0; i < inputs.length; i++) {
      if (inputs[i].value === tag.id && inputs[i].checked) return true;
    }
    return false;
  }

  // renderSuggestions draws a row of dimmed suggestion chips. Each chip toggles
  // the named tag into or out of the associated picker when clicked. A chip
  // that is already applied is marked selected and aria-pressed so the user can
  // see it is active. The row is empty when there is nothing to suggest.
  //
  // The "Based on N similar items" note comes after the chips, so the tags
  // themselves lead and the provenance follows them.
  function renderSuggestions(suggestions, basedOn, containerId) {
    var el = document.getElementById(containerId);
    if (!el) return;
    var list = suggestions || [];
    if (!list.length) {
      el.innerHTML = "";
      return;
    }
    var pickerId = containerId === "c-suggestions" ? "c-tags" : "e-tags";
    var html = "";
    list.forEach(function (s) {
      var name = s && s.name ? s.name : "";
      var selected = isTagInPicker(name, pickerId);
      html += '<button type="button" class="chip' + (selected ? " selected" : "") + '"' +
        ' data-suggest-name="' + esc(name) + '"' +
        ' aria-pressed="' + (selected ? "true" : "false") + '">' +
        esc(name) + "</button>";
    });
    if (basedOn > 0 && list.length > 1) {
      html += '<span class="suggest-context">Based on ' + esc(basedOn) + " similar items</span>";
    }
    el.innerHTML = html;
  }

  // toggleSuggestion adds or removes a tag from a picker. Suggestions arrive as
  // names, but the pickers work in ids, so the matching tag has to be found in
  // the cached tag list first. If it is not there yet, the list is fetched and
  // the operation retried. This prevents a suggestion from being silently lost
  // because the tag list has not loaded.
  function toggleSuggestion(name, pickerId) {
    function apply(list) {
      var tag = (list || []).filter(function (t) { return t.name === name; })[0];
      if (!tag) return false;
      var ids = getPickerIds(pickerId);
      var idx = ids.indexOf(tag.id);
      if (idx === -1) ids.push(tag.id); else ids.splice(idx, 1);
      if (pickerId === "c-tags") {
        renderCreateTagPicker(ids);
      } else {
        renderTagPicker(ids, pickerId);
      }
      return true;
    }
    if (apply(tagsList)) {
      refreshSuggestionsFor(pickerId);
      return;
    }
    ensureTags().then(function (list) {
      if (apply(list)) refreshSuggestionsFor(pickerId);
    });
  }

  // refreshSuggestionsFor re-renders the suggestion chips for a picker so the
  // selected state stays in sync after a toggle.
  function refreshSuggestionsFor(pickerId) {
    if (pickerId === "c-tags") {
      var cEl = document.getElementById("c-suggestions");
      if (cEl && cEl.__suggestions) {
        renderSuggestions(cEl.__suggestions, cEl.__basedOn || 0, "c-suggestions");
      }
    } else {
      var eEl = document.getElementById("e-suggestions");
      if (eEl && eEl.__suggestions) {
        renderSuggestions(eEl.__suggestions, eEl.__basedOn || 0, "e-suggestions");
      }
    }
  }

  // fetchItemTagSuggestions loads suggestions for the item being edited and
  // renders them below the edit picker. A late or failed response is ignored so
  // suggestions never break editing.
  function fetchItemTagSuggestions(id) {
    if (typeof API.itemTagSuggestions !== "function") return;
    var requested = editing;
    API.itemTagSuggestions(id).then(function (res) {
      if (!res || !res.ok) return;
      if (editing !== requested) return;
      var data = res.data || {};
      var el = document.getElementById("e-suggestions");
      if (el) {
        el.__suggestions = data.suggestions || [];
        el.__basedOn = data.based_on || 0;
      }
      renderSuggestions(data.suggestions || [], data.based_on || 0, "e-suggestions");
    }).catch(function () { /* suggestions are non-critical */ });
  }

  // scheduleCreateTagSuggestions debounces fetches for the create modal. It only
  // fires when the URL field contains a valid absolute http(s) URL. An empty or
  // invalid URL clears the suggestions instead.
  function scheduleCreateTagSuggestions() {
    if (typeof API.tagSuggestions !== "function") return;
    if (createSuggestionTimer) {
      clearTimeout(createSuggestionTimer);
      createSuggestionTimer = null;
    }
    var modal = document.getElementById("create-modal");
    var input = document.getElementById("c-url");
    if (!modal || modal.hidden || !input) return;
    var raw = input.value.trim();
    if (!raw) {
      createSuggestionUrl = "";
      clearCreateSuggestions();
      return;
    }
    var url = normalizeSearchURL(raw);
    if (!url) {
      createSuggestionUrl = "";
      clearCreateSuggestions();
      return;
    }
    if (url === createSuggestionUrl) return;
    createSuggestionTimer = setTimeout(function () {
      createSuggestionTimer = null;
      var current = input.value.trim();
      if (normalizeSearchURL(current) !== url) return;
      fetchCreateTagSuggestions(url);
    }, 300);
  }

  // fetchCreateTagSuggestions asks the server for tag suggestions from the URL
  // and current media type. Responses that arrive after the URL has changed are
  // discarded using a sequence number.
  function fetchCreateTagSuggestions(url) {
    if (typeof API.tagSuggestions !== "function") return;
    var seq = ++createSuggestionSeq;
    createSuggestionUrl = url;
    var type = val("c-media-type") || "";
    API.tagSuggestions({ url: url, type: type }).then(function (res) {
      if (seq !== createSuggestionSeq) return;
      if (!res || !res.ok) return;
      var data = res.data || {};
      var el = document.getElementById("c-suggestions");
      if (el) {
        el.__suggestions = data.suggestions || [];
        el.__basedOn = data.based_on || 0;
      }
      renderSuggestions(data.suggestions || [], data.based_on || 0, "c-suggestions");
    }).catch(function () { /* suggestions are non-critical */ });
  }

  // onCreateMediaTypeChange keeps the URL field in sync and re-fetches
  // suggestions when the type changes, because the type is half the suggestion
  // signal.
  function onCreateMediaTypeChange() {
    syncCreateURL();
    if (createSuggestionTimer) {
      clearTimeout(createSuggestionTimer);
      createSuggestionTimer = null;
    }
    var input = document.getElementById("c-url");
    var url = input ? normalizeSearchURL(input.value.trim()) : "";
    if (url) fetchCreateTagSuggestions(url);
  }

  // renderTags refreshes the cached tag list (tagsList) and redraws every place
  // tags appear. tagsList is the cache the edit modal's tag picker and the
  // rename dialog read names from, so it has to be updated here or a renamed or
  // deleted tag keeps a stale label in the editor. The tags table is only on the
  // tags page and the picker is only relevant while an item is being edited, so
  // both are guarded; the list cards are refreshed by the funnel separately.
  function renderTags() {
    if (typeof API.listTags !== "function") return;
    API.listTags().then(function (res) {
      if (!res.ok) { toast("Failed to load tags.", "error"); return; }
      tagsList = Array.isArray(res.data) ? res.data : [];
      tagsLoaded = true;

      var el = document.getElementById("tags-body");
      if (el) {
        var html = "";
        tagsList.forEach(function (t) {
          html += '<tr>' +
            '<td><a href="' + BASE + '/search?tag=' + encodeURIComponent(t.name) + '">' + esc(t.name) + '</a></td>' +
            '<td class="count">' + t.item_count + '</td>' +
            '<td class="actions">' +
            (t.item_count > 0
              ? '<button class="btn btn-small" data-action="rename" data-id="' + esc(t.id) + '">' +
                (t.item_count > 1 ? "Rename" : "Edit") + '</button>'
              : '<button class="btn btn-small danger" data-action="delete" data-id="' + esc(t.id) + ">Delete</button>") +
            "</td></tr>";
        });
        el.innerHTML = html || '<tr><td colspan="3" class="empty">No tags yet.</td></tr>';
      }

      // Rebuild the editor's checkbox list so an open edit modal reflects the
      // new tag names (or a dropped tag) without the user reopening it.
      if (editing) renderTagPicker(editing.tag_ids || [], "e-tags");
    }).catch(function () { toast("Network error.", "error"); });
  }

  function renameTagRow(id) {
    openTagModal(id);
  }

  function deleteTagRow(id) {
    API.deleteTag(id).then(function (res) {
      if (!res.ok) { toast("Could not delete tag.", "error"); return; }
      adoptMutationToken(res);
      toast("Tag deleted.", "success");
      refresh({ tags: true });
    }).catch(function () { toast("Network error.", "error"); });
  }

  function saveTag() {
    var name = val("tag-name").trim();
    var id = document.getElementById("tag-id").value;
    if (!name) { toast("Tag name required.", "error"); return; }
    if (id) {
      API.renameTag(id, name).then(function (res) {
        if (!res.ok) { toast("Could not rename tag.", "error"); return; }
        adoptMutationToken(res);
        hide("tag-modal");
        refresh({ tags: true });
      });
    } else {
      API.createTag(name).then(function (res) {
        if (!res.ok) { toast("Could not create tag.", "error"); return; }
        adoptMutationToken(res);
        hide("tag-modal");
        refresh({ tags: true });
      });
    }
  }

  function openTagModal(id) {
    var el = document.getElementById("tag-modal");
    var nameInput = document.getElementById("tag-name");
    var idInput = document.getElementById("tag-id");
    var title = document.getElementById("tag-modal-title");
    if (id) {
      var tag = (tagsList || []).filter(function (t) { return t.id === id; })[0];
      title.textContent = "Rename tag";
      idInput.value = id;
      nameInput.value = tag ? tag.name : "";
    } else {
      title.textContent = "New tag";
      idInput.value = "";
      nameInput.value = "";
    }
    el.hidden = false;
    nameInput.focus();
  }

  // ---- stats ----
  function renderStats() {
    var el = document.getElementById("stats-view");
    if (!el) return;
    API.stats().then(function (res) {
      if (!res.ok) { toast("Failed to load stats.", "error"); return; }
      var s = res.data;
      var html = "";
      html += '<div class="stats-grid">' +
        '<div class="stat-card"><div class="label">Total items</div><div class="value">' + s.total_items + '</div></div>' +
        '<div class="stat-card"><div class="label">Total tags</div><div class="value">' + s.total_tags + '</div></div>' +
        '<div class="stat-card"><div class="label">Average rating</div><div class="value">' +
        (s.average_rating ? s.average_rating.toFixed(1) : "\u2014") + '</div></div>' +
        '<div class="stat-card"><div class="label">Added (7 days)</div><div class="value">' + s.added_last_7_days + '</div></div>' +
        '<div class="stat-card"><div class="label">Added (30 days)</div><div class="value">' + s.added_last_30_days + '</div></div>' +
        "</div>";
      html += '<section class="stat-group"><h4>By type</h4><ul>' +
        s.by_type.map(function (b) { return '<li><span>' + esc(b.value) + '</span><span class="count">' + b.count + '</span></li>'; }).join("") +
        "</ul></section>";
      html += '<section class="stat-group"><h4>By status</h4><ul>' +
        s.by_status.map(function (b) { return '<li><span>' + esc(b.value) + '</span><span class="count">' + b.count + '</span></li>'; }).join("") +
        "</ul></section>";
      html += '<section class="stat-group"><h4>By tag (top)</h4><ul>' +
        s.by_tag.map(function (b) { return '<li><span>' + esc(b.value) + '</span><span class="count">' + b.count + '</span></li>'; }).join("") +
        "</ul></section>";
      el.innerHTML = html;
    }).catch(function () { toast("Network error.", "error"); });
  }

  // ---- inbox ----
  // The inbox is a queue of items waiting to be triaged: everything carrying
  // the `inbox` tag, oldest first, so the queue drains in capture order.
  //
  // Membership is a tag, not a status. The item's status stays whatever it
  // was; the `inbox` tag is the marker, and it is hidden from the picker so
  // it cannot be removed by accident.
  //
  // Applying a card's tags writes the visible tags AND drops the `inbox` tag,
  // so the item leaves the inbox for good rather than just for this pass.
  // That is still one tags-only PATCH: the API takes a list of tag names, so
  // the visible names and `inbox` go out together.
  //
  // Edits are written immediately (a tags-only PATCH), and the session keeps a
  // client-side record of what it changed so the review panel can show the
  // before/after and revert any of it.
  var INBOX_TAG = "inbox";
  var INBOX_PAGE_SIZE = 20;
  // The undo list is bounded so a long session cannot grow it without limit.
  var INBOX_HISTORY_MAX = 300;
  // The queue of items still to be triaged, oldest first.
  var inboxQueue = [];
  // Items already triaged in this session, in the order they were handled.
  var inboxDone = [];
  // True while an inbox page request is in flight.
  var inboxLoading = false;
  // Changes made during this session: id -> {title, before, after}. The value
  // is the tag-id list that was sent, so a revert can send the previous one.
  var inboxChanges = {};
  // The order the changed ids are listed in the review panel.
  var inboxChangeOrder = [];
  // The item currently being triaged, so a tag change can be attributed.
  var inboxCurrent = null;
  // Whether the review panel is open. The panel opens itself the first time
  // a change lands, and the user can close it again; a later change does not
  // drag it back open, so a pass is not interrupted by the panel appearing.
  var inboxReviewOpen = false;

  // inboxQuery is the query the inbox page loads with: only items carrying
  // the `inbox` tag, oldest first.
  function inboxQuery(extra) {
    var q = {
      tags: [INBOX_TAG],
      sort: "created_at",
      order: "asc",
      limit: INBOX_PAGE_SIZE
    };
    Object.keys(extra || {}).forEach(function (k) { q[k] = extra[k]; });
    return q;
  }

  // renderInbox loads the inbox queue. It is a no-op when the inbox page is
  // not the one on screen.
  function renderInbox() {
    var el = document.getElementById("inbox-queue");
    if (!el) return;
    inboxLoading = true;
    API.listItems(inboxQuery()).then(function (res) {
      inboxLoading = false;
      if (!res.ok) { toast("Failed to load the inbox.", "error"); return; }
      var data = res.data || {};
      var items = Array.isArray(data.items) ? data.items : [];
      inboxQueue = items.slice();
      inboxDone = [];
      renderInboxQueue();
      // The picker draws tag ids but the write needs names, so the tag list
      // has to be in the cache. The cards are redrawn when it arrives, and
      // the ticks the user has already made are carried over, so a late
      // answer never undoes a choice.
      if (!tagsLoaded) {
        ensureTags().then(function () {
          renderInboxQueue();
        });
      }
    }).catch(function () {
      inboxLoading = false;
      toast("Network error.", "error");
    }).then(function () {
      // Reaches here on every settled path (success, the !res.ok early return,
      // and the catch), once inboxLoading is back to false. Replays any refresh
      // that had to wait out this request.
      drainRefresh();
    });
  }

  // renderInboxQueue redraws the queue container from inboxQueue and
  // inboxDone. Cards that were handled are not shown again; the count of
  // handled items is shown instead.
  //
  // The container is rebuilt from scratch, so the tag ticks the user has made
  // are captured first and restored afterwards. Without that a redraw (a tag
  // list arriving, a cross-tab reload) would silently undo their choices.
  function renderInboxQueue() {
    var el = document.getElementById("inbox-queue");
    if (!el) return;
    var ticked = captureInboxTicks();
    var html = "";
    inboxQueue.forEach(function (item) {
      html += renderInboxCard(item);
    });
    if (!inboxQueue.length) {
      html = inboxDone.length
        ? '<p class="empty">Inbox cleared. ' + inboxDone.length + " item" +
          (inboxDone.length === 1 ? "" : "s") + " triaged.</p>"
        : '<p class="empty">Nothing in the inbox. Nice.</p>';
    }
    el.innerHTML = html;
    initThumbnails();
    mountInboxTagPickers();
    restoreInboxTicks(ticked);
    updateInboxReviewUI();
  }

  // renderInboxCard draws one queue card: the item's identity plus an inline
  // tag editor that is always visible, so a tag change never needs a modal.
  function renderInboxCard(item) {
    var linkAttrs = cardLinkAttrs(item);
    var media = item.thumbnail_url
      ? '<div class="card-media"><div class="skeleton"></div>' +
        (linkAttrs
          ? '<a class="thumb-link"' + linkAttrs + '><img class="thumbnail" src="' + esc(item.thumbnail_url) + '" alt="" loading="lazy"></a>'
          : '<img class="thumbnail" src="' + esc(item.thumbnail_url) + '" alt="" loading="lazy">') +
        "</div>"
      : "";
    var title = linkAttrs
      ? '<h3><a' + linkAttrs + '>' + esc(item.title) + "</a></h3>"
      : "<h3>" + esc(item.title) + "</h3>";
    return '<div class="item-card inbox-card" data-inbox-id="' + esc(item.id) + '">' +
      media +
      '<div class="card-body">' +
      title +
      '<div class="meta"><div class="row">' +
      '<span class="badge ' + esc(badgeClass(item.status)) + '">' + esc(item.status) + '</span>' +
      '<span class="muted">' + esc(item.created_at) + '</span>' +
      "</div></div>" +
      (item.url ? '<div class="url"><a href="' + esc(item.url) + '" target="_blank" rel="noopener">' + esc(item.url) + '</a></div>' : "") +
      '<div class="inbox-tags">' +
      '<span class="inbox-tags-label">Tags</span>' +
      '<div class="tags-picker" id="inbox-tags-' + esc(item.id) + '" data-inbox-tags="' + esc(item.id) + '"></div>' +
      // A tag that does not exist yet can be created and applied to this
      // card without leaving the queue.
      '<div class="inbox-new-tag">' +
      '<input type="text" class="inbox-new-tag-input" data-inbox-new-tag="' + esc(item.id) + '" ' +
      'placeholder="New tag…" aria-label="Add a new tag to this item" maxlength="40">' +
      '<button class="btn btn-small" type="button" data-inbox-add-tag="' + esc(item.id) + '">Add</button>' +
      "</div>" +
      "</div>" +
      '<div class="item-actions">' +
      '<button class="btn btn-small" type="button" data-inbox-apply="' + esc(item.id) + '">Apply tags</button>' +
      '<button class="btn btn-small" type="button" data-inbox-done="' + esc(item.id) + '">Done</button>' +
      "</div>" +
      "</div></div>";
  }

  // mountInboxTagPickers draws the tag checkboxes into every card that does
  // not have them yet. It runs after the queue is rendered and again when the
  // tag list arrives, so the labels are right.
  function mountInboxTagPickers() {
    inboxQueue.forEach(function (item) {
      var container = document.getElementById("inbox-tags-" + item.id);
      if (!container) return;
      // Do not redraw a picker the user has already touched: the checkboxes
      // carry their state only in the DOM.
      if (container.getAttribute("data-mounted") === "1") return;
      container.setAttribute("data-mounted", "1");
      renderInboxTagPicker(item, container);
    });
  }

  // captureInboxTicks records which tag checkboxes are ticked on every card,
  // so a redraw (the tag list arriving, a cross-tab reload) can restore them
  // instead of wiping the user's choices.
  function captureInboxTicks() {
    var out = {};
    document.querySelectorAll("[data-inbox-tags]").forEach(function (container) {
      var id = container.getAttribute("data-inbox-tags");
      var ticked = Array.from(container.querySelectorAll("input:checked")).map(function (i) {
        return i.value;
      });
      out[id] = ticked;
    });
    return out;
  }

  // restoreInboxTicks puts the captured ticks back after a redraw. A tag that
  // is no longer on offer is dropped: the server would reject it anyway.
  function restoreInboxTicks(ticked) {
    if (!ticked) return;
    Object.keys(ticked).forEach(function (id) {
      var container = document.getElementById("inbox-tags-" + id);
      if (!container) return;
      var wanted = ticked[id];
      container.querySelectorAll("input[type=checkbox]").forEach(function (input) {
        input.checked = wanted.indexOf(input.value) !== -1;
      });
    });
  }

  // renderInboxTagPicker draws the tag editor for one card. Unlike the edit
  // modal's picker — which only lists the tags the item already has, because
  // the modal is for editing a known item — the inbox lists every known tag
  // and checks the ones the item has. Tagging is the whole point of the
  // inbox, so the tag to add has to be one click away rather than something
  // the user has to create first.
  //
  // The `inbox` tag itself is never offered: it is the marker that puts the
  // item in the queue, not a label for it. Showing it would let the user
  // uncheck it by accident, and it is noise next to the tags they care about.
  function renderInboxTagPicker(item, container) {
    if (!container) return;
    var current = item.tag_ids || [];
    var html = "";
    (tagsList || []).forEach(function (tag) {
      if (tag.name === INBOX_TAG) return;
      html += '<label class="chip"><input type="checkbox" value="' + esc(tag.id) + '"' +
        (current.indexOf(tag.id) !== -1 ? " checked" : "") + ">" +
        esc(tag.name) + "</label>";
    });
    // A tag the item has but that is not in the tag list (a stale cache) is
    // still shown, so the editor never hides a tag the item already carries.
    current.forEach(function (id) {
      if ((tagsList || []).some(function (t) { return t.id === id; })) return;
      var name = (tagsList || []).filter(function (t) { return t.id === id; })[0];
      if (name && name.name === INBOX_TAG) return;
      html += '<label class="chip"><input type="checkbox" value="' + esc(id) + '" checked>' +
        esc(name ? name.name : "?") + "</label>";
    });
    container.innerHTML = html || '<span class="muted">No tags yet</span>';
  }

  // applyInboxTags writes the tags currently checked on a card to the API as a
  // tags-only PATCH. Nothing else on the item is touched: the server only
  // sets the fields a PATCH body carries.
  //
  // The API takes tag NAMES, so the checked ids are translated on the way
  // out. The change is recorded in names too, so a revert sends back the
  // names the item had rather than ids the API would treat as new tags.
  //
  // The `inbox` tag is dropped from the write: applying a card's tags is
  // what takes the item out of the inbox, and the marker is not one of the
  // labels the user chose.
  function applyInboxTags(id) {
    var container = document.getElementById("inbox-tags-" + id);
    if (!container) return;
    var tagIds = Array.from(container.querySelectorAll("input:checked")).map(function (i) {
      return i.value;
    });
    var item = inboxQueue.filter(function (i) { return i.id === id; })[0];
    if (!item) return;
    // The item's current tags as names. The API returns both, and the names
    // are what a write has to carry.
    var before = (item.tags || []).slice();
    // The names can only be resolved once the tag list is in the cache, so
    // the write waits for it. Resolving them without it would drop the item's
    // tags.
    ensureTags().then(function () {
      var after = tagNamesFromIds(tagIds).filter(function (name) {
        return name !== INBOX_TAG;
      });
      // Nothing changed: do not write, just move on.
      if (before.length === after.length && before.every(function (t, i) { return t === after[i]; })) {
        advanceInbox(id);
        return null;
      }
      return API.patchItem(id, { tags: after }).then(function (res) {
        if (!res.ok) { toast("Could not update tags.", "error"); return; }
        adoptMutationToken(res);
        // Keep the local copy in step with what was written, so the card's
        // picker and the review entry agree with the server.
        item.tags = after.slice();
        item.tag_ids = tagIds.slice();
        recordInboxChange(id, item.title, before, after);
        advanceInbox(id);
      });
    }).catch(function () { toast("Network error.", "error"); });
  }

  // recordInboxChange remembers what a pass changed so the review panel can
  // show it and revert it.
  function recordInboxChange(id, title, before, after) {
    if (!inboxChanges[id]) inboxChangeOrder.push(id);
    inboxChanges[id] = { id: id, title: title || id, before: before, after: after };
    // Cap the history: the oldest entries are dropped once the cap is hit.
    while (inboxChangeOrder.length > INBOX_HISTORY_MAX) {
      var dropped = inboxChangeOrder.shift();
      delete inboxChanges[dropped];
    }
    // The panel opens itself the first time a change lands, so the user sees
    // that the pass is being recorded. After that it stays where the user
    // put it.
    inboxReviewOpen = true;
    updateInboxReviewUI();
  }

  // advanceInbox takes a card out of the queue and moves the focus to the
  // next one. This is the "swipe": the card is done, so the queue shortens.
  function advanceInbox(id) {
    var idx = -1;
    for (var i = 0; i < inboxQueue.length; i++) {
      if (inboxQueue[i].id === id) { idx = i; break; }
    }
    if (idx === -1) return;
    var item = inboxQueue.splice(idx, 1)[0];
    inboxDone.push(item.id);
    renderInboxQueue();
    focusInboxNext();
  }

  // doneInbox handles the "Done" button: the item's tags are already right,
  // so nothing needs writing except the removal of the `inbox` marker, which
  // is what takes the item out of the queue for good.
  function doneInbox(id) {
    var item = inboxQueue.filter(function (i) { return i.id === id; })[0];
    if (!item) return;
    var before = (item.tags || []).slice();
    var after = before.filter(function (name) { return name !== INBOX_TAG; });
    // Nothing to strip: the card simply leaves the queue.
    if (before.length === after.length) {
      advanceInbox(id);
      return;
    }
    API.patchItem(id, { tags: after }).then(function (res) {
      if (!res.ok) { toast("Could not update the item.", "error"); return; }
      adoptMutationToken(res);
      item.tags = after.slice();
      recordInboxChange(id, item.title, before, after);
      advanceInbox(id);
    }).catch(function () { toast("Network error.", "error"); });
  }

  // focusInboxNext moves the keyboard focus to the next card's tag picker, so
  // the pass can be done without reaching for the mouse.
  function focusInboxNext() {
    var el = document.getElementById("inbox-queue");
    if (!el) return;
    var next = el.querySelector(".inbox-card");
    if (!next) return;
    var picker = next.querySelector(".tags-picker .chip");
    if (picker && picker.focus) picker.focus();
  }

  // revertInboxChange sends the tag list a card had before the session
  // changed it, undoing the change. The recorded list holds tag names, which
  // is what the API takes.
  function revertInboxChange(id) {
    var change = inboxChanges[id];
    if (!change) return;
    API.patchItem(id, { tags: change.before }).then(function (res) {
      if (!res.ok) { toast("Could not revert.", "error"); return; }
      adoptMutationToken(res);
      // The change is now undone, so it leaves the review list.
      var idx = inboxChangeOrder.indexOf(id);
      if (idx !== -1) inboxChangeOrder.splice(idx, 1);
      delete inboxChanges[id];
      // Bring the card back into the queue with its old tags.
      var item = inboxQueue.filter(function (i) { return i.id === id; })[0];
      if (!item) {
        item = { id: id, title: change.title, tags: change.before.slice(), tag_ids: [] };
        inboxQueue.unshift(item);
      } else {
        item.tags = change.before.slice();
        item.tag_ids = tagIdsForNames(change.before);
      }
      renderInboxQueue();
      updateInboxReviewUI();
    }).catch(function () { toast("Network error.", "error"); });
  }

  // tagIdsForNames turns tag names back into the ids the pickers use.
  function tagIdsForNames(names) {
    return (names || []).map(function (name) {
      var tag = (tagsList || []).filter(function (t) { return t.name === name; })[0];
      return tag ? tag.id : null;
    }).filter(function (id) { return !!id; });
  }

  // addInboxTag creates a tag that does not exist yet and checks it on the
  // card it was typed on. The tag is created through the tags API, so it
  // becomes available on every other card too.
  //
  // The card is not written yet: the tag is only ticked. The user still
  // presses "Apply tags" to save the card, which keeps the flow to one
  // deliberate write per card.
  function addInboxTag(id) {
    var input = document.querySelector('[data-inbox-new-tag="' + id + '"]');
    if (!input) return;
    var name = (input.value || "").trim().toLowerCase();
    if (!name) { toast("Type a tag name first.", "error"); return; }
    if (name === INBOX_TAG) {
      toast('"inbox" is the queue marker, not a label.', "error");
      return;
    }
    // The tags API rejects an empty name and names over 40 characters; the
    // same rule is applied here so the error is immediate.
    if (name.length > 40) { toast("Tag names must be at most 40 characters.", "error"); return; }

    var existing = (tagsList || []).filter(function (t) { return t.name === name; })[0];
    if (existing) {
      // The tag already exists: just tick it on this card.
      tickInboxTag(id, existing.id);
      input.value = "";
      return;
    }
    if (typeof API.createTag !== "function") return;
    API.createTag(name).then(function (res) {
      if (!res.ok) { toast("Could not create the tag.", "error"); return; }
      adoptMutationToken(res);
      // Add it to the cache so every card's picker offers it from now on.
      var tag = res.data || { id: "", name: name };
      if (tag.id) tagsList = tagsList.concat([tag]);
      tickInboxTag(id, tag.id);
      input.value = "";
      toast('Added "' + name + '".', "success");
    }).catch(function () { toast("Network error.", "error"); });
  }

  // tickInboxTag checks a tag on one card's picker, without writing it.
  function tickInboxTag(id, tagId) {
    if (!tagId) return;
    var container = document.getElementById("inbox-tags-" + id);
    if (!container) return;
    var input = container.querySelector('input[type=checkbox][value="' + tagId + '"]');
    if (input) { input.checked = true; return; }
    // The tag is not in the picker yet (it was just created), so add it.
    var tag = (tagsList || []).filter(function (t) { return t.id === tagId; })[0];
    container.insertAdjacentHTML("beforeend",
      '<label class="chip"><input type="checkbox" value="' + esc(tagId) + '" checked>' +
      esc(tag ? tag.name : tagId) + "</label>");
  }

  // updateInboxReviewUI refreshes the review panel and the toggle that opens
  // it. The panel is only shown when something changed.
  function updateInboxReviewUI() {
    var toggle = document.getElementById("inbox-review-toggle");
    var count = document.getElementById("inbox-review-count");
    var panel = document.getElementById("inbox-review");
    var list = document.getElementById("inbox-review-list");
    var n = inboxChangeOrder.length;
    if (toggle) toggle.hidden = n === 0;
    if (count) count.textContent = String(n);
    if (!panel || !list) return;
    if (n === 0) {
      // Nothing to review: the panel closes and stays closed until the next
      // change reopens it.
      inboxReviewOpen = false;
      panel.hidden = true;
      if (toggle) toggle.setAttribute("aria-expanded", "false");
      list.innerHTML = "";
      return;
    }
    var html = "";
    inboxChangeOrder.forEach(function (id) {
      var change = inboxChanges[id];
      if (!change) return;
      html += '<li class="inbox-review-item">' +
        '<div class="inbox-review-title">' + esc(change.title) + "</div>" +
        '<div class="inbox-review-change"><span class="muted">' + esc((change.before || []).join(", ") || "no tags") +
        '</span><span aria-hidden="true"> → </span><span>' + esc((change.after || []).join(", ") || "no tags") + "</span></div>" +
        '<button class="btn btn-small" type="button" data-inbox-revert="' + esc(id) + '">Revert</button>' +
        "</li>";
    });
    list.innerHTML = html;
    // The panel follows its own open state, so closing it sticks until the
    // user opens it again.
    panel.hidden = !inboxReviewOpen;
    if (toggle) toggle.setAttribute("aria-expanded", String(inboxReviewOpen));
  }

  // ---- session ----
  function signIn() {
    var token = val("session-form-token").trim();
    if (!token) { toast("Enter a token.", "error"); return; }
    localStorage.setItem("medialink-token", token);
    API.me().then(function (res) {
      if (res.ok) {
        principal = res.data;
        renderPrincipal();
        toast("Signed in.", "success");
        startChangePolling();
        goFromSignIn();
      } else {
        localStorage.removeItem("medialink-token");
        toast("That token is invalid or revoked.", "error");
      }
    }).catch(function () {
      localStorage.removeItem("medialink-token");
      toast("Network error.", "error");
    });
  }

  // ---- drawer (mobile nav) ----
  function setupDrawer() {
    var toggle = document.getElementById("menu-toggle");
    var drawer = document.getElementById("drawer");
    var backdrop = document.getElementById("drawer-backdrop");
    if (!toggle || !drawer || !backdrop) return;

    var firstLink = drawer.querySelector("a, button");

    function setOpen(open) {
      drawer.classList.toggle("open", open);
      backdrop.classList.toggle("open", open);
      toggle.setAttribute("aria-expanded", String(open));
      toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
      drawer.setAttribute("aria-hidden", String(!open));
      if (open) {
        drawer.removeAttribute("inert");
      } else {
        drawer.setAttribute("inert", "");
      }
      if (open && firstLink) firstLink.focus({ preventScroll: true });
    }

    toggle.addEventListener("click", function () {
      setOpen(!drawer.classList.contains("open"));
    });
    backdrop.addEventListener("click", function () { setOpen(false); });
    drawer.addEventListener("click", function (e) {
      if (e.target && e.target.closest && e.target.closest("a")) setOpen(false);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && drawer.classList.contains("open")) {
        setOpen(false);
        toggle.focus();
      }
    });
  }

  // ---- thumbnails: fade in on load, keep the skeleton on error ----
  function initThumbnails() {
    document.querySelectorAll(".thumbnail").forEach(function (img) {
      // Skip images that already have handlers, so re-running this (after an
      // in-place update) does not attach a second pair of listeners.
      if (img.dataset.thumbBound === "1") return;
      img.dataset.thumbBound = "1";
      img.addEventListener("load", function () {
        var media = img.closest(".card-media");
        if (media) {
          var sk = media.querySelector(".skeleton");
          if (sk) sk.style.display = "none";
        }
        img.classList.add("loaded");
      }, { once: true });
      img.addEventListener("error", function () {
        img.classList.add("error");
        img.style.display = "none";
      }, { once: true });
    });
  }

  // ---- boot ----
  var booted = false;
  function init() {
    // Guard against a second DOMContentLoaded dispatch (e.g. jsdom tests or
    // a script re-eval) duplicating delegated listeners and double-toggling.
    if (booted) return;
    booted = true;
    bindEvents();
    setupDrawer();
    setupScrollObserver();
    syncFilterInputs();
    route();
    loadMediaTypes();
    var t = typeof window.MediaLinkToken === "function" ? window.MediaLinkToken() : "";
    // Ask /me who the current principal is on every page: a token lives in
    // localStorage (invisible to the server), while an OIDC cookie or proxy
    // header may be present without a stored token. This reconciles both and
    // keeps the header/drawer in sync with the actual auth state.
    try {
      if (typeof API.me === "function") {
        API.me().then(function (res) {
          if (res.ok) {
            principal = res.data;
            renderPrincipal();
            // Sync starts with the session, not with the page: the seed sample it
            // fires lands within a few ms of the initial data load above, so the
            // window for a change to slip between them is the same one the first
            // page load already has.
            startChangePolling();
            if (stripBase(location.pathname) === "/session") goFromSignIn();
          } else {
            if (t) localStorage.removeItem("medialink-token");
            principal = null;
            renderPrincipal();
            goToSignIn();
          }
        }).catch(function () { /* ignore network errors at boot */ });
      }
    } catch (e) { /* ignore environments without fetch/API.me */ }
  }

  document.addEventListener("DOMContentLoaded", init);
})();