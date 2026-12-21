// Run with node tests/test_framed_ux.js (Playwright and Chromium).
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(8000);
    const root = path.resolve(__dirname, '../framed');
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const file = path.join(root, url.pathname === '/' ? 'index.html' : url.pathname);
      if (url.hostname !== 'framed.test' || !file.startsWith(root + path.sep) || !fs.existsSync(file)) {
        return route.fulfill({ status: 404, body: '' });
      }
      // Chromium needs byte ranges to seek in the bundled demo clip.
      if (file.endsWith('.mp4')) {
        const body = fs.readFileSync(file);
        const range = route.request().headers().range;
        const start = range ? parseInt(range.slice(6), 10) : 0;
        const headers = { 'accept-ranges': 'bytes' };
        if (range) headers['content-range'] = `bytes ${start}-${body.length - 1}/${body.length}`;
        return route.fulfill({ status: range ? 206 : 200, contentType: 'video/mp4', headers, body: body.subarray(start) });
      }
      return route.fulfill({ path: file });
    });
    await page.goto('http://framed.test/');
    const press = key => page.keyboard.press(key);
    const focus = selector => page.locator(selector + ':focus').waitFor();
    const row = id => '[data-control-id="' + id + '"]';
    const noOverflow = async selector => {
      const issues = await page.locator(selector).evaluateAll(elements => elements
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className));
      assert.deepEqual(issues, [], 'Unexpected horizontal overflow in ' + selector);
    };

    await page.click('[data-app=settings]');
    await focus(row('homeTv'));
    await press('ArrowLeft');
    await focus(row('homeTv'));
    await press('ArrowRight');
    assert.equal(await page.locator('#home-art').evaluate(el => el.classList.contains('home__art--tv')), false);
    assert.equal(await page.locator('[data-value=nym]').isDisabled(), true);
    await page.click('#settings-art');
    await focus('.pick');
    await press('ArrowDown');
    await focus(row('cadence'));
    await page.click(row('adaptiveBrightness') + ' [data-value=off]');
    const range = page.locator(row('brightness') + ' .range');
    const {width, height} = await range.boundingBox();
    assert.ok(height >= 44);
    await range.click({ position: { x: width / 4, y: 4 } });
    assert.equal(await page.locator(row('brightness')).getAttribute('aria-valuenow'), '25');
    await page.click('#art-panel [data-back]');
    await page.click('.art-back');
    await focus('#settings-art');
    await page.click('#screen-settings [data-back]');
    await focus('[data-app=settings]');

    await page.click('[data-app=media]');
    await focus('.media-card');
    await page.click('[data-shelf=search]');
    await page.keyboard.type('testx');
    await press('Backspace');
    assert.equal(await page.textContent('#media-query'), 'test');
    await press('Enter');
    await page.waitForSelector('.media-card');
    await page.click('[data-shelf=search]');
    await page.evaluate(() => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'long-text'.repeat(50));
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData }));
    });
    for (const [width, height] of [[960, 540], [1280, 720], [1920, 1080], [3840, 2160], [1440, 640]]) {
      await page.setViewportSize({width, height});
      await noOverflow('.media-keys, .media-keys__grid, .media-key--action');
      assert.equal(await page.locator('.media-key--action').evaluateAll(keys =>
        new Set(keys.map(key => key.offsetTop)).size), 1);
      assert.ok(await page.locator('#media-query').evaluate(el => el.scrollLeft > 0));
      await press('Tab');
      await focus('.media-key');
    }
    await page.setViewportSize({width: 1280, height: 720});
    await press('Escape');
    await focus('[data-shelf=search]');
    await press('Escape');
    await page.click('[data-shelf=addons]');
    const addon = page.locator('.media-addon').nth(1);
    await addon.click();
    await focus('#addon-confirm [data-back]');
    await press('ArrowRight');
    await focus('#addon-remove');
    await press('Escape');
    assert.ok(await addon.evaluate(el => el === document.activeElement));
    await page.click('[data-shelf=browse]');
    await page.locator('.media-card').nth(1).click();
    await focus('#md-play');
    await press('Escape');
    await focus('.media-card:nth-child(2)');
    await page.locator('.media-card').first().click();
    await page.waitForSelector('#md-play:not([data-gated])');
    await page.evaluate(() => {
      document.getElementById('md-title').textContent = 'A'.repeat(75);
      document.querySelector('.src__flag').textContent = 'Long track name '.repeat(6);
    });
    await noOverflow('.media-detail, .media-detail__info, .src');
    await page.click('#md-play');
    await page.waitForSelector('#mp[data-state=playing]');
    await page.click('#mp-toggle');
    await page.waitForSelector('#mp[data-state=paused]');
    const timeline = page.locator('#mp-timeline');
    await timeline.click();
    await page.waitForFunction(() => {
      const video = document.querySelector('video');
      return video.paused && Math.abs(video.currentTime / video.duration - 0.5) < 0.02;
    });
    await press('ArrowLeft');
    await page.waitForSelector('#mp[data-scrub=active]');
    await press('Escape');
    await page.evaluate(() => {
      document.querySelector('#mp-sound .act__value').textContent = 'Descriptive audio '.repeat(10);
      document.querySelector('#mp-subs .act__value').textContent = 'Subtitles '.repeat(10);
    });
    await noOverflow('.player__strip, .player__strip .act');
    await page.waitForFunction(() => document.querySelector('#mp-subtitles').getBoundingClientRect().bottom
      < document.querySelector('.player__band').getBoundingClientRect().top);
    await page.click('#mp-speed');
    await focus(row('speed'));
    await page.click('#mp-panel [data-back]');
    await focus('#mp-speed');
    assert.deepEqual(errors, []);
    console.log('Framed UX passed across launcher, settings, art, search, detail and playback.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
