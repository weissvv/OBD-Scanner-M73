// Сервис-воркер для 100% оффлайн работы приложения в машине без интернета (v57.6)
const APP_VERSION = '57.6';
const CACHE_PREFIX = 'm73-diag-cache-';
const CACHE_NAME = `${CACHE_PREFIX}v${APP_VERSION}`;
const VENDOR_CACHE_PREFIX = 'm73-vendor-cache-';
const VENDOR_CACHE_NAME = `${VENDOR_CACHE_PREFIX}v1`;

// Критические файлы оболочки приложения: сбой загрузки любого из них отменяет установку нового SW,
// чтобы на слабом LTE не потерять предыдущий полный оффлайн-кэш
const CORE_ASSETS = [
  './',
  './index.html',
  `./styles.css?v=${APP_VERSION}`,
  `./elm327.js?v=${APP_VERSION}`,
  `./native-ble.js?v=${APP_VERSION}`,
  `./m73.js?v=${APP_VERSION}`,
  `./logger.js?v=${APP_VERSION}`,
  `./dashboard-widgets.js?v=${APP_VERSION}`,
  `./app.js?v=${APP_VERSION}`,
  './manifest.json'
];

// Опциональные ресурсы текущей версии (иконки)
const OPTIONAL_ASSETS = [
  `./icon-192.png?v=${APP_VERSION}`,
  './icon-192.png',
  './icon-512.png',
  `./apple-touch-icon.png?v=${APP_VERSION}`
];

// Тяжёлые неизменные сторонние библиотеки: живут в отдельном кэше VENDOR_CACHE_NAME,
// чтобы не перекачивать ~882 КБ SheetJS по мобильной сети на каждое минорное обновление
const VENDOR_ASSETS = [
  './xlsx.full.min.js'
];

function isValidJsResponse(resp) {
  if (!resp || resp.status !== 200) return false;
  const ct = (resp.headers && resp.headers.get('content-type')) || '';
  return /javascript|ecmascript/i.test(ct);
}

function isValidResponseForUrl(urlStr, resp) {
  if (!resp || resp.status !== 200) return false;
  const ct = (resp.headers && resp.headers.get('content-type')) || '';
  const cleanPath = String(urlStr || '').split('?')[0].split('#')[0].toLowerCase();
  if (cleanPath.endsWith('.js') || cleanPath.endsWith('.mjs')) {
    return /javascript|ecmascript/i.test(ct);
  }
  if (cleanPath.endsWith('.css')) {
    return /text\/css/i.test(ct);
  }
  if (cleanPath.endsWith('.json') || cleanPath.endsWith('.webmanifest')) {
    return /json/i.test(ct);
  }
  if (cleanPath.endsWith('.png')) {
    return /image\/png/i.test(ct);
  }
  if (cleanPath === './' || cleanPath === '/' || cleanPath.endsWith('.html')) {
    return /text\/html/i.test(ct);
  }
  return true;
}

async function cleanRedirectedResponse(resp) {
  if (!resp || !resp.redirected) return resp;
  const body = await resp.arrayBuffer();
  const headers = new Headers(resp.headers);
  // Тело уже декодировано через arrayBuffer(): снимаем content-encoding и старый сжатый content-length
  headers.delete('content-encoding');
  headers.delete('content-length');
  return new Response(body, {
    status: resp.status,
    statusText: resp.statusText,
    headers
  });
}

// Установка: атомарно кэшируем ядро новой версии БЕЗ принудительного skipWaiting(),
// чтобы не удалять кэш работающей вкладки до явного подтверждения пользователя (SKIP_WAITING) или перезапуска
self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(CACHE_NAME).then(async (cache) => {
        await Promise.all(
          CORE_ASSETS.map(async (url) => {
            const resp = await fetch(new Request(url, { cache: 'reload' }));
            if (!isValidResponseForUrl(url, resp)) {
              const ct = (resp && resp.headers && resp.headers.get('content-type')) || 'none';
              throw new Error(`Core asset fetch invalid (${resp ? resp.status : 'no-response'}, ct=${ct}): ${url}`);
            }
            const cleanResp = (url === './' || url === './index.html')
              ? await cleanRedirectedResponse(resp)
              : resp;
            await cache.put(url, cleanResp);
          })
        );
        await Promise.all(
          OPTIONAL_ASSETS.map(async (url) => {
            try {
              const resp = await fetch(new Request(url, { cache: 'reload' }));
              if (isValidResponseForUrl(url, resp)) {
                await cache.put(url, resp);
              }
            } catch (err) {
              console.warn('Не удалось закэшировать опциональный ресурс:', url, err);
            }
          })
        );
      }),
      caches.open(VENDOR_CACHE_NAME).then(async (vCache) => {
        await Promise.all(
          VENDOR_ASSETS.map(async (url) => {
            try {
              const existing = await vCache.match(url);
              if (!isValidJsResponse(existing)) {
                const resp = await fetch(new Request(url, { cache: 'reload' }));
                if (isValidJsResponse(resp)) {
                  await vCache.put(url, resp);
                }
              }
            } catch (err) {
              console.warn('Не удалось закэшировать vendor-ресурс:', url, err);
            }
          })
        );
      })
    ])
  );
});

// Активация: удаляем только устаревшие кэши ЭТОГО приложения (по префиксу), не затрагивая чужие PWA на том же origin
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys
          .filter((key) =>
            (key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME) ||
            (key.startsWith(VENDOR_CACHE_PREFIX) && key !== VENDOR_CACHE_NAME)
          )
          .map((key) => caches.delete(key))
      );
    }).then(() => {
      return self.clients.claim();
    })
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    const p = self.skipWaiting();
    if (typeof event.waitUntil === 'function' && p) {
      event.waitUntil(p);
    }
  }
});

async function fetchNoCacheWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { cache: 'no-cache', signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Перехват запросов: консистентная выдача ресурсов из кэша текущей версии SW (исключает Version Skew HTML/JS/CSS)
self.addEventListener('fetch', (event) => {
  const request = event.request;

  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') {
    return;
  }

  // Обрабатываем только GET-запросы к своему же сайту и не перехватываем Range-запросы (206)
  if (request.method !== 'GET' || request.headers.has('range') || new URL(request.url).origin !== self.location.origin) {
    return;
  }

  // Открытие страницы: Cache-First из CACHE_NAME текущей активной версии SW —
  // мгновенный запуск в гараже (0 мс) и гарантированное совпадение версий HTML и JS/CSS.
  // Новая версия целиком кэшируется в фоне новым SW и активируется по кнопке обновления или при холодном запуске.
  if (request.mode === 'navigate') {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = (await cache.match('./index.html')) || (await cache.match('./'));
        if (cached) {
          return cached.redirected ? cleanRedirectedResponse(cached) : cached;
        }

        try {
          const networkResponse = await fetchNoCacheWithTimeout(request.url, 3000);
          if (networkResponse && networkResponse.status === 200) {
            const cleanResp = await cleanRedirectedResponse(networkResponse);
            const checkClone = cleanResp.clone();
            const storeClone = cleanResp.clone();
            event.waitUntil(
              checkClone.text().then((html) => {
                if (html.includes(`?v=${APP_VERSION}`)) {
                  return cache.put('./index.html', storeClone);
                }
              }).catch(() => {})
            );
            return cleanResp;
          }
        } catch (e) {}

        return new Response('Оффлайн режим. Запустите приложение с интернетом хотя бы один раз.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      })
    );
    return;
  }

  // Скрипты, стили, иконки, SheetJS: строгое совпадение внутри CACHE_NAME (без смешивания версий JS/CSS)
  const reqUrl = new URL(request.url);
  if (reqUrl.pathname.endsWith('/xlsx.full.min.js')) {
    event.respondWith(
      caches.open(VENDOR_CACHE_NAME).then(async (vCache) => {
        const cached = await vCache.match(request, { ignoreSearch: true });
        if (isValidJsResponse(cached)) return cached;
        try {
          const net = await fetchNoCacheWithTimeout(request.url, 15000);
          if (isValidJsResponse(net)) {
            event.waitUntil(vCache.put('./xlsx.full.min.js', net.clone()).catch(() => {}));
            return net;
          }
        } catch (e) {}
        return new Response('Библиотека Excel недоступна в оффлайн-режиме', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      })
    );
    return;
  }

  const isVersionedCode = /\.(js|css)$/i.test(reqUrl.pathname) && reqUrl.search.includes('v=');

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const exactCached = await cache.match(request);
      if (exactCached) return exactCached;

      try {
        const networkResponse = await fetchNoCacheWithTimeout(request.url, 12000);
        if (isValidResponseForUrl(reqUrl.pathname, networkResponse)) {
          const clone = networkResponse.clone();
          // Не кэшируем в старый кэш версионированные скрипты другой версии и ответы captive-порталов
          if (!isVersionedCode || reqUrl.searchParams.get('v') === APP_VERSION) {
            event.waitUntil(cache.put(request, clone).catch(() => {}));
          }
          return networkResponse;
        }
      } catch (e) {}

      // Для иконок и неверсионированных ресурсов допускаем ignoreSearch fallback, но никогда — для JS/CSS другой версии
      if (!isVersionedCode) {
        const fallbackCached = await cache.match(request, { ignoreSearch: true });
        if (fallbackCached) return fallbackCached;
      }

      return new Response('Ресурс недоступен в оффлайн-режиме', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    })
  );
});
