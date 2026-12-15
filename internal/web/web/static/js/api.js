/* Media Link API client. Talks to the JSON API using the token stored in
   localStorage. Every request is prefixed with the configured API base and
   carries the bearer token for the current session.

   A 401 from any endpoint is announced on window as "medialink:unauthorized"
   instead of being handled here: this file knows about auth headers and the
   API base, not about pages or routes. app.js owns what the announcement
   means (sending the user to the sign-in page).

   Endpoints:
     GET    /me
     GET    /items
     POST   /items
     GET    /items/{id}
     PUT    /items/{id}
     PATCH  /items/{id}
     DELETE /items/{id}
     GET    /items/{id}/tag-suggestions
     GET    /tag-suggestions?url=...&type=...
     GET    /tags
     POST   /tags
     PATCH  /tags/{id}
     DELETE /tags/{id}
     GET    /feeds
     POST   /feeds
     PATCH  /feeds/{id}
     DELETE /feeds/{id}
     POST   /feeds/{id}/refresh
     GET    /queue?include_consumed=true
     POST   /queue
     POST   /queue/next
     PATCH  /queue/{id}
     DELETE /queue/{id}
     POST   /queue/{id}/restore
     POST   /metadata/fetch
     GET    /stats
     GET    /changes */
(function () {
  var STORAGE_KEY = "medialink-token";
  var MEDIA_LINK = window.MediaLink || {};
  var API_BASE = MEDIA_LINK.APIBase || "";
  var BASE_PATH = MEDIA_LINK.UIBase || "";

  function token() {
    return localStorage.getItem(STORAGE_KEY) || "";
  }

  function apiPath(path) {
    // API_BASE already includes the UI base path, so don't prepend BASE_PATH
    // again (that doubled the prefix and broke requests under a subpath).
    return API_BASE + path;
  }

  async function request(path, opts) {
    opts = opts || {};
    var method = opts.method || "GET";
    var headers = Object.assign({}, opts.headers);
    var body = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    var t = token();
    if (t) {
      headers["Authorization"] = "Bearer " + t;
    }
    var res = await fetch(apiPath(path), {
      method: method,
      headers: headers,
      body: body,
      // Same-origin by default; set explicitly so the OIDC session cookie is
      // always sent when no ml_ token is stored in localStorage.
      credentials: "same-origin",
    });
    var ct = res.headers.get("content-type") || "";
    var text = await res.text();
    var data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (e) {
        /* non-JSON response; leave data null */
      }
    }
    // A 401 proves the session behind this request is gone — a revoked token
    // and an expired OIDC cookie look identical from here — and several calls
    // can discover it at once. Announce it on window and let the UI decide
    // what that means. Fired before the promise resolves, so the caller never
    // renders a response the redirect has already invalidated.
    if (res.status === 401) {
      try {
        window.dispatchEvent(new CustomEvent("medialink:unauthorized", {
          bubbles: true,
          detail: { status: 401, path: path },
        }));
      } catch (e) {
        /* no CustomEvent here: there is no UI listening either */
      }
    }
    // Successful mutations stamp the change token of the state they wrote, so
    // the caller can update its cross-tab polling baseline without asking again.
    // Deletes answer 204 with no body, which is why it is a header.
    var stamped = res.headers.get("x-change-token") || "";
    return { ok: res.ok, status: res.status, data: data, text: text, changeToken: stamped };
  }

  window.MediaLinkAPI = {
    me: function () {
      return request("/me");
    },
    listItems: function (params) {
      params = params || {};
      var q = new URLSearchParams();
      var self = this;
      Object.keys(params).forEach(function (k) {
        var v = params[k];
        if (v === undefined || v === null || v === "") {
          return;
        }
        var param = k;
        if (k === "types") param = "type";
        else if (k === "statuses") param = "status";
        else if (k === "tags") param = "tag";

        if (Array.isArray(v)) {
          if (v.length) q.set(param, v.join(","));
        } else {
          q.set(param, v);
        }
      });
      return request("/items?" + q.toString());
    },
    getItem: function (id) {
      return request("/items/" + encodeURIComponent(id));
    },
    createItem: function (body) {
      return request("/items", { method: "POST", body: body });
    },
    replaceItem: function (id, body) {
      return request("/items/" + encodeURIComponent(id), { method: "PUT", body: body });
    },
    patchItem: function (id, body) {
      return request("/items/" + encodeURIComponent(id), { method: "PATCH", body: body });
    },
    deleteItem: function (id) {
      return request("/items/" + encodeURIComponent(id), { method: "DELETE" });
    },
    itemTagSuggestions: function (id) {
      return request("/items/" + encodeURIComponent(id) + "/tag-suggestions");
    },
    tagSuggestions: function (params) {
      params = params || {};
      var q = new URLSearchParams();
      if (params.url) q.set("url", params.url);
      if (params.type) q.set("type", params.type);
      return request("/tag-suggestions?" + q.toString());
    },
    listTags: function () {
      return request("/tags");
    },
    createTag: function (name) {
      return request("/tags", { method: "POST", body: { name: name } });
    },
    renameTag: function (id, name) {
      return request("/tags/" + encodeURIComponent(id), { method: "PATCH", body: { name: name } });
    },
    deleteTag: function (id) {
      return request("/tags/" + encodeURIComponent(id), { method: "DELETE" });
    },
    listFeeds: function () {
      return request("/feeds");
    },
    createFeed: function (body) {
      return request("/feeds", { method: "POST", body: body });
    },
    updateFeed: function (id, body) {
      return request("/feeds/" + encodeURIComponent(id), { method: "PATCH", body: body });
    },
    deleteFeed: function (id) {
      return request("/feeds/" + encodeURIComponent(id), { method: "DELETE" });
    },
    refreshFeed: function (id) {
      return request("/feeds/" + encodeURIComponent(id) + "/refresh", { method: "POST" });
    },
    // The watch queue. listQueue asks for the consumed entries only when the
    // caller wants the history; without the flag the server returns the active
    // entries in playing order.
    listQueue: function (includeConsumed) {
      return request("/queue" + (includeConsumed ? "?include_consumed=true" : ""));
    },
    createQueueEntry: function (itemId) {
      return request("/queue", { method: "POST", body: { item_id: itemId } });
    },
    nextQueueEntry: function () {
      return request("/queue/next", { method: "POST" });
    },
    reorderQueueEntry: function (id, position) {
      return request("/queue/" + encodeURIComponent(id), { method: "PATCH", body: { position: position } });
    },
    deleteQueueEntry: function (id) {
      return request("/queue/" + encodeURIComponent(id), { method: "DELETE" });
    },
    restoreQueueEntry: function (id) {
      return request("/queue/" + encodeURIComponent(id) + "/restore", { method: "POST" });
    },
    fetchMetadata: function (body) {
      return request("/metadata/fetch", { method: "POST", body: body });
    },
    // stats takes the same filter object listItems does (q, statuses, types,
    // tag, min_rating, max_rating) and maps the plural keys to the same wire
    // names. An unfiltered call sends no query string at all, so the Stats
    // page still asks for the whole-library stats.
    stats: function (filters) {
      filters = filters || {};
      var q = new URLSearchParams();
      Object.keys(filters).forEach(function (k) {
        var v = filters[k];
        if (v === undefined || v === null || v === "") {
          return;
        }
        var param = k;
        if (k === "types") param = "type";
        else if (k === "statuses") param = "status";
        else if (k === "tags") param = "tag";
        if (Array.isArray(v)) {
          if (v.length) q.set(param, v.join(","));
        } else {
          q.set(param, v);
        }
      });
      var qs = q.toString();
      return request("/stats" + (qs ? "?" + qs : ""));
    },
    // The cross-tab sync ping: {"token": "..."} changes whenever any item or
    // tag is written anywhere.
    changes: function () {
      return request("/changes");
    },
  };

  window.MediaLinkToken = function () {
    return token();
  };
})();
