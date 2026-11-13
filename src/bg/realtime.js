// Ably Realtime bağlantısı: backend'den gelen tetikleri dinler.
(function (root) {
  const { CONFIG, store, api } = root.TEAI;

  let client = null;
  let channel = null;
  let channelName = null;
  let onTrigger = () => {};
  const status = { state: 'idle', error: null, since: Date.now() };

  function setStatus(state, error) {
    if (status.state === state && (error || null) === status.error) return;
    Object.assign(status, { state, error: error || null, since: Date.now() });
    updateBadge();
    chrome.runtime.sendMessage({ type: 'state:changed' }).catch(() => {});
  }

  function updateBadge() {
    const map = {
      connected: ['', '#16a34a'],
      connecting: ['…', '#d97706'],
      disconnected: ['!', '#d97706'],
      suspended: ['!', '#dc2626'],
      failed: ['!', '#dc2626'],
      closed: ['', '#6b7280'],
      idle: ['', '#6b7280'],
    };
    const [text, color] = map[status.state] || ['', '#6b7280'];
    chrome.action.setBadgeText({ text }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  }

  function disconnect() {
    if (client) {
      try {
        client.close();
      } catch {
        /* zaten kapalı */
      }
    }
    client = null;
    channel = null;
    channelName = null;
    setStatus('idle');
  }

  async function connect({ force = false } = {}) {
    const auth = await store.getAuth();
    if (!auth) {
      disconnect();
      return;
    }
    if (client && !force) {
      const s = client.connection.state;
      if (s === 'connected' || s === 'connecting') return;
      if (s === 'disconnected' || s === 'suspended') {
        client.connect(); // beklemeden hemen yeniden dene
        return;
      }
    }
    if (client) {
      try {
        client.close();
      } catch {
        /* yoksay */
      }
    }

    setStatus('connecting');
    const name = auth.channel || CONFIG.CHANNEL_PREFIX + auth.restaurant.id;
    const c = new Ably.Realtime({
      // Ably anahtarı eklentide tutulmaz; kısa ömürlü token backend'den alınır.
      authCallback: (_params, cb) => {
        api.getAblyToken().then(
          (token) => cb(null, token),
          (e) => cb(e?.message || String(e), null),
        );
      },
      echoMessages: false,
      disconnectedRetryTimeout: 5000,
      suspendedRetryTimeout: 15000,
    });
    client = c;
    channelName = name;

    c.connection.on((change) => {
      if (client !== c) return;
      const err = change.reason ? change.reason.message || String(change.reason) : null;
      setStatus(change.current, err);
      if (change.current === 'failed') store.log('error', 'Ably bağlantısı başarısız: ' + (err || 'bilinmeyen hata'));
    });

    channel = c.channels.get(name, { params: { rewind: CONFIG.REWIND } });
    channel.on('failed', (change) => {
      store.log('error', `Kanal aboneliği başarısız (${name}): ${change.reason?.message || ''}`);
    });
    try {
      await channel.subscribe((msg) => {
        Promise.resolve(onTrigger(msg)).catch((e) => store.log('error', 'Tetik işlenemedi: ' + (e?.message || e)));
      });
    } catch (e) {
      if (client === c) store.log('error', `Kanala abone olunamadı (${name}): ${e?.message || e}`);
      return;
    }
    // Backend eklentinin çevrimiçi olduğunu görebilsin (token'da clientId yoksa sessizce atlanır).
    channel.presence.enter({ extensionVersion: chrome.runtime.getManifest().version }).catch(() => {});
  }

  Object.assign(root.TEAI, {
    realtime: {
      connect,
      disconnect,
      getStatus: () => ({ ...status, channel: channelName }),
      setTriggerHandler: (fn) => {
        onTrigger = fn;
      },
    },
  });
})(self);
