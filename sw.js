/* 隨手傳 PassIt — Service Worker
 * 1. 快取網頁本體，讓安裝後開啟更快（檔案傳輸本身仍需網路）
 * 2. 接收 Android「分享」選單送來的檔案（Web Share Target），暫存後交給頁面
 */
const APP_CACHE = "passit-app-v3";
const SHARE_CACHE = "passit-share";
const ASSETS = [
  "./", "./index.html", "./style.css", "./app.js", "./config.js",
  "./vendor/peerjs.min.js", "./vendor/qrcode.js", "./vendor/chart.umd.js",
  "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(APP_CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== APP_CACHE && k !== SHARE_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function handleShare(request) {
  const form = await request.formData();
  const cache = await caches.open(SHARE_CACHE);
  for (const key of await cache.keys()) await cache.delete(key);
  const files = form.getAll("files").filter((f) => f && f.size !== undefined);
  const meta = { text: [form.get("title"), form.get("text"), form.get("url")].filter(Boolean).join("\n"), files: [] };
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    await cache.put(`./shared/${i}`, new Response(f, { headers: { "Content-Type": f.type || "application/octet-stream" } }));
    meta.files.push({ name: f.name || `shared-${i}`, type: f.type || "application/octet-stream" });
  }
  await cache.put("./shared/meta", new Response(JSON.stringify(meta), { headers: { "Content-Type": "application/json" } }));
  return Response.redirect("./?shared=1", 303);
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === "POST" && url.pathname.endsWith("/share-target")) {
    e.respondWith(handleShare(e.request));
    return;
  }
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // 信令、STUN 等外部連線不經過快取
  // 網路優先：有網路時拿最新版並更新快取，離線時退回快取
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(APP_CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
