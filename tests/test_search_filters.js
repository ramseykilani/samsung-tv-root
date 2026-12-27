const assert = require('node:assert/strict');
global.window = { framed: { store: { get: (key, fallback) => fallback } } };
require('../framed/js/media.js');
const filters = window.framed.media.searchFilters;
const results = [
  { item: { type: 'series', year: '2021–2024', raw: { genres: ['Drama', 'Mystery'], tags: ['Dark'] } } },
  { item: { type: 'movie', year: 2023, raw: { genre: ' drama, Comedy', style: 'Bright' } } },
  { item: { type: 'channel' } }
];
const search = filters(results, { genre: 'drama' });
const spec = id => search.specs.find(field => field.id === id);
assert.deepEqual(spec('year').options.map(o => o.value), ['', '2023', '2021']);
assert.deepEqual(search.matches(), results.slice(0, 2));
spec('type').value = 'series';
assert.deepEqual(search.matches(), [results[0]]);
spec('style').value = 'bright';
assert.deepEqual(search.matches(), []);
spec('type').value = '';
assert.deepEqual(search.matches(), [results[1]]);
assert.deepEqual(filters(results, { genre: 'unknown' }).matches(), results);
assert.deepEqual(filters([results[2]], {}).specs, []);
assert.deepEqual(filters([], {}).matches(), []);
