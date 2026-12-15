/* Media Link web UI logic: routing, filtering, editing, tags, stats.
   The API client lives in api.js. */
(function () {
  "use strict";

  var API = window.MediaLinkAPI;
  var MEDIA_LINK = window.MediaLink || {};
  var BASE = MEDIA_LINK.UIBase || "";
  var META_FETCH = !!MEDIA_LINK.MetaFetch;
  var STATUS_OPTIONS = ["planned", "in_progress", "done", "archived"];
  // Human labels for the quick-status menu. The badge itself still shows the
  // raw slug (the card has always looked that way); only the menu options are
  // spelled out.
  var STATUS_LABELS = {
    planned: "Planned",
    in_progress: "In progress",
    done: "Done",
    archived: "Archived"
  };
  // The Items page opens on planned items, and "Clear filters" returns there.
  // "All statuses" is a separate sentinel in the select (rather than the empty
  // value) so the client can tell "show everything" apart from "no filter
  // chosen yet", which also falls back to the default.
  var STATUS_DEFAULT = "planned";
  var STATUS_ALL = "all";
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
    // The default view lists planned items only; an empty array means the user
    // explicitly chose "All statuses".
    statuses: [STATUS_DEFAULT],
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
  // Media-type buckets from the FILTERED /api/v1/stats request. The server
  // only lists types present in the filtered set, so renderTypeBar fills in a
  // zero count for every known type the response leaves out.
  var statsByType = [];
  // True once a filtered stats response has landed, so the bar is not drawn
  // with zero counts while the first request is still in flight.
  var typeBarLoaded = false;
  // Status buckets ({value,count}) from the UNFILTERED /api/v1/stats response.
  // The empty-state copy uses it to tell whether the whole library has items
  // outside the planned view, so it must never be fed filtered counts. null
  // means the response has not landed yet, which is a different answer from a
  // response that reports no items at all.
  var statusCounts = null;
  // Coalesces rapid filter changes into one filtered /stats request.
  var typeBarTimer = null;
  // Sequence number of the newest filtered /stats request. Responses that
  // arrive out of order are dropped rather than letting an older filter win.
  var typeBarSeq = 0;
  // Dedicated debounce for the bar's counts, separate from the list's 250ms
  // search debounce, so flipping filters quickly sends one stats request.
  var TYPE_BAR_DEBOUNCE_MS = 150;
  var deletingId = null;
  var tagsList = [];
  // The feed list last rendered by renderFeeds. The edit modal reads a feed's
  // current values from here, the way the tag dialog reads tagsList, so no
  // second request is needed to open it.
  var feedsList = [];
  // The queue as last rendered: active entries in playing order (position 0 is
  // the one in the player) and the consumed history, most recently consumed
  // first. Reordering and restoring read their neighbours from here instead of
  // asking the server for context they were just given.
  var queueActive = [];
  var queueConsumed = [];
  // Items currently rendered (list cards or detail view), keyed by id. Used
  // by the delete dialog to name the item being removed.
  var itemsById = {};
  // The badge whose status menu is currently open, or null. Only one menu may
  // be open at a time; keeping the trigger rather than the menu lets every
  // closer (Escape, outside click, scroll, a re-render) update the trigger's
  // aria-expanded and focus it back when needed.
  var openStatusMenu = null;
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
  // True from the moment a 401 has started a redirect to the sign-in page.
  // Several requests can be in flight and all answer 401 at the same instant;
  // without this only the first may navigate, or the browser would fire several
  // competing page loads. It is never reset, because the redirect is a page
  // load and the next page starts with a fresh module.
  var redirectingToSignIn = false;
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
  // humanTime renders a stored RFC3339 timestamp in the viewer's local time.
  // An empty value gives "" (it is not "Never", which is a feeds-only word),
  // and an unparseable one is shown verbatim rather than as "Invalid Date".
  // Fractional seconds are trimmed to milliseconds because some engines
  // (older Safari) reject the nanosecond precision the Go server emits.
  function humanTime(value) {
    if (value === undefined || value === null || value === "") return "";
    var raw = String(value);
    var d = new Date(raw.replace(/(\.\d{3})\d+/, "$1"));
    if (isNaN(d.getTime())) return raw;
    try {
      return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    } catch (e) {
      return d.toLocaleString();
    }
  }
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
  // loadMediaTypes keeps two fetch paths separate because they need different
  // data:
  //   - an UNFILTERED /stats request enriches mediaTypes with any type present
  //     in the whole library (so the selects keep offering types whose filtered
  //     count is 0) and caches the whole-library by_status buckets for the
  //     empty-state copy;
  //   - a FILTERED /stats request drives the type bar's counts, so the bar
  //     reflects the active search/status/type/tag/rating filters.
  // It never errors the page: on failure it keeps the base list / previous bar.
  function loadMediaTypes() {
    if (typeof API.stats !== "function") return;
    API.stats().then(function (res) {
      if (!res.ok || !res.data || !Array.isArray(res.data.by_type)) return;
      res.data.by_type.forEach(function (b) {
        var v = b && b.value;
        if (typeof v === "string" && v && mediaTypes.indexOf(v) === -1) {
          mediaTypes.push(v);
        }
      });
      refreshMediaTypeSelects();
      applyStatusCounts(res.data.by_status);
      // mediaTypes may have grown; redraw the legend so any newly discovered
      // type appears immediately with its current filtered count.
      if (typeBarLoaded) renderTypeBar();
    }).catch(function () { /* keep the base list */ });
    refreshTypeBarStats();
  }

  // currentStatsFilters narrows state down to the parameters /stats accepts.
  // Keys match the API client's filter mapping (types -> type, statuses ->
  // status); sort/order/cursor/limit are list-only and must not leak onto the
  // bar's request.
  function currentStatsFilters() {
    return {
      q: state.q,
      statuses: state.statuses,
      types: state.types,
      tag: state.tag,
      min_rating: state.min_rating,
      max_rating: state.max_rating
    };
  }

  // refreshTypeBarStats fetches the bar's counts for the active filters. The
  // previous bar stays untouched while the request is in flight and if it
  // fails, so it never clears or blank-flashes.
  function refreshTypeBarStats() {
    if (typeof API.stats !== "function") return;
    // An immediate refresh supersedes any timer still waiting to fire (for
    // example a mutation refresh after applyFilters already scheduled one).
    if (typeBarTimer) {
      clearTimeout(typeBarTimer);
      typeBarTimer = null;
    }
    typeBarSeq += 1;
    var seq = typeBarSeq;
    API.stats(currentStatsFilters()).then(function (res) {
      if (seq !== typeBarSeq) return; // a newer request superseded this one
      if (!res.ok || !res.data || !Array.isArray(res.data.by_type)) return;
      statsByType = res.data.by_type.filter(function (b) {
        return b && typeof b.value === "string" && b.value && typeof b.count === "number";
      });
      typeBarLoaded = true;
      renderTypeBar();
    }).catch(function () { /* keep the previous bar */ });
  }

  // scheduleTypeBarStats debounces filter-driven refreshes so each keystroke
  // or select flip does not fire its own /stats request.
  function scheduleTypeBarStats() {
    if (typeBarTimer) {
      clearTimeout(typeBarTimer);
      typeBarTimer = null;
    }
    typeBarTimer = setTimeout(function () {
      typeBarTimer = null;
      refreshTypeBarStats();
    }, TYPE_BAR_DEBOUNCE_MS);
  }

  // typeBarBuckets builds one bucket per KNOWN media type (mediaTypes holds
  // the canonical list plus any type discovered from the unfiltered stats),
  // taking the count from the filtered response or 0 when the response omits
  // the type because nothing under the active filters matches it. Any extra
  // type the filtered response mentions is appended defensively.
  function typeBarBuckets() {
    var counts = {};
    statsByType.forEach(function (b) {
      var v = b && b.value;
      if (typeof v !== "string" || !v) return;
      counts[v] = (counts[v] || 0) + (b.count || 0);
    });
    var seen = {};
    var out = [];
    mediaTypes.forEach(function (t) {
      if (!t || seen[t]) return;
      seen[t] = true;
      out.push({ value: t, count: counts[t] || 0 });
    });
    statsByType.forEach(function (b) {
      var v = b && b.value;
      if (typeof v !== "string" || !v || seen[v]) return;
      seen[v] = true;
      out.push({ value: v, count: counts[v] || 0 });
    });
    return out;
  }

  // typeBarEmptyMessage picks the note shown when the filtered total is zero.
  // Like emptyListMessage, it has three cases: the unfiltered status counts
  // have not landed yet (neutral copy, so a user with items is never told the
  // library is empty), the whole library has no items at all (no filter is
  // hiding anything), or the library has items that the active filters
  // exclude. statusCounts holds the UNFILTERED by_status buckets, never the
  // filtered response the bar itself draws from.
  function typeBarEmptyMessage() {
    if (statusCounts === null) return "No items to show.";
    var hasItems = statusCounts.some(function (b) {
      return b && b.count > 0;
    });
    if (!hasItems) return "No items yet.";
    return "No items match the current filters.";
  }

  function renderTypeBar() {
    var bar = document.getElementById("type-bar");
    var legend = document.getElementById("type-bar-legend");
    if (!bar) return;

    var buckets = typeBarBuckets();
    var total = buckets.reduce(function (n, b) { return n + (b.count || 0); }, 0);

    // The last bucket in the array may have a zero count and be skipped, so
    // find the last bucket that will actually produce a segment. Its width
    // takes the remainder, making the rendered segments fill exactly 100%
    // even when trailing buckets are empty.
    var lastRendered = -1;
    buckets.forEach(function (b, i) {
      if ((b.count || 0) > 0) lastRendered = i;
    });

    var html = "";
    var legendHtml = "";
    var used = 0;
    buckets.forEach(function (b, i) {
      var count = b.count || 0;
      // A type with no items under the active filters is left out of the bar
      // entirely: it has no width in the strip and no line in the legend, so
      // the bar only ever names the types that are actually there. A type the
      // filters exclude is still reachable through the media-type select,
      // which is built from the whole library.
      if (count <= 0) return;
      var color = colorForMediaType(b.value);
      var isLast = i === lastRendered;
      var pct = (count / total) * 100;
      var width = isLast ? (100 - used) : pct;
      used += pct;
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

    // Nothing under the current filters means there is no distribution to
    // draw. Say so, rather than leaving an empty strip and an empty legend
    // that read as a broken bar.
    var empty = document.getElementById("type-bar-empty");
    if (empty) {
      empty.textContent = total <= 0 ? typeBarEmptyMessage() : "";
      empty.hidden = total > 0;
    }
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
    document.getElementById("inbox-load-more") && document
      .getElementById("inbox-load-more").addEventListener("click", loadMoreInbox);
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
    document.getElementById("new-feed") && document
      .getElementById("new-feed").addEventListener("click", function () { openFeedModal(""); });
    document.getElementById("feed-form") && document
      .getElementById("feed-form").addEventListener("submit", function (e) { e.preventDefault(); saveFeed(); });
    document.getElementById("feeds-body") && document
      .getElementById("feeds-body").addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-action]") : null;
      if (!btn) return;
      var action = btn.getAttribute("data-action");
      var id = btn.getAttribute("data-id");
      if (action === "refresh") { refreshFeedRow(id); }
      else if (action === "edit") { openFeedModal(id); }
      else if (action === "delete") { handleFeedDelete(btn, id); }
    });
    // The queue page's controls live in three containers (player, up next,
    // history), so each binds the same delegated handler.
    ["queue-player", "queue-list", "queue-history"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener("click", handleQueueAction);
    });
    // "Add to queue" appears on item cards and on the item detail page, so one
    // document-level delegate serves both. data-queue-add is deliberately
    // distinct from data-queue-action, which the queue page's own controls use.
    document.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-queue-add]") : null;
      if (!btn) return;
      e.preventDefault();
      addItemToQueue(btn, btn.getAttribute("data-id"));
    });
    document.getElementById("stats-view") && document
      .getElementById("stats-view").addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-action]") : null;
      if (btn && btn.getAttribute("data-action") === "refresh") { renderStats(); }
    });
    document.getElementById("session-form") && document
      .getElementById("session-form").addEventListener("submit", function (e) { e.preventDefault(); signIn(); });
    // The inbox queue: applying a card's tags writes them and advances to the
    // next card; the Done button takes the card out of the inbox. The
    // recommended tags are ordinary checkboxes in the card's picker, so they
    // are ticked by clicking them, with no handler of their own.
    // Ignore opens the shared delete confirmation: it drops an item the user
    // does not care about, and the item is really deleted.
    document.getElementById("inbox-queue") && document
      .getElementById("inbox-queue").addEventListener("click", function (e) {
        var btn = e.target.closest
          ? e.target.closest("[data-inbox-apply], [data-inbox-done], [data-inbox-ignore]")
          : null;
        if (!btn) return;
        var applyId = btn.getAttribute("data-inbox-apply");
        if (applyId) { applyInboxTags(applyId); return; }
        var doneId = btn.getAttribute("data-inbox-done");
        if (doneId) { doneInbox(doneId); return; }
        var ignoreId = btn.getAttribute("data-inbox-ignore");
        if (ignoreId) { openDelete(ignoreId); return; }
      });
    // The quick status control appears on both main-list and inbox cards, so
    // the same delegated handler is bound to both containers. Badge and
    // option use their own attributes (not data-action / data-inbox-*), so
    // they cannot collide with either container's existing controls.
    ["items", "inbox-queue"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener("click", handleStatusCardClick);
    });
    // Clicks outside the open menu close it. A click inside the menu or on its
    // trigger was already handled by the container delegate above, and must
    // not immediately close the menu it just opened.
    document.addEventListener("click", function (e) {
      if (!openStatusMenu) return;
      var wrap = statusMenuWrap(openStatusMenu);
      if (wrap && e.target && wrap.contains && wrap.contains(e.target)) return;
      closeStatusMenu(false);
    });
    // Keyboard support for the status menu: Escape closes and returns focus to
    // the badge; arrow keys move focus among the option buttons (so the CSS
    // :focus-visible highlight does the work); Enter picks the focused option.
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && openStatusMenu) {
        e.preventDefault();
        // The menu owns this Escape: stop the other document-level Escape
        // handlers (modal/filter closing) from also reacting to it.
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
        closeStatusMenu(true);
        return;
      }
      var trigger = e.target && e.target.closest ? e.target.closest("[data-status-menu]") : null;
      if (trigger) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          if (openStatusMenu !== trigger) openStatusMenuFor(trigger);
          else moveStatusFocus(statusMenuForTrigger(trigger), trigger, e.key === "ArrowDown" ? 1 : -1);
        }
        return;
      }
      var option = e.target && e.target.closest ? e.target.closest(".status-menu-item") : null;
      if (option && openStatusMenu) {
        var menu = option.closest(".status-menu");
        if (e.key === "ArrowDown") { e.preventDefault(); moveStatusFocus(menu, option, 1); return; }
        if (e.key === "ArrowUp") { e.preventDefault(); moveStatusFocus(menu, option, -1); return; }
        if (e.key === "Enter") { e.preventDefault(); pickStatusOption(option); return; }
      }
    });
    // Scrolling moves the card out from under the absolutely positioned menu,
    // so close it rather than leaving it floating away from the badge. The
    // capture phase catches scrolls in nested containers too, since scroll
    // does not bubble.
    window.addEventListener("scroll", function () { closeStatusMenu(false); }, true);
    // A result in the search list is picked by clicking it, tapping it, or
    // pressing Enter on the highlighted one. The handler is on the document
    // because the same search is used on the inbox cards, in the edit modal
    // and on the item detail page.
    //
    // A tap on a touch screen fires touchend AND then a click the browser
    // synthesises. Applying the tag on both would apply it twice, and since
    // a tag is a checkbox the second application would tick it straight back
    // off — the tap would appear to do nothing. So the touch is handled on
    // touchend and the click that follows it is ignored.
    document.addEventListener("click", function (e) {
      if (suppressTagSearchClick()) return;
      applyTagSearchOption(e.target);
    });
    // The touch handler applies the tag on touchend and marks the click that
    // the browser will synthesise straight after, so it is ignored.
    //
    // It does not call preventDefault(): the results list scrolls, and
    // preventing the default would stop the user scrolling the results with
    // a finger. Only the duplicate application is suppressed.
    document.addEventListener("touchend", function (e) {
      if (!applyTagSearchOption(e.target)) return;
      markTagSearchTouch();
    }, { passive: true });
    // The item detail page writes its tags when the user presses "Apply
    // tags". The button is drawn by renderDetail, so it is looked up when
    // the page is drawn rather than bound once at startup.
    document.addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("#detail-apply-tags") : null;
      if (!btn) return;
      applyDetailTags();
    });
    // The search field filters the known tags as you type.
    document.addEventListener("input", function (e) {
      var input = e.target.closest ? e.target.closest("[data-tag-search-scope]") : null;
      if (!input) return;
      var scope = input.getAttribute("data-tag-search-scope");
      updateTagSearch(scope, tagSearchOptions(scope));
    });
    // Focusing the search field reloads the tag list, so the results offer
    // every tag the server knows about. The cached list is a snapshot, and a
    // tag can be created in another tab or by another client; without this
    // such a tag could not be applied from here.
    document.addEventListener("focusin", function (e) {
      var input = e.target.closest ? e.target.closest("[data-tag-search-scope]") : null;
      if (!input) return;
      var scope = input.getAttribute("data-tag-search-scope");
      refreshTags().then(function () {
        updateTagSearch(scope, tagSearchOptions(scope));
      });
    });
    // Arrow keys move the highlight, Enter applies it (or creates the tag
    // when nothing matched), Escape closes the results.
    document.addEventListener("keydown", function (e) {
      var input = e.target.closest ? e.target.closest("[data-tag-search-scope]") : null;
      if (!input) return;
      var scope = input.getAttribute("data-tag-search-scope");
      var opts = tagSearchOptions(scope);
      if (e.key === "ArrowDown") { e.preventDefault(); moveTagSearch(scope, 1); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); moveTagSearch(scope, -1); return; }
      if (e.key === "Enter") { e.preventDefault(); commitTagSearch(scope, opts); return; }
      if (e.key === "Escape") {
        var parts = tagSearchScope(scope);
        if (parts.list && !parts.list.hidden) {
          e.preventDefault();
          parts.list.hidden = true;
          if (parts.input.setAttribute) parts.input.setAttribute("aria-expanded", "false");
        }
      }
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
      // The create modal's suggestion chips. The edit modal has no such row —
      // its picker carries the suggestions itself.
      var chip = e.target.closest ? e.target.closest(".tag-suggestions .chip[data-suggest-name]") : null;
      if (chip) {
        toggleSuggestion(chip.getAttribute("data-suggest-name"), "c-tags");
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
        // The filter panel only exists on the list page, so it is looked up
        // before it is touched. The inbox has a modal of its own (the shared
        // delete confirmation) but no filter panel, and reading .hidden off a
        // missing element would throw on every Escape there.
        var advanced = document.getElementById("filter-advanced");
        var toggle = document.getElementById("f-toggle");
        if (advanced && toggle && !document.querySelector(".modal-overlay:not([hidden])") && !advanced.hidden) {
          setFiltersOpen(false);
          toggle.focus();
        }
      }
    });
    window.addEventListener("popstate", route);
    // A 401 from any API call means the session is gone. api.js only announces
    // it; this is where the UI reacts, on window because that is where the
    // event is dispatched.
    window.addEventListener("medialink:unauthorized", handleUnauthorized);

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
    // A tag chip on a card filters the list by that tag. The chips say
    // "Filter by tag", so clicking one has to do that.
    document.addEventListener("click", function (e) {
      var chip = e.target && e.target.closest ? e.target.closest(".chip[data-tag]") : null;
      if (!chip) return;
      // The chip is inside a card, and the card has its own controls. The
      // tag chip is not one of them, so the click is the filter and nothing
      // else.
      var name = chip.getAttribute("data-tag");
      if (!name) return;
      toggleTagFilter(name);
    });
    // The tag filter chip carries a remove button, so the filter can be
    // undone without hunting for the card it came from.
    document.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-clear-tag]") : null;
      if (!btn) return;
      setTagFilter("");
    });
    // The media-type filter chip has its own remove button and attribute, so
    // clearing it cannot be confused with removing a tag filter. Clearing goes
    // through the same select-and-applyFilters path as the other type controls.
    document.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-clear-type]") : null;
      if (!btn) return;
      setVal("f-type", "");
      applyFilters();
    });
  }

  function hide(id) {
    // The argument is usually an element id, but the Escape handler hands it
    // the element itself (Array.forEach passes the item). Both are accepted,
    // so Escape can close every open modal.
    var el = (id && id.id) ? id : document.getElementById(id);
    if (!el) return;
    var name = el.id;
    if (name === "create-modal") {
      cancelCreateMetadataFetch();
      cancelCreateTagSuggestions();
      createOnEmptyPending = false;
      createOnEmptyQuery = "";
    }
    // Closing the review panel has to be remembered: the next refresh would
    // otherwise open it again over the user's work.
    if (name === "inbox-review") inboxReviewOpen = false;
    el.hidden = true;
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
    if (path === "/queue") { renderQueue(); return; }
    if (path === "/feeds") { renderFeeds(); return; }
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

  // goToSignIn sends the browser to the sign-in page with this page as the
  // return URL, as a full document request so the server-side guard runs
  // again (an OIDC cookie that is still valid comes straight back). It reports
  // whether it navigated at all: on /session there is nowhere to go, and
  // callers use that to tell "redirect under way" from "already there".
  function goToSignIn() {
    var url = signInPageURL();
    if (!url) return false;
    try { location.replace(url); } catch (e) { /* jsdom without navigation */ }
    return true;
  }

  // handleUnauthorized drops a session the server has already rejected and
  // sends the user to the sign-in page. A 401 from any API call means the same
  // thing — a revoked token or an expired OIDC cookie — so the stale token is
  // removed too, rather than leaving the user to re-enter a credential the
  // server has just refused. The OIDC cookie is the server's to manage and is
  // left alone.
  function handleUnauthorized() {
    if (redirectingToSignIn) return;
    principal = null;
    localStorage.removeItem("medialink-token");
    // No session, nothing to sync: tear the poller down instead of letting it
    // keep hitting an endpoint that now answers 401. A poll already in flight
    // checks pollTimer when it lands and is discarded there.
    stopChangePolling();
    renderPrincipal();
    // On the sign-in page goToSignIn() is a no-op — it would only bounce back
    // here — so the guard stays down and a later 401, after an in-page sign-in
    // moved this document on, can still redirect.
    if (goToSignIn()) redirectingToSignIn = true;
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
    // The tag filter counts too: it is a filter the user has applied, and
    // the badge is what says "the list is narrowed".
    if (state.tag) n++;
    count.hidden = n === 0;
    count.textContent = String(n);
    toggle.classList.toggle("is-active", n > 0);
    renderTagFilterChip();
    renderTypeFilterChip();
  }

  // renderTagFilterChip draws the chip that shows the active tag filter. The
  // filter is set by clicking a tag on a card, which is not a form control,
  // so without a chip the user would have no way to see it or take it back.
  //
  // It is drawn into the filter panel, next to the other filters.
  function renderTagFilterChip() {
    var holder = document.getElementById("f-tag-filter");
    if (!holder) return;
    if (!state.tag) {
      holder.innerHTML = "";
      holder.hidden = true;
      return;
    }
    holder.hidden = false;
    holder.innerHTML = '<span class="chip" data-tag="' + esc(state.tag) + '">' +
      esc(state.tag) +
      '<button type="button" class="btn icon-btn" data-clear-tag="' + esc(state.tag) + '"' +
      ' aria-label="Remove the ' + esc(state.tag) + ' tag filter">×</button>' +
      "</span>";
  }

  // renderTypeFilterChip draws the chip that shows the active media-type
  // filter. A type with no matches is left out of the bar entirely, so
  // without this chip an active type filter would have no visible control in
  // the bar at all. It sits in the search bar next to the tag chip because
  // the filter panel is collapsed by default.
  function renderTypeFilterChip() {
    var holder = document.getElementById("f-type-filter");
    if (!holder) return;
    var type = state.types && state.types.length ? state.types[0] : "";
    if (!type) {
      holder.innerHTML = "";
      holder.hidden = true;
      return;
    }
    holder.hidden = false;
    holder.innerHTML = '<span class="chip" data-type-filter="' + esc(type) + '">' +
      esc(type) +
      '<button type="button" class="btn icon-btn" data-clear-type="' + esc(type) + '"' +
      ' aria-label="Remove the ' + esc(type) + ' media type filter">×</button>' +
      "</span>";
  }

  // setTagFilter filters the list by a tag, or clears the filter when the
  // name is empty. It is the single place the tag filter changes, so the
  // chip, the badge and the list always agree.
  function setTagFilter(name) {
    state.tag = name || "";
    state.cursor = "";
    renderTagFilterChip();
    updateFilterBadge();
    refresh({ list: true });
    scheduleTypeBarStats();
  }

  // toggleTagFilter applies a tag filter, or takes it back when the same
  // tag is clicked again. A card's tag chip is a two-way toggle, the same
  // way the type bar is.
  function toggleTagFilter(name) {
    setTagFilter(state.tag === name ? "" : name);
  }

  function clearFilters() {
    setVal("f-q", "");
    // Clearing means "back to the default view", which is planned items — not
    // the unfiltered list.
    setVal("f-status", STATUS_DEFAULT);
    setVal("f-type", "");
    setVal("f-min-rating", "");
    setVal("f-max-rating", "");
    setVal("f-sort", "created_at:desc");
    // The tag filter goes too: it is one of the filters the button clears.
    state.tag = "";
    applyFilters();
  }

  function applyFilters() {
    state.q = val("f-q").trim();

    var status = val("f-status");
    var type = val("f-type");
    // "all" is the explicit unfiltered choice; an empty or unknown value means
    // the select still shows its default, so filter like the default.
    if (status === STATUS_ALL) state.statuses = [];
    else if (status) state.statuses = [status];
    else state.statuses = [STATUS_DEFAULT];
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
    scheduleTypeBarStats();
  }

  function syncFilterInputs() {
    setVal("f-q", state.q);
    // An empty status list is the "All statuses" choice, not the default: the
    // initializer starts at [STATUS_DEFAULT], so the select shows planned.
    setVal("f-status", state.statuses.length ? state.statuses[0] : STATUS_ALL);
    setVal("f-type", state.types[0] || "");
    setVal("f-min-rating", state.min_rating);
    setVal("f-max-rating", state.max_rating);
    setVal("f-sort", state.sort + ":" + state.order);
    updateFilterBadge();
    syncTypeBarActive();
    if (state.types.length || state.min_rating || state.max_rating ||
        state.tag || state.sort !== "created_at" || state.order !== "desc") {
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
      // The list is about to be redrawn (or appended to); an open status menu
      // belongs to a card node that may be replaced or moved, so close it.
      closeStatusMenu(false);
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
        el.innerHTML = html || '<p class="empty">' + esc(emptyListMessage()) + '</p>';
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
  // thumbnail, the media type (which the badge colours by) and the queued
  // flag (which draws the Queued badge and the settled button).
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
      (item.tags || []).join(","),
      // Without this a card queued in another tab would keep its old badge:
      // the diff would see no change and leave the node untouched.
      String(!!item.queued)
    ].join("\u0001");
  }

  // updateCardBody swaps the contents of a card that changed in another tab.
  // The card node itself is kept, so the pulse animates on the card the user
  // was already looking at instead of a replacement appearing in its place.
  function updateCardBody(card, node) {
    // The card body (which contains the status badge and its menu) is about
    // to be swapped out, so close any menu still open inside it first.
    closeOpenStatusMenuIn(card);
    // The thumbnail lives inside the body, so replacing the body brings the
    // media along with it: there is nothing to swap separately.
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

  // emptyListMessage picks the copy for an empty list. There are three cases:
  // an active search, a specific status filter, and the default "planned"
  // view. Only the last one is ambiguous, because an empty planned list does
  // not mean the user has no items at all: everything may simply be done,
  // in progress or archived. The stats endpoint knows, through its by_status
  // buckets, which loadMediaTypes caches from its UNFILTERED /stats request
  // (deliberately not the filtered request the type bar uses, so the copy
  // always describes the whole library). Until that answer lands the copy
  // stays neutral: it never tells a user with items to create their first one.
  function emptyListMessage() {
    if (state.q) return "No items match that search.";
    var statuses = state.statuses || [];
    var plannedOnly = statuses.length === 1 && statuses[0] === STATUS_DEFAULT;
    if (statuses.length && !plannedOnly) return "No items with this status.";
    // "All statuses" is not a narrowing filter, so an empty list really does
    // mean there is nothing to show.
    if (!statuses.length) return "No items yet. Create your first one!";
    if (statusCounts === null) {
      return "Nothing planned right now. Switch to \u201cAll statuses\u201d to see your other items.";
    }
    var hasOthers = statusCounts.some(function (b) {
      return b && b.count > 0 && b.value !== STATUS_DEFAULT;
    });
    return hasOthers
      ? "Nothing planned right now. You have items with other statuses \u2014 switch to \u201cAll statuses\u201d to see them."
      : "No items yet. Create your first one!";
  }

  // applyStatusCounts stores the by_status buckets from the /stats response
  // and corrects an empty-state message that is already on screen. The list
  // request and the stats request race at boot, so the message may have been
  // drawn before the counts were known; when the counts win instead,
  // emptyListMessage simply renders the right copy the first time. It only
  // starts a request through its caller: it never fetches on its own, so an
  // empty list cannot turn into a request loop.
  function applyStatusCounts(byStatus) {
    if (!Array.isArray(byStatus)) return;
    statusCounts = byStatus.filter(function (b) {
      return b && typeof b.value === "string" && typeof b.count === "number";
    });
    var el = document.getElementById("items");
    var message = el && listMessage(el);
    // Only rewrite a message that is still the default planned empty state;
    // the user may have switched filters while the request was in flight.
    var plannedOnly = state.statuses.length === 1 && state.statuses[0] === STATUS_DEFAULT;
    if (message && plannedOnly) message.textContent = emptyListMessage();
    // The bar's note has the same boot race: a filtered response can land
    // first and show the neutral copy while the unfiltered counts are still
    // in flight. Correct it once the whole-library answer is known.
    var note = document.getElementById("type-bar-empty");
    if (note && !note.hidden) note.textContent = typeBarEmptyMessage();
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
      emptyMessage.textContent = emptyListMessage();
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
    closeOpenStatusMenuIn(card);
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
  //   types — media type enrichment + unfiltered status counts (loadMediaTypes)
  //           and the filtered type bar counts (refreshTypeBarStats)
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
    // The queue page is its own view, so a foreign change reloads it through
    // its own renderer rather than the item list.
    if (scope.queue) renderQueue();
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
    if (path === "/queue") return { queue: true };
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

  // ---- quick status control ----
  // The status badge on a card is also the trigger for a small menu of the
  // four statuses. Both card renderers (main list and inbox) draw it through
  // statusMenuHTML so the markup stays identical, and a single delegated
  // handler plus the module-level openStatusMenu keep "only one open" and
  // "close on outside click / Escape / scroll" in one place.
  function statusMenuHTML(item) {
    var status = item.status || "";
    var label = "Status: " + status + ", change status";
    var options = STATUS_OPTIONS.map(function (s) {
      return '<button type="button" class="status-menu-item" role="menuitemradio" ' +
        'data-status="' + esc(s) + '" aria-checked="' +
        (s === status ? "true" : "false") + '">' + esc(STATUS_LABELS[s] || s) + "</button>";
    }).join("");
    return '<span class="status-menu-wrap">' +
      '<button type="button" class="badge status-badge ' + esc(badgeClass(status)) + '" data-status-menu ' +
      'aria-haspopup="true" aria-expanded="false" data-item-id="' + esc(item.id) + '" ' +
      'aria-label="' + esc(label) + '">' + esc(status) + "</button>" +
      '<div class="status-menu" role="menu" hidden>' + options + "</div>" +
      "</span>";
  }

  // statusMenuWrap finds the .status-menu-wrap a trigger belongs to. closest()
  // works on the live DOM; the parentNode fallback keeps it safe for a trigger
  // whose card has just been detached by a redraw.
  function statusMenuWrap(trigger) {
    if (!trigger) return null;
    if (trigger.closest) {
      var found = trigger.closest(".status-menu-wrap");
      if (found) return found;
    }
    var parent = trigger.parentNode;
    return parent && parent.classList && parent.classList.contains("status-menu-wrap") ? parent : null;
  }

  function statusMenuForTrigger(trigger) {
    var wrap = statusMenuWrap(trigger);
    return wrap && wrap.querySelector ? wrap.querySelector(".status-menu") : null;
  }

  // closeStatusMenu hides the open menu and clears the reference. focusTrigger
  // is used by Escape and by picking an option, so keyboard users land back on
  // the badge instead of on a hidden button.
  function closeStatusMenu(focusTrigger) {
    var trigger = openStatusMenu;
    if (!trigger) return;
    openStatusMenu = null;
    var menu = statusMenuForTrigger(trigger);
    if (menu) menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (focusTrigger && trigger.focus && trigger.isConnected !== false) trigger.focus();
  }

  // openStatusMenuFor opens one card's menu, closing any other first. Focus
  // moves onto the currently checked option so arrow keys and Enter work
  // straight away, which is the expected menu-button keyboard pattern.
  function openStatusMenuFor(trigger) {
    if (!trigger) return;
    closeStatusMenu(false);
    var menu = statusMenuForTrigger(trigger);
    if (!menu) return;
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    openStatusMenu = trigger;
    var current = menu.querySelector('.status-menu-item[aria-checked="true"]');
    var first = current || menu.querySelector(".status-menu-item");
    if (first && first.focus) first.focus();
  }

  // moveStatusFocus moves focus between the menu's options (wrapping at the
  // ends). When the starting element is the trigger, start from the checked
  // option so ArrowDown from the badge lands predictably.
  function moveStatusFocus(menu, fromEl, delta) {
    if (!menu) return;
    var options = Array.prototype.slice.call(menu.querySelectorAll(".status-menu-item"));
    if (!options.length) return;
    var idx = options.indexOf(fromEl);
    if (idx === -1) {
      var checked = menu.querySelector('.status-menu-item[aria-checked="true"]');
      idx = checked ? options.indexOf(checked) : (delta > 0 ? -1 : options.length);
    }
    idx = (idx + delta + options.length) % options.length;
    options[idx].focus();
  }

  // pickStatusOption handles one menu option: close the menu at once, skip the
  // request when the status is already current, and otherwise PATCH it. The
  // badge is deliberately left alone until the server confirms, so a failure
  // needs no revert.
  function pickStatusOption(option) {
    if (!option) return;
    var wrap = option.closest ? option.closest(".status-menu-wrap") : null;
    var trigger = wrap ? wrap.querySelector("[data-status-menu]") : null;
    if (!trigger) return;
    var id = trigger.getAttribute("data-item-id");
    var next = option.getAttribute("data-status");
    var current = trigger.textContent.trim();
    closeStatusMenu(true);
    if (!id || !next || next === current) return;
    API.patchItem(id, { status: next }).then(function (res) {
      if (!res || !res.ok) { toast("Could not update status.", "error"); return; }
      // The server returned the new change token; adopt it so the cross-tab
      // poller does not reload the list for this tab's own write.
      adoptMutationToken(res);
      applyStatusInPlace(id, next, res.data);
      toast("Status set to " + next + ".", "success");
    }).catch(function () { toast("Network error.", "error"); });
  }

  // mergeStatusItem produces the post-PATCH item for the cache and the card
  // signature. It starts from the cached/snapshot item and overlays the PATCH
  // response so nothing the response omits is lost, while fields the server
  // recomputes (notably updated_at, which it bumps on every write) take the
  // server's values. That makes itemSignature match a fresh list render.
  function mergeStatusItem(base, updated) {
    var merged = base || {};
    if (updated && typeof updated === "object") {
      Object.keys(updated).forEach(function (key) {
        if (updated[key] !== undefined) merged[key] = updated[key];
      });
    }
    return merged;
  }

  // applyStatusInPlace updates the rendered card (and its cached item) without
  // reloading the list: a status click happens under the cursor, so the card
  // must stay where it is, even if it no longer matches the active filter.
  // updated is the item the server returned in the PATCH body, when present.
  function applyStatusInPlace(id, status, updated) {
    var cached = itemsById[id];
    var mainCard = findStatusCard(id);
    // Use the cache when it exists; otherwise fall back to the card's own JSON
    // snapshot so the signature can still be recomputed after a cache reset.
    var base = cached;
    if (!base && mainCard) {
      var snapshot = mainCard.querySelector("[data-json]");
      if (snapshot) {
        try { base = JSON.parse(snapshot.getAttribute("data-json")); } catch (e) { base = null; }
      }
    }
    var merged = mergeStatusItem(base, updated);
    merged.status = status;
    var haveItem = !!(base || (updated && typeof updated === "object"));
    if (haveItem && (cached || mainCard)) itemsById[id] = merged;
    if (mainCard) {
      applyStatusToCard(mainCard, status);
      // itemSignature includes status and updated_at. If the signature
      // attribute were left stale, a later cross-tab poll would think the
      // card changed and re-animate it, so refresh it from the updated item.
      if (haveItem) mainCard.setAttribute("data-card-signature", itemSignature(merged));
    }
    // The inbox has its own queue cache and card shape. Update both when
    // present so the shared helper works on either page.
    var inboxItem = inboxItemById(id);
    if (inboxItem) inboxItem.status = status;
    var inboxCard = findInboxCard(id);
    if (inboxCard) applyStatusToCard(inboxCard, status);
  }

  // applyStatusToCard swaps the badge and menu state on an already-rendered
  // card. It only touches the status bits; the class list keeps badge and
  // status-badge, and the status colour is replaced rather than stacked.
  function applyStatusToCard(card, status) {
    if (!card) return;
    var badge = card.querySelector("[data-status-menu]");
    if (badge) {
      STATUS_OPTIONS.forEach(function (option) { badge.classList.remove(option); });
      badge.classList.remove("other");
      badge.classList.add(badgeClass(status));
      badge.textContent = status;
      badge.setAttribute("aria-label", "Status: " + status + ", change status");
    }
    var menu = card.querySelector(".status-menu");
    if (menu) {
      Array.prototype.forEach.call(menu.querySelectorAll(".status-menu-item"), function (option) {
        option.setAttribute("aria-checked",
          option.getAttribute("data-status") === status ? "true" : "false");
      });
    }
    // The Edit/Fetch buttons carry a JSON snapshot of the item for opening
    // their modal/action. Refresh it too, or clicking Edit would show the old
    // status and saving could write it back over this change.
    Array.prototype.forEach.call(card.querySelectorAll("[data-json]"), function (el) {
      try {
        var data = JSON.parse(el.getAttribute("data-json"));
        if (data && data.id) {
          data.status = status;
          el.setAttribute("data-json", JSON.stringify(data));
        }
      } catch (e) { /* leave a malformed snapshot alone */ }
    });
  }

  // findStatusCard locates a main-list card by its stable data-card-id
  // attribute. findCard cannot be reused here: it matches the first
  // [data-action="edit"] button inside the card, and on an item without a URL
  // that is the title button, which carries data-json but no data-id, so the
  // comparison fails for every book/movie/TV card. findCard's existing
  // behaviour is left alone; the status control just needs a lookup that works
  // for both card shapes.
  function findStatusCard(id) {
    var items = document.getElementById("items");
    if (!items) return null;
    var cards = items.querySelectorAll(".item-card");
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute("data-card-id") === id) return cards[i];
    }
    return null;
  }

  // findInboxCard locates an inbox card by its item id, mirroring findCard for
  // the main list. Inbox cards carry data-inbox-id rather than data-card-id.
  function findInboxCard(id) {
    var queue = document.getElementById("inbox-queue");
    if (!queue) return null;
    var cards = queue.querySelectorAll(".inbox-card");
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute("data-inbox-id") === id) return cards[i];
    }
    return null;
  }

  // inboxItemById returns the inbox queue's cached item, if it is still there.
  function inboxItemById(id) {
    for (var i = 0; i < inboxQueue.length; i++) {
      if (inboxQueue[i] && inboxQueue[i].id === id) return inboxQueue[i];
    }
    return null;
  }

  // closeOpenStatusMenuIn closes the menu when the card it belongs to is about
  // to have its body swapped or be removed. Without this the module-level
  // reference would point at a detached trigger.
  function closeOpenStatusMenuIn(card) {
    if (!openStatusMenu || !card) return;
    if (card === openStatusMenu || (card.contains && card.contains(openStatusMenu))) {
      closeStatusMenu(false);
    }
  }

  // handleStatusCardClick is the delegated click handler for both card
  // containers: the badge toggles its menu, and an option picks a status.
  function handleStatusCardClick(e) {
    var trigger = e.target && e.target.closest ? e.target.closest("[data-status-menu]") : null;
    if (trigger) {
      e.preventDefault();
      if (openStatusMenu === trigger) closeStatusMenu(false);
      else openStatusMenuFor(trigger);
      return;
    }
    var option = e.target && e.target.closest ? e.target.closest(".status-menu-item") : null;
    if (option) pickStatusOption(option);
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
      statusMenuHTML(item) +
      // A queued item is marked before anyone clicks, so the card shows the
      // same state the Queue button below settles into.
      (item.queued ? '<span class="badge queued">Queued</span>' : '') +
      starsHTML(item.rating) +
      '<time class="muted" datetime="' + esc(item.created_at) + '" title="' + esc(item.created_at) + '">' + esc(humanTime(item.created_at)) + '</time>' +
      "</div></div>" +
      (tags.length ? '<div class="row tags">' + tags.map(function (t) {
        return '<span class="chip" data-tag="' + esc(t) + '" title="Filter by tag">' + esc(t) + '</span>';
      }).join("") + "</div>" : ""),
      item.description ? '<div class="description">' + esc(item.description) + "</div>" : "",
      '<div class="item-actions">' +
      // The card and the detail page draw the same control through one
      // helper, so a queued item arrives settled in both places.
      queueButtonHTML(item, "btn btn-small", "Queue", "Queued") +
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
    // The thumbnail lives inside the body, not beside it: the body is a grid
    // whose first row is the thumbnail and the title, so the picture sits
    // next to the title instead of competing with it.
    return '<div class="item-card" data-card-id="' + esc(item.id) +
      '" data-card-signature="' + esc(itemSignature(item)) + '">' +
      '<div class="card-body">' + media + parts.filter(Boolean).join("") + "</div></div>";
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
      // The media slot belongs to the body's title row, so it is added there
      // rather than to the card itself.
      var body = card.querySelector(".card-body");
      if (!body) return;
      body.insertBefore(media, body.firstChild);
    }
    initThumbnails();
  }

  // ---- item ----
  function renderItem(id) {
    // The ticks are captured before the page is replaced: they belong to the
    // picker that is about to be thrown away.
    var ticks = captureDetailTicks();
    // The picker draws tag NAMES, and the tag list is what carries them. The
    // detail page is the one page that did not load the tag list before, so
    // the item's own tags would have been drawn under a placeholder name.
    ensureTags().then(function () {
      return API.getItem(id);
    }).then(function (res) {
      if (!res || !res.ok) { toast("Item not found.", "error"); navigate("/"); return; }
      var item = res.data;
      itemsById[item.id] = item;
      var el = document.getElementById("item-view");
      if (!el) return;
      el.innerHTML = renderDetail(item);
      // The new picker is drawn from the item's own tags; the user's choices
      // are put back on top of it.
      restoreDetailTicks(ticks);
      // The search field starts empty, so a stale query from a previous item
      // does not show as results.
      var search = tagSearchScope(DETAIL_TAG_SCOPE);
      if (search.input) search.input.value = "";
      updateTagSearch(DETAIL_TAG_SCOPE, tagSearchOptions(DETAIL_TAG_SCOPE));
    }).catch(function () { toast("Network error.", "error"); });
  }

  // captureDetailTicks records which tag checkboxes are ticked in the detail
  // page's picker, so a redraw can restore them instead of wiping the user's
  // choices. It returns null when there is no picker, which is the case off
  // the detail page.
  function captureDetailTicks() {
    var container = document.getElementById("tag-picker-" + DETAIL_TAG_SCOPE);
    if (!container) return null;
    return Array.from(container.querySelectorAll("input:checked")).map(function (i) {
      return i.value;
    });
  }

  // restoreDetailTicks puts the captured ticks back after a redraw. A tick
  // for a tag the picker does not offer is dropped: the server would not
  // accept it either.
  function restoreDetailTicks(ticked) {
    if (!ticked) return;
    var container = document.getElementById("tag-picker-" + DETAIL_TAG_SCOPE);
    if (!container) return;
    container.querySelectorAll("input[type=checkbox]").forEach(function (input) {
      input.checked = ticked.indexOf(input.value) !== -1;
    });
  }

  function renderDetail(item) {
    var md = item.metadata || {};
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
      // The detail page marks a queued item the same way a card does.
      (item.queued ? '<span class="badge queued">Queued</span>' : '') +
      starsHTML(item.rating) +
      '<time class="muted" datetime="' + esc(item.created_at) + '" title="' + esc(item.created_at) + '">' + esc(humanTime(item.created_at)) + '</time>' +
      '</div>' +
      // The tag editor. It carries the scope "d", which is what the tag
      // search looks up: the picker, the input, the results list and the
      // prompt all take the scope as their element id suffix. The search
      // finds another tag or creates a new one; the button writes them.
      //
      // The editor shows the item's tags as checked chips, so they are not
      // drawn twice: once as a read-only list and once as the picker.
      detailTagEditorHTML(item) +
      '<div class="item-actions">' +
      // Its normal label stays "Add to queue"; the helper only settles it
      // (disabled + queue-state marker) when the item is already queued.
      queueButtonHTML(item, "btn", "Add to queue", "Add to queue") +
      '<button type="button" class="btn" data-action="edit" data-json="' + esc(JSON.stringify(item)) + '">Edit</button>' +
      (META_FETCH && item.url ? '<button type="button" class="btn" data-action="fetch" data-json="' + esc(JSON.stringify(item)) + '">Fetch metadata</button>' : "") +
      '<button type="button" class="btn danger" data-action="delete" data-id="' + esc(item.id) + '">Delete</button>' +
      '</div>' +
      '</aside>' +
      '</div>';
  }

  // DETAIL_TAG_SCOPE is the scope of the item detail page's tag editor. The
  // scope is the suffix of every element id the editor owns, which is how
  // the shared tag search finds them.
  var DETAIL_TAG_SCOPE = "d";

  // detailTagEditorHTML draws the item detail page's tag editor: the item's
  // own tags as checked chips, a search field that finds another tag or
  // creates a new one, and a button that writes them.
  //
  // The item's own tags are drawn as checked chips so they can be unticked.
  // A tag that is not in the cached tag list is still listed, under a
  // placeholder name, so the item's tags never disappear.
  function detailTagEditorHTML(item) {
    return '<div class="detail-tags">' +
      '<div class="tags-picker" id="tag-picker-' + DETAIL_TAG_SCOPE + '">' +
      detailTagPickerHTML(item) +
      '</div>' +
      '<div class="tag-search">' +
      '<input type="text" class="tag-search-input" id="tag-search-input-' + DETAIL_TAG_SCOPE + '" ' +
      'data-tag-search-scope="' + DETAIL_TAG_SCOPE + '" ' +
      'placeholder="Search or add a tag…" aria-label="Search or add a tag for this item" ' +
      'maxlength="40" autocomplete="off" role="combobox" aria-expanded="false" ' +
      'aria-autocomplete="list" aria-controls="tag-search-list-' + DETAIL_TAG_SCOPE + '">' +
      '<ul class="tag-search-list" id="tag-search-list-' + DETAIL_TAG_SCOPE + '" role="listbox" hidden></ul>' +
      '<div class="tag-search-prompt" id="tag-search-prompt-' + DETAIL_TAG_SCOPE + '" hidden></div>' +
      '</div>' +
      '<button type="button" class="btn btn-small" id="detail-apply-tags">Apply tags</button>' +
      '</div>';
  }

  // detailTagPickerHTML draws the item's own tags as checked chips, so they
  // can be unticked. A tag that is not in the cached tag list is still
  // listed, under a placeholder name, so the item's tags never disappear.
  function detailTagPickerHTML(item) {
    var html = "";
    var selected = (item && item.tag_ids) || [];
    selected.forEach(function (id) {
      var tag = (tagsList || []).filter(function (t) { return t.id === id; })[0];
      // The inbox marker is the queue's own marker, not a label, so it is
      // never offered here.
      if (tag && tag.name === INBOX_TAG) return;
      html += '<label class="chip"><input type="checkbox" value="' + esc(id) + '" checked>' +
        esc(tag ? tag.name : "?") + "</label>";
    });
    return html;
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
    // The picker waits for the recommendations: it shows the item's current
    // tags plus the ones the server suggests, and nothing else.
    renderEditTagPicker(item.tag_ids || []);
    fetchItemTagSuggestions(item.id);
    var editEl = document.getElementById("edit-modal");
    if (editEl) editEl.hidden = false;
    // The search field starts empty, so a stale query from the last item does
    // not show as results.
    var search = tagSearchScope("e");
    if (search.input) search.input.value = "";
    updateTagSearch("e", tagSearchOptions("e"));
    // The picker draws tag ids but the write needs names, so the tag list has
    // to be in the cache. On the tags page it already is; elsewhere it is
    // fetched here and the picker is redrawn with the names.
    //
    // The redraw only happens if the recommendations have already arrived.
    // If they have not, the picker stays in its loading state until they do
    // — that is what fetchItemTagSuggestions does when it draws it.
    if (!tagsLoaded) {
      ensureTags().then(function () {
        if (editing !== item) return;
        if (!editSuggestionsLoaded()) return;
        renderEditTagPicker(editItemTagIds(), editSuggestedNames());
      });
    }
  }

  // editSuggestionsLoaded reports whether the recommendation request for the
  // item being edited has come back. It is false until then, so the picker
  // can stay in its loading state rather than showing a half-built list.
  function editSuggestionsLoaded() {
    var el = document.getElementById("tag-picker-e");
    return !!(el && el.__suggestions);
  }

  // editSuggestionsPending reports whether a recommendation request is on its
  // way. When there is none — the endpoint is not available — the picker
  // shows the item's tags straight away instead of waiting for something
  // that will never arrive.
  function editSuggestionsPending() {
    if (typeof API.itemTagSuggestions !== "function") return false;
    return !editSuggestionsLoaded();
  }

  // editItemTagIds returns the tag ids that should be checked in the edit
  // modal's picker: the item's own tags, plus whatever the user has ticked
  // since.
  //
  // The two sources are merged rather than one replacing the other. The
  // picker is rebuilt when the recommendations arrive, and at that moment it
  // may still be in its loading state with no checkboxes at all — reading
  // the item's tags alone would drop the user's choices, and reading the
  // checkboxes alone would drop the item's tags.
  function editItemTagIds() {
    var ids = [];
    if (editing) (editing.tag_ids || []).forEach(function (id) { ids.push(id); });
    getPickerIds("tag-picker-e").forEach(function (id) {
      if (ids.indexOf(id) === -1) ids.push(id);
    });
    return ids;
  }

  // editSuggestedNames returns the names of the tags the server recommended
  // for the item being edited. They are empty until the suggestion request
  // comes back.
  function editSuggestedNames() {
    var el = document.getElementById("tag-picker-e");
    if (!el || !el.__suggestions) return [];
    return el.__suggestions.map(function (s) { return s && s.name ? s.name : ""; })
      .filter(Boolean);
  }

  // renderEditTagPicker draws the edit modal's tag picker. It shows a short
  // list: the item's current tags (checked) and the recommended ones
  // (unchecked). Everything else is reachable through the search field below,
  // so the picker does not have to grow to the size of the whole tag list.
  //
  // The recommendation list only carries tags the item does not have yet —
  // the store skips the ones it already carries — so the item's own tags are
  // added here. Without that they would not be listed at all and could not
  // be unticked.
  //
  // While the recommendations are still on their way the picker shows a
  // loading note, so it never flashes an empty list.
  function renderEditTagPicker(selectedIds, suggestedNames) {
    var el = document.getElementById("tag-picker-e");
    if (!el) return;
    if (suggestedNames === undefined) {
      // The recommendations are on their way. The item's own tags are shown
      // anyway, so the modal is usable straight away — but only when there
      // is no request to wait for, which is the case when the endpoint is
      // not available at all.
      if (editSuggestionsPending()) {
        el.innerHTML = '<span class="muted">Loading suggestions…</span>';
        return;
      }
      suggestedNames = [];
    }
    var selected = selectedIds || [];
    // The item's own tags first, then the recommendations.
    var html = "";
    var shown = [];
    selected.forEach(function (id) {
      var tag = (tagsList || []).filter(function (t) { return t.id === id; })[0];
      // A tag that is not in the cache yet is still listed, under a
      // placeholder name, so the item's own tags never disappear.
      var name = tag ? tag.name : "?";
      shown.push(id);
      html += '<label class="chip"><input type="checkbox" value="' + esc(id) + '" checked>' +
        esc(name) + "</label>";
    });
    (suggestedNames || []).forEach(function (name) {
      var tag = (tagsList || []).filter(function (t) { return t.name === name; })[0];
      // A recommendation with no cached tag cannot be drawn: there is no id
      // to tick it with. The tag list is loaded before the picker is drawn,
      // so this only happens if a tag was created since.
      if (!tag) return;
      if (shown.indexOf(tag.id) !== -1) return;
      shown.push(tag.id);
      html += '<label class="chip"><input type="checkbox" value="' + esc(tag.id) + '">' +
        esc(tag.name) + "</label>";
    });
    // The provenance note trails the tags, so they lead and it follows.
    var basedOn = el.__basedOn || 0;
    if (basedOn > 0 && (suggestedNames || []).length > 1) {
      html += '<span class="suggest-context">Based on ' + esc(basedOn) + " similar items</span>";
    }
    el.innerHTML = html || '<span class="muted">No tags yet. Use the search below to add one.</span>';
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
    var ids = multi("tag-picker-e");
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
    // The item may be on the main list, on the detail page, or in the inbox
    // queue — each keeps its own copy, so the title is looked up in all of
    // them. Without the inbox lookup the confirmation would name a raw id.
    var item = itemsById[id] || inboxItemById(id) || {};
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
      // An item dropped from the inbox leaves the queue as well: the card
      // must not stay on screen pointing at something that no longer exists.
      // The queue is updated in place rather than reloaded, so the rest of the
      // pass keeps its cards and the user's pending tag ticks. A reload is not
      // needed either: the item is gone from the server, so it cannot come
      // back with the next page.
      dropInboxItem(id);
      if (stripBase(location.pathname) === "/item/" + id) {
        // Deleting the item you are viewing has to leave the detail page:
        // routing home re-renders the list, so only the type bar still needs a
        // refresh here.
        navigate("/");
        refresh({ types: true });
      } else if (stripBase(location.pathname) === "/inbox") {
        // The inbox has no item list and no media type bar, so neither of the
        // list's refresh scopes has anything to redraw. The queue was already
        // updated in place above, so there is nothing left to do.
      } else {
        refresh({ list: true, types: true });
      }
    }).catch(function () { toast("Network error.", "error"); });
  }

  // dropInboxItem removes an item from the inbox queue after it has been
  // deleted, and reports whether it was there. The cached recommendations and
  // the pending ticks for that item are dropped with it: they belong to an
  // item that no longer exists.
  //
  // An ignored item is counted separately from the triaged ones. It was not
  // triaged — it was thrown away — so the empty-state message must not call it
  // that.
  function dropInboxItem(id) {
    var idx = -1;
    for (var i = 0; i < inboxQueue.length; i++) {
      if (inboxQueue[i].id === id) { idx = i; break; }
    }
    if (idx === -1) return false;
    inboxQueue.splice(idx, 1);
    delete inboxSuggestData[id];
    delete inboxSuggestDone[id];
    inboxIgnored++;
    renderInboxQueue();
    return true;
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

  // refreshTags reloads the tag list even when it is already cached, and
  // resolves with the fresh list.
  //
  // The cache is a snapshot, and a tag can be created anywhere: in another
  // tab, by another client, or by the tags page. A tag the client has never
  // seen cannot be applied, so the search asks the server before it starts
  // offering names — otherwise the dropdown would silently leave out a tag
  // that exists.
  function refreshTags() {
    if (typeof API.listTags !== "function") return Promise.resolve(tagsList);
    return loadTags().then(function (list) {
      tagsLoaded = true;
      return list;
    });
  }

  // ---- tag suggestions ----
  // clearCreateSuggestions empties the create modal's suggestion row.
  function clearCreateSuggestions() {
    var el = document.getElementById("c-suggestions");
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

  // renderSuggestions draws a row of dimmed suggestion chips for the create
  // modal. Each chip toggles the named tag into or out of the picker when
  // clicked. A chip that is already applied is marked selected and
  // aria-pressed so the user can see it is active. The row is empty when there
  // is nothing to suggest.
  //
  // The edit modal has no such row: its picker carries the suggestions
  // itself, so a second row would only repeat them.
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
    var html = "";
    list.forEach(function (s) {
      var name = s && s.name ? s.name : "";
      var selected = isTagInPicker(name, "c-tags");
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
        renderEditTagPicker(ids, editSuggestedNames());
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
  // selected state stays in sync after a toggle. The create modal has a
  // separate suggestion row; the edit modal has none, because its picker
  // carries the suggestions itself.
  function refreshSuggestionsFor(pickerId) {
    if (pickerId === "c-tags") {
      var cEl = document.getElementById("c-suggestions");
      if (cEl && cEl.__suggestions) {
        renderSuggestions(cEl.__suggestions, cEl.__basedOn || 0, "c-suggestions");
      }
    } else {
      renderEditTagPicker(editItemTagIds(), editSuggestedNames());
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
      var el = document.getElementById("tag-picker-e");
      if (el) {
        el.__suggestions = data.suggestions || [];
        el.__basedOn = data.based_on || 0;
      }
      // The recommendations are the picker's second half, so the picker is
      // redrawn now that they are here.
      //
      // The names have to be mapped onto tag ids through the cached tag list,
      // so the render waits for that list: a recommendation that arrives
      // first would otherwise be dropped, because there is no id to draw it
      // with. The tag list is usually already cached; when it is not, this
      // waits for it.
      ensureTags().then(function () {
        if (editing !== requested) return;
        renderEditTagPicker(editItemTagIds(), editSuggestedNames());
      });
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
      // new tag names (or a dropped tag) without the user reopening it. The
      // current selection is kept, so a tag the user unticked stays unticked.
      if (editing) renderEditTagPicker(editItemTagIds(), editSuggestedNames());
      // The item detail page's picker shows the same names, so it is
      // rebuilt too. The ticks are kept, the same way.
      var detailPicker = document.getElementById("tag-picker-" + DETAIL_TAG_SCOPE);
      if (detailPicker) {
        var ticks = captureDetailTicks();
        var item = itemsById[detailItemId()] || {};
        detailPicker.innerHTML = detailTagPickerHTML(item);
        restoreDetailTicks(ticks);
      }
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

  // ---- feeds ----
  // feedFetchTime renders the last fetch time for humans. A missing value is
  // "Never" (the feed has not been polled yet) and an unparseable one is shown
  // verbatim: an old server or a hand-edited row should not turn into the
  // meaningless "Invalid Date".
  function feedFetchTime(value) {
    if (value === undefined || value === null || value === "") return "Never";
    var d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    try {
      return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    } catch (e) {
      return d.toLocaleString();
    }
  }

  function feedRowHTML(f) {
    var title = f.title ? String(f.title) : String(f.url || "");
    var url = String(f.url || "");
    var tags = Array.isArray(f.tags) ? f.tags : [];
    var tagsHTML = tags.length
      ? tags.map(function (t) { return '<span class="chip">' + esc(t) + "</span>"; }).join("")
      : '<span class="muted">\u2014</span>';
    var count = typeof f.entry_count === "number" ? f.entry_count : 0;
    var type = f.media_type ? String(f.media_type) : "";
    var html = '<tr data-feed-id="' + esc(f.id) + '">' +
      '<td class="feed-cell">' +
        '<div class="feed-title"><strong>' + esc(title) + '</strong>' +
          '<span class="badge feed-type">' + esc(type || "Auto") + "</span>" +
        "</div>";
    if (url) {
      html += '<div class="feed-url"><a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' +
        esc(url) + "</a></div>";
    }
    html += '<div class="feed-meta muted">' + esc(count) + (count === 1 ? " entry" : " entries") + "</div>";
    // A failed fetch is expected to happen now and then, so it is reported
    // quietly: it is the reason the feed looks stale, not an emergency.
    if (f.last_error) {
      html += '<div class="feed-error muted">' + esc(f.last_error) + "</div>";
    }
    html += "</td>" +
      '<td class="feed-tags">' + tagsHTML + "</td>" +
      '<td class="feed-last-fetch">' + esc(feedFetchTime(f.last_fetched_at)) + "</td>" +
      '<td class="actions">' +
        '<button class="btn btn-small" type="button" data-action="refresh" data-id="' + esc(f.id) + '">Refresh</button>' +
        '<button class="btn btn-small" type="button" data-action="edit" data-id="' + esc(f.id) + '">Edit</button>' +
        '<button class="btn btn-small danger" type="button" data-action="delete" data-id="' + esc(f.id) + '">Delete</button>' +
      "</td></tr>";
    return html;
  }

  function renderFeeds() {
    if (typeof API.listFeeds !== "function") return;
    API.listFeeds().then(function (res) {
      if (!res.ok) { toast("Failed to load feeds.", "error"); return; }
      feedsList = Array.isArray(res.data) ? res.data : [];
      var el = document.getElementById("feeds-body");
      if (!el) return;
      if (!feedsList.length) {
        el.innerHTML = '<tr><td colspan="4" class="empty">No feeds yet. Add one to start following it.</td></tr>';
        return;
      }
      el.innerHTML = feedsList.map(feedRowHTML).join("");
    }).catch(function () { toast("Network error.", "error"); });
  }

  // Deletion is a two-step inline confirmation: the shared item delete modal is
  // bound to item ids and titles, and a feed needs neither a dialog nor new
  // markup. The first click asks, the second one deletes.
  function resetFeedDeleteConfirm() {
    var btns = document.querySelectorAll('#feeds-body [data-action="delete"]');
    Array.prototype.forEach.call(btns, function (b) {
      if (b.getAttribute("data-confirm") !== null) {
        b.removeAttribute("data-confirm");
        b.textContent = "Delete";
      }
    });
  }

  function handleFeedDelete(btn, id) {
    if (btn.getAttribute("data-confirm") === "1") {
      btn.removeAttribute("data-confirm");
      deleteFeedRow(id);
      return;
    }
    resetFeedDeleteConfirm();
    btn.setAttribute("data-confirm", "1");
    btn.textContent = "Confirm?";
  }

  function deleteFeedRow(id) {
    API.deleteFeed(id).then(function (res) {
      if (!res.ok) { toast("Could not delete feed.", "error"); return; }
      adoptMutationToken(res);
      toast("Feed deleted.", "success");
      renderFeeds();
    }).catch(function () { toast("Network error.", "error"); });
  }

  function refreshFeedRow(id) {
    API.refreshFeed(id).then(function (res) {
      if (!res.ok) {
        // Explain the failure with the server's RFC 9457 problem body. This
        // endpoint only answers 503 when the poller is off, so also name the
        // config switch that turns it back on.
        var body = res.data || {};
        var detail = typeof body.detail === "string" ? body.detail : "";
        var title = typeof body.title === "string" ? body.title : "";
        var msg = detail || title || "Could not refresh feed.";
        if (res.status === 503 && msg.indexOf("MEDIALINK_FEED_ENABLED") === -1) {
          if (msg.charAt(msg.length - 1) !== ".") msg += ".";
          msg += " Set MEDIALINK_FEED_ENABLED=true and restart the server.";
        }
        toast(msg, "error");
        return;
      }
      adoptMutationToken(res);
      var n = res.data && typeof res.data.created === "number" ? res.data.created : 0;
      if (n > 0) {
        toast("Refreshed \u2014 " + n + " new item" + (n === 1 ? "" : "s") + ".", "success");
      } else {
        toast("Refreshed \u2014 no new items.", "success");
      }
      renderFeeds();
    }).catch(function () { toast("Network error.", "error"); });
  }

  // feedTagsFromInput parses the plain comma-separated tag field. Blank entries
  // are dropped so a trailing comma does not create an empty tag.
  function feedTagsFromInput() {
    return val("feed-tags").split(",").map(function (t) { return t.trim(); })
      .filter(function (t) { return t; });
  }

  function saveFeed() {
    var id = val("feed-id");
    var url = val("feed-url").trim();
    var interval = parseInt(val("feed-interval"), 10);
    if (isNaN(interval) || interval < 0) interval = 0;
    var body = {
      tags: feedTagsFromInput(),
      interval_seconds: interval,
      // "" is meaningful here: it asks the poller to infer each entry's type.
      media_type: val("feed-media-type")
    };
    var pending;
    if (id) {
      pending = API.updateFeed(id, body);
    } else {
      if (!url) { toast("Feed URL required.", "error"); return; }
      body.url = url;
      pending = API.createFeed(body);
    }
    pending.then(function (res) {
      if (!res.ok) {
        toast(id ? "Could not update feed." : "Could not add feed.", "error");
        return;
      }
      adoptMutationToken(res);
      hide("feed-modal");
      toast(id ? "Feed updated." : "Feed added.", "success");
      renderFeeds();
    }).catch(function () { toast("Network error.", "error"); });
  }

  // setFeedMediaType sets the server-rendered feed select. A stored value
  // outside the canonical list gets a temporary option, so opening a
  // hand-written row never rewrites its type to "Auto".
  function setFeedMediaType(value) {
    var sel = document.getElementById("feed-media-type");
    if (!sel) return;
    var temp = sel.querySelector('option[data-temp="1"]');
    if (temp) temp.parentNode.removeChild(temp);
    var known = false;
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === value) { known = true; break; }
    }
    if (value && !known) {
      var opt = document.createElement("option");
      opt.value = value;
      opt.textContent = value;
      opt.setAttribute("data-temp", "1");
      sel.appendChild(opt);
    }
    sel.value = value;
  }

  function openFeedModal(id) {
    var el = document.getElementById("feed-modal");
    if (!el) return;
    var feed = id ? feedsList.filter(function (f) { return f.id === id; })[0] : null;
    var title = document.getElementById("feed-modal-title");
    setVal("feed-id", id || "");
    setVal("feed-url", feed ? feed.url : "");
    setVal("feed-interval", feed && feed.interval_seconds ? String(feed.interval_seconds) : "");
    setVal("feed-tags", feed && Array.isArray(feed.tags) ? feed.tags.join(", ") : "");
    setFeedMediaType(feed && feed.media_type ? feed.media_type : "");
    if (title) title.textContent = id ? "Edit feed" : "New feed";
    el.hidden = false;
    var urlInput = document.getElementById("feed-url");
    if (urlInput) urlInput.focus();
  }

  // ---- queue ----
  // The watch queue is an ordered list of items worked through one at a time.
  // The entry at position 0 is the player: its media is embedded (a YouTube
  // iframe when the item carries metadata.embed_url) and "Next" consumes it.
  // Everything below position 0 waits in order, and consumed entries are kept
  // in a history that can restore any of them.
  //
  // The API is the source of truth for order and membership: every mutation
  // re-fetches the queue rather than splicing the local copy, so two tabs and
  // the server cannot drift. The change token from the write is adopted so the
  // cross-tab poller does not reload the page for our own edit.

  // queueEmbedURL returns the item's embed URL only when it is an http(s)
  // URL. The value comes from the server (and ultimately a scraped page), so a
  // javascript: or data: URL must never reach an iframe src. An unusable value
  // falls back to the thumbnail.
  function queueEmbedURL(item) {
    if (!item || !item.metadata) return "";
    var raw = item.metadata.embed_url;
    if (typeof raw !== "string" || !raw) return "";
    var u;
    try { u = new URL(raw); } catch (e) { return ""; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return raw;
  }

  // queueTypeLabel makes a stored media_type readable without adding a second
  // vocabulary: the categories are stable snake_case identifiers.
  function queueTypeLabel(type) {
    return String(type || "").replace(/_/g, " ");
  }

  function queueTitle(entry) {
    var item = entry && entry.item;
    return item && item.title ? String(item.title) : "Untitled";
  }

  // queueProblem surfaces the server's RFC 9457 body. A failed queue call is
  // the only thing that can explain itself, so the detail wins over the title
  // and the caller's fallback is the last resort.
  function queueProblem(res, fallback) {
    var body = (res && res.data) || {};
    var detail = typeof body.detail === "string" ? body.detail : "";
    var title = typeof body.title === "string" ? body.title : "";
    return detail || title || fallback;
  }

  function queueTagsHTML(item) {
    var tags = item && Array.isArray(item.tags) ? item.tags : [];
    if (!tags.length) return "";
    return '<div class="row tags queue-tags">' + tags.map(function (t) {
      return '<span class="chip">' + esc(t) + "</span>";
    }).join("") + "</div>";
  }

  function queueEmptyPlayerHTML() {
    return '<div class="queue-empty">' +
      "<p><strong>Nothing in the queue.</strong></p>" +
      '<p class="muted">Add items from your list to start working through them.</p>' +
      '<a class="btn primary" href="' + esc(BASE + "/") + '">Browse items</a>' +
      "</div>";
  }

  // renderQueuePlayer draws the head entry as one large card. A consumed or
  // missing entry never reaches here: the player is the active queue's first
  // element, or the empty state.
  function renderQueuePlayer(entry) {
    var el = document.getElementById("queue-player");
    if (!el) return;
    if (!entry) {
      el.innerHTML = queueEmptyPlayerHTML();
      return;
    }
    var item = entry.item;
    if (!item) {
      el.innerHTML = '<div class="queue-card queue-card-current">' +
        '<div class="queue-card-body">' +
          '<h2 class="queue-item-title">Item unavailable</h2>' +
          '<p class="muted">This entry points at an item that no longer exists.</p>' +
          '<div class="queue-actions">' +
            '<button class="btn btn-small danger" type="button" data-queue-action="remove" data-id="' +
              esc(entry.id) + '">Remove</button>' +
          "</div>" +
        "</div></div>";
      return;
    }
    var title = queueTitle(entry);
    var embed = queueEmbedURL(item);
    var media = "";
    if (embed) {
      media = '<div class="queue-media">' +
        '<iframe src="' + esc(embed) + '" title="' + esc(title) + '" loading="lazy" ' +
        'allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" ' +
        "allowfullscreen></iframe></div>";
    } else if (item.thumbnail_url) {
      media = '<div class="queue-media"><img src="' + esc(item.thumbnail_url) + '" alt="" loading="lazy"></div>';
    }
    var typeBadge = item.media_type
      ? '<span class="badge">' + esc(queueTypeLabel(item.media_type)) + "</span>"
      : "";
    var actions = '<div class="queue-actions">' +
      '<button class="btn primary" type="button" data-queue-action="next" data-id="' +
        esc(entry.id) + '">Next</button>';
    if (item.url) {
      actions += '<a class="btn" href="' + esc(item.url) + '" target="_blank" rel="noopener noreferrer">Open original</a>';
    }
    actions += '<button class="btn btn-small danger" type="button" data-queue-action="remove" data-id="' +
      esc(entry.id) + '">Remove</button></div>';
    el.innerHTML = '<div class="queue-card queue-card-current" data-queue-id="' + esc(entry.id) + '">' +
      media +
      '<div class="queue-card-body">' +
        '<div class="queue-meta-row">' + typeBadge +
          '<span class="muted queue-position">Next up</span></div>' +
        '<h2 class="queue-item-title">' + esc(title) + "</h2>" +
        (item.description ? '<p class="queue-description">' + esc(item.description) + "</p>" : "") +
        queueTagsHTML(item) +
        actions +
      "</div></div>";
  }

  // renderQueueList draws the entries behind the player, in order. The move
  // buttons are disabled at the ends so a click can never compute a position
  // outside the queue.
  function renderQueueList(entries) {
    var el = document.getElementById("queue-list");
    if (!el) return;
    if (!entries.length) {
      el.innerHTML = '<p class="empty">Nothing else queued.</p>';
      return;
    }
    el.innerHTML = '<ul class="queue-list-items">' + entries.map(function (entry, i) {
      var item = entry.item;
      var title = item && item.title ? String(item.title) : "Item unavailable";
      var type = item && item.media_type
        ? '<span class="badge">' + esc(queueTypeLabel(item.media_type)) + "</span>"
        : "";
      var titleHTML = item && item.url
        ? '<a href="' + esc(item.url) + '" target="_blank" rel="noopener noreferrer">' + esc(title) + "</a>"
        : esc(title);
      var isFirst = i === 0;
      var isLast = i === entries.length - 1;
      return '<li class="queue-row" data-queue-id="' + esc(entry.id) + '">' +
        '<span class="queue-row-index" aria-hidden="true">' +
          esc((typeof entry.position === "number" ? entry.position : 0) + 1) + "</span>" +
        '<div class="queue-row-body">' +
          '<div class="queue-row-title">' + titleHTML + "</div>" +
          '<div class="queue-row-meta">' + type + "</div>" +
        "</div>" +
        '<div class="queue-row-actions">' +
          '<button class="btn btn-small" type="button" data-queue-action="move-up" data-id="' +
            esc(entry.id) + '" aria-label="Move up" title="Move up"' + (isFirst ? " disabled" : "") + ">\u2191</button>" +
          '<button class="btn btn-small" type="button" data-queue-action="move-down" data-id="' +
            esc(entry.id) + '" aria-label="Move down" title="Move down"' + (isLast ? " disabled" : "") + ">\u2193</button>" +
          '<button class="btn btn-small danger" type="button" data-queue-action="remove" data-id="' +
            esc(entry.id) + '">Remove</button>' +
        "</div></li>";
    }).join("") + "</ul>";
  }

  // renderQueueHistory draws consumed entries, newest first, each with the
  // Restore action that puts it back at the end of the active queue.
  function renderQueueHistory(entries) {
    var el = document.getElementById("queue-history");
    if (!el) return;
    if (!entries.length) {
      el.innerHTML = "";
      return;
    }
    el.innerHTML = '<ul class="queue-history-items">' + entries.map(function (entry) {
      var item = entry.item;
      var title = item && item.title ? String(item.title) : "Item unavailable";
      var type = item && item.media_type
        ? '<span class="badge">' + esc(queueTypeLabel(item.media_type)) + "</span>"
        : "";
      return '<li class="queue-row queue-row-consumed" data-queue-id="' + esc(entry.id) + '">' +
        '<div class="queue-row-body">' +
          '<div class="queue-row-title">' + esc(title) + "</div>" +
          '<div class="queue-row-meta">' + type +
            '<span class="muted">' + esc(feedFetchTime(entry.consumed_at)) + "</span></div>" +
        "</div>" +
        '<div class="queue-row-actions">' +
          '<button class="btn btn-small" type="button" data-queue-action="restore" data-id="' +
            esc(entry.id) + '">Restore</button>' +
        "</div></li>";
    }).join("") + "</ul>";
  }

  // renderQueue loads the active queue and its history, then splits them. The
  // two lists are rendered separately so the player never has to know how the
  // rest of the page is arranged.
  function renderQueue() {
    var player = document.getElementById("queue-player");
    if (!player || typeof API.listQueue !== "function") return;
    API.listQueue(true).then(function (res) {
      if (!res.ok) {
        player.innerHTML = '<p class="empty">' + esc(queueProblem(res, "Failed to load the queue.")) + "</p>";
        return;
      }
      var data = res.data || {};
      var entries = Array.isArray(data.entries) ? data.entries : [];
      queueActive = entries.filter(function (entry) {
        return entry && entry.consumed_at == null;
      }).sort(function (a, b) { return (a.position || 0) - (b.position || 0); });
      queueConsumed = entries.filter(function (entry) {
        return entry && entry.consumed_at != null;
      });

      renderQueuePlayer(queueActive[0] || null);
      renderQueueList(queueActive.slice(1));
      renderQueueHistory(queueConsumed);

      var listSection = document.getElementById("queue-list-section");
      if (listSection) listSection.hidden = queueActive.length === 0;
      var historySection = document.getElementById("queue-history-section");
      if (historySection) historySection.hidden = queueConsumed.length === 0;

      var count = document.getElementById("queue-count");
      if (count) {
        if (!queueActive.length) {
          count.textContent = "Queue empty";
        } else {
          var text = queueActive.length + (queueActive.length === 1 ? " item" : " items") + " in queue";
          if (queueConsumed.length) {
            text += " \u00b7 " + queueConsumed.length + " consumed";
          }
          count.textContent = text;
        }
      }
    }).catch(function () { toast("Network error.", "error"); });
  }

  // consumeCurrent advances the queue: the head entry becomes consumed and the
  // next one slides into the player. A 404 is the empty-queue answer, not a
  // failure of the page, so it is reported plainly and the state is refreshed.
  function consumeCurrent() {
    API.nextQueueEntry().then(function (res) {
      if (!res.ok) {
        if (res.status === 404) {
          toast("The queue is empty.", "error");
          renderQueue();
          return;
        }
        toast(queueProblem(res, "Could not advance the queue."), "error");
        return;
      }
      adoptMutationToken(res);
      var entry = res.data || {};
      var title = entry.item && entry.item.title ? entry.item.title : "";
      toast(title ? "Consumed \u201c" + title + "\u201d." : "Marked as consumed.", "success");
      renderQueue();
    }).catch(function () { toast("Network error.", "error"); });
  }

  function restoreQueueEntry(id) {
    API.restoreQueueEntry(id).then(function (res) {
      if (!res.ok) {
        toast(queueProblem(res, "Could not restore the entry."), "error");
        return;
      }
      adoptMutationToken(res);
      toast("Restored to the queue.", "success");
      renderQueue();
    }).catch(function () { toast("Network error.", "error"); });
  }

  // moveQueueEntry moves an entry by one slot. The active list is the playing
  // order, so an entry's array index is its position; a move past either end
  // is ignored rather than clamped, because the buttons are disabled there.
  function moveQueueEntry(id, delta) {
    var idx = -1;
    for (var i = 0; i < queueActive.length; i++) {
      if (queueActive[i].id === id) { idx = i; break; }
    }
    if (idx === -1) return;
    var target = idx + delta;
    if (target < 0 || target >= queueActive.length) return;
    API.reorderQueueEntry(id, target).then(function (res) {
      if (!res.ok) {
        toast(queueProblem(res, "Could not reorder the queue."), "error");
        return;
      }
      adoptMutationToken(res);
      renderQueue();
    }).catch(function () { toast("Network error.", "error"); });
  }

  function removeQueueEntry(id) {
    API.deleteQueueEntry(id).then(function (res) {
      if (!res.ok) {
        toast(queueProblem(res, "Could not remove the entry."), "error");
        return;
      }
      adoptMutationToken(res);
      toast("Removed from the queue.", "success");
      renderQueue();
    }).catch(function () { toast("Network error.", "error"); });
  }

  // handleQueueAction is the delegated click handler for all three queue
  // containers. The action and entry id travel on the button, so a re-render
  // can replace the markup without rebinding anything.
  function handleQueueAction(e) {
    var btn = e.target && e.target.closest ? e.target.closest("[data-queue-action]") : null;
    if (!btn) return;
    var action = btn.getAttribute("data-queue-action");
    var id = btn.getAttribute("data-id");
    if (action === "next") consumeCurrent();
    else if (action === "restore") restoreQueueEntry(id);
    else if (action === "remove") removeQueueEntry(id);
    else if (action === "move-up") moveQueueEntry(id, -1);
    else if (action === "move-down") moveQueueEntry(id, 1);
  }

  // QUEUE_SETTLED_ARIA is the label a settled queue button carries. The first
  // render and markQueueButtonQueued both use it, so a button that arrives
  // already queued is described exactly like one that settled after a click.
  var QUEUE_SETTLED_ARIA = "Already in the queue";

  // queueButtonHTML draws the "add to queue" control shared by a card and the
  // item detail page. A card offers "Queue" and settles to "Queued"; the detail
  // page keeps its longer "Add to queue" wording even when disabled, because
  // that is the caption it always carries there. The state marker and
  // aria-label are the ones markQueueButtonQueued sets after a click, so a
  // queued item is drawn settled from the first render instead of waiting for
  // the user to press a button that would only answer 409.
  function queueButtonHTML(item, className, label, settledLabel) {
    var queued = !!(item && item.queued);
    return '<button class="' + esc(className) + '" type="button" data-queue-add' +
      ' data-id="' + esc(item.id) + '"' +
      // The label the button starts from is recorded up front: the post-click
      // settler reads it to decide which caption the settled button keeps, and
      // a failed request restores it.
      ' data-queue-label="' + esc(label) + '"' +
      (queued
        ? ' data-queue-added="1" disabled aria-label="' + esc(QUEUE_SETTLED_ARIA) + '"'
        : '') +
      '>' + esc(queued ? settledLabel : label) + '</button>';
  }

  // markQueueButtonQueued settles an "Add to queue" button into its done
  // state. It is used for both a successful add and the server's 409 "already
  // queued" answer, because from the user's point of view the item is in the
  // queue either way.
  //
  // The caption follows the button's own wording: a card settles to "Queued",
  // while the detail page keeps "Add to queue", which is the label it starts
  // from. Without that the same button would change its caption the first time
  // it was used, and the two ways of drawing it would not agree.
  function markQueueButtonQueued(btn) {
    btn.disabled = true;
    btn.textContent = btn.getAttribute("data-queue-label") === "Add to queue"
      ? "Add to queue"
      : "Queued";
    btn.setAttribute("data-queue-added", "1");
    btn.setAttribute("aria-label", QUEUE_SETTLED_ARIA);
  }

  // addItemToQueue queues one item from a card or the item detail page. The
  // button is disabled before the request goes out, so a double-click cannot
  // fire two requests; a failure re-enables it and restores its label so the
  // user can retry. data-queue-add is shared by both places, which is why the
  // handler never assumes which page it is on.
  function addItemToQueue(btn, id) {
    if (!btn || !id || btn.disabled) return;
    // Remember the original label so a failed request does not leave the
    // button reading "Queued".
    var label = btn.getAttribute("data-queue-label");
    if (!label) {
      label = btn.textContent;
      btn.setAttribute("data-queue-label", label);
    }
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    var pending;
    try {
      pending = API.createQueueEntry(id);
    } catch (e) {
      pending = Promise.reject(e);
    }
    pending.then(function (res) {
      btn.removeAttribute("aria-busy");
      if (res && res.ok) {
        adoptMutationToken(res);
        markQueueButtonQueued(btn);
        toast("Added to the queue.", "success");
        return;
      }
      // 409 means the item is already in the active queue. That is the state
      // the user asked for, not an error, so the button settles exactly as a
      // successful add would.
      if (res && res.status === 409) {
        markQueueButtonQueued(btn);
        toast("Already in the queue.");
        return;
      }
      btn.disabled = false;
      btn.textContent = label;
      toast(queueProblem(res, "Could not add the item to the queue."), "error");
    }).catch(function () {
      btn.removeAttribute("aria-busy");
      btn.disabled = false;
      btn.textContent = label;
      toast("Network error.", "error");
    });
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
  // Items dropped from the queue with "Ignore" during this session. They are
  // counted apart from the triaged ones, because an ignored item was thrown
  // away rather than triaged, and the empty-state message says so.
  var inboxIgnored = 0;
  // True while an inbox page request is in flight. A single flag covers both
  // the fresh load and a "load more" page: refresh() parks an inbox reload
  // while this is set (and drainRefresh() replays it once the request
  // settles), and the scroll observer's guard has to see the same flag or a
  // duplicate page could start mid-append. Every request path (success,
  // !res.ok and network failure) clears it, so nothing is left parked.
  var inboxLoading = false;
  // The cursor for the next inbox page, and whether one exists. Both come
  // from the API's cursor pagination; a fresh renderInbox() resets them so a
  // cross-tab reload starts over at page one, while a triage re-render leaves
  // them alone so the queue can still fetch the rest.
  var inboxCursor = "";
  var inboxHasMore = false;
  // The observer that watches the sentinel below the inbox queue. It is
  // separate from the main list's observer because it watches a different
  // element, and created lazily for the same reason: IntersectionObserver is
  // not available everywhere (older browsers, jsdom).
  var inboxObserver = null;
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
      limit: INBOX_PAGE_SIZE,
      // The API helper omits an empty-string parameter, so the first page is
      // sent without a cursor and later pages carry the one from the last
      // response.
      cursor: inboxCursor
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
    // A fresh load starts over at page one. Any cursor left from a previous
    // pass must be dropped or the reload would fetch a later page and the
    // user would see a random slice of the queue. Only this full reload resets
    // the pagination state; renderInboxQueue() (used by triage and by the
    // append path) deliberately leaves it untouched.
    inboxCursor = "";
    inboxHasMore = false;
    updateInboxLoadMoreUI();
    API.listItems(inboxQuery()).then(function (res) {
      inboxLoading = false;
      if (!res.ok) { updateInboxLoadMoreUI(); toast("Failed to load the inbox.", "error"); return; }
      var data = res.data || {};
      var items = Array.isArray(data.items) ? data.items : [];
      inboxQueue = items.slice();
      inboxDone = [];
      inboxIgnored = 0;
      // The queue is a fresh set of items, so the recommendations and the
      // fetch marks from the previous load are dropped with it. Keeping them
      // would carry a card's chips over to a different item that happens to
      // have the same id, and would skip fetching for items that come back.
      inboxSuggestData = {};
      inboxSuggestDone = {};
      inboxSuggestQueue = [];
      tagSearchState = {};
      // The API paginates with a cursor: next_cursor points at the following
      // page and has_more says whether one exists.
      inboxCursor = data.next_cursor || data.cursor || "";
      inboxHasMore = !!(inboxCursor || data.has_more);
      renderInboxQueue();
      updateInboxLoadMoreUI();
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
      updateInboxLoadMoreUI();
      toast("Network error.", "error");
    }).then(function () {
      // Reaches here on every settled path (success, the !res.ok early return,
      // and the catch), once inboxLoading is back to false. Replays any refresh
      // that had to wait out this request.
      drainRefresh();
    });
  }

  // updateInboxLoadMoreUI reflects whether another inbox page exists, mirroring
  // updateLoadMoreUI for the main list. The button stays in the DOM as a
  // keyboard-accessible fallback for the automatic scrolling.
  function updateInboxLoadMoreUI() {
    var wrap = document.getElementById("inbox-load-more-wrap");
    var btn = document.getElementById("inbox-load-more");
    if (wrap) wrap.hidden = !inboxHasMore;
    if (btn) {
      btn.style.display = inboxHasMore ? "" : "none";
      btn.disabled = inboxLoading;
      btn.textContent = inboxLoading ? "Loading…" : "Load more";
    }
  }

  // loadMoreInbox fetches the next inbox page and appends it to inboxQueue. It
  // is a no-op while a request is in flight or when the last page was reached.
  // The cursor only advances after a successful response: on a failed or
  // network-errored request it stays put, so the same page is retried rather
  // than skipped. renderInboxQueue() redraws from the appended queue, keeping
  // the existing cards in order and the user's ticks intact.
  function loadMoreInbox() {
    if (inboxLoading || !inboxHasMore || !inboxCursor) return;
    var cursor = inboxCursor;
    inboxLoading = true;
    updateInboxLoadMoreUI();
    API.listItems(inboxQuery({ cursor: cursor })).then(function (res) {
      inboxLoading = false;
      if (!res.ok) {
        updateInboxLoadMoreUI();
        toast("Failed to load the inbox.", "error");
        return;
      }
      var data = res.data || {};
      var items = Array.isArray(data.items) ? data.items : [];
      inboxQueue = inboxQueue.concat(items);
      inboxCursor = data.next_cursor || data.cursor || "";
      inboxHasMore = !!(inboxCursor || data.has_more);
      renderInboxQueue();
      updateInboxLoadMoreUI();
    }).catch(function () {
      inboxLoading = false;
      updateInboxLoadMoreUI();
      toast("Network error.", "error");
    }).then(function () {
      // Replays any inbox refresh that was parked while this page loaded, the
      // same way renderInbox() does.
      drainRefresh();
    });
  }

  // setupInboxScrollObserver watches the sentinel below the inbox queue and
  // loads the next page when it scrolls into view. Environments without
  // IntersectionObserver keep the explicit "Load more" button instead. It is
  // created once and does nothing when the inbox page is not on screen.
  function setupInboxScrollObserver() {
    var sentinel = document.getElementById("inbox-sentinel");
    if (!sentinel) return;
    if (typeof IntersectionObserver === "undefined") return;
    if (inboxObserver) return;
    inboxObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) loadMoreInbox();
      });
    }, { rootMargin: "200px 0px" });
    inboxObserver.observe(sentinel);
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
      // The empty state counts what the session did with the queue. An
      // ignored item was thrown away rather than triaged, so the two are
      // reported apart.
      var triaged = inboxDone.length;
      var parts = [];
      if (triaged) {
        parts.push(triaged + " item" + (triaged === 1 ? "" : "s") + " triaged");
      }
      if (inboxIgnored) {
        parts.push(inboxIgnored + " ignored");
      }
      html = parts.length
        ? '<p class="empty">Inbox cleared. ' + parts.join(", ") + ".</p>"
        : '<p class="empty">Nothing in the inbox. Nice.</p>';
    }
    // The queue is rebuilt wholesale, so any open status menu is about to be
    // detached with its card; clear the tracking reference first.
    closeStatusMenu(false);
    el.innerHTML = html;
    initThumbnails();
    mountInboxTagPickers();
    restoreInboxTicks(ticked);
    updateInboxReviewUI();
    // The recommendations are asked for after the cards are on screen, so the
    // queue is usable straight away and the chips arrive as they come back.
    queueInboxSuggestions();
  }

  // renderInboxCard draws one queue card: the item's identity plus an inline
  // tag editor that is always visible, so a tag change never needs a modal.
  //
  // The card carries two tag surfaces, the same two the edit modal has:
  //   - the picker, with the item's current tags checked and the recommended
  //     ones unchecked,
  //   - the search field, which finds an existing tag or creates a new one.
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
      '<div class="card-body">' +
      media +
      title +
      '<div class="meta"><div class="row">' +
      statusMenuHTML(item) +
      '<time class="muted" datetime="' + esc(item.created_at) + '" title="' + esc(item.created_at) + '">' + esc(humanTime(item.created_at)) + '</time>' +
      "</div></div>" +
      '<div class="inbox-tags">' +
      '<span class="inbox-tags-label">Tags</span>' +
      // The picker holds the item's current tags and the recommended ones.
      // It is filled in after the recommendations come back, so it starts
      // with a loading note.
      '<div class="tags-picker" id="tag-picker-' + esc(item.id) + '" data-inbox-tags="' + esc(item.id) + '">' +
      '<span class="muted">Loading suggestions…</span></div>' +
      // The search field doubles as a way to create a tag that does not exist
      // yet, without leaving the queue.
      '<div class="tag-search">' +
      '<input type="text" class="tag-search-input" id="tag-search-input-' + esc(item.id) + '" ' +
      'data-tag-search-scope="' + esc(item.id) + '" ' +
      'placeholder="Search or add a tag…" aria-label="Search or add a tag for this item" ' +
      'maxlength="40" autocomplete="off" role="combobox" aria-expanded="false" ' +
      'aria-autocomplete="list" aria-controls="tag-search-list-' + esc(item.id) + '">' +
      '<ul class="tag-search-list" id="tag-search-list-' + esc(item.id) + '" role="listbox" hidden></ul>' +
      '<div class="tag-search-prompt" id="tag-search-prompt-' + esc(item.id) + '" hidden></div>' +
      "</div>" +
      "</div>" +
      '<div class="item-actions">' +
      '<button class="btn btn-small" type="button" data-inbox-apply="' + esc(item.id) + '">Apply tags</button>' +
      '<button class="btn btn-small" type="button" data-inbox-done="' + esc(item.id) + '">Done</button>' +
      // Ignore is the way out for an item the user does not care about: it
      // deletes the item outright, behind the shared delete confirmation. It
      // is styled as destructive so it does not read as a peer of the two
      // triage buttons.
      '<button class="btn btn-small danger" type="button" data-inbox-ignore="' + esc(item.id) + '">Ignore</button>' +
      "</div>" +
      "</div></div>";
  }

  // mountInboxTagPickers draws the tag checkboxes into every card. It runs
  // after the queue is rendered and again when the tag list or the
  // recommendations arrive, so the labels are right.
  //
  // A card whose recommendations have not come back yet keeps its loading
  // note: there is nothing to draw until they do.
  function mountInboxTagPickers() {
    inboxQueue.forEach(function (item) {
      var container = document.getElementById("tag-picker-" + item.id);
      if (!container) return;
      var data = inboxSuggestData[item.id];
      if (!data) return;
      drawInboxPicker(item);
    });
  }

  // ---- inbox card suggestions ----
  // Every card asks the server which tags suit the item. The suggestion
  // endpoint runs three aggregate queries per item, so a page of twenty cards
  // would be sixty queries if they all fired at once. The requests are
  // therefore queued and a couple run at a time, the same way the automatic
  // thumbnail fetches are spread out.
  var INBOX_SUGGEST_CONCURRENCY = 2;
  var inboxSuggestQueue = [];
  var inboxSuggestActive = 0;
  // Items whose suggestions have been asked for, so a redraw does not fetch
  // them again.
  var inboxSuggestDone = {};
  // The recommendations that came back, per item. The queue is redrawn
  // whenever it changes — a card is handled, the tag list arrives — and the
  // cards are rebuilt from scratch each time, so the recommendations have to
  // be kept here to be drawn again.
  var inboxSuggestData = {};

  // queueInboxSuggestions asks for the recommendations of every card that has
  // not been asked for yet, and redraws the cards whose recommendations are
  // already known.
  function queueInboxSuggestions() {
    if (typeof API.itemTagSuggestions === "function") {
      inboxQueue.forEach(function (item) {
        if (inboxSuggestDone[item.id]) return;
        inboxSuggestDone[item.id] = true;
        inboxSuggestQueue.push(item);
      });
      pumpInboxSuggestions();
    }
    // The cards were just rebuilt, so the recommendations that are already
    // known have to be drawn again.
    inboxQueue.forEach(function (item) {
      var data = inboxSuggestData[item.id];
      if (!data) return;
      drawInboxPicker(item);
    });
  }

  // pumpInboxSuggestions starts queued suggestion fetches while fewer than
  // INBOX_SUGGEST_CONCURRENCY are in flight.
  function pumpInboxSuggestions() {
    while (inboxSuggestActive < INBOX_SUGGEST_CONCURRENCY && inboxSuggestQueue.length) {
      var item = inboxSuggestQueue.shift();
      inboxSuggestActive++;
      fetchInboxSuggestions(item.id, pumpInboxSuggestions);
    }
  }

  // fetchInboxSuggestions loads the recommended tags for one card and draws
  // them into its picker. A card that has been handled meanwhile is skipped,
  // and a failure is not fatal: the card simply has no recommendations.
  function fetchInboxSuggestions(id, done) {
    API.itemTagSuggestions(id).then(function (res) {
      inboxSuggestActive--;
      if (res && res.ok && res.data) {
        var suggestions = res.data.suggestions || [];
        inboxSuggestData[id] = { suggestions: suggestions, basedOn: res.data.based_on || 0 };
        drawInboxPicker(inboxQueue.filter(function (i) { return i.id === id; })[0]);
      }
      if (done) done();
    }).catch(function () {
      inboxSuggestActive--;
      if (done) done();
    });
  }

  // drawInboxPicker draws a card's tag picker: the item's own tags (checked)
  // plus the recommended ones (unchecked). The recommendations are an offer,
  // not an application — a chip is only ticked when it is clicked, and the
  // write still waits for "Apply tags".
  //
  // The provenance note trails the tags, so they lead and it follows.
  function drawInboxPicker(item) {
    if (!item) return;
    var container = document.getElementById("tag-picker-" + item.id);
    if (!container) return;
    var data = inboxSuggestData[item.id];
    var suggested = [];
    if (data) {
      suggested = data.suggestions.map(function (s) { return s && s.name ? s.name : ""; })
        .filter(Boolean);
    }
    // The tags the user has ticked are kept across the redraw: the picker is
    // rebuilt from the item and the recommendations, and a tick the user made
    // is not in either.
    var ticked = tagPickerTickedIds(item.id);
    renderInboxTagPicker(item, container, suggested);
    ticked.forEach(function (id) {
      var input = container.querySelector('input[type=checkbox][value="' + id + '"]');
      if (input) input.checked = true;
    });
    if (data && data.basedOn > 0 && suggested.length > 1) {
      container.insertAdjacentHTML("beforeend",
        '<span class="suggest-context">Based on ' + esc(data.basedOn) + " similar items</span>");
    }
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
      var container = document.getElementById("tag-picker-" + id);
      if (!container) return;
      var wanted = ticked[id];
      container.querySelectorAll("input[type=checkbox]").forEach(function (input) {
        input.checked = wanted.indexOf(input.value) !== -1;
      });
    });
  }

  // renderInboxTagPicker draws the tag editor for one card. It is the same
  // short list the edit modal shows: the item's own tags (checked) plus the
  // recommended ones (unchecked). Everything else is reached through the
  // search field below the picker.
  //
  // The recommendation list only carries tags the item does not have yet —
  // the store skips the ones it already carries — so the item's own tags are
  // added here. Without that they would not be listed at all and could not
  // be unticked.
  //
  // The `inbox` tag itself is never offered: it is the marker that puts the
  // item in the queue, not a label for it. Showing it would let the user
  // uncheck it by accident, and it is noise next to the tags they care about.
  function renderInboxTagPicker(item, container, suggestedNames) {
    if (!container) return;
    var selected = item.tag_ids || [];
    var html = "";
    var shown = [];
    // The item's own tags first.
    selected.forEach(function (id) {
      var tag = (tagsList || []).filter(function (t) { return t.id === id; })[0];
      if (tag && tag.name === INBOX_TAG) return;
      shown.push(id);
      html += '<label class="chip"><input type="checkbox" value="' + esc(id) + '" checked>' +
        esc(tag ? tag.name : "?") + "</label>";
    });
    // Then the recommendations.
    (suggestedNames || []).forEach(function (name) {
      if (name === INBOX_TAG) return;
      var tag = (tagsList || []).filter(function (t) { return t.name === name; })[0];
      if (!tag) return;
      if (shown.indexOf(tag.id) !== -1) return;
      shown.push(tag.id);
      html += '<label class="chip"><input type="checkbox" value="' + esc(tag.id) + '">' +
        esc(tag.name) + "</label>";
    });
    container.innerHTML = html || '<span class="muted">No tags yet. Use the search below to add one.</span>';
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
    var container = document.getElementById("tag-picker-" + id);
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

  // applyDetailTags writes the tags ticked in the item detail page's picker
  // to the API as a tags-only PATCH. Nothing else on the item is touched:
  // the server only sets the fields a PATCH body carries.
  //
  // The API takes tag NAMES, so the checked ids are translated on the way
  // out — sending an id would create a tag literally named after the UUID.
  //
  // The `inbox` marker is dropped from the write: it is the queue's marker,
  // not one of the labels the user chose.
  function applyDetailTags() {
    var container = document.getElementById("tag-picker-" + DETAIL_TAG_SCOPE);
    if (!container) return;
    var tagIds = Array.from(container.querySelectorAll("input:checked")).map(function (i) {
      return i.value;
    });
    var id = detailItemId();
    if (!id) return;
    // The names can only be resolved once the tag list is in the cache, so
    // the write waits for it. Resolving them without it would drop the
    // item's tags.
    ensureTags().then(function () {
      var after = tagNamesFromIds(tagIds).filter(function (name) {
        return name !== INBOX_TAG;
      });
      return API.patchItem(id, { tags: after }).then(function (res) {
        if (!res.ok) { toast("Could not update tags.", "error"); return; }
        adoptMutationToken(res);
        toast("Tags updated.", "success");
        refresh({ item: id, tags: true });
      });
    }).catch(function () { toast("Network error.", "error"); });
  }

  // detailItemId returns the id of the item the detail page is showing, or
  // null when the detail page is not open. The page is at /item/<id>, which
  // is the same path route() matches.
  function detailItemId() {
    var m = /^\/item\/([^/?#]+)$/.exec(stripBase(location.pathname));
    return m ? m[1] : null;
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

  // ---- tag search ----
  // The search field is a combobox over the known tags. Typing filters them;
  // the arrow keys move a highlight; Enter applies the highlighted tag. When
  // nothing matches, Enter creates the tag instead.
  //
  // It is used in two places: on each inbox card, and in the edit modal. Both
  // work the same way, so the search is written against a "scope" — a name
  // that identifies the picker, the input, the results list and the prompt —
  // rather than against one page's element ids.
  //
  // The field never writes to the item: it only ticks a tag in the picker.
  // The write stays behind "Apply tags" (inbox) or "Save" (edit modal).

  // The tags matching the current search, and which one is highlighted. They
  // are kept per scope so two pickers can be searched at once without the
  // results leaking into each other.
  var tagSearchState = {};

  // tagSearchScope returns the elements a search scope is made of. The scope
  // name is used as the element id suffix, so a scope called "e" looks for
  // `#tag-search-input-e`, `#tag-search-list-e` and so on.
  function tagSearchScope(scope) {
    return {
      input: document.getElementById("tag-search-input-" + scope),
      list: document.getElementById("tag-search-list-" + scope),
      prompt: document.getElementById("tag-search-prompt-" + scope),
      picker: document.getElementById("tag-picker-" + scope)
    };
  }

  // tagSearchOptions are the per-scope options for the search. The inbox
  // hides the `inbox` marker — it is the queue's own marker, not a label the
  // user picks — while the edit modal shows it, because that is where an
  // existing item is moved into the inbox.
  //
  // The item detail page hides it too: the marker means "this item is
  // waiting to be triaged", not "this item is labelled inbox", and offering
  // it there would let the user tick a marker that is not a label.
  function tagSearchOptions(scope) {
    return { hideInbox: scope !== "e" };
  }

  // applyTagSearchOption applies the tag under the event's target, if the
  // target is a result in a search list. It reports whether it applied
  // anything, so the touch handler knows there is a click to suppress.
  //
  // The option carries its scope, which is how a click on a result is routed
  // to the right picker. The list is left open afterwards so several tags can
  // be applied in a row: the tag that was applied drops out of the results,
  // so the list is often empty right after — and the next thing the user
  // wants to do is pick another tag.
  function applyTagSearchOption(target) {
    var opt = target && target.closest ? target.closest("[data-tag-search-tag]") : null;
    if (!opt) return false;
    var scope = opt.getAttribute("data-tag-search-scope");
    if (!scope) return false;
    var tagId = opt.getAttribute("data-tag-search-tag");
    if (!tagId) return false;
    tickTag(scope, tagId);
    var parts = tagSearchScope(scope);
    if (parts.input) parts.input.value = "";
    updateTagSearch(scope, { keepOpen: true, hideInbox: tagSearchOptions(scope).hideInbox });
    return true;
  }

  // The time of the last tap that applied a tag. The click the browser
  // synthesises after a tap has to be ignored, or the tag would be applied
  // twice — and applied twice means unticked, because a tag is a checkbox.
  var tagSearchTouchAt = 0;

  // markTagSearchTouch records that a tap has just applied a tag, so the
  // click that follows it can be recognised and ignored.
  function markTagSearchTouch() {
    tagSearchTouchAt = Date.now();
  }

  // suppressTagSearchClick reports whether this click is the one the browser
  // synthesised after a tap, in which case it must not apply the tag again.
  //
  // The window is short enough that a deliberate mouse click a moment later
  // still works, and long enough to cover the gap between the tap and the
  // synthesised click.
  var TAG_SEARCH_TOUCH_WINDOW_MS = 700;
  function suppressTagSearchClick() {
    if (!tagSearchTouchAt) return false;
    if (Date.now() - tagSearchTouchAt > TAG_SEARCH_TOUCH_WINDOW_MS) {
      tagSearchTouchAt = 0;
      return false;
    }
    tagSearchTouchAt = 0;
    return true;
  }

  // tagSearchMatches returns the tags that match the search text, best
  // first: an exact match, then names that start with it, then names that
  // merely contain it.
  //
  // Tags the picker already carries are left out — adding one of them again
  // does nothing.
  function tagSearchMatches(scope, query, opts) {
    var q = (query || "").trim().toLowerCase();
    if (!q) return [];
    opts = opts || {};
    var ticked = tagPickerTickedIds(scope);
    var matches = (tagsList || []).filter(function (t) {
      if (opts.hideInbox && t.name === INBOX_TAG) return false;
      if (ticked.indexOf(t.id) !== -1) return false;
      return t.name.indexOf(q) !== -1;
    });
    // Exact first, then prefix matches, then the rest. Within a group the
    // order of the tag list is kept, which is alphabetical.
    return matches.slice().sort(function (a, b) {
      var aExact = a.name === q ? 0 : 1;
      var bExact = b.name === q ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      var aPrefix = a.name.indexOf(q) === 0 ? 0 : 1;
      var bPrefix = b.name.indexOf(q) === 0 ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
      return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
    });
  }

  // tagPickerTickedIds returns the tag ids currently checked in a picker.
  function tagPickerTickedIds(scope) {
    var el = document.getElementById("tag-picker-" + scope);
    if (!el) return [];
    return Array.from(el.querySelectorAll("input[type=checkbox]:checked")).map(function (i) {
      return i.value;
    });
  }

  // updateTagSearch re-filters the results for a scope and redraws the list
  // and the prompt. The prompt is the "Add <what you typed>" line, shown
  // when the typed text matches no existing tag.
  //
  // Each option carries the scope it belongs to and the id that the input's
  // aria-activedescendant points at. The scope is what lets a click or a tap
  // on an option be handled: the handler is delegated on the document, so it
  // finds the option through the DOM and reads the scope off it. Without it
  // the option could be found but not acted on — the click did nothing, and
  // only the keyboard path worked.
  //
  // The list is kept open when it has nothing to show, rather than vanishing.
  // A tag that has just been applied drops out of the results (the search
  // leaves out the tags the picker already carries), so an emptied list is
  // the normal state right after a pick — and the user is likely to want to
  // pick another tag straight away.
  function updateTagSearch(scope, opts) {
    opts = opts || {};
    var parts = tagSearchScope(scope);
    if (!parts.input || !parts.list) return;
    var query = (parts.input.value || "").trim().toLowerCase();
    var matches = tagSearchMatches(scope, query, opts);
    var state = tagSearchState[scope] || (tagSearchState[scope] = { matches: [], index: -1 });
    state.matches = matches;
    // The highlight follows the text: it starts on the first match.
    state.index = matches.length ? 0 : -1;

    var html = "";
    matches.forEach(function (tag, i) {
      html += '<li class="tag-search-item' + (i === state.index ? " is-active" : "") + '"' +
        ' id="' + esc(tagSearchOptionId(scope, i)) + '"' +
        ' role="option" aria-selected="' + (i === state.index ? "true" : "false") + '"' +
        ' data-tag-search-scope="' + esc(scope) + '"' +
        ' data-tag-search-tag="' + esc(tag.id) + '" data-tag-search-name="' + esc(tag.name) + '">' +
        esc(tag.name) + "</li>";
    });
    parts.list.innerHTML = html;
    // The list stays open while there is something to pick. It is also left
    // open when a pick emptied it, because the next keystroke re-filters it
    // anyway and a dropdown that disappears on every pick would force the
    // user to re-open it for each tag.
    var open = !!matches.length || opts.keepOpen;
    parts.list.hidden = !open;
    if (parts.input.setAttribute) {
      parts.input.setAttribute("aria-expanded", String(open));
    }
    // The highlighted option is what Enter would apply, so the input points
    // at it. When nothing is highlighted the reference is removed: a
    // dangling aria-activedescendant is worse than none at all.
    if (parts.input.setAttribute) {
      if (state.index >= 0) {
        parts.input.setAttribute("aria-activedescendant", tagSearchOptionId(scope, state.index));
      } else {
        parts.input.removeAttribute("aria-activedescendant");
      }
    }

    // The prompt offers to create the tag that was typed. It is only shown
    // when there is nothing to pick from the results.
    if (parts.prompt) {
      if (query && !matches.length) {
        parts.prompt.hidden = false;
        parts.prompt.innerHTML = 'Add <strong>' + esc(parts.input.value.trim()) + "</strong>";
      } else {
        parts.prompt.hidden = true;
        parts.prompt.innerHTML = "";
      }
    }
  }

  // tagSearchOptionId is the id of the nth result in a scope. The input's
  // aria-activedescendant points at it, so the two must be generated the
  // same way.
  function tagSearchOptionId(scope, index) {
    return "tag-search-opt-" + scope + "-" + index;
  }

  // moveTagSearch moves the highlight through the results, wrapping around.
  function moveTagSearch(scope, delta) {
    var state = tagSearchState[scope];
    if (!state || !state.matches.length) return;
    var n = state.matches.length;
    var index = state.index + delta;
    if (index < 0) index = n - 1;
    if (index >= n) index = 0;
    state.index = index;
    var parts = tagSearchScope(scope);
    if (!parts.list) return;
    var items = parts.list.querySelectorAll(".tag-search-item");
    for (var i = 0; i < items.length; i++) {
      var active = i === index;
      items[i].classList.toggle("is-active", active);
      items[i].setAttribute("aria-selected", String(active));
    }
    if (parts.input && parts.input.setAttribute) {
      parts.input.setAttribute("aria-activedescendant", tagSearchOptionId(scope, index));
    }
  }

  // commitTagSearch applies whatever the search field is pointing at: the
  // highlighted result, or — when nothing matched — a newly created tag.
  //
  // The results list is left open, so several tags can be applied in a row
  // from the keyboard as well as with a pointer.
  function commitTagSearch(scope, opts) {
    opts = opts || {};
    var parts = tagSearchScope(scope);
    if (!parts.input) return;
    var state = tagSearchState[scope];
    var typed = (parts.input.value || "").trim().toLowerCase();
    // A highlighted result wins over the typed text.
    if (state && state.index >= 0 && state.matches[state.index]) {
      var tag = state.matches[state.index];
      tickTag(scope, tag.id);
      parts.input.value = "";
      updateTagSearch(scope, { keepOpen: true, hideInbox: opts.hideInbox });
      return;
    }
    if (!typed) return;
    // Nothing matched: create the tag.
    createAndTickTag(scope, typed, opts);
  }

  // createAndTickTag creates a tag that does not exist yet and ticks it in a
  // picker. The tag is created through the tags API, so it becomes available
  // everywhere. The item itself is not written.
  function createAndTickTag(scope, name, opts) {
    opts = opts || {};
    if (name === INBOX_TAG && opts.hideInbox) {
      toast('"inbox" is the queue marker, not a label.', "error");
      return;
    }
    // The tags API rejects an empty name and names over 40 characters; the
    // same rule is applied here so the error is immediate.
    if (name.length > 40) { toast("Tag names must be at most 40 characters.", "error"); return; }
    var existing = (tagsList || []).filter(function (t) { return t.name === name; })[0];
    if (existing) {
      tickTag(scope, existing.id);
      var input = tagSearchScope(scope).input;
      if (input) input.value = "";
      updateTagSearch(scope, { keepOpen: true, hideInbox: opts.hideInbox });
      return;
    }
    if (typeof API.createTag !== "function") return;
    API.createTag(name).then(function (res) {
      if (!res.ok) { toast("Could not create the tag.", "error"); return; }
      adoptMutationToken(res);
      // Add it to the cache so every picker offers it from now on.
      var tag = res.data || { id: "", name: name };
      if (tag.id) tagsList = tagsList.concat([tag]);
      tickTag(scope, tag.id);
      var input = tagSearchScope(scope).input;
      if (input) input.value = "";
      updateTagSearch(scope, { keepOpen: true, hideInbox: opts.hideInbox });
      toast('Added "' + name + '".', "success");
    }).catch(function () { toast("Network error.", "error"); });
  }

  // tickTag checks a tag in a picker, without writing the item.
  function tickTag(scope, tagId) {
    if (!tagId) return;
    var container = document.getElementById("tag-picker-" + scope);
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
    setupInboxScrollObserver();
    syncFilterInputs();
    route();
    loadMediaTypes();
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
            // A 401 has already announced itself and started the redirect
            // before this callback ran, so handleUnauthorized is a no-op then —
            // exactly one navigation. Other failures (403, 500) keep the old
            // behaviour of returning to the sign-in page.
            handleUnauthorized();
          }
        }).catch(function () { /* ignore network errors at boot */ });
      }
    } catch (e) { /* ignore environments without fetch/API.me */ }
  }

  document.addEventListener("DOMContentLoaded", init);
})();