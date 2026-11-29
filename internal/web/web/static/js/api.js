/* Media Link API client. Talks to the JSON API using the token stored in
   localStorage. Every request is prefixed with the configured API base and
   carries the bearer token for the current session.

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
    fetchMetadata: function (body) {
      return request("/metadata/fetch", { method: "POST", body: body });
    },
    stats: function () {
      return request("/stats");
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
