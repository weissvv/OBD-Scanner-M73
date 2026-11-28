// Сервис-воркер для 100% оффлайн работы приложения в машине без интернета (v56.1)
const APP_VERSION = '56.1';
const CACHE_NAME = `m73-diag-cache-v${APP_VERSION}`;

// Критические файлы оболочки приложения: сбой загрузки любого из них отменяет установку нового SW,
// чтобы на слабом LTE не потерять предыдущий полный оффлайн-кэш
const CORE_ASSETS = [
  './',
  './index.html',
  `./styles.css?v=${APP_VERSION}`,
  `./elm327.js?v=${APP_VERSION}`,
  `./m73.js?v=${APP_VERSION}`,
  `./logger.js?v=${APP_VERSION}`,
  `./dashboard-widgets.js?v=${APP_VERSION}`,
  `./app.js?v=${APP_VERSION}`,
  './manifest.json'
];

// Опциональные/тяжёлые ресурсы (прогреваются best-effort, чтобы не блокировать обновление ядра)
const OPTIONAL_ASSETS = [
  './xlsx.full.min.js',
  `./icon-192.png?v=${APP_VERSION}`,
  './icon-192.png',
  './icon-512.png',
  `./apple-touch-icon.png?v=${APP_VERSION}`
];

// Установка: строго кэшируем ядро в обход HTTP-кэша браузера (cache: 'reload') и только после этого вызываем skipWaiting()
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.all(
        CORE_ASSETS.map((url) => cache.add(new Request(url, { cache: 'reload' })))
      );
      await Promise.all(
        OPTIONAL_ASSETS.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch((err) => {
            console.warn('Не удалось закэшировать опциональный ресурс:', url, err);
          })
        )
      );
      return self.skipWaiting();
    })
  );
});

// Активация: удаляем старый кэш и немедленно берем под контроль все открытые вкладки
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    }).then(() => {
      return self.clients.claim();
    })
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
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

// Перехват запросов: приоритет сети (в обход HTTP-кэша браузера) при наличии интернета, надежный оффлайн в машине
self.addEventListener('fetch', (event) => {
  const request = event.request;

  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') {
    return;
  }

  // Обрабатываем только GET-запросы к своему же сайту
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) {
    return;
  }

  // Открытие страницы: сначала сеть (свежая версия), но не дольше 800 мс —
  // при слабом/отсутствующем интернете в машине сразу отдаём страницу из кэша
  if (request.mode === 'navigate') {
    let navCacheTask = Promise.resolve();
    const navResponsePromise = fetchNoCacheWithTimeout(request.url, 800).then((networkResponse) => {
      if (networkResponse && networkResponse.status === 200) {
        const clone = networkResponse.clone();
        navCacheTask = caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', clone)).catch(() => {});
      }
      return networkResponse;
    }).catch(async () => {
      const cached = (await caches.match('./index.html')) || (await caches.match('./'));
      return cached || new Response('Оффлайн режим. Запустите приложение с интернетом хотя бы один раз.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    });

    event.respondWith(navResponsePromise);
    event.waitUntil(navResponsePromise.then(() => navCacheTask, () => {}));
    return;
  }

  // Скрипты, стили, иконки: сначала ищем точное совпадение (включая ?v=...), чтобы новый index.html
  // никогда не получал устаревший JS/CSS из предыдущей версии (защита от Version Skew).
  // При промахе по версии тянем свежий файл из сети и используем ignoreSearch только как оффлайн-фолбэк.
  let assetBgTask = Promise.resolve();
  const assetResponsePromise = caches.match(request).then((exactCached) => {
    if (exactCached) {
      assetBgTask = fetchNoCacheWithTimeout(request.url, 4000).then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200) {
          const clone = networkResponse.clone();
          return caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
      }).catch(() => {});
      return exactCached;
    }

    return caches.match(request, { ignoreSearch: true }).then((fallbackCached) => {
      const timeoutMs = fallbackCached ? 4000 : 15000;
      return fetchNoCacheWithTimeout(request.url, timeoutMs).then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200) {
          const clone = networkResponse.clone();
          assetBgTask = caches.open(CACHE_NAME).then((cache) => cache.put(request, clone)).catch(() => {});
        }
        return networkResponse;
      }).catch((err) => {
        if (fallbackCached) return fallbackCached;
        throw err;
      });
    });
  });

  event.respondWith(assetResponsePromise);
  event.waitUntil(assetResponsePromise.then(() => assetBgTask, () => {}));
});
