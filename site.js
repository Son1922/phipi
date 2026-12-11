/* phipi, version site : connexion Supabase et remplacement des services fournis par Claude.
   L'appli appelle window.claude.use('db' | 'user' | 'downloads' | 'sample') ; on lui rend les mêmes
   objets, branchés sur Supabase (table « docs ») et sur un téléchargement classique du navigateur. */
(function () {
  'use strict';
  var C = self.PHIPI || {};
  var sb = window.supabase.createClient(C.url, C.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'phipi-auth' },
  });
  var gone = false;
  function toLogin() {
    if (gone) return; gone = true;
    location.replace('index.html');
  }

  /* ---------- jeton transmis au service worker (qui sert les fichiers privés) ---------- */
  function worker() {
    if (!('serviceWorker' in navigator)) return Promise.resolve(null);
    if (navigator.serviceWorker.controller) return Promise.resolve(navigator.serviceWorker.controller);
    return navigator.serviceWorker.ready.then(function (r) { return r.active; });
  }
  var lastTok = '';
  function postTok(s) {
    if (!s || !s.access_token || s.access_token === lastTok) return;
    lastTok = s.access_token;
    worker().then(function (w) { if (w) w.postMessage({ type: 'token', token: s.access_token, exp: s.expires_at || 0 }); });
  }
  function fresh() {
    return sb.auth.getSession().then(function (r) {
      var s = r && r.data && r.data.session;
      if (s) { postTok(s); return s; }
      if (!r || !r.error) toLogin();   // pas de session : retour à la page de connexion
      return null;
    }, function () { return null; });
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', function (e) {
      if (e.data && e.data.type === 'need-token') { lastTok = ''; fresh(); }
    });
  }
  sb.auth.onAuthStateChange(function (ev, s) {
    if (s) postTok(s);
    if (ev === 'SIGNED_OUT') {
      worker().then(function (w) { if (w) w.postMessage({ type: 'logout' }); });
      toLogin();
    }
  });
  function waitSess() {   // hors ligne : on réessaie toutes les 5 s, sans renvoyer à la connexion
    return fresh().then(function (s) {
      return s || new Promise(function (r) { setTimeout(r, 5000); }).then(waitSess);
    });
  }
  var sessP = waitSess();

  /* ---------- base de données : même interface que celle de Claude ---------- */
  var T = 'docs', PAGE = 200;
  function err(e) {
    var x = new Error((e && e.message) || 'erreur de la base');
    x.code = (e && e.code) || 'db_error';
    return x;
  }
  function snap(id, d) {
    var has = d !== null && d !== undefined;
    return { id: id, exists: has, data: function () { return has ? d : undefined; } };
  }
  function listDocs(path, n) {
    return sessP.then(function () {
      var out = [];
      function page(from) {
        var to = Math.min(from + PAGE, n) - 1;
        return sb.from(T).select('id,data').eq('path', path).order('id').range(from, to).then(function (r) {
          if (r.error) throw err(r.error);
          var rows = r.data || [];
          rows.forEach(function (x) { out.push(snap(x.id, x.data)); });
          if (rows.length < to - from + 1 || out.length >= n) return out;
          return page(from + rows.length);
        });
      }
      return page(0).then(function (docs) { return { docs: docs, size: docs.length, empty: !docs.length }; });
    });
  }
  function docRef(path, id) {
    id = String(id);
    return {
      id: id,
      get: function () {
        return sessP.then(function () {
          return sb.from(T).select('data').eq('path', path).eq('id', id).maybeSingle();
        }).then(function (r) {
          if (r.error) throw err(r.error);
          return snap(id, r.data ? r.data.data : null);
        });
      },
      set: function (obj) {
        return sessP.then(function () {
          return sb.from(T).upsert({ path: path, id: id, data: obj }, { onConflict: 'path,id' });
        }).then(function (r) { if (r.error) throw err(r.error); });
      },
      delete: function () {
        return sessP.then(function () {
          return sb.from(T).delete().eq('path', path).eq('id', id);
        }).then(function (r) { if (r.error) throw err(r.error); });
      },
    };
  }
  function collection(path) {
    path = String(path);
    return {
      path: path,
      limit: function (n) { return { get: function () { return listDocs(path, Math.max(1, n | 0)); } }; },
      get: function () { return listDocs(path, 1000); },
      doc: function (id) { return docRef(path, id); },
    };
  }
  var db = { collection: collection };

  var user = {
    id: function () { return sessP.then(function (s) { return s.user.id; }); },
    can: function () { return Promise.resolve(true); },
  };

  /* ---------- téléchargements : un lien de téléchargement classique ---------- */
  var downloads = {
    save: function (o) {
      var data = o && o.data, name = (o && o.filename) || 'phipi';
      var blob = data instanceof Blob ? data
        : new Blob([data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? data : String(data == null ? '' : data)],
          { type: /\.json$/i.test(name) ? 'application/json' : /\.txt$/i.test(name) ? 'text/plain;charset=utf-8' : 'application/octet-stream' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name; a.style.display = 'none';
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
      return Promise.resolve({ status: 'saved' });
    },
  };

  window.claude = {
    use: function (cap) {
      if (cap === 'db') return sessP.then(function () { return db; });
      if (cap === 'user') return sessP.then(function () { return user; });
      if (cap === 'downloads') return Promise.resolve(downloads);
      var e = new Error('Service indisponible sur le site : ' + cap); e.code = 'not_granted';
      return Promise.reject(e);
    },
  };

  /* ---------- nouvelle version de phipi publiée : bandeau « Recharger » ---------- */
  var loadedAt = Date.parse(document.lastModified) || 0, updShown = false;
  function showUpdate() {
    if (updShown) return; updShown = true;
    var d = document.createElement('div');
    d.id = 'phipiUpdate'; d.setAttribute('role', 'status');
    d.style.cssText = 'position:fixed;z-index:70;left:50%;top:calc(env(safe-area-inset-top,0px) + 12px);transform:translateX(-50%);display:flex;gap:12px;align-items:center;'
      + 'background:var(--card,#15281f);color:var(--ink,#e8f5ee);border:1px solid var(--rule-2,#2f5343);border-left:5px solid var(--accent,#7fd6a8);border-radius:10px;'
      + 'box-shadow:0 18px 40px -18px rgba(0,0,0,.8);padding:10px 12px 10px 16px;font:500 14px/1.35 var(--f-ui,system-ui,sans-serif);max-width:calc(100vw - 24px);';
    var t = document.createElement('span'); t.textContent = 'Une nouvelle version de phipi est en ligne.';
    var b = document.createElement('button'); b.type = 'button'; b.textContent = 'Recharger';
    b.style.cssText = 'border:0;border-radius:8px;padding:7px 12px;cursor:pointer;font:inherit;font-weight:600;background:var(--accent,#7fd6a8);color:var(--on-accent,#0c1a15);white-space:nowrap;';
    b.onclick = function () { location.reload(); };
    d.appendChild(t); d.appendChild(b); document.body.appendChild(d);
  }
  function checkUpdate() {
    if (updShown || !loadedAt || document.visibilityState === 'hidden') return;
    sb.auth.getSession().then(function (r) {
      var s = r && r.data && r.data.session; if (!s) return;
      var url = C.url + '/storage/v1/object/authenticated/' + C.bucket + '/app.html';
      var h = { apikey: C.key, Authorization: 'Bearer ' + s.access_token };
      return fetch(url, { method: 'HEAD', cache: 'no-store', headers: h })
        .then(function (res) { return res.ok ? res : fetch(url, { cache: 'no-store', headers: Object.assign({ Range: 'bytes=0-0' }, h) }); })
        .then(function (res) {
          var lm = Date.parse(res.headers.get('last-modified') || '');
          if (res.ok && lm && lm > loadedAt + 2000) showUpdate();
        });
    }).catch(function () {});
  }
  setTimeout(checkUpdate, 20000);
  setInterval(checkUpdate, 5 * 60000);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') checkUpdate(); });

  /* ---------- compte (réglages de l'appli) ---------- */
  window.phipiSite = {
    email: function () { return sessP.then(function (s) { return (s.user && s.user.email) || ''; }); },
    signOut: function () { return sb.auth.signOut().finally(toLogin); },
  };
})();
