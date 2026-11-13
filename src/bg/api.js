// Backend HTTP istemcisi (token tabanlı kimlik doğrulama).
(function (root) {
  const { CONFIG, store } = root.TEAI;

  class ApiError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status;
    }
  }

  function normalizeBackendUrl(input) {
    const raw = (input || CONFIG.DEFAULT_BACKEND_URL || '').trim();
    if (!raw) throw new ApiError('Backend adresi girilmedi', 0);
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new ApiError('Backend adresi geçersiz', 0);
    }
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
      throw new ApiError('Backend adresi https olmalı', 0);
    }
    return u.origin + u.pathname.replace(/\/+$/, '');
  }

  async function request(method, path, body, { backendUrl, token, timeoutMs = 15000 } = {}) {
    if (!backendUrl) {
      const auth = await store.getAuth();
      if (!auth) throw new ApiError('Eklenti etkinleştirilmemiş', 401);
      backendUrl = auth.backendUrl;
      token = auth.token;
    }
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    let res;
    try {
      res = await fetch(backendUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        credentials: 'omit',
      });
    } catch (e) {
      throw new ApiError('Backend\'e ulaşılamadı: ' + (e?.message || e), 0);
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* JSON olmayan yanıt */
    }
    if (!res.ok) {
      throw new ApiError((data && (data.error || data.message)) || 'HTTP ' + res.status, res.status);
    }
    return data;
  }

  // Geçici hatalarda (ağ, 5xx, 429) üstel beklemeyle yeniden dener.
  async function requestWithRetry(method, path, body, tries = 4) {
    let delay = 1000;
    for (let i = 1; ; i++) {
      try {
        return await request(method, path, body);
      } catch (e) {
        const retryable = e.status === 0 || e.status === 429 || e.status >= 500;
        if (!retryable || i >= tries) throw e;
        await new Promise((r) => setTimeout(r, delay));
        delay *= 2;
      }
    }
  }

  const api = {
    ApiError,
    normalizeBackendUrl,
    activate: (backendUrl, activationCode) =>
      request(
        'POST',
        CONFIG.ENDPOINTS.activate,
        { activationCode, extensionVersion: chrome.runtime.getManifest().version },
        { backendUrl },
      ),
    getConfig: () => request('GET', CONFIG.ENDPOINTS.config),
    getAblyToken: () => request('GET', CONFIG.ENDPOINTS.ablyToken),
    postOrders: (payload) => requestWithRetry('POST', CONFIG.ENDPOINTS.orders, payload),
    postActionResult: (payload) => requestWithRetry('POST', CONFIG.ENDPOINTS.actionResults, payload),
  };

  Object.assign(root.TEAI, { api });
})(self);
