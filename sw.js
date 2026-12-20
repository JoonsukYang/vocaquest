const CACHE_NAME = "vocaquest-shell-v2";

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
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        // 필수 자산을 모두 받은 뒤에만 새 버전 캐시를 유지합니다. 중간 실패 시 부분 캐시를 삭제합니다.
        await Promise.all(
          CORE_SHELL_ASSETS.map(async (url) => {
            const response = await fetch(new Request(url, { cache: "no-cache" }));
            if (!response.ok) {
              throw new Error(`Asset fetch failed (${response.status}): ${url}`);
            }
            await cache.put(url, response);
          })
        );
        const iconResults = await Promise.allSettled(
          OPTIONAL_PNG_ICONS.map(async (url) => {
            const response = await fetch(new Request(url, { cache: "no-cache" }));
            if (!response.ok) {
              throw new Error(`Icon fetch failed (${response.status}): ${url}`);
            }
            await cache.put(url, response);
          })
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
      } catch (error) {
        await caches.delete(CACHE_NAME);
        throw error;
      }
      await self.skipWaiting();
    })()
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
 * Stale-While-Revalidate 전략: 캐시된 리소스를 즉시 반환하고,
 * 백그라운드에서 네트워크(no-cache)로 최신 파일을 받아 프로덕션 캐시를 자동 갱신합니다.
 * @param {FetchEvent} event - Fetch 이벤트
 * @param {Request} request - Fetch 요청 객체
 * @returns {Promise<Response>} HTTP 응답
 */
async function staleWhileRevalidateWithCache(event, request) {
  const cached = await caches.match(request);

  const revalidatePromise = fetch(request, { cache: "no-cache" })
    .then(async (networkResponse) => {
      if (networkResponse && networkResponse.ok) {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    })
    .catch((networkError) => {
      if (!cached) {
        console.warn("[ServiceWorker Fetch Failed]", request.url, networkError);
      }
      return null;
    });

  if (cached) {
    event.waitUntil(revalidatePromise);
    return cached;
  }

  const networkResponse = await revalidatePromise;
  if (networkResponse) {
    return networkResponse;
  }

  if (request.mode === "navigate") {
    const shellFallback = await caches.match("./index.html");
    if (shellFallback) {
      return shellFallback;
    }
  }

  return new Response("오프라인 상태이며 캐시된 리소스가 없습니다.", {
    status: 503,
    statusText: "Service Unavailable",
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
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
    self.location.hostname === "127.0.0.1" ||
    self.location.hostname === "[::1]";

  if (isLocalDev || request.mode === "navigate") {
    event.respondWith(networkFirstWithCache(request));
    return;
  }

  event.respondWith(staleWhileRevalidateWithCache(event, request));
});
