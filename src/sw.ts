/// <reference lib="webworker" />

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{
    url: string;
    revision: string | null;
  }>;
};

const CACHE_VERSION = "v1";
const APP_CACHE = `currency-app-${CACHE_VERSION}`;

const LATEST_CACHE = "currency-api-latest-v1";
const HISTORICAL_CACHE = "currency-api-historical-v1";

const DAY_IN_MS = 24 * 60 * 60 * 1000;

// Workbox injects the production asset list here.
const PRECACHE_URLS = self.__WB_MANIFEST.map((entry) => entry.url);

// --------------------------------------------------
// INSTALL
// --------------------------------------------------

self.addEventListener("install", (event) => {
  console.log("[SW] Installing service worker");

  event.waitUntil(
    (async () => {
      const cache = await caches.open(APP_CACHE);

      await cache.addAll(PRECACHE_URLS);

      await self.skipWaiting();
    })(),
  );
});

// --------------------------------------------------
// ACTIVATE
// --------------------------------------------------

self.addEventListener("activate", (event) => {
  console.log("[SW] Activating service worker");

  event.waitUntil(
    (async () => {
      const cacheNames = await caches.keys();

      await Promise.all(
        cacheNames
          .filter(
            (name) => name.startsWith("currency-app-") && name !== APP_CACHE,
          )
          .map((name) => caches.delete(name)),
      );

      await self.clients.claim();
    })(),
  );
});

// --------------------------------------------------
// API: NETWORK FIRST
// --------------------------------------------------

async function networkFirst(
  request: Request,
  cacheName: string,
  maxAge: number,
): Promise<Response> {
  const cache = await caches.open(cacheName);

  const controller = new AbortController();

  const timeoutId = setTimeout(() => {
    controller.abort();
  }, 3000);

  try {
    const networkRequest = new Request(request, {
      signal: controller.signal,
    });

    const response = await fetch(networkRequest);

    if (response.ok) {
      const headers = new Headers(response.headers);

      headers.set("x-sw-cached-at", Date.now().toString());

      const cachedResponse = new Response(await response.clone().blob(), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });

      await cache.put(request, cachedResponse);
    }

    return response;
  } catch (error) {
    const cachedResponse = await cache.match(request);

    if (cachedResponse) {
      const cachedAt = Number(cachedResponse.headers.get("x-sw-cached-at"));

      const isFresh =
        Number.isFinite(cachedAt) && Date.now() - cachedAt <= maxAge;

      if (isFresh) {
        console.log("[SW] Serving cached API response:", request.url);

        return cachedResponse;
      }

      await cache.delete(request);
    }

    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

// --------------------------------------------------
// APP SHELL: NAVIGATION FALLBACK
// --------------------------------------------------

async function handleNavigation(request: Request): Promise<Response> {
  try {
    return await fetch(request);
  } catch {
    const cache = await caches.open(APP_CACHE);

    const cachedPage = await cache.match("/index.html");

    if (cachedPage) {
      console.log("[SW] Serving cached app shell");

      return cachedPage;
    }

    return new Response("Offline page unavailable", {
      status: 503,
      headers: {
        "Content-Type": "text/plain",
      },
    });
  }
}

// --------------------------------------------------
// APP ASSETS: CACHE FIRST
// --------------------------------------------------

async function cacheFirst(request: Request): Promise<Response> {
  const cache = await caches.open(APP_CACHE);

  // Ignore Vary when matching our same-origin precached assets.
  const cachedResponse = await cache.match(request, {
    ignoreVary: true,
  });

  if (cachedResponse) {
    console.log("[SW] Serving cached asset:", request.url);
    return cachedResponse;
  }

  try {
    return await fetch(request);
  } catch {
    return new Response("Asset unavailable offline", {
      status: 503,
      headers: { "Content-Type": "text/plain" },
    });
  }
}

// --------------------------------------------------
// FETCH HANDLER
// --------------------------------------------------

self.addEventListener("fetch", (event: FetchEvent) => {
  const request = event.request;
  const url = new URL(request.url);

  console.log(
    "[SW] Fetch intercepted:",
    request.method,
    request.mode,
    request.url,
  );

  // Only handle GET requests.
  if (request.method !== "GET") {
    return;
  }

  // 1. Handle application navigation and static assets.
  if (url.origin === self.location.origin) {
    if (request.mode === "navigate") {
      event.respondWith(handleNavigation(request));
    } else {
      event.respondWith(cacheFirst(request));
    }

    return;
  }

  // 2. Handle Frankfurter API requests.
  if (
    url.origin !== "https://api.frankfurter.dev" ||
    url.pathname !== "/v2/rates"
  ) {
    return;
  }

  const isHistorical =
    url.searchParams.has("from") && url.searchParams.has("to");

  // 3. Historical rates: network first, cache fallback (5 years).
  if (isHistorical) {
    event.respondWith(
      networkFirst(request, HISTORICAL_CACHE, 5 * 365 * DAY_IN_MS),
    );
  } else {
    // 4. Latest rates: network first, cache fallback (7 days).
    event.respondWith(networkFirst(request, LATEST_CACHE, 7 * DAY_IN_MS));
  }
});
