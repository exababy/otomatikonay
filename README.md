# Trigger Event AI

Türk yemek sipariş platformlarında (Yemeksepeti, Getir, Trendyol Yemek, Migros Yemek ve dashboard'dan eklenen diğerleri) sipariş durum değişikliklerini otomatikleştiren Chrome eklentisi (Manifest V3).

- **Backend → Platform:** Backend'iniz Ably üzerinden bir tetik yayınlar (kabul, ret, hazırlanıyor, hazır, yola çıktı, teslim edildi); eklenti açık olan platform panelinde ilgili siparişi bulur ve butona basar, sonucu backend'e bildirir.
- **Platform → Backend:** Panel sayfası `MutationObserver` ile izlenir; yeni görünen siparişler backend'e gönderilir (her sipariş bir kez).
- **AI yedeği:** Seçiciler ve metin eşleştirme butonu bulamazsa ekran görüntüsü + sadeleştirilmiş sayfa HTML'i Claude'a gönderilir ve tıklanacak öğe ondan alınır. İsteğe bağlı olarak sipariş tespiti için de kullanılabilir.

## Gereksinimler

- Chrome 116 veya üzeri (ya da Manifest V3 destekleyen Chromium tabanlı bir tarayıcı)
- Eklentinin sözleşmesini uygulayan bir backend (aşağıda) ve tetikler için bir Ably hesabı
- AI yedeği için Claude API anahtarı (isteğe bağlı)
- Node.js yalnızca vendor dosyalarını yeniden üretmek ve testi çalıştırmak için gerekir; eklentinin kendisi derleme gerektirmez

## Kurulum

1. `chrome://extensions` → **Geliştirici modu** → **Paketlenmemiş öğe yükle** → bu klasörü seçin.
2. Eklenti simgesine tıklayın, **restoran aktivasyon kodunu** ve **backend adresini** girin, **Etkinleştir**'e basın.
   (Backend adresini herkes için sabitlemek isterseniz `src/bg/config.js` → `DEFAULT_BACKEND_URL`.)
3. Platform panellerini sekmelerde açık tutun (**Ayarlar**'daki *Tetik gelince kapalı paneli otomatik aç* seçeneği, platform tanımında `panelUrl` varsa kapalı paneli kendisi açar). AI için **Ayarlar**'dan Claude API anahtarını girin; AI Vision'ın ekran görüntüsü alabilmesi için **Ekran görüntüsü izni ver**'e basın (verilmezse AI yalnızca HTML ile çalışır).

Vendor dosyaları (`vendor/ably.min.js`, `vendor/anthropic.js`) depoda hazırdır; yeniden üretmek için `npm install && npm run build:vendor`.

## Backend sözleşmesi

Tüm yollar `src/bg/config.js` → `ENDPOINTS` içinden değiştirilebilir. Etkinleştirme dışındaki istekler `Authorization: Bearer <token>` taşır.

| İstek | Gövde | Yanıt |
|---|---|---|
| `POST /api/extension/activate` | `{ activationCode, extensionVersion }` | `{ token, restaurant: { id, name }, channel?, platforms? }` |
| `GET /api/extension/config` | – | `{ channel?, platforms? }` (15 dakikada bir ve yeniden bağlanırken çekilir) |
| `GET /api/extension/ably-token` | – | Ably `TokenRequest` ya da `TokenDetails` (Ably anahtarı eklentiye verilmez) |
| `POST /api/extension/orders` | `{ platform, restaurantId, pageUrl, orders: [{ orderId, text, total, detectedBy, detectedAt }] }` | 2xx |
| `POST /api/extension/action-results` | `{ triggerId, platform, orderId, action, ok, method, verified, error, detail, durationMs, at }` | 2xx |

Backend eklenti kaynağına (`chrome-extension://…`) CORS izni vermiyorsa sorun olmaz: etkinleştirme sırasında backend adresi için tarayıcı izni istenir.

### Tetikler (Ably)

Kanal: backend'in döndürdüğü `channel`, yoksa `restaurant:<restaurantId>`. Olay adı `trigger` (ya da `order-action` / `order.action`):

```json
{
  "id": "trg_123",
  "platform": "yemeksepeti",
  "orderId": "A1B2C3",
  "action": "accept",
  "params": { "prepTime": 20, "reason": "Restoran yoğun", "select": ["…"] }
}
```

- `action`: `accept`, `reject`, `prepare`, `ready`, `handover`, `deliver` (ya da platform tanımındaki özel bir aksiyon).
- `params` opsiyoneldir: `reason` / `prepTime` / `select`, aksiyon sonrası açılan pencerede metni eşleşen seçeneği işaretler.
- Aynı `id` ikinci kez çalıştırılmaz; 2 dakikadan eski tetikler yok sayılır. Service worker uykudayken kaçan tetikler Ably `rewind` ile geri alınır (kanalda rewind/persist açık olmalı).
- Ably token'ı `clientId` içeriyorsa eklenti kanalda presence'a girer; backend eklentinin çevrimiçi olduğunu buradan görebilir.

`action-results` içindeki `error` değerleri: `unknown_platform`, `unknown_action`, `no_open_tab`, `order_not_found`, `button_not_found`, `already_done`, `ai_error`, `ai_guard`, `ai_incomplete`, `ai_element_missing`, `ai_max_steps`, `no_content_script`, `timeout`, `internal_error`.

### Platform tanımları

`activate` / `config` yanıtındaki `platforms` dizisi yeni platform ekler ya da aynı `id` ile yerleşik tanımın üzerine yazar:

```json
{
  "id": "yemeksepeti",
  "name": "Yemeksepeti",
  "matches": ["https://partner.yemeksepeti.com/*"],
  "panelUrl": "https://partner.yemeksepeti.com/orders",
  "orderCard": [".order-card"],
  "orderOpen": [".order-card__header"],
  "orderId": { "attributes": ["data-order-id"], "selectors": [".order-code"], "regex": "#([A-Z0-9]{6,})" },
  "actions": {
    "accept": { "selectors": ["button.accept"], "labels": ["Onayla"], "confirmLabels": ["Evet"] }
  }
}
```

Manifest'te olmayan adresler için popup'ta **İzin ver** butonu çıkar. Her alan opsiyoneldir; boş bırakılanlarda sırasıyla genel seçiciler, Türkçe buton metinleri (`src/shared/platforms.js`) ve AI denenir.

## Bilinmesi gerekenler

- **Yerleşik seçiciler doğrulanmadı.** Dört platformun panel DOM'una erişim olmadan yazıldı; yerleşik tanımlar geniş alan adı eşleşmeleri (`*.yemeksepeti.com` vb.) ve genel seçiciler kullanır. Gerçek panellerde deneyip `matches`'i panel adresine daraltmanız ve gerekiyorsa kesin seçicileri dashboard'dan göndermeniz önerilir.
- **Ably bağlantısı gerçek bir Ably hesabıyla denenmedi**; test, tetikleri service worker'a doğrudan verir.
- **Gizlilik:** AI kullanıldığında panel sayfasının HTML'i ve ekran görüntüsü (müşteri adı/adresi dahil olabilir) Anthropic API'sine gönderilir. Claude API anahtarı `chrome.storage.local` içinde tutulur; anahtarı tarayıcıda tutmak istemiyorsanız **Claude API adresi** alanına kendi proxy'nizi yazın.
- AI ekran görüntüsü alırken panel sekmesini öne getirir. AI'ın seçtiği buton zıt aksiyonun etiketini taşıyorsa (ör. kabul istenirken "Reddet") tıklanmaz.
- Platformların kullanım koşulları panel otomasyonunu kısıtlıyor olabilir; kontrol edin.

## Test

```
npm test
```

Sahte backend, sahte panel ve sahte Claude API ile eklentiyi gerçek Chromium'da yükler: etkinleştirme, sipariş tespiti, tekilleştirme, kabul/ret akışları, onay penceresi, AI yedeği ve popup. Playwright ve Chromium gerekir; Playwright `package.json` içinde tanımlı değildir, ayrıca kurulmalıdır.

## Yapı

```
manifest.json
src/background.js        service worker: tetik kuyruğu, mesajlar, yapılandırma
src/bg/                  config, storage, backend API, Claude, Ably
src/shared/platforms.js  platform tanımları ve varsayılan buton metinleri
src/content/content.js   sipariş tespiti ve aksiyon yürütme
popup/                   durum, kurulum, ayarlar, olay günlüğü
vendor/                  Ably ve Anthropic SDK paketleri
icons/                   eklenti simgeleri (scripts/make-icons.mjs ile üretilir)
scripts/                 vendor paketi giriş dosyası ve simge üretici
test/smoke.mjs           uçtan uca test
```

Sabitler (uç noktalar, kanal öneki, tetik yaş sınırı, kullanılan Claude modeli, AI adım sınırı) `src/bg/config.js` içindedir.
