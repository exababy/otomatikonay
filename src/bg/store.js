// chrome.storage.local üzerinde küçük bir sarmalayıcı + olay günlüğü.
(function (root) {
  const { CONFIG } = root.TEAI;

  const DEFAULT_SETTINGS = {
    aiEnabled: true, // seçiciler bulamazsa Claude ile buton bul
    aiDetect: false, // seçiciler sipariş bulamazsa Claude ile sipariş tespit et
    autoOpenTabs: false, // tetik geldiğinde platform sekmesi açık değilse panelUrl'i aç
    anthropicKey: '',
    aiBaseUrl: '', // boş değilse Claude istekleri bu adrese (ör. kendi proxy'niz) gider
  };

  async function get(key, fallback) {
    const r = await chrome.storage.local.get(key);
    return r[key] === undefined ? fallback : r[key];
  }
  const set = (key, value) => chrome.storage.local.set({ [key]: value });

  const getAuth = () => get('auth', null);
  const getSettings = async () => ({ ...DEFAULT_SETTINGS, ...(await get('settings', {})) });

  // Günlük yazımları sıraya alınır; eşzamanlı yazımlar birbirini ezmesin.
  let logChain = Promise.resolve();
  function log(level, message, extra) {
    const entry = { t: Date.now(), level, message, ...(extra || {}) };
    console[level === 'error' ? 'error' : 'log']('[TEAI]', message, extra || '');
    logChain = logChain
      .then(async () => {
        const list = await get('log', []);
        list.unshift(entry);
        await set('log', list.slice(0, CONFIG.LOG_LIMIT));
      })
      .catch(() => {});
    return logChain;
  }

  // Kalıcı "görüldü" kümesi (sipariş ve tetik tekilleştirme). Sıralı çalışır.
  let seenChain = Promise.resolve();
  function claim(bucket, ids) {
    const run = async () => {
      const all = await get(bucket, []);
      const have = new Set(all);
      const fresh = ids.filter((id) => !have.has(id));
      if (fresh.length) await set(bucket, all.concat(fresh).slice(-CONFIG.SEEN_LIMIT));
      return fresh;
    };
    const p = seenChain.then(run, run);
    seenChain = p.catch(() => {});
    return p;
  }
  function unclaim(bucket, ids) {
    const drop = new Set(ids);
    const run = async () => set(bucket, (await get(bucket, [])).filter((id) => !drop.has(id)));
    const p = seenChain.then(run, run);
    seenChain = p.catch(() => {});
    return p;
  }

  Object.assign(root.TEAI, { store: { get, set, getAuth, getSettings, log, claim, unclaim, DEFAULT_SETTINGS } });
})(self);
