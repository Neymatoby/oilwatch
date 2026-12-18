const assert=require('node:assert/strict');
const {performance}=require('node:perf_hooks');
const {Index,viewport,inWindow,clusterCandidates}=require('../dashboard/js/viirs-performance.js');
const now=Date.now();
function feature(lon,lat,age=1,extra={}) {
    return {type:'Feature',geometry:{type:'Point',coordinates:[lon,lat]},properties:{
        observation_id:`${lon}:${lat}:${age}`,acq_time:new Date(now-age*3600000).toISOString(),frp:2,
        confidence:'nominal',satellite:'N20',oil_gas_scope:{in_scope:true},...extra}};
}
const observations=Array.from({length:17000},(_,i)=>feature(4+(i%200)*.03,4+Math.floor(i/200)*.03,i%168));
const before=JSON.stringify(observations[0]);
const started=performance.now();
const index=new Index(observations);
const selection=viewport(observations,168,{west:3,east:12,south:3,north:10},7,{x:1920,y:1080},now);
assert.equal(selection.selected.length,17000,'All seven days remain in memory');
assert(selection.visible.length<=900,'DOM marker count must remain bounded');
assert(selection.grouped,'Dense overview must aggregate presentation only');
assert.equal(JSON.stringify(observations[0]),before,'Viewport aggregation cannot mutate source observations');
const small=viewport(observations,168,{west:4,east:4.01,south:4,north:4.01},15,{x:1000,y:700},now);
assert.equal(small.visible.length,1,'Zoomed viewport resolves individual observations');
assert(inWindow(feature(7,5,168),168,now));
assert(!inWindow(feature(7,5,169),168,now));
assert(!inWindow(feature(7,5,-1),168,now));
const trend=index.trend(observations[0],now);
assert.strictEqual(index.trend(observations[0],now),trend,'Popup trend must reuse indexed cache');
const history=feature(7,5,72,{_isCluster:true,_clusterCount:3,review_candidate:false});
assert.equal(clusterCandidates([history],168,now).length,1,'Seven-day historical groups must be browsable');
assert.equal(clusterCandidates([history],24,now).length,0,'Historical group must not become current');
assert.equal(clusterCandidates([],168,now).length,0,'Never manufacture a cluster');
const source=require('node:fs').readFileSync(require('node:path').join(__dirname,'../dashboard/js/app.js'),'utf8');
assert(source.includes('layer.bindPopup(() => {'),'Popup work must be lazy');
assert(!source.includes('state.map.setZoom(16)'),'Native comparison must not force inference zoom');
assert(source.includes('containerPointToLayerPoint'),'Swipe must account for map panning');
assert(!source.includes('L.tileLayer(state.amfatStatus.tile_url'),'Native swipe must not launch inference');
console.log(JSON.stringify({passed:true,sourceObservations:17000,overviewMarkers:selection.visible.length,indexAndViewportMs:Math.round(performance.now()-started)}));

const unrelated=feature(10,10,1,{_isCluster:true,frp:10000,oil_gas_scope:{in_scope:false}});
assert.equal(viewport([unrelated],168,null,7,{x:1000,y:700},now).selected.length,0,'Out-of-scope fires never enter the map');
assert.equal(clusterCandidates([unrelated],168,now).length,0,'Out-of-scope fires never enter suspect clusters');
