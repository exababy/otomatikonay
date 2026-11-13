// icons/*.png dosyalarını üretir (Playwright gerekir): node scripts/make-icons.mjs
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="28" fill="#ea580c"/><path d="M72 14 30 74h28l-6 40 46-62H68z" fill="#fff"/></svg>`;
const browser = await chromium.launch();
for (const size of [16, 48, 128]) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<body style="margin:0">${svg.replace('<svg', `<svg width="${size}" height="${size}"`)}</body>`);
  await page.screenshot({ path: `icons/icon${size}.png`, omitBackground: true });
  await page.close();
}
await browser.close();
