const CACHE_NAME = "vocaquest-shell-v7";

const CORE_SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./styles/main.css",
  "./styles/fonts/baloo2-latin-var.woff2",
  "./icons/icon.svg",
  "./data/sample_vocab.csv",
  "./src/main.js",
  "./src/themeInit.js",
  "./src/models/types.js",
  "./src/core/csvImporter.js",
  "./src/core/stageEngine.js",
  "./src/core/speechService.js",
  "./src/core/hiddenAuth.js",
  "./src/storage/db.js",
  "./src/ui/stageMapView.js",
  "./src/ui/flashcardView.js",
  "./src/ui/quizView.js",
  "./src/ui/hiddenMenuView.js",
];

const OPTIONAL_PNG_ICONS = [
  "./icons/icon-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        await cache.addAll(CORE_SHELL_ASSETS);
        const iconResults = await Promise.allSettled(
          OPTIONAL_PNG_ICONS.map((url) => cache.add(url))
        );
        iconResults.forEach((res, idx) => {
          if (res.status === "rejected") {
            console.warn(
              "[ServiceWorker Icon Cache Warning]",
              OPTIONAL_PNG_ICONS[idx],
              res.reason
            );
          }
        });
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((oldKey) => caches.delete(oldKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

/**
 * 네트워크 우선 전략: 최신 파일을 먼저 가져오고, 오프라인 시 캐시에서 응답합니다.
 * @param {Request} request - Fetch 요청 객체
 * @returns {Promise<Response>} HTTP 응답
 */
async function networkFirstWithCache(request) {
  try {
    const networkResponse = await fetch(request, { cache: "no-cache" });
    if (networkResponse && networkResponse.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, networkResponse.clone());
    }
    return networkResponse;
  } catch (networkError) {
    const cached = await caches.match(request);
    if (cached) {
      return cached;
    }

    if (request.mode === "navigate") {
      const shellFallback = await caches.match("./index.html");
      if (shellFallback) {
        return shellFallback;
      }
    }

    console.warn("[ServiceWorker Offline Fallback Failed]", request.url, networkError);
    return new Response("오프라인 상태이며 캐시된 리소스가 없습니다.", {
      status: 503,
      statusText: "Service Unavailable",
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}

/**
 * 캐시 우선 전략: 캐시된 셸 자산을 즉시 반환하고, 없을 때만 네트워크 요청 후 캐시에 저장합니다.
 * @param {Request} request - Fetch 요청 객체
 * @returns {Promise<Response>} HTTP 응답
 */
async function cacheFirstWithNetworkFallback(request) {
  const cached = await caches.match(request);
  if (cached) {
    return cached;
  }

  try {
    const networkResponse = await fetch(request);
    if (networkResponse && networkResponse.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, networkResponse.clone());
    }
    return networkResponse;
  } catch (networkError) {
    if (request.mode === "navigate") {
      const shellFallback = await caches.match("./index.html");
      if (shellFallback) {
        return shellFallback;
      }
    }

    console.warn("[ServiceWorker Fetch Failed]", request.url, networkError);
    return new Response("오프라인 상태이며 캐시된 리소스가 없습니다.", {
      status: 503,
      statusText: "Service Unavailable",
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") {
    return;
  }

  const url = new URL(request.url);
  if (
    url.origin !== self.location.origin ||
    url.pathname.endsWith("/sw.js") ||
    url.pathname.includes("/tests/")
  ) {
    return;
  }

  const isLocalDev =
    self.location.hostname === "localhost" ||
    self.location.hostname === "127.0.0.1";

  event.respondWith(
    isLocalDev
      ? networkFirstWithCache(request)
      : cacheFirstWithNetworkFallback(request)
  );
});
