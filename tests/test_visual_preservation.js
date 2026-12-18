// Run with the pre-change snapshot directory as the first argument.
// Verifies protected assets and data helpers without a browser or new dependencies.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const snapshot = process.argv[2];
if (!snapshot) throw new Error('Supply the pre-change snapshot directory');
const manifest = JSON.parse(fs.readFileSync(path.join(snapshot, 'hashes.json'), 'utf8'));
for (const [file, expected] of Object.entries(manifest)) {
  if (file.startsWith('dashboard/css/') || file.includes('globe') || file.includes('wind-streamlines')) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex');
    assert.equal(hash, expected, `Protected visual asset changed: ${file}`);
  }
}
const source = fs.readFileSync(path.join(root, 'dashboard/js/app.js'), 'utf8');
const start = source.indexOf('    function buildTrend(selectedFeature)');
const end = source.indexOf('    function renderViirsFiresForTimeline()', start);
assert(start > 0 && end > start);
const acquired = new Date().toISOString();
const observation = (frp) => ({geometry:{coordinates:[7,5]},properties:{acq_time:acquired,frp}});
const state = {allOilFires:[observation(2),observation(5)]};
const context = {state,haversineKm:()=>0,Date,OilWatchViirs:require('../dashboard/js/viirs-performance.js')};
vm.createContext(context);
vm.runInContext(source.slice(start,end),context);
const trend = context.buildTrend(observation(2));
assert.equal(trend.at(-1).frp,5,'Daily FRP must be a peak, not a sum');
assert.equal(trend[0].frp,null,'Missing observations must remain gaps');
assert.equal(context.checkTrendAnomaly(observation(1000)).isTrendAnomaly,false,'High FRP alone must not establish a baseline anomaly');
assert.equal(context.checkTrendAnomaly({properties:{_trendAnomaly:true},geometry:{coordinates:[7,5]}}).isTrendAnomaly,true);
assert(!source.includes('candidate.flareDistanceKm > CONFIG.knownFlareExclusionKm'));
assert(!source.includes('High-Pressure Production Flare'));
assert(!source.includes("peakFrp: 5.38"),'Synthetic cluster measurements must be absent');
console.log('Protected asset hashes and frontend data regression checks passed');
