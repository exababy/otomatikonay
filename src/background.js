// Trigger Event AI - service worker
// Backend (Ably) -> platform sekmeleri ve platform sekmeleri -> backend (HTTP) köprüsü.
importScripts(
  '../vendor/ably.min.js',
  '../vendor/anthropic.js',
  'shared/platforms.js',
  'bg/config.js',
  'bg/store.js',
  'bg/api.js',
  'bg/ai.js',
  'bg/realtime.js',
);

const { CONFIG, store, api, ai, realtime } = self.TEAI;
const CONTENT_SCRIPT = 'src/content/content.js';
const STATIC_MATCHES = new Set(chrome.runtime.getManifest().content_scripts[0].matches);
const TRIGGER_EVENT_NAMES = new Set(['trigger', 'order-action', 'order.action']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const getPlatforms = async () => self.TEAI.mergePlatforms(await store.get('remotePlatforms', []));
const platformForUrl = async (url) => (await getPlatforms()).find((p) => self.TEAI.urlMatches(p, url)) || null;

// ---------------------------------------------------------------------------
// Tetikler: Ably -> platform sekmesi
// ---------------------------------------------------------------------------

// Tetikler tek sıra halinde çalışır: AI için sekmenin öne alınması gerekebilir ve
// aynı sayfada iki aksiyonun birbirine karışmaması gerekir.
let triggerChain = Promise.resolve();
const enqueue = (fn) => (triggerChain = triggerChain.then(fn, fn));

async function onAblyMessage(msg) {
  if (msg.name && !TRIGGER_EVENT_NAMES.has(msg.name)) return;
  let data = msg.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return;
    }
  }
  if (!data || typeof data !== 'object') return;
  if (msg.timestamp && Date.now() - msg.timestamp > CONFIG.TRIGGER_MAX_AGE_MS) return;

  const trigger = {
    id: String(data.id ?? data.triggerId ?? msg.id ?? ''),
    platform: String(data.platform ?? ''),
    orderId: String(data.orderId ?? '').trim().replace(/^#/, ''),
    action: String(data.action ?? ''),
    params: data.params && typeof data.params === 'object' ? data.params : {},
  };
  if (!trigger.id || !trigger.platform || !trigger.orderId || !trigger.action) {
    await store.log('error', 'Eksik alanlı tetik yok sayıldı', { detail: JSON.stringify(data).slice(0, 200) });
    return;
  }
  // Aynı tetik (yeniden bağlanma / rewind sonrası) ikinci kez çalıştırılmaz.
  const fresh = await store.claim('doneTriggers', [trigger.id]);
  if (!fresh.length) return;
  enqueue(() => runTrigger(trigger));
}

async function runTrigger(trigger) {
  const started = Date.now();
  let result;
  try {
    result = await executeTrigger(trigger);
  } catch (e) {
    result = { ok: false, error: 'internal_error', detail: e?.message || String(e) };
  }
  const report = {
    triggerId: trigger.id,
    platform: trigger.platform,
    orderId: trigger.orderId,
    action: trigger.action,
    ok: !!result.ok,
    method: result.method || null,
    verified: result.verified ?? null,
    error: result.ok ? null : result.error || 'unknown_error',
    detail: result.detail || null,
    durationMs: Date.now() - started,
    at: new Date().toISOString(),
  };
  await store.log(
    report.ok ? 'info' : 'error',
    `${trigger.platform} #${trigger.orderId} → ${trigger.action}: ` +
      (report.ok ? `tamam (${report.method})` : `başarısız (${report.error}${report.detail ? ': ' + report.detail : ''})`),
  );
  try {
    await api.postActionResult(report);
  } catch (e) {
    await store.log('error', 'Aksiyon sonucu backend\'e iletilemedi: ' + e.message);
  }
  return report;
}

async function executeTrigger(trigger) {
  const platform = (await getPlatforms()).find((p) => p.id === trigger.platform);
  if (!platform) return { ok: false, error: 'unknown_platform' };
  const actions = { ...self.TEAI.DEFAULT_ACTIONS, ...platform.actions };
  if (!Object.prototype.hasOwnProperty.call(actions, trigger.action)) return { ok: false, error: 'unknown_action' };

  let tabs = await findTabs(platform);
  if (!tabs.length) {
    const settings = await store.getSettings();
    if (settings.autoOpenTabs && platform.panelUrl && self.TEAI.urlMatches(platform, platform.panelUrl)) {
      const tab = await openPanel(platform.panelUrl);
      if (tab) tabs = [tab];
    }
  }
  if (!tabs.length) return { ok: false, error: 'no_open_tab', detail: `${platform.name} paneli hiçbir sekmede açık değil` };

  let last = { ok: false, error: 'order_not_found' };
  for (const tab of tabs) {
    last = await execInTab(tab, trigger);
    // Sipariş bu sekmede yoksa bir sonrakini dene; başka her sonuçta dur (yarım kalmış tıklama olabilir).
    if (last.ok || !['order_not_found', 'no_content_script'].includes(last.error)) break;
  }
  return last;
}

async function findTabs(platform) {
  if (!platform.matches.length) return [];
  try {
    const tabs = await chrome.tabs.query({ url: platform.matches });
    // Aktif sekmeler önce: arka plandaki sekmelerde zamanlayıcılar kısıtlanır.
    return tabs.filter((t) => !t.discarded).sort((a, b) => Number(b.active) - Number(a.active));
  } catch {
    return [];
  }
}

async function openPanel(url) {
  const tab = await chrome.tabs.create({ url, active: true });
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    try {
      const r = await chrome.tabs.sendMessage(tab.id, { type: 'ping' });
      if (r?.ok) {
        await sleep(1500); // SPA'nın sipariş listesini çizmesi için
        return tab;
      }
    } catch {
      /* içerik betiği henüz hazır değil */
    }
  }
  return null;
}

async function execInTab(tab, trigger) {
  const send = () =>
    Promise.race([
      chrome.tabs.sendMessage(tab.id, { type: 'execute', trigger }),
      sleep(4 * 60 * 1000).then(() => ({ ok: false, error: 'timeout' })),
    ]);
  try {
    return (await send()) || { ok: false, error: 'no_response' };
  } catch {
    // İçerik betiği yüklü değil (ör. eklenti sekmeden sonra kuruldu): enjekte edip bir kez daha dene.
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [CONTENT_SCRIPT] });
      await sleep(300);
      return (await send()) || { ok: false, error: 'no_response' };
    } catch (e) {
      return { ok: false, error: 'no_content_script', detail: e?.message || String(e) };
    }
  }
}

// ---------------------------------------------------------------------------
// Siparişler: platform sekmesi -> backend
// ---------------------------------------------------------------------------

async function reportOrders(platform, orders, tab) {
  const auth = await store.getAuth();
  if (!auth) return { ok: false, error: 'not_activated' };
  const key = (o) => `${platform.id}:${o.orderId}`;
  const freshKeys = new Set(await store.claim('seenOrders', orders.map(key)));
  const fresh = orders.filter((o) => freshKeys.has(key(o)));
  if (fresh.length) {
    try {
      await api.postOrders({
        platform: platform.id,
        restaurantId: auth.restaurant.id,
        pageUrl: tab?.url || null,
        orders: fresh,
      });
    } catch (e) {
      // Gönderilemedi: işareti geri al ki bir sonraki taramada yeniden denensin.
      await store.unclaim('seenOrders', [...freshKeys]);
      await store.log('error', `${fresh.length} yeni sipariş backend'e iletilemedi: ${e.message}`);
      return { ok: false, error: e.message };
    }
    await store.log('info', `${platform.name}: ${fresh.length} yeni sipariş bildirildi (${fresh.map((o) => '#' + o.orderId).join(', ')})`);
  }
  return { ok: true, reported: fresh.length };
}

// ---------------------------------------------------------------------------
// AI yardımcıları
// ---------------------------------------------------------------------------

let captureWarned = false;
async function capture(tab, { activate }) {
  try {
    const t = await chrome.tabs.get(tab.id);
    if (!t.active) {
      if (!activate) return null;
      await chrome.tabs.update(tab.id, { active: true });
      await sleep(400);
    }
    return await chrome.tabs.captureVisibleTab(t.windowId, { format: 'jpeg', quality: 60 });
  } catch (e) {
    if (!captureWarned) {
      captureWarned = true;
      await store.log('error', 'Ekran görüntüsü alınamadı, AI yalnızca HTML ile çalışıyor: ' + (e?.message || e));
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// Yapılandırma ve içerik betiği kaydı
// ---------------------------------------------------------------------------

async function syncPlatforms() {
  const platforms = await getPlatforms();
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts();
    const ids = existing.map((s) => s.id).filter((id) => id.startsWith('teai-'));
    if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
    // Manifest'te tanımlı olmayan (dashboard'dan gelen) adresler için dinamik kayıt.
    for (const p of platforms) {
      const extra = p.matches.filter((m) => !STATIC_MATCHES.has(m));
      if (!extra.length) continue;
      if (!(await chrome.permissions.contains({ origins: extra }))) continue;
      await chrome.scripting.registerContentScripts([
        { id: 'teai-' + p.id.replace(/[^a-zA-Z0-9_-]/g, '_'), matches: extra, js: [CONTENT_SCRIPT], runAt: 'document_idle' },
      ]);
    }
  } catch (e) {
    await store.log('error', 'İçerik betiği kaydı başarısız: ' + (e?.message || e));
  }
  // Zaten açık olan sekmelere de yükle / yeni yapılandırmayı bildir.
  for (const p of platforms) {
    for (const tab of await findTabs(p)) {
      try {
        await chrome.tabs.sendMessage(tab.id, { type: 'config:changed' });
      } catch {
        chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [CONTENT_SCRIPT] }).catch(() => {});
      }
    }
  }
}

async function refreshConfig() {
  const auth = await store.getAuth();
  if (!auth) return;
  let cfg;
  try {
    cfg = await api.getConfig();
  } catch (e) {
    await store.log('error', 'Yapılandırma alınamadı: ' + e.message + (e.status === 401 ? ' (token geçersiz olabilir; yeniden etkinleştirin)' : ''));
    return;
  }
  if (!cfg) return;
  if (Array.isArray(cfg.platforms)) {
    const before = JSON.stringify(await store.get('remotePlatforms', []));
    if (before !== JSON.stringify(cfg.platforms)) {
      await store.set('remotePlatforms', cfg.platforms);
      await syncPlatforms();
    }
  }
  if (cfg.channel && cfg.channel !== auth.channel) {
    await store.set('auth', { ...auth, channel: cfg.channel });
    await realtime.connect({ force: true });
  }
}

async function activate({ code, backendUrl }) {
  const url = api.normalizeBackendUrl(backendUrl);
  const res = await api.activate(url, String(code || '').trim());
  if (!res?.token || !res?.restaurant?.id) throw new Error('Backend geçersiz etkinleştirme yanıtı döndürdü');
  await store.set('auth', {
    backendUrl: url,
    token: res.token,
    restaurant: { id: String(res.restaurant.id), name: res.restaurant.name || '' },
    channel: res.channel || null,
  });
  if (Array.isArray(res.platforms)) await store.set('remotePlatforms', res.platforms);
  await store.log('info', `Etkinleştirildi: ${res.restaurant.name || res.restaurant.id}`);
  await syncPlatforms();
  await realtime.connect({ force: true });
  refreshConfig();
}

async function logout() {
  realtime.disconnect();
  await chrome.storage.local.remove(['auth', 'remotePlatforms', 'doneTriggers', 'seenOrders']);
  await store.log('info', 'Oturum kapatıldı');
  await syncPlatforms();
}

async function getState() {
  const [auth, settings, platforms, log] = await Promise.all([store.getAuth(), store.getSettings(), getPlatforms(), store.get('log', [])]);
  const rows = [];
  for (const p of platforms) {
    const permitted = p.matches.length ? await chrome.permissions.contains({ origins: p.matches }).catch(() => false) : false;
    rows.push({ id: p.id, name: p.name, builtin: !!p.builtin, matches: p.matches, permitted, tabs: (await findTabs(p)).length });
  }
  const { anthropicKey, ...publicSettings } = settings;
  return {
    version: chrome.runtime.getManifest().version,
    activated: !!auth,
    restaurant: auth?.restaurant || null,
    backendUrl: auth?.backendUrl || CONFIG.DEFAULT_BACKEND_URL,
    connection: realtime.getStatus(),
    platforms: rows,
    settings: { ...publicSettings, hasKey: !!anthropicKey },
    screenshotPermitted: await chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(() => false),
    log: log.slice(0, 40),
  };
}

async function saveSettings(patch) {
  const current = await store.getSettings();
  const next = { ...current };
  for (const k of ['aiEnabled', 'aiDetect', 'autoOpenTabs']) if (typeof patch[k] === 'boolean') next[k] = patch[k];
  if (typeof patch.aiBaseUrl === 'string') next.aiBaseUrl = patch.aiBaseUrl.trim();
  if (typeof patch.anthropicKey === 'string' && patch.anthropicKey.trim()) next.anthropicKey = patch.anthropicKey.trim();
  if (patch.clearKey) next.anthropicKey = '';
  await store.set('settings', next);
  await syncPlatforms();
}

// ---------------------------------------------------------------------------
// Mesajlar
// ---------------------------------------------------------------------------

async function handleContentMessage(msg, sender) {
  const platform = await platformForUrl(sender.tab.url || sender.url || '');
  if (msg.type === 'hello') {
    const [auth, s] = await Promise.all([store.getAuth(), store.getSettings()]);
    const aiReady = s.aiEnabled && !!s.anthropicKey;
    return {
      ok: true,
      activated: !!auth,
      platform,
      defaults: { actions: self.TEAI.DEFAULT_ACTIONS, confirmLabels: self.TEAI.DEFAULT_CONFIRM_LABELS, opposites: self.TEAI.OPPOSITES },
      settings: { aiEnabled: aiReady, aiDetect: aiReady && s.aiDetect, aiMaxSteps: CONFIG.AI_MAX_STEPS, aiDetectIntervalMs: CONFIG.AI_DETECT_INTERVAL_MS },
    };
  }
  if (!platform) return { ok: false, error: 'unknown_platform' };

  if (msg.type === 'orders') {
    const orders = (Array.isArray(msg.orders) ? msg.orders : []).filter((o) => o && typeof o.orderId === 'string' && o.orderId);
    return reportOrders(platform, orders, sender.tab);
  }
  if (msg.type === 'aiLocate') {
    try {
      const screenshot = await capture(sender.tab, { activate: true });
      const out = await ai.locate({ trigger: msg.trigger, platformName: platform.name, snapshot: msg.snapshot, screenshot, history: msg.history });
      return { ok: true, ...out };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  }
  if (msg.type === 'aiDetect') {
    try {
      const screenshot = await capture(sender.tab, { activate: false });
      return { ok: true, orders: await ai.detectOrders({ snapshot: msg.snapshot, screenshot }) };
    } catch (e) {
      await store.log('error', 'AI sipariş tespiti başarısız: ' + (e?.message || e));
      return { ok: false, error: e?.message || String(e) };
    }
  }
  return { ok: false, error: 'unknown_message' };
}

async function handlePopupMessage(msg) {
  switch (msg.type) {
    case 'getState':
      return getState();
    case 'activate':
      await activate(msg);
      return getState();
    case 'reconnect':
      await realtime.connect({ force: true });
      refreshConfig();
      return getState();
    case 'logout':
      await logout();
      return getState();
    case 'saveSettings':
      await saveSettings(msg.settings || {});
      return getState();
    case 'permissionsChanged':
      await syncPlatforms();
      return getState();
    default:
      throw new Error('Bilinmeyen mesaj');
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || sender.id !== chrome.runtime.id) return false;
  if (msg.type === 'state:changed') return false; // popup'a giden yayın
  // Eklentinin kendi sayfaları (popup; sekmede açılmış olsa bile) ile içerik betiklerini ayır.
  const fromExtensionPage = (sender.url || '').startsWith(chrome.runtime.getURL(''));
  const p = fromExtensionPage ? handlePopupMessage(msg) : sender.tab ? handleContentMessage(msg, sender) : Promise.reject(new Error('Bilinmeyen gönderici'));
  p.then(sendResponse, (e) => sendResponse({ ok: false, error: e?.message || String(e) }));
  return true;
});

// ---------------------------------------------------------------------------
// Yaşam döngüsü
// ---------------------------------------------------------------------------

realtime.setTriggerHandler(onAblyMessage);

chrome.runtime.onInstalled.addListener(() => {
  syncPlatforms();
});
chrome.permissions.onAdded.addListener(() => syncPlatforms());
chrome.permissions.onRemoved.addListener(() => syncPlatforms());

// Service worker uyutulursa alarm onu uyandırır ve bağlantıyı yeniden kurar.
chrome.alarms.create('teai-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.create('teai-config', { periodInMinutes: 15 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'teai-keepalive') realtime.connect();
  if (alarm.name === 'teai-config') refreshConfig();
});

realtime.connect();

// Test ve hata ayıklama için (service worker konsolundan çağrılabilir).
self.TEAI.debug = { runTrigger: (t) => enqueue(() => runTrigger(t)), getState, refreshConfig };
