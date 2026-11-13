// Trigger Event AI - içerik betiği
// 1) Sayfadaki yeni siparişleri izler ve arka plana bildirir.
// 2) Arka plandan gelen aksiyonları (kabul, ret, hazır...) sayfada uygular.
(() => {
  // Eklenti yeniden yüklendiyse eski (yetim) kopyanın bayrağı geçersizdir.
  if (globalThis.__teaiContent && chrome.runtime?.id) return;
  globalThis.__teaiContent = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('tr');
  const normId = (s) => String(s || '').replace(/^#/, '').trim().toLocaleLowerCase('tr');

  const CLICKABLE =
    'button, [role="button"], a, input[type="button"], input[type="submit"], [role="menuitem"], [role="option"], [role="radio"], [role="tab"]';
  const INTERACTIVE =
    CLICKABLE + ', select, label, [role="link"], [role="checkbox"], [role="row"], [role="listitem"], [onclick], [tabindex]:not([tabindex="-1"]), [data-order-id]';
  const DIALOG = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [class*="modal" i], [class*="drawer" i], [class*="popup" i]';
  const CARD_ANCESTOR = 'li, tr, article, [role="row"], [role="listitem"], [class*="order" i], [class*="siparis" i], [class*="card" i]';
  const ID_PATTERNS = [
    /(?:sipariş|siparis|order)\s*(?:no|numarası|numarasi|kodu|id|number|code)?\.?\s*[:#-]?\s*#?([A-Z0-9][A-Z0-9-]{3,})/gi,
    /#([A-Z0-9][A-Z0-9-]{3,})/gi,
  ];
  const HTML_LIMIT = 120000;

  let platform = null;
  let defaults = { actions: {}, confirmLabels: [], opposites: {} };
  let settings = {};
  let activated = false;
  let observer = null;
  let scanTimer = null;
  let scanning = false;
  let busy = false; // bir aksiyon yürütülürken tarama yapılmaz
  const reported = new Set();
  let lastAiDetect = 0;
  let lastAiText = '';

  // --- arka planla iletişim -------------------------------------------------

  async function send(msg) {
    try {
      return (await chrome.runtime.sendMessage(msg)) || { ok: false, error: 'no_response' };
    } catch (e) {
      if (!chrome.runtime?.id) stop(); // eklenti kaldırıldı/yeniden yüklendi
      return { ok: false, error: e?.message || String(e) };
    }
  }

  // --- DOM yardımcıları -----------------------------------------------------

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.pointerEvents !== 'none';
  }

  const isDisabled = (el) => el.disabled === true || el.getAttribute('aria-disabled') === 'true';

  function elText(el) {
    return norm(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '');
  }

  function queryAll(root, selectors) {
    for (const sel of selectors || []) {
      try {
        const found = [...root.querySelectorAll(sel)];
        if (found.length) return found;
      } catch {
        /* geçersiz seçici */
      }
    }
    return [];
  }

  function wordMatch(text, label) {
    const i = text.indexOf(label);
    if (i < 0) return false;
    const before = text[i - 1];
    const after = text[i + label.length];
    const isWord = (ch) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
    return !isWord(before) && !isWord(after);
  }

  // Etiket listesine en iyi uyan tıklanabilir öğe (tam eşleşme > kelime eşleşmesi > kısa metin).
  function findByLabels(root, labels, selector = CLICKABLE) {
    const wanted = (labels || []).map(norm).filter(Boolean);
    if (!wanted.length) return null;
    let best = null;
    for (const el of root.querySelectorAll(selector)) {
      if (!isVisible(el) || isDisabled(el)) continue;
      const texts = [elText(el), norm(el.getAttribute('aria-label')), norm(el.getAttribute('title'))].filter(Boolean);
      let score = 0;
      for (const t of texts) {
        if (wanted.includes(t)) score = Math.max(score, 3);
        else if (t.length <= 40 && wanted.some((w) => wordMatch(t, w))) score = Math.max(score, 1);
      }
      if (!score) continue;
      const len = texts[0]?.length || 0;
      if (!best || score > best.score || (score === best.score && len < best.len)) best = { el, score, len };
    }
    return best?.el || null;
  }

  function matchesLabels(el, labels) {
    const t = elText(el);
    return (labels || []).map(norm).some((w) => t === w || (t.length <= 40 && wordMatch(t, w)));
  }

  // Metni verilen değeri içeren en küçük görünür öğe (sebep / süre seçenekleri için).
  function findOption(root, text) {
    const wanted = norm(text);
    if (!wanted) return null;
    let best = null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let el = walker.currentNode; el; el = walker.nextNode()) {
      if (el.children.length > 3) continue;
      const t = elText(el);
      if (!t || t.length > 120 || !(t === wanted || wordMatch(t, wanted))) continue;
      if (!isVisible(el)) continue;
      const exact = t === wanted ? 1 : 0;
      if (!best || exact > best.exact || (exact === best.exact && t.length < best.len)) best = { el, exact, len: t.length };
    }
    if (!best) return null;
    return best.el.closest('label, [role="radio"], [role="option"], [role="checkbox"], button, li') || best.el;
  }

  function click(el) {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1 }));
    el.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 }));
    if (typeof el.focus === 'function') el.focus({ preventScroll: true });
    el.dispatchEvent(new PointerEvent('pointerup', { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mouseup', init));
    el.dispatchEvent(new MouseEvent('click', init));
  }

  async function waitFor(fn, timeoutMs, stepMs = 150) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() >= end) return null;
      await sleep(stepMs);
    }
  }

  const visibleDialogs = () => [...document.querySelectorAll(DIALOG)].filter(isVisible);

  // --- sipariş tespiti ------------------------------------------------------

  function idsInText(text) {
    const ids = new Set();
    const custom = platform?.orderId?.regex;
    if (custom) {
      try {
        for (const m of text.matchAll(new RegExp(custom, 'gi'))) ids.add(normId(m[1] || m[0]));
      } catch {
        /* geçersiz regex */
      }
      if (ids.size) return ids;
    }
    for (const re of ID_PATTERNS) {
      for (const m of text.matchAll(re)) if (/\d/.test(m[1])) ids.add(normId(m[1]));
    }
    return ids;
  }

  function orderIdOf(card) {
    const cfg = platform.orderId || {};
    for (const attr of cfg.attributes || []) {
      const holder = card.hasAttribute(attr) ? card : card.querySelector(`[${CSS.escape(attr)}]`);
      const v = holder?.getAttribute(attr);
      if (v && v.trim()) return v.trim().replace(/^#/, '');
    }
    const bySel = queryAll(card, cfg.selectors)[0];
    if (bySel) {
      const t = (bySel.innerText || '').trim();
      const ids = idsInText(t);
      if (ids.size) return [...ids][0].toUpperCase();
      const bare = t.replace(/^[^A-Za-z0-9]+/, '');
      if (/^[A-Za-z0-9-]{4,}$/.test(bare) && /\d/.test(bare)) return bare;
    }
    // Kart metnindeki numarayı özgün yazımıyla al.
    const text = card.innerText || '';
    if (cfg.regex) {
      try {
        const m = new RegExp(cfg.regex, 'i').exec(text);
        if (m) return (m[1] || m[0]).trim().replace(/^#/, '');
      } catch {
        /* geçersiz regex */
      }
    }
    for (const re of ID_PATTERNS) {
      for (const m of text.matchAll(re)) if (/\d/.test(m[1])) return m[1];
    }
    return null;
  }

  // Bir metin düğümünden yukarı çıkarak tek siparişi kapsayan en geniş kartı bulur.
  function cardFromNode(node) {
    let el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    let card = el;
    for (let depth = 0; el && el !== document.body && depth < 8; depth++, el = el.parentElement) {
      if (idsInText(el.innerText || '').size > 1) break; // birden fazla sipariş içeriyor: fazla geniş
      card = el;
      if (el.matches(CARD_ANCESTOR)) break;
    }
    return card;
  }

  function findCards() {
    const bySelector = queryAll(document, platform.orderCard).filter(isVisible);
    if (bySelector.length) return bySelector;
    // Sezgisel: sipariş numarası içeren metin düğümlerinden kartlara çık.
    const cards = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(), count = 0; n && count < 300; n = walker.nextNode()) {
      const v = n.nodeValue;
      if (!v || v.length < 5 || !/\d/.test(v)) continue;
      const parent = n.parentElement;
      if (!parent || parent.closest('script, style, noscript')) continue;
      // Etiket ve numara ayrı düğümlerde olabilir ("Sipariş No:" + "<b>1234</b>").
      const ctx = (parent.innerText || v).slice(0, 200);
      if (!idsInText(ctx).size) continue;
      if (!isVisible(parent)) continue;
      cards.add(cardFromNode(n));
      count++;
    }
    // İç içe kartlarda en dıştakini tut.
    return [...cards].filter((c) => ![...cards].some((o) => o !== c && o.contains(c)));
  }

  function extractOrder(card) {
    const orderId = orderIdOf(card);
    if (!orderId) return null;
    const text = (card.innerText || '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
    const total = /(\d{1,3}(?:[.\s]\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:₺|TL\b)|₺\s*(\d[\d.,]*)/i.exec(text);
    return {
      orderId,
      text: text.slice(0, 4000),
      total: total ? (total[1] || total[2]) : null,
      detectedBy: 'dom',
      detectedAt: new Date().toISOString(),
    };
  }

  function findCardById(orderId) {
    const wanted = normId(orderId);
    for (const card of findCards()) {
      if (normId(orderIdOf(card)) === wanted) return card;
    }
    // Kart seçicileri/sezgisi bulamadıysa: numarayı içeren metin düğümünden çık.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.nodeValue || !norm(n.nodeValue).includes(wanted)) continue;
      const parent = n.parentElement;
      if (!parent || !isVisible(parent) || parent.closest(DIALOG)) continue;
      const tokens = norm(n.nodeValue).split(/[^\p{L}\p{N}-]+/u);
      if (!tokens.includes(wanted)) continue; // başka bir numaranın parçası olmasın
      return cardFromNode(n);
    }
    return null;
  }

  async function scan() {
    if (!platform || !activated || busy || scanning) return;
    scanning = true;
    try {
      const orders = [];
      const cards = findCards();
      for (const card of cards) {
        const o = extractOrder(card);
        if (o && !reported.has(o.orderId) && !orders.some((x) => x.orderId === o.orderId)) orders.push(o);
      }
      if (!cards.length && settings.aiDetect) orders.push(...(await aiDetect()));
      if (!orders.length) return;
      const res = await send({ type: 'orders', orders });
      if (res.ok) orders.forEach((o) => reported.add(o.orderId));
    } finally {
      scanning = false;
    }
  }

  async function aiDetect() {
    if (document.visibilityState !== 'visible') return [];
    if (Date.now() - lastAiDetect < (settings.aiDetectIntervalMs || 60000)) return [];
    const text = (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 20000);
    if (text.length < 40 || text === lastAiText) return []; // sayfa değişmediyse tekrar sorma
    lastAiDetect = Date.now();
    lastAiText = text;
    const res = await send({ type: 'aiDetect', snapshot: snapshot(false) });
    if (!res.ok) return [];
    return (res.orders || [])
      .filter((o) => !reported.has(o.orderId))
      .map((o) => ({ ...o, orderId: String(o.orderId).replace(/^#/, ''), detectedBy: 'ai', detectedAt: new Date().toISOString() }));
  }

  function scheduleScan(delay = 400) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, delay);
  }

  // --- AI için sayfa görüntüsü ----------------------------------------------

  function snapshot(withElements) {
    document.querySelectorAll('[data-teai-id]').forEach((e) => e.removeAttribute('data-teai-id'));
    let elements;
    if (withElements) {
      elements = [];
      const seen = new Set();
      const candidates = [...document.querySelectorAll(INTERACTIVE), ...findCards()];
      for (const el of candidates) {
        if (elements.length >= 400) break;
        if (seen.has(el) || !isVisible(el)) continue;
        seen.add(el);
        const id = elements.length + 1;
        el.setAttribute('data-teai-id', String(id));
        const r = el.getBoundingClientRect();
        elements.push({
          id,
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || undefined,
          text: elText(el).slice(0, 120),
          x: Math.round(r.left),
          y: Math.round(r.top),
          w: Math.round(r.width),
          h: Math.round(r.height),
          disabled: isDisabled(el) || undefined,
        });
      }
    }
    const KEEP = new Set(['data-teai-id', 'role', 'aria-label', 'aria-selected', 'aria-checked', 'aria-disabled', 'disabled', 'type', 'title', 'placeholder', 'data-testid', 'data-order-id', 'class']);
    const clone = document.body.cloneNode(true);
    clone.querySelectorAll('script, style, svg, noscript, iframe, link, meta, template, canvas, video, audio, picture, source, img').forEach((e) => e.remove());
    for (const el of clone.querySelectorAll('*')) {
      for (const a of [...el.attributes]) {
        if (!KEEP.has(a.name)) el.removeAttribute(a.name);
        else if (a.name === 'class' && a.value.length > 80) el.setAttribute('class', a.value.slice(0, 80));
      }
    }
    let html = clone.innerHTML.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ');
    const truncated = html.length > HTML_LIMIT;
    if (truncated) html = html.slice(0, HTML_LIMIT);
    return { url: location.href, viewport: { width: innerWidth, height: innerHeight }, elements, html, truncated };
  }

  // --- aksiyon yürütme ------------------------------------------------------

  const actionCfg = (name) => {
    const base = defaults.actions[name];
    const own = platform.actions?.[name];
    if (!base && !own) return null;
    return { ...(base || {}), ...(own || {}), labels: [...(own?.labels || []), ...(base?.labels || [])] };
  };

  function findActionButton(root, cfg) {
    const bySel = queryAll(root, cfg.selectors).find((el) => isVisible(el) && !isDisabled(el));
    return bySel || findByLabels(root, cfg.labels);
  }

  // Açık bir detay penceresinde (ya da siparişin kendi detay sayfasında) aksiyon butonu.
  function findActionInDetail(cfg, orderId) {
    const wanted = normId(orderId);
    for (const d of visibleDialogs().reverse()) {
      if (!norm(d.innerText).includes(wanted)) continue;
      const btn = findActionButton(d, cfg);
      if (btn) return btn;
    }
    if (normId(decodeURIComponent(location.href)).includes(wanted)) return findActionButton(document, cfg);
    return null;
  }

  function selections(params) {
    const list = [];
    if (Array.isArray(params.select)) list.push(...params.select.map(String));
    if (params.reason) list.push(String(params.reason));
    if (params.prepTime != null) list.push(`${params.prepTime} dk`, `${params.prepTime} dakika`, `${params.prepTime} min`);
    return list;
  }

  // Tıklamadan sonra açılan pencerede seçenekleri işaretler ve onay butonuna basar.
  async function followUp(cfg, params, dialogsBefore, clicked) {
    const newDialog = () => visibleDialogs().reverse().find((d) => !dialogsBefore.has(d));
    const picks = selections(params);
    const dialog = await waitFor(newDialog, picks.length ? 2500 : 1500);
    if (!dialog) return;
    let picked = false;
    for (const text of picks) {
      if (picked && /dk$|dakika$|min$/.test(text)) continue; // hazırlık süresi için tek eşleşme yeter
      const opt = findOption(dialog, text);
      if (opt && opt !== clicked) {
        click(opt);
        picked = picked || /dk$|dakika$|min$/.test(text);
        await sleep(250);
      }
    }
    const labels = cfg.confirmLabels || platform.confirmLabels || [...cfg.labels, ...defaults.confirmLabels];
    const confirm = await waitFor(() => {
      const d = newDialog();
      return d && findByLabels(d, labels);
    }, 1500);
    if (confirm && confirm !== clicked) {
      click(confirm);
      await sleep(300);
    }
  }

  async function execute(trigger) {
    if (!platform) return { ok: false, error: 'unknown_platform' };
    const cfg = actionCfg(trigger.action);
    if (!cfg) return { ok: false, error: 'unknown_action' };
    const params = trigger.params || {};

    let card = findCardById(trigger.orderId);
    let btn = card ? findActionButton(card, cfg) : findActionInDetail(cfg, trigger.orderId);
    if (!btn && card) {
      // Buton kartta değil: detayı aç ve orada ara.
      const opener = queryAll(card, platform.orderOpen).find(isVisible) || card;
      click(opener);
      btn = await waitFor(() => findActionInDetail(cfg, trigger.orderId), 3000);
    }

    if (btn) {
      const dialogsBefore = new Set(visibleDialogs());
      click(btn);
      await followUp(cfg, params, dialogsBefore, btn);
      await sleep(700);
      // Doğrulama: buton kaybolduysa ya da artık tıklanamıyorsa aksiyon işlenmiştir.
      const verified = !btn.isConnected || !isVisible(btn) || isDisabled(btn);
      return { ok: true, method: 'selector', verified };
    }

    if (!settings.aiEnabled) {
      return card
        ? { ok: false, error: 'button_not_found', detail: 'Sipariş bulundu ama aksiyon butonu bulunamadı (AI kapalı)' }
        : { ok: false, error: 'order_not_found' };
    }
    return executeWithAi(trigger);
  }

  async function executeWithAi(trigger) {
    const history = [];
    const opposing = (defaults.opposites[trigger.action] || []).flatMap((a) => actionCfg(a)?.labels || []);
    const maxSteps = settings.aiMaxSteps || 5;
    for (let step = 0; step < maxSteps; step++) {
      const res = await send({ type: 'aiLocate', trigger, history, snapshot: snapshot(true) });
      if (!res.ok) return { ok: false, error: 'ai_error', detail: res.error };
      if (res.status === 'done') {
        return history.length
          ? { ok: true, method: 'ai', verified: true }
          : { ok: false, error: 'already_done', detail: res.reason };
      }
      if (res.status !== 'click') {
        return { ok: false, error: history.length ? 'ai_incomplete' : 'order_not_found', detail: res.reason };
      }
      const el = document.querySelector(`[data-teai-id="${Number(res.elementId)}"]`);
      if (!el || !isVisible(el)) return { ok: false, error: 'ai_element_missing', detail: res.reason };
      // Güvenlik ağı: AI zıt aksiyonun butonunu seçtiyse tıklama.
      if (matchesLabels(el, opposing)) {
        return { ok: false, error: 'ai_guard', detail: `AI zıt aksiyon butonunu seçti: "${elText(el).slice(0, 60)}"` };
      }
      click(el);
      history.push({ text: elText(el).slice(0, 80), reason: res.reason });
      await sleep(1200);
      if (res.final) return { ok: true, method: 'ai', verified: false };
    }
    return { ok: false, error: 'ai_max_steps' };
  }

  // --- başlatma -------------------------------------------------------------

  async function hello() {
    const res = await send({ type: 'hello' });
    if (!res.ok) return;
    platform = res.platform;
    defaults = res.defaults || defaults;
    settings = res.settings || {};
    activated = !!res.activated;
    if (!platform) return stop();
    if (!observer) {
      observer = new MutationObserver(() => scheduleScan());
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    }
    scheduleScan(800);
  }

  function stop() {
    observer?.disconnect();
    observer = null;
    clearTimeout(scanTimer);
    clearInterval(rescanInterval);
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || !msg) return false;
    if (msg.type === 'ping') {
      sendResponse({ ok: true, platform: platform?.id || null });
      return false;
    }
    if (msg.type === 'config:changed') {
      hello();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'execute') {
      busy = true;
      execute(msg.trigger)
        .catch((e) => ({ ok: false, error: 'content_error', detail: e?.message || String(e) }))
        .then((r) => {
          busy = false;
          sendResponse(r);
          scheduleScan(1000);
        });
      return true;
    }
    return false;
  });

  // Gönderilemeyen siparişleri yeniden denemek ve kaçan değişiklikleri yakalamak için.
  const rescanInterval = setInterval(() => (platform ? scan() : hello()), 30000);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && scheduleScan());

  hello();
})();
