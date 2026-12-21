// Run with: node tests/test_media_episodes.js (Playwright + Chromium required).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox']});
  try {
    const page = await browser.newPage();
    const base = path.join(__dirname, '../framed');
    await page.setContent(fs.readFileSync(path.join(base, 'index.html'), 'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, ''));
    await page.evaluate(() => {
      window.episodes = [{id:'s1e1', season:1, episode:1, title:'Pilot'}, {id:'s1e2', season:1, episode:2, title:'Second'}, {id:'s2e1', season:2, episode:1, title:'Return'}];
      window.current = {cat:{}, item:{id:'show', type:'series', name:'Show'}, episodeId:'s1e2'};
      window.watched = {};
      window.requests = [];
      window.source = {name:'Torrent addon', file:'Short preview', playable:true, raw:{name:'Full release', title:'Very long filename\nSize: 12 GB\nLanguages: English, French', description:'Complete additional description'}};
      window.framed = {
        router:{register(n, s) { (window.screens ||= {})[n] = s; }, go(n) {window.destination=n;}},
        toast(){},
        media:{item(){return current;}, prefs(){return {};}, progressFor(){return null;}, isSaved(){return false;},
          isWatched(t,id){return !!watched[id];}, toggleWatched(c,it,id){return watched[id]=!watched[id];},
          meta(c,id,cb){cb({videos:episodes});}, addonCount(){return 1;},
          streams(t,id,cb){requests.push(id); cb([source]);},
          start(s,ctx){window.started={s,ctx};},
          open(cat,item,episodeId){window.current={cat,item,episodeId};},
          playing(){return {...source,url:window.demo};},
          playingContext(){return {cat:current.cat,item:current.item,episodeId:'s1e2',episodes};},
          resumeFor(){return 0;}, recordProgress(){}, subtitles(t,id,cb){cb([]);}
        }
      };
    });
    await page.addStyleTag({path:path.join(base,'css/theme.css')});
    await page.addStyleTag({path:path.join(base,'css/app.css')});
    await page.addScriptTag({path:path.join(base,'js/nav.js')});
    await page.addScriptTag({path:path.join(base,'js/controls.js')});
    await page.evaluate(()=>framed.nav.init());
    const remote = async sequence => {
      for (const key of sequence) {
        await page.keyboard.press(({D:'ArrowDown',U:'ArrowUp',L:'ArrowLeft',R:'ArrowRight',O:'Enter',B:'Escape'})[key]);
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(resolve)));
      }
    };
    await page.addScriptTag({path:path.join(base,'js/screens/media-item.js')});
    await page.evaluate(() => {
      const detail = screens['media-item'];
      framed.nav.onBack(detail.back);
      framed.nav.setKeyIntercept(detail.onKey);
      detail.el.hidden = false;
      detail.enter();
    });
    assert.equal(await page.locator('#md-watched').isHidden(),true);
    assert.equal(await page.evaluate(() => requests.at(-1)),'s1e2');
    assert.ok(await page.locator('#md-picker .src:focus').count());
    await remote('B');
    assert.ok(await page.locator('#md-picker').isHidden());
    assert.equal(await page.locator('.ep:focus .ep__title').textContent(), 'Second');
    await remote('RO');
    assert.ok(await page.locator('.ep-watch').nth(1).evaluate(el=>el===document.activeElement));
    assert.deepEqual(await page.evaluate(() => watched),{s1e2:true});
    assert.equal(await page.locator('.ep[data-watched="true"] .ep__title').textContent(),'Second');
    assert.equal(await page.locator('.src').count(),1,'marking watched must retain sources');
    await remote('O');
    assert.equal(await page.evaluate(() => watched.s1e2),false);
    await remote('LORO');
    assert.equal(await page.evaluate(() => requests.length),1,'use the already loaded episode');
    assert.match(await page.locator('.src-description').textContent(),/Languages: English, French\nComplete additional description/);
    assert.equal(await page.evaluate(() => window.started),undefined,'expanding must not start playback');
    await remote('O');
    assert.equal(await page.locator('.src-description').isHidden(),true);
    await remote('BUURDRO');
    assert.equal(await page.evaluate(() => watched.s2e1),true);
    await remote('LO');
    assert.equal(await page.evaluate(() => requests.at(-1)),'s2e1');
    await remote('O');
    assert.equal(await page.evaluate(() => started.ctx.episodeId),'s2e1');
    assert.equal(await page.evaluate(() => started.ctx.streams.length),1);
    await page.evaluate(() => screens['media-item'].enter());
    assert.ok(await page.locator('.src:focus').count(), 'returning restores the chosen episode source');
    await remote('B');
    assert.equal(await page.locator('.ep:focus .ep__title').textContent(), 'Return');
    // The real player must hand off to the detail picker without selecting a source.
    await page.addScriptTag({path:path.join(base,'js/engine.js')});
    await page.addScriptTag({path:path.join(base,'js/screens/media-play.js')});
    await page.evaluate(url => {
      window.demo = url;
      screens['media-item'].el.hidden = true;
      screens['media-play'].el.hidden = false;
      screens['media-play'].enter();
      framed.nav.setKeyIntercept(screens['media-play'].onKey);
    }, 'data:video/mp4;base64,' + fs.readFileSync(path.join(base, 'assets/media/demo.mp4')).toString('base64'));
    await page.waitForSelector('#mp[data-state=playing]', {timeout:5000});
    await remote('DR');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'mp-next');
    await remote('O');
    assert.equal(await page.evaluate(() => current.episodeId),'s2e1');
    assert.equal(await page.evaluate(() => destination),'media-item');
    await page.evaluate(() => {
      screens['media-play'].leave();
      screens['media-play'].el.hidden = true;
      screens['media-item'].el.hidden = false;
      screens['media-item'].enter();
      framed.nav.setKeyIntercept(screens['media-item'].onKey);
    });
    assert.equal(await page.locator('.ep[data-open="true"] .ep__title').textContent(),'Return');
    assert.ok(await page.locator('#md-picker .src:focus').count());
    await remote('B');
    // A slow source response must respect Back and a move to the watched action.
    await page.evaluate(() => {
      framed.media.streams = (type, id, done) => { window.finishSources = done; };
    });
    await remote('ULDO');
    assert.ok(await page.locator('#md-picker-back:focus').count());
    await remote('BR');
    assert.ok(await page.locator('.ep-watch:focus').count());
    await page.evaluate(() => finishSources([source]));
    assert.ok(await page.locator('.ep-watch:focus').count(), 'late sources must not steal focus');
    assert.ok(await page.locator('#md-picker').isHidden());
    await remote('LO');
    assert.ok(await page.locator('#md-picker .src:focus').count());
    await remote('B');

    // Failed requests must offer a reachable retry inside the picker.
    await remote('DO');
    await page.evaluate(() => finishSources(Object.assign([], {meta:{asked:1, answered:0}})));
    assert.equal(await page.textContent('#md-picker .act:focus'), 'Ask again');
    await remote('O');
    assert.ok(await page.locator('#md-picker-back:focus').count());
    await page.evaluate(() => finishSources([source]));
    assert.ok(await page.locator('#md-picker .src:focus').count());
    await remote('UB');
    assert.equal(await page.locator('.ep:focus .ep__title').textContent(),'Second');

    // Regular entry keeps Play ready without inserting any sources between episodes.
    await page.evaluate(() => {
      current = {cat:{}, item:{id:'long', type:'series', name:'Long season'}};
      episodes = Array.from({length:16}, (_, i) => ({
        id:'ep'+(i+1), season:1, episode:i+1, title:'Episode '+(i+1)
      }));
      framed.media.streams = (type, id, done) => done(Array(12).fill(source));
      screens['media-item'].enter();
    });
    const activeId = () => page.evaluate(() => document.activeElement._videoId);
    const posterVisible = () => page.evaluate(() => {
      const bounds = document.querySelector('.media-detail').getBoundingClientRect();
      const poster = document.getElementById('md-poster').getBoundingClientRect();
      return poster.top >= bounds.top - 1 && poster.bottom <= bounds.bottom + 1;
    });
    assert.ok(await page.locator('#md-play:focus:not([data-gated])').count());
    assert.ok(await page.locator('#md-picker').isHidden());
    await remote('DD');
    assert.equal(await activeId(),'ep1');
    await remote('D');
    assert.equal(await activeId(),'ep2','one Down must skip all sources');
    await remote('D'.repeat(10));
    assert.equal(await activeId(),'ep12');
    assert.ok(await posterVisible(),'poster remains fully visible deep in a season');
    await remote('O');
    assert.equal(await page.locator('#md-picker .src:visible').count(),12);
    assert.match(await page.textContent('#md-picker-title'),/Episode 12/);
    await remote('D'.repeat(11));
    assert.ok(await page.locator('#md-picker-list').evaluate(list => {
      const rect = list.getBoundingClientRect();
      const last = list.querySelector('.source-option:last-child .src:focus');
      return last && last.getBoundingClientRect().bottom <= rect.bottom && list.scrollTop > 0;
    }), 'the last source is visible in a separately scrolling list');
    await remote('B');
    assert.equal(await activeId(),'ep12','Back returns directly to the chosen episode');
    await remote('ROL');
    assert.equal(await activeId(),'ep12','toggling watched preserves position');
    await remote('D');
    assert.equal(await activeId(),'ep13');
    await remote('U'.repeat(14));
    assert.ok(await page.locator('#md-play:focus').count());
    assert.equal(await page.locator('.media-detail').evaluate(el=>el.scrollTop),0);
    assert.ok(await posterVisible());
    await page.locator('.media-detail').evaluate(el=>{el.scrollTop = 140;});
    await remote('U');
    assert.equal(await page.locator('.media-detail').evaluate(el=>el.scrollTop),0);
    console.log('Episode controls passed across watched state, seasons, source picker, playback, late responses and poster scrolling.');
  } finally {await browser.close();}
})().catch(e => {console.error(e); process.exitCode=1;});
