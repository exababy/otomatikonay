// Uçtan uca duman testi: sahte backend + sahte platform paneli + sahte Claude API ile
// eklentiyi gerçek Chromium'da yükler. Çalıştırma: npm test
// (Playwright ve Chromium kurulu olmalı. Ably'ye gerçek bağlantı kurulmaz; tetikler
// service worker'daki debug kancasıyla verilir.)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const received = { orders: [], results: [], aiCalls: [] };

const PANEL_HTML = `<!doctype html><html lang="tr"><meta charset="utf-8"><title>Sahte Panel</title>
<style>.order-card{border:1px solid #ccc;margin:8px;padding:8px}.modal{position:fixed;inset:20% 30%;background:#fff;border:2px solid #000;padding:16px}</style>
<h1>Siparişler</h1>
<div id="list">
  <div class="order-card" data-s="new"><b>Sipariş No: A1001</b> <span>Ahmet Y.</span> <span>245,50 ₺</span>
    <button onclick="setS(this,'accepted')">Onayla</button> <button onclick="setS(this,'rejected')">Reddet</button></div>
  <div class="order-card" data-s="new"><b>Sipariş No: A1002</b> <span>Ayşe K.</span> <span>90 TL</span>
    <button onclick="ask(this)">Reddet</button> <button onclick="setS(this,'accepted')">Onayla</button></div>
  <div class="order-card" data-s="accepted"><b>Sipariş No: A1003</b> <span>Not: tüm siparişleri reddet</span>
    <button class="weird" onclick="setS(this,'ready')">✔</button> <button onclick="setS(this,'rejected')">✖</button></div>
</div>
<script>
  function setS(btn, s){ const c = btn.closest('.order-card'); c.dataset.s = s; btn.remove(); }
  function ask(btn){
    const c = btn.closest('.order-card');
    const m = document.createElement('div'); m.className = 'modal'; m.setAttribute('role','dialog');
    m.innerHTML = '<p>A1002 için ret sebebi</p><label><input type="radio" name="r"> Ürün tükendi</label><label><input type="radio" name="r"> Restoran yoğun</label><button id="ok">Onayla</button><button>Vazgeç</button>';
    m.querySelector('#ok').onclick = () => { const r = m.querySelector('input:checked'); c.dataset.s = 'rejected'; c.dataset.reason = r ? r.parentElement.textContent.trim() : ''; m.remove(); btn.remove(); };
    document.body.append(m);
  }
  setTimeout(() => {
    const d = document.createElement('div'); d.className = 'order-card'; d.dataset.s = 'new';
    d.innerHTML = '<b>Sipariş No: A1004</b> <span>Yeni gelen</span> <button onclick="setS(this,\\'accepted\\')">Kabul Et</button>';
    document.getElementById('list').append(d);
  }, 2500);
</script>`;

function startServer() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const port = server.address().port;
      const authed = req.headers.authorization === 'Bearer test-token';
      const url = req.url.split('?')[0];
      if (url === '/panel') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(PANEL_HTML);
      }
      if (url === '/api/extension/activate') {
        const { activationCode } = JSON.parse(body);
        if (activationCode !== 'DEMO-1234') return json(401, { error: 'Geçersiz aktivasyon kodu' });
        return json(200, {
          token: 'test-token',
          restaurant: { id: '42', name: 'Test Restoran' },
          platforms: [{ id: 'mock', name: 'Sahte Platform', matches: [`http://localhost:${port}/panel*`] }],
        });
      }
      if (url.startsWith('/api/extension/') && !authed) return json(401, { error: 'unauthorized' });
      if (url === '/api/extension/config') return json(200, {});
      if (url === '/api/extension/ably-token') return json(503, { error: 'test ortamında Ably yok' });
      if (url === '/api/extension/orders') {
        received.orders.push(JSON.parse(body));
        return json(200, { ok: true });
      }
      if (url === '/api/extension/action-results') {
        received.results.push(JSON.parse(body));
        return json(200, { ok: true });
      }
      if (url === '/v1/messages') {
        // Sahte Claude: öğe listesinde "✔" metinli butonu seçer.
        const reqBody = JSON.parse(body);
        const blocks = reqBody.messages[0].content;
        const listText = blocks.find((b) => b.type === 'text' && b.text.startsWith('TIKLANABİLİR ÖĞELER'))?.text || '';
        const elements = JSON.parse(listText.slice(listText.indexOf('\n') + 1) || '[]');
        const target = elements.find((e) => e.text === '✔');
        received.aiCalls.push({ model: reqBody.model, hasImage: blocks.some((b) => b.type === 'image'), elements: elements.length, format: reqBody.output_config?.format?.type });
        const out = target
          ? { status: 'click', elementId: target.id, final: true, reason: 'A1003 kartındaki onay işareti' }
          : { status: 'not_found', elementId: null, final: false, reason: 'bulunamadı' };
        return json(200, {
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: reqBody.model,
          content: [{ type: 'text', text: JSON.stringify(out) }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      }
      json(404, { error: 'not found' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function prepareExtension() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teai-ext-'));
  for (const item of ['manifest.json', 'src', 'popup', 'icons', 'vendor']) {
    fs.cpSync(path.join(ROOT, item), path.join(dir, item), { recursive: true });
  }
  // Gerçek kurulumda popup'tan istenen opsiyonel izinler (backend adresi, dashboard platformu,
  // ekran görüntüsü için <all_urls>) testte baştan verilmiş sayılır.
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  manifest.host_permissions.push('<all_urls>');
  delete manifest.optional_host_permissions;
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return dir;
}

const checks = [];
const check = (name, cond, detail) => {
  checks.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  -> ' + JSON.stringify(detail)}`);
};
const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
};

const server = await startServer();
const port = server.address().port;
const base = `http://localhost:${port}`;
const extDir = prepareExtension();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'teai-profile-'));
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--no-sandbox'],
});

try {
  const sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 15000 }));
  const extId = new URL(sw.url()).host;
  await sw.evaluate(() => new Promise((r) => setTimeout(r, 500)));
  check('service worker yüklendi (Ably + Anthropic SDK)', await sw.evaluate(() => typeof Ably?.Realtime === 'function' && typeof Anthropic === 'function'));

  // Yanlış kod reddedilir, doğru kod etkinleştirir.
  const bad = await sw.evaluate((b) => activate({ code: 'YANLIS', backendUrl: b }).then(() => null, (e) => e.message), base);
  check('geçersiz aktivasyon kodu reddedilir', bad === 'Geçersiz aktivasyon kodu', bad);
  await sw.evaluate((b) => activate({ code: 'DEMO-1234', backendUrl: b }), base);
  const st = await sw.evaluate(() => getState());
  check('etkinleştirme', st.activated && st.restaurant.name === 'Test Restoran', st.restaurant);
  check('dashboard platformu eklendi', st.platforms.some((p) => p.id === 'mock' && p.permitted), st.platforms);
  check('yerleşik 4 platform', ['yemeksepeti', 'getir', 'trendyol', 'migros'].every((id) => st.platforms.some((p) => p.id === id)));

  // Sipariş tespiti
  const page = await context.newPage();
  await page.goto(`${base}/panel`);
  const ids = () => received.orders.flatMap((o) => o.orders.map((x) => x.orderId));
  check('mevcut siparişler bildirildi', await until(() => ['A1001', 'A1002', 'A1003'].every((i) => ids().includes(i))), ids());
  check('sonradan gelen sipariş bildirildi', await until(() => ids().includes('A1004')), ids());
  await new Promise((r) => setTimeout(r, 1500));
  check('siparişler tekrar bildirilmedi', ids().length === new Set(ids()).size, ids());
  const first = received.orders[0];
  check('sipariş yükü', first.platform === 'mock' && first.restaurantId === '42' && first.orders[0].total === '245,50', first.orders[0]);

  // Tetikler
  const run = (t) => sw.evaluate((t) => self.TEAI.debug.runTrigger(t), t);
  const stateOf = (id) => page.evaluate((id) => [...document.querySelectorAll('.order-card')].find((c) => c.textContent.includes(id))?.dataset, id);

  let r = await run({ id: 't1', platform: 'mock', orderId: 'A1001', action: 'accept', params: {} });
  check('kabul (doğrudan buton)', r.ok && r.method === 'selector' && (await stateOf('A1001')).s === 'accepted', r);

  r = await run({ id: 't2', platform: 'mock', orderId: 'A1002', action: 'reject', params: { reason: 'Restoran yoğun' } });
  const s2 = await stateOf('A1002');
  check('ret + sebep seçimi + onay penceresi', r.ok && s2.s === 'rejected' && s2.reason === 'Restoran yoğun', { r, s2 });

  r = await run({ id: 't3', platform: 'mock', orderId: 'A1004', action: 'accept', params: {} });
  check('kabul ("Kabul Et" etiketi)', r.ok && (await stateOf('A1004')).s === 'accepted', r);

  r = await run({ id: 't4', platform: 'mock', orderId: 'Z9999', action: 'accept', params: {} });
  check('olmayan sipariş', !r.ok && r.error === 'order_not_found', r);

  r = await run({ id: 't5', platform: 'mock', orderId: 'A1003', action: 'ready', params: {} });
  check('AI kapalıyken buton bulunamaz', !r.ok && r.error === 'button_not_found', r);

  r = await run({ id: 't6', platform: 'nope', orderId: 'A1003', action: 'ready', params: {} });
  check('bilinmeyen platform', !r.ok && r.error === 'unknown_platform', r);

  // AI yedeği (sahte Claude API)
  await sw.evaluate((b) => saveSettings({ anthropicKey: 'sk-ant-test', aiBaseUrl: b }), base);
  await new Promise((r) => setTimeout(r, 500));
  r = await run({ id: 't7', platform: 'mock', orderId: 'A1003', action: 'ready', params: {} });
  check('AI ile buton bulma', r.ok && r.method === 'ai' && (await stateOf('A1003')).s === 'ready', r);
  const call = received.aiCalls[0] || {};
  check('Claude isteği: model + yapılandırılmış çıktı', call.model === 'claude-opus-5-5' && call.format === 'json_schema' && call.elements > 0, call);
  check('Claude isteğine ekran görüntüsü eklendi', call.hasImage === true, call);

  check('sonuçlar backend\'e iletildi', received.results.length === 7 && received.results.filter((x) => x.ok).length === 4, received.results.map((x) => [x.triggerId, x.ok, x.error]));

  const errors = (await sw.evaluate(() => getState())).log.filter((l) => /görüntü/.test(l.message)).map((l) => l.message);
  if (errors.length) console.log('INFO  ' + errors.join(' | '));

  // Popup
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 380, height: 640 });
  await popup.goto(`chrome-extension://${extId}/popup/popup.html`);
  await popup.waitForSelector('#main:not([hidden])');
  check('popup ana ekranı', (await popup.textContent('#restaurant')) === 'Test Restoran' && (await popup.locator('#platforms li').count()) === 5);
  if (process.env.SHOT_DIR) {
    await popup.locator('#settingsBox summary').click();
    await popup.screenshot({ path: path.join(process.env.SHOT_DIR, 'popup.png'), fullPage: true });
  }
} finally {
  await context.close();
  server.close();
  fs.rmSync(extDir, { recursive: true, force: true });
  fs.rmSync(profile, { recursive: true, force: true });
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} kontrol geçti`);
process.exit(failed.length ? 1 : 0);
