const $ = (id) => document.getElementById(id);

const STATE_TEXT = {
  idle: 'Bağlı değil',
  initialized: 'Bağlanıyor',
  connecting: 'Bağlanıyor',
  connected: 'Bağlı',
  disconnected: 'Bağlantı koptu',
  suspended: 'Askıda',
  closing: 'Kapanıyor',
  closed: 'Kapalı',
  failed: 'Hata',
};

let settingsDirty = false;

async function call(type, extra) {
  const res = await chrome.runtime.sendMessage({ type, ...(extra || {}) });
  if (res && res.ok === false && res.error) throw new Error(res.error);
  return res;
}

function showError(message) {
  $('error').textContent = message || '';
  $('error').hidden = !message;
}

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props || {});
  node.append(...children);
  return node;
}

function render(state) {
  $('version').textContent = state.version;
  $('setup').hidden = state.activated;
  $('main').hidden = !state.activated;
  $('restaurant').textContent = state.restaurant ? state.restaurant.name || 'Restoran ' + state.restaurant.id : 'Etkinleştirilmedi';

  const conn = state.connection;
  const cls = conn.state === 'initialized' ? 'connecting' : conn.state;
  $('status').className = 'pill ' + (state.activated ? cls : 'idle');
  $('statusText').textContent = state.activated ? STATE_TEXT[conn.state] || conn.state : 'Kurulum gerekli';

  if (!state.activated) {
    if (!$('backendUrl').value && state.backendUrl) $('backendUrl').value = state.backendUrl;
    return;
  }

  $('connDetail').textContent = conn.error ? conn.error : conn.channel ? 'Kanal: ' + conn.channel : '';
  $('connDetail').title = $('connDetail').textContent;

  // Platformlar
  const list = $('platforms');
  list.replaceChildren();
  for (const p of state.platforms) {
    const info = !p.matches.length
      ? 'adres tanımsız'
      : !p.permitted
        ? 'izin gerekli'
        : p.tabs
          ? `${p.tabs} sekme açık`
          : 'sekme açık değil';
    const li = el('li', null, el('span', { className: 'grow' }, p.name), el('span', { className: 'muted' }, info));
    if (p.matches.length && !p.permitted) {
      const btn = el('button', { type: 'button' }, 'İzin ver');
      btn.addEventListener('click', async () => {
        try {
          if (await chrome.permissions.request({ origins: p.matches })) render(await call('permissionsChanged'));
        } catch (e) {
          showError(e.message);
        }
      });
      li.append(btn);
    }
    list.append(li);
  }

  // Ayarlar (kullanıcı düzenlerken üzerine yazma)
  if (!settingsDirty) {
    $('aiEnabled').checked = state.settings.aiEnabled;
    $('aiDetect').checked = state.settings.aiDetect;
    $('autoOpenTabs').checked = state.settings.autoOpenTabs;
    $('aiBaseUrl').value = state.settings.aiBaseUrl || '';
  }
  $('keyState').textContent = state.settings.hasKey ? '(kayıtlı)' : '(girilmedi)';
  $('shotBtn').hidden = $('shotNote').hidden = state.screenshotPermitted;

  // Günlük
  const log = $('log');
  log.replaceChildren();
  if (!state.log.length) log.append(el('li', { className: 'empty' }, 'Henüz olay yok'));
  for (const entry of state.log) {
    const time = new Date(entry.t).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    log.append(el('li', { className: entry.level }, el('time', null, time), el('span', { className: 'msg' }, entry.message)));
  }
}

async function refresh() {
  try {
    render(await call('getState'));
  } catch (e) {
    showError(e.message);
  }
}

// --- Kurulum ---------------------------------------------------------------

async function loadDraft() {
  const { draft } = await chrome.storage.local.get('draft');
  if (draft) {
    $('code').value = draft.code || '';
    $('backendUrl').value = draft.backendUrl || '';
  }
}
const saveDraft = () => chrome.storage.local.set({ draft: { code: $('code').value, backendUrl: $('backendUrl').value } });
$('code').addEventListener('input', saveDraft);
$('backendUrl').addEventListener('input', saveDraft);

$('activateForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  const code = $('code').value.trim();
  const backendUrl = $('backendUrl').value.trim();
  $('activateBtn').disabled = true;
  try {
    // Backend'e CORS'a takılmadan erişebilmek için o adrese özel izin iste.
    // (İzin penceresi popup'ı kapatırsa taslak saklıdır; yeniden "Etkinleştir"e basmak yeterlidir.)
    if (backendUrl) {
      try {
        await chrome.permissions.request({ origins: [new URL(backendUrl).origin + '/*'] });
      } catch {
        /* geçersiz adres: arka plan anlamlı hata döndürür */
      }
    }
    const state = await call('activate', { code, backendUrl });
    await chrome.storage.local.remove('draft');
    render(state);
  } catch (err) {
    showError(err.message);
  } finally {
    $('activateBtn').disabled = false;
  }
});

// --- Ana ekran -------------------------------------------------------------

$('reconnectBtn').addEventListener('click', async () => {
  showError('');
  $('reconnectBtn').disabled = true;
  try {
    render(await call('reconnect'));
  } catch (e) {
    showError(e.message);
  } finally {
    $('reconnectBtn').disabled = false;
  }
});

for (const id of ['aiEnabled', 'aiDetect', 'autoOpenTabs', 'aiBaseUrl', 'anthropicKey']) {
  $(id).addEventListener('input', () => {
    settingsDirty = true;
    $('saved').hidden = true;
  });
}

$('saveBtn').addEventListener('click', async () => {
  showError('');
  try {
    const baseUrl = $('aiBaseUrl').value.trim();
    if (baseUrl) {
      await chrome.permissions.request({ origins: [new URL(baseUrl).origin + '/*'] }).catch(() => false);
    }
    const state = await call('saveSettings', {
      settings: {
        aiEnabled: $('aiEnabled').checked,
        aiDetect: $('aiDetect').checked,
        autoOpenTabs: $('autoOpenTabs').checked,
        aiBaseUrl: baseUrl,
        anthropicKey: $('anthropicKey').value,
      },
    });
    $('anthropicKey').value = '';
    settingsDirty = false;
    $('saved').hidden = false;
    render(state);
  } catch (e) {
    showError(e.message);
  }
});

$('shotBtn').addEventListener('click', async () => {
  try {
    if (await chrome.permissions.request({ origins: ['<all_urls>'] })) render(await call('permissionsChanged'));
  } catch (e) {
    showError(e.message);
  }
});

$('logoutBtn').addEventListener('click', async () => {
  if (!confirm('Oturum kapatılsın mı? Otomasyon duracak.')) return;
  try {
    render(await call('logout'));
  } catch (e) {
    showError(e.message);
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'state:changed') refresh();
});

loadDraft().then(refresh);
setInterval(refresh, 3000);
