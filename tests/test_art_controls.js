// Run with node tests/test_art_controls.js (requires Playwright and Chromium).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '../framed');
(async () => {
  const server = http.createServer((req, res) => {
    const file = path.join(root, req.url.split('?')[0] === '/' ? 'index.html' : req.url.split('?')[0]);
    if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
    fs.readFile(file, (error, data) => {
      if (error) { res.writeHead(404).end(); return; }
      const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json' };
      res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
      res.end(data);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium'});
    const page = await browser.newPage();
    const errors=[];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/#/art`);
    const stage = page.locator('#art-stage');
    assert.equal(await stage.getAttribute('data-mat'), 'cotton');
    assert.equal(await stage.locator('.side:visible').count(), 0);
    await stage.evaluate(async el => {
      const sheet = getComputedStyle(el, '::before');
      const texture = new Image();
      texture.src = sheet.backgroundImage.slice(5, -2);
      await texture.decode();
      if (parseFloat(sheet.left) >= 0 || parseFloat(sheet.top) >= 0)
        throw new Error('Museum paper must cover the pixel shift margin');
    });
    await page.keyboard.press('Enter');
    const arrow = async key => {
      await page.keyboard.press(key);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    };
    const row = id => page.locator(`#art-panel [data-control-id="${id}"]`);
    await row('style').waitFor({state:'visible'});
    assert.equal(await row('artFloor').count(), 0);
    assert.equal(await row('brightness').isVisible(), false);
    // Every visible value row must survive repeated remote OK without changing.
    for (const control of await page.locator('#art-panel .control:not([hidden]):not(.control--action)').all()) {
      const before = await control.textContent();
      await control.focus();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      assert.equal(await control.textContent(), before);
    }
    await row('adaptiveBrightness').focus();
    await arrow('ArrowLeft');
    assert.equal(await row('brightness').isVisible(), true);
    await row('brightness').focus();
    await arrow('ArrowLeft');
    const manual = await page.evaluate(() => framed.store.get('settings', {}).brightness);
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => framed.store.get('settings', {}).brightness), manual);
    await row('adaptiveBrightness').focus();
    await arrow('ArrowRight');
    assert.equal(await row('brightness').isVisible(), false);
    assert.equal(await row('artFloor').count(), 0);
    await row('color').focus();
    for (const tone of ['oat', 'stone']) {
      await arrow('ArrowRight');
      assert.equal(await stage.getAttribute('data-mat'), tone);
    }
    await row('style').focus();
    await arrow('ArrowRight');
    assert.equal(await page.locator('#art-frame').getAttribute('data-style'), 'canvas');
    assert.equal(await row('color').isVisible(), false);
    assert.equal(await stage.locator('.side:visible').count(), 0);
    await page.keyboard.press('s');
    await stage.locator('.art-layer[data-active="true"]').evaluate(async layer => {
      const css = getComputedStyle(layer);
      if (css.borderImageSource !== css.backgroundImage || !parseFloat(css.borderImageOutset))
        throw new Error('Canvas should extend the active painting into the shift margin');
      const texture = new Image();
      texture.src = getComputedStyle(layer.parentElement, '::after').backgroundImage.slice(5, -2);
      await texture.decode();
    });
    await page.keyboard.press('s');
    await row('style').focus();
    await arrow('ArrowRight');
    assert.equal(await stage.getAttribute('data-surface'), 'gilt');
    await page.keyboard.press('s');
    await stage.evaluate(async el => {
      const leaf = getComputedStyle(el, '::after');
      const texture = new Image();
      texture.src = leaf.borderImageSource.slice(5, -2);
      await texture.decode();
      const shift = new DOMMatrix(getComputedStyle(el).transform);
      const undo = new DOMMatrix(leaf.transform);
      if (!shift.multiply(undo).isIdentity || parseFloat(leaf.left) !== -parseFloat(el.style.left))
        throw new Error('Gold leaf must stay registered to the bezel');
    });
    await page.keyboard.press('s');
    await row('style').focus();
    await arrow('ArrowLeft');
    await arrow('ArrowLeft');
    assert.equal(await stage.getAttribute('data-mat'), 'stone');
    // Rebuilding the colour row must leave focus on Style.
    await row('style').focus();
    await arrow('ArrowLeft');
    assert.ok(await row('style').evaluate(el => el === document.activeElement));
    assert.equal(await page.evaluate(() => framed.store.get('art', {}).style), 'none');
    assert.equal(await stage.getAttribute('data-mat'), '');
    await row('reset').focus();
    await page.keyboard.press('Enter');
    assert.notEqual(await page.evaluate(() => framed.store.get('art', {}).style), 'none');
    assert.deepEqual(errors, []);
    console.log('Art controls: OK preserves values, arrows adjust, manual visibility, style focus and Reset passed.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode=1; });
