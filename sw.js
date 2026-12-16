/* Aqlani — offline service worker.
   Caches the app shell, the mushaf bundle (pages, surahs, tafsir, i'rab/corpus,
   tajwid, word glosses, search index, index/fihris) and, when the reader asks
   for it, the per-ayah recitation from EveryAyah.
   Same-origin mushaf files are keyed without their ?v= cache-buster so a
   downloaded file answers the app's versioned request. */
const VERSION = 'aqlani-v3';
const SHELL_CACHE = VERSION + '-shell';
const DATA_CACHE = VERSION + '-data';
const MEDIA_CACHE = VERSION + '-media';
const KEEP = [SHELL_CACHE, DATA_CACHE, MEDIA_CACHE];

const SHELL = [
  '/',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
  '/mushaf/index.json',
  '/mushaf/fihris.json',
  '/mushaf/credits.json',
  '/mushaf/fonts/AmiriQuran.woff2'
];

const MEDIA_HOSTS = ['everyayah.com', 'audio.qurancdn.com', 'verses.quran.com'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    await Promise.all(SHELL.map(async url => {
      try {
        const response = await fetch(new Request(url, { cache: 'reload' }));
        if (response && response.ok) await cache.put(keyFor(url), response);
      } catch (error) { /* a missing shell file must not block the install */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => !KEEP.includes(name)).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

function keyFor(url) {
  try {
    const parsed = new URL(url, self.location.href);
    if (parsed.origin === self.location.origin && (parsed.pathname.startsWith('/mushaf/') || parsed.pathname === '/index.html' || parsed.pathname === '/manifest.webmanifest' || /^\/icon-\d+\.png$/.test(parsed.pathname))) {
      parsed.search = '';
    }
    return parsed.href;
  } catch (error) { return String(url); }
}

const isMushafData = pathname => pathname.startsWith('/mushaf/');

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  if (url.origin === self.location.origin) {
    if (url.pathname === '/sw.js') return;
    if (isMushafData(url.pathname)) { event.respondWith(cacheFirst(request, DATA_CACHE)); return; }
    if (url.pathname === '/' || url.pathname === '/index.html' || request.mode === 'navigate') {
      event.respondWith(shellResponse(request)); return;
    }
    if (url.pathname === '/api/library') { event.respondWith(networkFirst(request, DATA_CACHE)); return; }
    if (/^\/(stories|collections|data|skill|api)\//.test(url.pathname)) { event.respondWith(networkFirst(request, DATA_CACHE)); return; }
    event.respondWith(staleWhileRevalidate(request, SHELL_CACHE));
    return;
  }

  if (MEDIA_HOSTS.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) {
    event.respondWith(mediaResponse(request));
  }
});

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const key = keyFor(request.url);
  const hit = await cache.match(key);
  if (hit) return hit;
  try {
    const response = await fetch(request);
    if (response && (response.ok || response.type === 'opaque')) await cache.put(key, response.clone());
    return response;
  } catch (error) {
    const shell = await caches.match('/');
    if (shell) return shell;
    return new Response('{"error":"offline"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
  }
}

async function shellResponse(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request, { cache: 'no-cache' });
    if (response && response.ok) await cache.put('/', response.clone());
    return response;
  } catch (error) {
    const hit = await cache.match('/');
    if (hit) return hit;
    return new Response('', { status: 503 });
  }
}

async function networkFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (response && response.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const hit = await cache.match(request);
    if (hit) return hit;
    throw error;
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const key = keyFor(request.url);
  const hit = await cache.match(key);
  const network = fetch(request).then(response => {
    if (response && response.ok) cache.put(key, response.clone());
    return response;
  }).catch(() => null);
  return hit || network || new Response('', { status: 503 });
}

async function mediaResponse(request) {
  const cache = await caches.open(MEDIA_CACHE);
  const hit = await cache.match(request.url);
  if (hit) return withRange(hit, request);
  try {
    const response = await fetch(request);
    if (response && response.ok && response.status === 200) await cache.put(request.url, response.clone());
    return response;
  } catch (error) {
    return new Response('', { status: 504 });
  }
}

async function withRange(response, request) {
  const range = request.headers.get('range');
  if (!range) return response;
  const buffer = await response.clone().arrayBuffer();
  const match = /bytes=(\d*)-(\d*)/.exec(range);
  if (!match) return response;
  const start = match[1] ? Number(match[1]) : 0;
  const end = match[2] ? Math.min(Number(match[2]), buffer.byteLength - 1) : buffer.byteLength - 1;
  if (start >= buffer.byteLength) return new Response('', { status: 416, headers: { 'Content-Range': 'bytes */' + buffer.byteLength } });
  const slice = buffer.slice(start, end + 1);
  return new Response(slice, {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': response.headers.get('content-type') || 'audio/mpeg',
      'Content-Range': `bytes ${start}-${end}/${buffer.byteLength}`,
      'Content-Length': String(slice.byteLength),
      'Accept-Ranges': 'bytes'
    }
  });
}

/* ---------- download jobs driven by the page ---------- */
const cancelled = new Set();

self.addEventListener('message', event => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];
  const reply = message => { if (port) port.postMessage(message); };
  if (data.type === 'PROBE') { event.waitUntil(probe(data.urls || []).then(hits => reply({ type: 'PROBE', id: data.id, hits }))); return; }
  if (data.type === 'CANCEL') { cancelled.add(data.id); reply({ type: 'CANCELED', id: data.id }); return; }
  if (data.type === 'CLEAR') { event.waitUntil(clearDownloads(data.keepShell !== false).then(() => reply({ type: 'CLEARED' }))); return; }
  if (data.type === 'DOWNLOAD') {
    event.waitUntil(runDownload(data, reply).catch(error => reply({ type: 'ERROR', id: data.id, message: String(error && error.message || error) })));
  }
});

async function probe(urls) {
  const out = [];
  for (const url of urls) {
    const key = keyFor(url);
    const cacheName = MEDIA_HOSTS.some(host => new URL(url, self.location.href).hostname.endsWith(host)) ? MEDIA_CACHE : (new URL(url, self.location.href).origin === self.location.origin && key.includes('/mushaf/') ? DATA_CACHE : SHELL_CACHE);
    const cache = await caches.open(cacheName);
    let hit = await cache.match(key);
    if (!hit) { const shell = await caches.open(SHELL_CACHE); hit = await shell.match(key); }
    out.push(Boolean(hit));
  }
  return out;
}

async function clearDownloads(keepShell) {
  if (!keepShell) await caches.delete(SHELL_CACHE);
  await caches.delete(DATA_CACHE);
  await caches.delete(MEDIA_CACHE);
}

async function runDownload(data, reply) {
  const id = data.id;
  const urls = Array.from(new Set(data.urls || []));
  const isMedia = data.cache === 'media';
  const cache = await caches.open(isMedia ? MEDIA_CACHE : DATA_CACHE);
  let done = 0, bytes = 0, failed = 0;
  let failedUrls = [];
  const total = urls.length;
  const send = force => reply({ type: 'PROGRESS', id, done, total, bytes, failed, force: Boolean(force) });
  send(true);

  const attempt = async url => {
    const key = keyFor(url);
    try {
      const already = await cache.match(key);
      if (already) return true;
      const request = new Request(url, { mode: isMedia ? 'cors' : 'same-origin', credentials: 'same-origin', cache: 'default' });
      const response = await fetch(request);
      if (!response || (!response.ok && response.type !== 'opaque')) throw new Error('HTTP ' + (response && response.status));
      const blob = await response.clone().blob();
      await cache.put(key, response);
      bytes += blob.size;
      return true;
    } catch (error) {
      return false;
    }
  };
  const pass = async (list, workers) => {
    const queue = list.slice();
    const retry = [];
    const worker = async () => {
      while (queue.length && !cancelled.has(id)) {
        const url = queue.shift();
        const ok = await attempt(url);
        if (!ok) { retry.push(url); failed += 1; failedUrls.push(url); }
        done += 1;
        if (done % 3 === 0 || done === total) send();
      }
    };
    await Promise.all(Array.from({ length: workers }, worker));
    return retry;
  };
  let retry = await pass(urls, 6);
  if (retry.length && !cancelled.has(id)) {
    /* one more try for whatever failed the first time, two at a time */
    failed = 0; failedUrls = [];
    retry = await pass(retry, 2);
  }
  if (cancelled.has(id)) { cancelled.delete(id); reply({ type: 'CANCELED', id, done, total }); return; }
  reply({ type: 'DONE', id, done, total, bytes, failed, failedUrls: failedUrls.slice(0, 20) });
}
