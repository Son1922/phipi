/* phipi, version site : service worker.
   Les fichiers de l'appli (app.html, paquets, images, audio) sont dans un espace de stockage Supabase privé.
   Ce worker les sert à la page comme s'ils étaient sur le site, mais seulement avec le jeton d'un membre connecté :
   sans connexion, rien n'est lisible. Les fichiers publics (page de connexion, scripts) passent sans lui. */
importScripts('config.js');
const C = self.PHIPI;
const PUBLIC = new Set(['', 'index.html', '404.html', 'sw.js', 'site.js', 'config.js', 'supabase.js', 'icon.png',
  'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png',   // l'appli installable (ordinateur, téléphone)
  'arcanes.html', 'arcanes.webmanifest', 'arcanes-192.png', 'arcanes-512.png', 'arcanes-maskable-512.png', 'arcanes-touch.png', 'arcanes-favicon.png',   // les Arcanes (PDF)
  'pdfjs/pdf.min.js', 'pdfjs/pdf.worker.min.js', 'pdfjs/LICENSE', 'compte.html']);
const TYPES = {
  html: 'text/html; charset=utf-8', json: 'application/json', js: 'text/javascript', css: 'text/css',
  webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav', pdf: 'application/pdf',
  gz: 'application/gzip', txt: 'text/plain; charset=utf-8', zip: 'application/zip',
};

/* ---------- jeton du membre connecté (envoyé par les pages, gardé aussi dans IndexedDB) ---------- */
let tok = null, exp = 0, loaded = false;
const waiters = [];
function kv(mode, fn) {
  return new Promise((res, rej) => {
    const rq = indexedDB.open('phipi-sw', 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore('kv');
    rq.onerror = () => rej(rq.error);
    rq.onsuccess = () => {
      const t = rq.result.transaction('kv', mode), st = t.objectStore('kv'), r = fn(st);
      t.oncomplete = () => { res(r && r.result); rq.result.close(); };
      t.onerror = () => rej(t.error);
    };
  });
}
async function loadTok() {
  if (loaded) return; loaded = true;
  try { const v = await kv('readonly', s => s.get('tok')); if (v && !tok) { tok = v.t; exp = v.e; } } catch (e) { /* rien */ }
}
async function setTok(t, e) {
  tok = t || null; exp = e || 0; loaded = true;
  try { await kv('readwrite', s => s.put(tok ? { t: tok, e: exp } : null, 'tok')); } catch (_) { /* rien */ }
  waiters.splice(0).forEach(f => f());
}
const valid = marginS => !!tok && exp * 1000 > Date.now() + marginS * 1000;
async function askToken() {   // demande aux pages ouvertes un jeton à jour (elles le rafraîchissent)
  const wait = new Promise(r => { waiters.push(r); setTimeout(r, 8000); });
  const cl = await self.clients.matchAll({ type: 'window' });
  cl.forEach(c => c.postMessage({ type: 'need-token' }));
  await wait;
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  await self.clients.claim();
  // nouvelle version du site : les pages de l'appli restées ouvertes (même une ancienne version de phipi) se rechargent,
  // pour qu'aucun appareil ne garde une vieille version qui renverrait d'anciennes données (photo de profil…)
  const scope = new URL(self.registration.scope).pathname;
  for (const c of await self.clients.matchAll({ type: 'window' })) {
    try {
      const rel = new URL(c.url).pathname.slice(scope.length);
      if (rel === 'app.html' || rel === 'app') await c.navigate(c.url);
    } catch (_) { /* rien */ }
  }
})()));
self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.type === 'token') e.waitUntil(setTok(d.token, d.exp).then(() => { if (e.ports && e.ports[0]) e.ports[0].postMessage('ok'); }));
  else if (d.type === 'logout') e.waitUntil(setTok(null, 0).then(() => { recent.clear(); }));
});

/* ---------- service des fichiers privés ---------- */
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url), scope = new URL(self.registration.scope);
  if (u.origin !== scope.origin || !u.pathname.startsWith(scope.pathname)) return;
  let rel;
  try { rel = decodeURIComponent(u.pathname.slice(scope.pathname.length)); } catch (_) { return; }
  if (rel === 'app') rel = 'app.html';   // adresse « jolie » sans .html (certains hébergeurs la produisent)
  if (PUBLIC.has(rel) || rel.startsWith('.')) return;
  e.respondWith(serve(req, rel));
});

const recent = new Map();   // derniers sons et images lus : évite de les retélécharger à chaque requête partielle
function remember(rel, blob) {
  recent.delete(rel); recent.set(rel, blob);
  while (recent.size > 8) recent.delete(recent.keys().next().value);
}
const toLogin = rel => Response.redirect(new URL('index.html?next=' + encodeURIComponent(rel), self.registration.scope).href, 302);

async function download(req, rel) {
  const url = C.url + '/storage/v1/object/authenticated/' + C.bucket + '/' + rel.split('/').map(encodeURIComponent).join('/');
  return fetch(url, {
    headers: { apikey: C.key, Authorization: 'Bearer ' + tok },
    cache: req.cache === 'no-cache' || req.cache === 'reload' || req.mode === 'navigate' ? 'no-cache' : 'default',
  });
}
async function serve(req, rel) {
  await loadTok();
  const nav = req.mode === 'navigate';
  const range = req.headers.get('range');
  if (range && recent.has(rel)) return ranged(recent.get(rel), range, rel);
  if (!valid(nav ? 120 : 15)) {
    if (nav) return toLogin(rel);
    await askToken();
    if (!valid(5)) return new Response('Connexion nécessaire', { status: 401 });
  }
  let r;
  try {
    r = await download(req, rel);
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      const body = await r.clone().text();
      if (/jwt|token|unauthori[sz]ed|signature/i.test(body) && !/not.?found/i.test(body)) {   // jeton refusé : on en redemande un
        if (nav) { tok = null; return toLogin(rel); }
        tok = null; await askToken();
        if (valid(5)) r = await download(req, rel);
      }
    }
  } catch (err) {
    return new Response('Fichier inaccessible (hors ligne ?)', { status: 503 });
  }
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    const missing = r.status === 404 || /not.?found/i.test(body);
    return new Response(missing ? 'Fichier introuvable : ' + rel : 'Erreur ' + r.status, { status: missing ? 404 : r.status >= 400 ? r.status : 502 });
  }
  const ext = (rel.split('.').pop() || '').toLowerCase();
  const type = TYPES[ext] || r.headers.get('content-type') || 'application/octet-stream';
  if (range || /^(mp3|m4a|ogg|wav)$/.test(ext)) {   // sons : réponse complète gardée en mémoire, découpée à la demande
    const blob = new Blob([await r.arrayBuffer()], { type });
    remember(rel, blob);
    return range ? ranged(blob, range, rel) : new Response(blob, { status: 200, headers: { 'content-type': type, 'content-length': String(blob.size), 'accept-ranges': 'bytes' } });
  }
  const h = new Headers({ 'content-type': type });
  const lm = r.headers.get('last-modified'); if (lm) h.set('last-modified', lm);
  h.set('cache-control', ext === 'html' ? 'no-cache' : 'private, max-age=300');
  return new Response(r.body, { status: 200, headers: h });
}
function ranged(blob, range, rel) {
  const m = /bytes=(\d*)-(\d*)/.exec(range || ''), size = blob.size;
  let start = 0, end = size - 1;
  if (m) {
    if (m[1] === '' && m[2] !== '') start = Math.max(0, size - +m[2]);
    else { start = +m[1] || 0; if (m[2] !== '') end = Math.min(+m[2], size - 1); }
  }
  if (start >= size) return new Response('', { status: 416, headers: { 'content-range': 'bytes */' + size } });
  const part = blob.slice(start, end + 1, blob.type);
  return new Response(part, {
    status: 206,
    headers: { 'content-type': blob.type, 'content-length': String(part.size), 'content-range': 'bytes ' + start + '-' + end + '/' + size, 'accept-ranges': 'bytes' },
  });
}
