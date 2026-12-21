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
    // The entire journey uses just the five D-pad keys and Tizen Return.
    const buttons = { U: 'ArrowUp', D: 'ArrowDown', L: 'ArrowLeft', R: 'ArrowRight', O: 'Enter' };
    const remote = async sequence => {
      for (const key of sequence) {
        if (key === 'B') {
          await page.evaluate(() => document.activeElement.dispatchEvent(
            new KeyboardEvent('keydown', { keyCode: 10009, bubbles: true, cancelable: true })));
        } else await page.keyboard.press(buttons[key]);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      }
    };
    const focus = async selector => {
      try {
        await page.locator(selector + ':focus').waitFor({timeout: 3000});
      } catch (err) {
        const active = await page.evaluate(() => document.activeElement.outerHTML.slice(0, 220));
        throw Error('Expected focus on ' + selector + ', got ' + active + ' ' + errors);
      }
    };
    const row = id => '[data-control-id="' + id + '"]';
    const noOverflow = async selector => {
      const issues = await page.locator(selector).evaluateAll(elements => elements
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className));
      assert.deepEqual(issues, [], 'Unexpected horizontal overflow in ' + selector);
    };

    await focus('[data-app=media]');
    assert.equal(await page.locator('.tile:focus').evaluate(el => getComputedStyle(el, '::after').content), 'none');
    await remote('LR');
    await focus('[data-app=media]');
    await remote('DDDDO');
    await focus(row('homeTv'));
    await remote('LR');
    assert.equal(await page.locator('#home-art').evaluate(el => el.classList.contains('home__art--tv')), false);
    await remote('DL');
    assert.equal(await page.getAttribute(row('appBrightness'), 'aria-valuenow'), '95');
    await remote('RDO');
    await focus('.pick');
    await remote('D');
    await focus(row('cadence'));
    await remote('DDDLD');
    await focus(row('brightness'));
    await remote('LO');
    assert.equal(await page.getAttribute(row('brightness'), 'aria-valuenow'), '99');
    await remote('DDR');
    await focus(row('style'));
    await remote('B');
    await focus(row('artSettings'));
    await remote('B');
    await focus('[data-app=settings]');
    await remote('UOO');
    await focus('.pick');
    await remote('B');
    await focus('#art-corner');
    await remote('BUUUO');
    await focus('.media-card');

    await remote('UO');
    await focus('.media-key');
    await remote('OU');
    await focus('.media-key--action.act--fill');
    await remote('O');
    await focus('.media-card');
    await remote('B');
    await focus('[data-shelf=search]');
    await remote('O');
    for (let i = 0; i < 120; i++) await page.keyboard.press('Enter');
    assert.equal(await page.textContent('#media-query'), 'a'.repeat(120));
    for (const [width, height] of [[960, 540], [1280, 720], [1920, 1080], [3840, 2160], [1440, 640]]) {
      await page.setViewportSize({width, height});
      await noOverflow('.media-keys, .media-keys__grid, .media-key--action');
      assert.equal(await page.locator('.media-key--action').evaluateAll(keys =>
        new Set(keys.map(key => key.offsetTop)).size), 1);
      assert.ok(await page.locator('#media-query').evaluate(el => el.scrollLeft > 0));
      await focus('.media-key');
    }
    await page.setViewportSize({width: 1280, height: 720});
    await remote('B');
    await focus('[data-shelf=search]');
    // A search launched from Board must keep paging results, even after a detail visit.
    await remote('O');
    await page.keyboard.type('Testx');
    await page.keyboard.press('Backspace');
    assert.equal(await page.textContent('#media-query'), 'Test');
    await remote('URRRRO');
    await focus('#media-input');
    await page.fill('#media-input', 'A long title');
    await remote('B');
    await focus('.media-key--input');
    assert.equal(await page.textContent('#media-query'), 'A long title');
    await remote('O');
    await page.evaluate(() => {
      window.realSearch = framed.media.search;
      framed.media.search = (query, done) => done(Array.from({length: 54}, (_, i) => ({
        cat: null, item: {id: 'title' + i, type: 'movie', name: query.repeat(12), year: 2020}
      })));
    });
    await remote('O');
    await focus('.media-card:first-child');
    assert.equal(await page.locator('.media-card').count(), 24);
    assert.equal(await page.textContent('#media-more'), 'More titles');
    for (const width of [1280, 1920, 3840]) {
      await page.setViewportSize({width, height: width * 9 / 16});
      await noOverflow('.media-grid, .media-card');
      assert.ok(await page.locator('.media-card__title').first().evaluate(title =>
        title.scrollWidth > title.clientWidth && getComputedStyle(title).textOverflow === 'ellipsis'));
    }
    await page.setViewportSize({width: 1280, height: 720});
    await remote('DDDDO');
    await focus('.media-card:nth-child(25)');
    assert.equal(await page.locator('.media-card').count(), 48);
    await remote('RRRO');
    await focus('#md-play');
    await remote('B');
    await focus('.media-card:nth-child(28)');
    await remote('DDDDO');
    await focus('.media-card:nth-child(49)');
    assert.equal(await page.locator('.media-card').count(), 54);
    await page.evaluate(() => { framed.media.search = window.realSearch; });
    await remote('B');
    await focus('[data-shelf=search]');
    await remote('RRRRRO');
    const addon = page.locator('.media-addon').nth(1);
    await addon.waitFor();
    await remote('DDO');
    await focus('#addon-cancel');
    await remote('R');
    await focus('#addon-remove');
    await remote('B');
    assert.ok(await addon.evaluate(el => el === document.activeElement));
    await remote('UULLLLLRRO');
    await focus('[data-shelf=browse]');
    await page.locator('.media-card').nth(1).waitFor();
    await remote('D');
    await focus('.media-card');
    await remote('LLLLLRO');
    await focus('#md-play');
    await remote('B');
    await focus('.media-card:nth-child(2)');
    await remote('LO');
    await focus('#md-play:not([data-gated])');
    await remote('D');
    await focus('#md-save');
    await remote('D');
    await focus('.src');
    await remote('RO');
    await focus('.source-option .src-more');
    assert.ok(await page.isVisible('.src-description'));
    await remote('OLUU');
    await focus('#md-play');
    await page.evaluate(() => {
      document.getElementById('md-title').textContent = 'A'.repeat(75);
      document.querySelector('.src__flag').textContent = 'LongTrackName'.repeat(6);
      document.querySelector('.src__q').textContent = '2160pHDR10+'.repeat(2);
      document.querySelector('.src__size').textContent = '12345678901234567890GB';
    });
    await noOverflow('.media-detail, .media-detail__info, .src');
    await remote('O');
    await page.waitForSelector('#mp[data-state=playing]');
    await remote('O');
    await page.waitForSelector('#mp[data-state=paused]');
    await remote('R');
    await page.waitForSelector('#mp[data-scrub=active]');
    await remote('B');
    await focus('#mp-timeline');
    await page.evaluate(() => {
      document.querySelector('#mp-sound .act__value').textContent = 'Descriptive audio '.repeat(10);
      document.querySelector('#mp-subs .act__value').textContent = 'Subtitles '.repeat(10);
    });
    await noOverflow('.player__strip, .player__strip .act');
    await page.waitForFunction(() => document.querySelector('#mp-subtitles').getBoundingClientRect().bottom
      < document.querySelector('.player__band').getBoundingClientRect().top);
    await remote('D');
    await focus('#mp-options');
    await remote('LLO');
    await focus(row('speed'));
    await remote('RB');
    await focus('#mp-speed');
    await remote('U');
    await focus('#mp-timeline');
    await remote('BD');
    await focus('#mp-speed');
    await remote('BO');
    await focus('#mp-timeline');
    await page.waitForSelector('#mp[data-state=playing]');
    await remote('OBB');
    await focus('#md-play');
    // My List choices work with both OK and clicks. Removing the last item of a
    // type from detail must not leave the remaining titles behind a stale filter.
    await remote('B');
    await focus('.media-card');
    await page.evaluate(() => {
      framed.store.set('watch', {saved: [
        {id:'z', name:'Zebra', type:'series'},
        {id:'a', name:'Antelope', type:'series'},
        {id:'b', name:'Bison', type:'movie'}
      ]});
      framed.media.meta = (cat, id, done) => done({});
      framed.media.streams = (type, id, done) => done([]);
    });
    const titles = () => page.locator('.media-card__title').allTextContents();
    await page.click('[data-shelf=saved]');
    await noOverflow('.library-tools, .library-options');
    await page.click('[data-type=movie]');
    assert.deepEqual(await titles(), ['Bison']);
    assert.equal(await page.textContent('#media-status'), '1 of 3 titles');
    await remote('RO');
    await focus('[data-type=series][aria-pressed=true]');
    assert.deepEqual(await titles(), ['Zebra', 'Antelope']);
    await remote('RRO');
    await focus('[data-sort=name][aria-pressed=true]');
    assert.deepEqual(await titles(), ['Antelope', 'Zebra']);
    await remote('LLLLO');
    await focus('[data-type=all][aria-pressed=true]');
    assert.deepEqual(await titles(), ['Antelope', 'Bison', 'Zebra']);
    await remote('RODO');
    await focus('#md-play');
    await remote('DOB');
    await focus('.media-card:first-child');
    assert.ok(await page.isHidden('#library-types'));
    assert.ok(await page.isVisible('[data-sort=name]'));
    assert.deepEqual(await titles(), ['Antelope', 'Zebra']);
    assert.equal(await page.evaluate(() => framed.store.get('media').libType), 'all');
    await page.keyboard.press('s');
    await focus('.media-card');
    assert.ok(await page.isHidden('#media-libtools'));
    await page.keyboard.press('s');
    await focus('[data-shelf=saved]');
    assert.match(await page.textContent('#media-status'), /My List is empty/);
    assert.deepEqual(errors, []);
    console.log('Six-key remote passed across launcher, settings, art, search, detail and playback.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
