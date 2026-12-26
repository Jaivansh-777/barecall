// Redraws docs/img from the HTML here: node docs/src/render.mjs   (needs playwright)
const { chromium } = (await import(process.env.PLAYWRIGHT || 'playwright')).default;
const b = await chromium.launch({ channel: process.env.CHANNEL });
for (const [name, width, height] of [['how-it-works', 1600, 1190], ['call-comic', 1080, 1350]]) {
  const p = await b.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
  await p.goto(new URL(`${name}.html`, import.meta.url).href);
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: new URL(`../img/${name}.png`, import.meta.url).pathname });
}
await b.close();
