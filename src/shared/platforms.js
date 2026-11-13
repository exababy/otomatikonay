// Platform tanımları. Hem service worker (importScripts) hem popup tarafından yüklenir.
//
// Her platform şu alanları taşır (dashboard'dan gelen ek platformlar da aynı şemayı kullanır):
//   id, name
//   matches        : Chrome match pattern listesi (içerik betiğinin çalışacağı sayfalar)
//   panelUrl       : (opsiyonel) sekme açık değilse açılacak sipariş paneli adresi
//   orderCard      : sipariş kartı/satırı için CSS seçicileri (ilk eşleşen kullanılır)
//   orderOpen      : (opsiyonel) kart içinde detayı açan öğenin seçicileri
//   orderId        : { attributes: [...], selectors: [...], regex: "..." }
//   actions        : { <aksiyon>: { selectors: [...], labels: [...], confirmLabels: [...] } }
//   confirmLabels  : (opsiyonel) onay diyaloglarındaki buton metinleri
//
// Seçiciler boş bırakılırsa metin tabanlı sezgisel arama, o da bulamazsa Claude AI devreye girer.
// NOT: Aşağıdaki seçiciler panellerin canlı DOM'una karşı doğrulanmamıştır; panel güncellendikçe
// dashboard üzerinden (GET /config -> platforms) aynı id ile gönderilen tanım bunların üzerine yazar.

(function (root) {
  const DEFAULT_ACTIONS = {
    accept: {
      labels: ['onayla', 'kabul et', 'siparişi onayla', 'siparişi kabul et', 'accept', 'accept order'],
    },
    reject: {
      labels: ['reddet', 'siparişi reddet', 'iptal et', 'siparişi iptal et', 'reject', 'reject order'],
    },
    prepare: {
      labels: ['hazırlanıyor', 'hazırlamaya başla', 'hazırla', 'hazırlanmaya başlandı', 'start preparing', 'preparing'],
    },
    ready: {
      labels: ['hazır', 'sipariş hazır', 'hazırlandı', 'teslime hazır', 'ready', 'order ready'],
    },
    handover: {
      labels: ['yola çıktı', 'yola çıkar', 'kuryeye teslim et', 'kuryeye verildi', 'kurye teslim aldı', 'picked up', 'on the way'],
    },
    deliver: {
      labels: ['teslim edildi', 'teslim et', 'tamamla', 'siparişi tamamla', 'delivered', 'complete'],
    },
  };

  const DEFAULT_CONFIRM_LABELS = ['onayla', 'evet', 'tamam', 'onaylıyorum', 'gönder', 'kaydet', 'devam et', 'confirm', 'yes', 'ok'];

  // Birbirinin zıttı aksiyonlar: AI'ın seçtiği buton zıt aksiyonun etiketini taşıyorsa tıklanmaz.
  const OPPOSITES = {
    accept: ['reject'],
    reject: ['accept', 'prepare', 'ready', 'handover', 'deliver'],
    prepare: ['reject'],
    ready: ['reject'],
    handover: ['reject'],
    deliver: ['reject'],
  };

  const GENERIC_ORDER = {
    orderCard: [
      '[data-testid*="order-card" i]',
      '[data-testid*="order-item" i]',
      '[data-testid*="order-row" i]',
      '[data-order-id]',
      '[class*="order-card" i]',
      '[class*="orderCard" i]',
      '[class*="order-item" i]',
      '[class*="orderItem" i]',
      '[class*="order-row" i]',
    ],
    orderId: {
      attributes: ['data-order-id', 'data-orderid', 'data-order-code', 'data-order-number'],
      selectors: ['[data-testid*="order-id" i]', '[data-testid*="order-code" i]', '[class*="order-id" i]', '[class*="orderId" i]', '[class*="order-code" i]', '[class*="order-number" i]'],
    },
  };

  const BUILTIN_PLATFORMS = [
    {
      id: 'yemeksepeti',
      name: 'Yemeksepeti',
      matches: ['https://*.yemeksepeti.com/*'],
      ...GENERIC_ORDER,
      actions: {},
    },
    {
      id: 'getir',
      name: 'Getir',
      matches: ['https://*.getir.com/*'],
      ...GENERIC_ORDER,
      actions: {},
    },
    {
      id: 'trendyol',
      name: 'Trendyol Yemek',
      matches: ['https://*.trendyol.com/*', 'https://*.tgoyemek.com/*'],
      ...GENERIC_ORDER,
      actions: {},
    },
    {
      id: 'migros',
      name: 'Migros Yemek',
      matches: ['https://*.migros.com.tr/*', 'https://*.migrosyemek.com/*'],
      ...GENERIC_ORDER,
      actions: {},
    },
  ];

  // Chrome match pattern -> RegExp
  function patternToRegExp(pattern) {
    if (pattern === '<all_urls>') return /^(https?|file|ftp):\/\//;
    const m = /^(\*|https?|file|ftp):\/\/(\*|\*\.[^/*]+|[^/*]*)(\/.*)$/.exec(pattern);
    if (!m) return null;
    const esc = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    const scheme = m[1] === '*' ? 'https?' : m[1];
    let host;
    if (m[2] === '*') host = '[^/]*';
    else if (m[2].startsWith('*.')) host = '(?:[^/]*\\.)?' + esc(m[2].slice(2));
    else host = esc(m[2]);
    // Port, match pattern'in bir parçası değildir; her port kabul edilir.
    if (!/:\d+$/.test(m[2])) host += '(?::\\d+)?';
    const path = esc(m[3]).replace(/\*/g, '.*');
    return new RegExp('^' + scheme + '://' + host + path + '$');
  }

  function urlMatches(platform, url) {
    return (platform.matches || []).some((p) => {
      const re = patternToRegExp(p);
      return re ? re.test(url) : false;
    });
  }

  // Yerleşik + dashboard platformlarını birleştirir; aynı id'li uzak tanım yerleşiğin üzerine yazar.
  function mergePlatforms(remote) {
    const byId = new Map(BUILTIN_PLATFORMS.map((p) => [p.id, { ...p, builtin: true }]));
    for (const r of Array.isArray(remote) ? remote : []) {
      if (!r || typeof r.id !== 'string' || !r.id) continue;
      const base = byId.get(r.id);
      const merged = base
        ? { ...base, ...r, actions: { ...base.actions, ...(r.actions || {}) }, builtin: true }
        : { ...GENERIC_ORDER, actions: {}, ...r, builtin: false };
      merged.matches = (Array.isArray(merged.matches) ? merged.matches : []).filter((p) => typeof p === 'string' && patternToRegExp(p));
      merged.name = merged.name || merged.id;
      byId.set(r.id, merged);
    }
    return [...byId.values()];
  }

  root.TEAI = Object.assign(root.TEAI || {}, {
    DEFAULT_ACTIONS,
    DEFAULT_CONFIRM_LABELS,
    OPPOSITES,
    BUILTIN_PLATFORMS,
    patternToRegExp,
    urlMatches,
    mergePlatforms,
  });
})(typeof self !== 'undefined' ? self : globalThis);
