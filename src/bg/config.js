// Sabit yapılandırma. Kendi backend'inize göre düzenleyin.
(function (root) {
  root.TEAI = Object.assign(root.TEAI || {}, {
    CONFIG: {
      // Kurulum ekranında "Backend adresi" boş bırakılırsa kullanılır.
      DEFAULT_BACKEND_URL: '',

      // Backend uç noktaları (backend adresine göre göreli).
      ENDPOINTS: {
        activate: '/api/extension/activate', // POST { activationCode }
        config: '/api/extension/config', // GET  -> { channel, platforms }
        ablyToken: '/api/extension/ably-token', // GET  -> Ably TokenRequest | TokenDetails
        orders: '/api/extension/orders', // POST { platform, orders: [...] }
        actionResults: '/api/extension/action-results', // POST { triggerId, ok, ... }
      },

      // Ably
      CHANNEL_PREFIX: 'restaurant:', // backend kanal adı vermezse: restaurant:<restaurantId>
      TRIGGER_MAX_AGE_MS: 2 * 60 * 1000, // bundan eski tetikler yok sayılır
      REWIND: '2m', // service worker uykudayken kaçan tetikleri geri al

      // Claude
      AI_MODEL: 'claude-opus-5-5',
      AI_EFFORT: 'low',
      AI_MAX_TOKENS: 16000,
      AI_MAX_STEPS: 5,
      AI_DETECT_INTERVAL_MS: 60 * 1000,

      LOG_LIMIT: 100,
      SEEN_LIMIT: 1000,
    },
  });
})(self);
