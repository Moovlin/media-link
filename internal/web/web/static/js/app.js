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

  var state = {
    q: "",
    types: [],
    statuses: [],
    minRating: "",
    maxRating: "",
    sort: "created_at",
    order: "desc",
    cursor: "",
    limit: 20,
    tag: ""
  };
  var editing = null;
  var deletingId = null;
  var tagsList = [];
  var loadMoreCursor = null;
  var principal = null;

  // ---- helpers ----
  function esc(s) {
    if (s === undefined || s === null) return "";
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function val(id) { return document.getElementById(id).value; }
  function multi(id) {
    return Array.from(document.querySelectorAll("#" + id + " option:checked")).map(function (o) { return o.value; });
  }
  // Chips use aria-pressed to mark the currently-selected values.
  function pressed(id) {
    return Array.from(document.querySelectorAll("[data-filter='" + id + "'][aria-pressed='true']"))
      .map(function (c) { return c.getAttribute("data-value"); });
  }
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
    if (!c) { c = document.createElement("div"); c.id = "toast-container"; document.body.appendChild(c); }
    c.appendChild(t);
    setTimeout(function () {
      t.style.transition = "opacity .3s";
      t.style.opacity = "0";
      setTimeout(function () { t.remove(); }, 300);
    }, 4000);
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

  // ---- init ----
  function bindEvents() {
    var f = document.getElementById("filter-form");
    if (f) {
      ["f-q", "f-min-rating", "f-max-rating", "f-sort", "f-order"].forEach(function (id) {
        var el = document.getElementById(id);
        if (el) el.addEventListener("change", applyFilters);
      });
      // Type / status filters are multi-select chips: clicking a chip toggles it.
      document.querySelectorAll(".chip-group .chip").forEach(function (chip) {
        chip.addEventListener("click", function () {
          var pressed = chip.getAttribute("aria-pressed") === "true";
          chip.setAttribute("aria-pressed", pressed ? "false" : "true");
          applyFilters();
        });
      });
    }
    document.getElementById("f-apply") && document
      .getElementById("f-apply").addEventListener("click", applyFilters);
    document.getElementById("new-item") && document
      .getElementById("new-item").addEventListener("click", openCreate);
    document.getElementById("new-tag") && document
      .getElementById("new-tag").addEventListener("click", function () { openTagModal(""); });
    document.getElementById("load-more") && document
      .getElementById("load-more").addEventListener("click", loadMore);
    document.getElementById("create-form") && document
      .getElementById("create-form").addEventListener("submit", function (e) { e.preventDefault(); saveCreate(); });
    document.getElementById("edit-form") && document
      .getElementById("edit-form").addEventListener("submit", function (e) { e.preventDefault(); saveEdit(); });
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
    document.addEventListener("click", function (e) {
      var closer = e.target.closest ? e.target.closest("[data-close]") : null;
      if (closer) {
        var target = closer.getAttribute("data-close");
        if (target) hide(target);
      }
      if (e.target.classList && e.target.classList.contains("modal-overlay")) {
        hide(e.target.id);
      }
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") { document.querySelectorAll(".modal-overlay:not([hidden])").forEach(hide); }
    });
    window.addEventListener("popstate", route);
  }

  function hide(id) {
    var el = document.getElementById(id);
    if (el) el.hidden = true;
  }

  // ---- routing ----
  // stripBase removes the UI base path (e.g. "/app") so routing works under
  // subpath deployment; navigate pushes a new history entry at the prefixed
  // URL and re-runs the router.
  function stripBase(p) {
    if (!BASE) return p;
    if (p === BASE || p.indexOf(BASE + "/") === 0) {
      return p.slice(BASE.length);
    }
    return p;
  }

  function navigate(path) {
    path = path.replace(/^\//, "");
    var target = BASE ? BASE + "/" + path : path;
    history.pushState({}, "", target);
    route();
  }

  // The sign-in page is rendered entirely by the server (session.html); there is
  // no client-side markup to build here, so this is a no-op that simply keeps the
  // router complete.
  function renderSession() {}

  function route() {
    var path = stripBase(location.pathname);
    if (path === "/session") { renderSession(); return; }
    if (path === "/tags") { renderTags(); return; }
    if (path === "/stats") { renderStats(); return; }
    var m = /^\/item\/([^/?#]+)$/.exec(path);
    if (m) { renderItem(m[1]); return; }
    renderList();
  }

  function renderPrincipal() {
    var el = document.querySelector(".auth");
    if (!el) return;
    if (principal && principal.subject) {
      el.innerHTML = "Signed in as <strong class=\"subject\">" + esc(principal.subject) +
        "</strong> <span style=\"color:var(--muted);font-size:.8rem\">" + esc(principal.source || "token") + "</span>";
    } else if (principal) {
      el.innerHTML = esc(principal.source || "anonymous");
    } else if (MEDIA_LINK.ShowSignIn) {
      el.innerHTML = '<a class="btn btn-small" href="' + BASE + '/session">Sign in</a>';
    }
  }

  // ---- list ----
  function applyFilters() {
    state.q = val("f-q").trim();
    state.types = pressed("type");
    state.statuses = pressed("status");
    state.minRating = val("f-min-rating").trim();
    state.maxRating = val("f-max-rating").trim();
    state.sort = val("f-sort");
    state.order = val("f-order");
    state.cursor = "";
    renderList();
  }

  // Filters are chip toggles (aria-pressed) and live sort/rating inputs rendered
  // by the server; there are no <select id="f-type"/#f-status> to write back to,
  // so this only restores the text/number/sort inputs on load.
  function syncFilterInputs() {
    setVal("f-q", state.q);
    setVal("f-min-rating", state.minRating);
    setVal("f-max-rating", state.maxRating);
    setVal("f-sort", state.sort);
    setVal("f-order", state.order);
  }

  function renderList() {
    var el = document.getElementById("items");
    if (!el) return;
    API.listItems(state).then(function (res) {
      if (!res.ok) { toast("Failed to load items.", "error"); return; }
      var html = "";
      res.data.items.forEach(function (item) { html += renderCard(item); });
      el.innerHTML = html || '<p class="empty">No items yet. Create your first one!</p>';
      loadMoreCursor = res.data.cursor;
      var lm = document.getElementById("load-more");
      lm.style.display = !loadMoreCursor ? "none" : "";
    }).catch(function () { toast("Network error.", "error"); });
  }

  function renderCard(item) {
    var tags = (item.tag_ids || []).map(function (id) {
      var name = (tagsList || []).filter(function (t) { return t.id === id; })[0];
      return name ? name.name : id;
    });
    var parts = [
      item.thumbnail_url ? '<img class="thumbnail" src="' + esc(item.thumbnail_url) + '" alt="">': "",
      '<h3><a href="' + BASE + '/item/' + esc(item.id) + '">' + esc(item.title) + '</a></h3>',
      '<div class="meta"><div class="row">' +
      '<span class="badge ' + esc(badgeClass(item.status)) + '">' + esc(item.status) + '</span>' +
      starsHTML(item.rating) +
      '<span class="muted">' + esc(item.created_at) + '</span>' +
      "</div></div>" +
      (tags.length ? '<div class="row tags">' + tags.map(function (t) {
        return '<span class="chip" data-tag="' + esc(t) + '" title="Filter by tag">' + esc(t) + '</span>';
      }).join("") + "</div>" : "") +
      '<div class="url"><a href="' + esc(item.url) + '" target="_blank" rel="noopener">' + esc(item.url) + '</a></div>',
      item.description ? '<div class="description">' + esc(item.description) + "</div>" : "",
      '<div class="item-actions">' +
      '<button class="btn btn-small" data-action="edit" data-id="' + esc(item.id) +
        '" data-json=' + JSON.stringify(item) + '>Edit</button>' +
      '<button class="btn btn-small" data-action="delete" data-id="' + esc(item.id) + '>Delete</button>' +
      (META_FETCH ? '<button class="btn btn-small" data-action="fetch" data-id="' + esc(item.id) +
        '" data-json=' + JSON.stringify(item) + '>Fetch</button>' : "") +
      "</div>"
    ];
    return parts.filter(Boolean).join("");
  }

  function wireCardActions() { /* delegation handles clicks on #items */ }

  function loadMore() {
    if (loadMoreCursor) {
      state.cursor = loadMoreCursor;
      renderList();
    }
  }

  // ---- item ----
  function renderItem(id) {
    API.getItem(id).then(function (res) {
      if (!res.ok) { toast("Item not found.", "error"); navigate("/"); return; }
      var item = res.data;
      var el = document.getElementById("item-view");
      el.innerHTML = renderDetail(item);
    }).catch(function () { toast("Network error.", "error"); });
  }

  function renderDetail(item) {
    var tags = (item.tag_ids || []).map(function (id) {
      var name = (tagsList || []).filter(function (t) { return t.id === id; })[0];
      return name ? name.name : id;
    });
    var md = item.metadata || {};
    var chip = tags.map(function (t) { return '<span class="chip">' + esc(t) + '</span>'; }).join("");
    return '<div class="item-detail">' +
      '<div class="item-main">' +
      '<h1 class="item-title">' + esc(item.title) + '</h1>' +
      '<p class="url"><a href="' + esc(item.url) + '" target="_blank" rel="noopener">' + esc(item.url) + '</a></p>' +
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
      '<button type="button" class="btn" data-action="edit" data-json=' + JSON.stringify(item) + '>Edit</button>' +
      (META_FETCH ? '<button type="button" class="btn" data-action="fetch" data-json=' + JSON.stringify(item) + '>Fetch metadata</button>' : "") +
      '<button type="button" class="btn danger" data-action="delete" data-id="' + esc(item.id) + '>Delete</button>' +
      '</div>' +
      '</aside>' +
      '</div>';
  }

  function fetchMetadataForItem(item) {
    if (!META_FETCH) return;
    API.fetchMetadata({ url: item.url }).then(function (res) {
      if (res.ok) { toast("Metadata updated.", "success"); renderItem(item.id); }
      else toast(res.text || "Fetch failed.", "error");
    }).catch(function () { toast("Fetch failed.", "error"); });
  }

  function openCreate() {
    var el = document.getElementById("create-modal");
    if (el) el.hidden = false;
    setVal("c-title", "");
    setVal("c-url", "");
    setVal("c-media-type", "other");
    setVal("c-status", "planned");
    setVal("c-rating", "");
    setVal("c-tags", "");
    setVal("c-notes", "");
    setVal("c-description", "");
    setVal("c-metadata", "");
    document.getElementById("c-title").focus();
  }

  function saveCreate() {
    var body = {
      title: val("c-title").trim(),
      url: val("c-url").trim(),
      media_type: val("c-media-type").trim() || "other",
      status: val("c-status") || "planned",
      rating: val("c-rating").trim() === "" ? null : parseInt(val("c-rating"), 10),
      notes: val("c-notes"),
      description: val("c-description"),
      tags: val("c-tags").split(",").map(function (t) { return t.trim().toLowerCase(); }).filter(Boolean),
      metadata: {}
    };
    API.createItem(body).then(function (res) {
      if (!res.ok) { toast("Could not create item.", "error"); return; }
      hide("create-modal");
      toast("Item created.", "success");
      state.cursor = "";
      renderList();
    }).catch(function () { toast("Network error.", "error"); });
  }

  function openEdit(item) {
    editing = item;
    setVal("e-title", item.title);
    setVal("e-url", item.url);
    setVal("e-media-type", item.media_type);
    setVal("e-status", item.status);
    setVal("e-rating", item.rating ? String(item.rating) : "");
    setVal("e-notes", item.notes);
    setVal("e-description", item.description);
    setVal("e-metadata", JSON.stringify(item.metadata || {}, null, 2));
    renderTagPicker(item.tag_ids || []);
    var editEl = document.getElementById("edit-modal");
    if (editEl) editEl.hidden = false;
  }

  function renderTagPicker(tagIds) {
    var el = document.getElementById("e-tags");
    var html = "";
    tagIds.forEach(function (id) {
      var name = (tagsList || []).filter(function (t) { return t.id === id; })[0];
      html += '<label class="chip"><input type="checkbox" value="' + esc(id) + '">' +
        (name ? esc(name.name) : "?") + "</label>";
    });
    el.innerHTML = html || '<span class="muted">No tags</span>';
  }

  function saveEdit() {
    var rating = val("e-rating").trim();
    var metaText = val("e-metadata").trim();
    var body = {
      title: val("e-title").trim(),
      url: val("e-url").trim(),
      media_type: val("e-media-type").trim() || "other",
      status: val("e-status") || "planned",
      rating: rating === "" ? null : parseInt(rating, 10),
      notes: val("e-notes"),
      description: val("e-description"),
      tags: multi("e-tags"),
      metadata: metaText ? JSON.parse(metaText) : null
    };
    API.patchItem(editing.id, body).then(function (res) {
      if (!res.ok) { toast("Could not save item.", "error"); return; }
      hide("edit-modal");
      toast("Item saved.", "success");
      if (location.pathname === "/item/" + editing.id) { renderItem(editing.id); }
      renderList();
    }).catch(function () { toast("Network error.", "error"); });
  }

  function openDelete(id) {
    deletingId = id;
    document.getElementById("delete-id").value = id;
    document.getElementById("delete-target").textContent =
      (tagsList || []).filter(function (t) { return t.id === id; })[0].name || id;
    var deleteEl = document.getElementById("delete-modal");
    if (deleteEl) deleteEl.hidden = false;
  }

  function confirmDelete() {
    if (deletingId) {
      API.deleteItem(deletingId).then(function (res) {
        if (!res.ok) { toast("Could not delete item.", "error"); return; }
        toast("Item deleted.", "success");
        if (location.pathname === "/item/" + deletingId) { navigate("/"); }
        renderList();
      }).catch(function () { toast("Network error.", "error"); });
    }
  }

  // ---- tags ----
  function renderTags() {
    var el = document.getElementById("tags-body");
    if (!el) return;
    API.listTags().then(function (res) {
      if (!res.ok) { toast("Failed to load tags.", "error"); return; }
      var html = "";
      res.data.forEach(function (t) {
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
    }).catch(function () { toast("Network error.", "error"); });
  }

  function renameTagRow(id) {
    openTagModal(id);
  }

  function deleteTagRow(id) {
    API.deleteTag(id).then(function (res) {
      if (!res.ok) { toast("Could not delete tag.", "error"); return; }
      toast("Tag deleted.", "success");
      renderTags();
    }).catch(function () { toast("Network error.", "error"); });
  }

  function saveTag() {
    var name = val("tag-name").trim();
    var id = document.getElementById("tag-id").value;
    if (!name) { toast("Tag name required.", "error"); return; }
    if (id) {
      API.renameTag(id, name).then(function (res) {
        if (!res.ok) { toast("Could not rename tag.", "error"); return; }
        hide("tag-modal");
        renderTags();
      });
    } else {
      API.createTag(name).then(function (res) {
        if (!res.ok) { toast("Could not create tag.", "error"); return; }
        hide("tag-modal");
        renderTags();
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
        location.replace(location.pathname === "/session" ? (BASE ? BASE + "/" : "/") : location.pathname);
      } else {
        localStorage.removeItem("medialink-token");
        toast("That token is invalid or revoked.", "error");
      }
    }).catch(function () { toast("Network error.", "error"); });
  }

  // ---- boot ----
  function init() {
    bindEvents();
    syncFilterInputs();
    route();
    var t = window.MediaLinkToken();
    if (t) {
      API.me().then(function (res) {
        if (res.ok) {
          principal = res.data;
          renderPrincipal();
        } else {
          localStorage.removeItem("medialink-token");
          toast("Your saved token is no longer valid.", "error");
        }
      }).catch(function () { /* ignore network errors at boot */ });
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
