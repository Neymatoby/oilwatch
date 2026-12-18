/* Indexed, presentation-only helpers. Original observations remain intact. */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.OilWatchViirs = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';
    function identity(f) {
        const p = f.properties || {}, c = f.geometry.coordinates;
        return p.observation_id || `${p.satellite}:${p.acq_time}:${c[0]}:${c[1]}`;
    }
    function age(f, now = Date.now()) {
        const acquired = Date.parse(f.properties?.acq_time);
        return Number.isFinite(acquired) ? (now-acquired)/3600000 : Infinity;
    }
    function inWindow(f, hours, now = Date.now()) {
        const h = age(f, now);
        return h >= 0 && h <= Math.min(168, hours);
    }
    function distance(a, b) {
        const r = Math.PI/180, dy = (a[1]-b[1])*r, dx = (a[0]-b[0])*r;
        const h = Math.sin(dy/2)**2+Math.cos(a[1]*r)*Math.cos(b[1]*r)*Math.sin(dx/2)**2;
        return 12742.0176*Math.asin(Math.min(1, Math.sqrt(h)));
    }
    class Index {
        constructor(features) {
            this.cells = new Map();
            this.trends = new Map();
            this.features = features;
            for (const f of features) {
                const [lon, lat] = f.geometry.coordinates;
                const key = `${Math.floor(lon/.01)}:${Math.floor(lat/.01)}`;
                if (!this.cells.has(key)) this.cells.set(key, []);
                this.cells.get(key).push(f);
            }
        }
        trend(feature, now = Date.now()) {
            const date = new Date(now).toISOString().slice(0,10);
            const id = `${identity(feature)}:${date}`;
            if (this.trends.has(id)) return this.trends.get(id);
            const end = new Date(now); end.setUTCHours(0,0,0,0);
            const days = Array.from({length:7}, (_, i) => {
                const day = new Date(end); day.setUTCDate(day.getUTCDate()-(6-i));
                return {key:day.toISOString().slice(0,10),label:day.toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'}),frp:null,count:0};
            });
            const byDate = new Map(days.map(day=>[day.key,day]));
            const point = feature.geometry.coordinates;
            const x = Math.floor(point[0]/.01), y = Math.floor(point[1]/.01);
            for (let dx=-1; dx<=1; dx++) for (let dy=-1; dy<=1; dy++) {
                for (const f of this.cells.get(`${x+dx}:${y+dy}`) || []) {
                    const p = f.properties;
                    if (p.frp == null || !Number.isFinite(Number(p.frp)) || !inWindow(f,168,now) || distance(point,f.geometry.coordinates)>.75) continue;
                    const day = byDate.get(new Date(p.acq_time).toISOString().slice(0,10));
                    if (!day) continue;
                    day.frp = day.frp == null ? Number(p.frp) : Math.max(day.frp,Number(p.frp)); day.count++;
                }
            }
            this.trends.set(id, days);
            return days;
        }
    }
    function mercator(point, zoom) {
        const scale=256*2**zoom, sin=Math.max(-.9999,Math.min(.9999,Math.sin(point[1]*Math.PI/180)));
        return [scale*(point[0]+180)/360, scale*(.5-Math.log((1+sin)/(1-sin))/(4*Math.PI))];
    }
    function viewport(features, hours, bounds, zoom, size, now = Date.now(), budget=900) {
        const selected=[], visible=[];
        for (const f of features) {
            if (f.properties?.oil_gas_scope?.in_scope !== true || !inWindow(f,hours,now)) continue;
            selected.push(f);
            const [lon,lat]=f.geometry.coordinates;
            if (!bounds || (lon>=bounds.west && lon<=bounds.east && lat>=bounds.south && lat<=bounds.north)) visible.push(f);
        }
        if (visible.length<=budget) return {selected,visible,grouped:false};
        // At overview scale, represent nearby screen-space observations with one
        // existing marker. All observations remain queryable; zoom resolves them.
        let cell=Math.max(24,Math.ceil(Math.sqrt(size.x*size.y/budget)));
        let groups;
        do {
            groups=new Map();
            for (const f of visible) {
                const xy=mercator(f.geometry.coordinates,zoom);
                const key=`${Math.floor(xy[0]/cell)}:${Math.floor(xy[1]/cell)}`;
                const score=(f.properties._isCluster?10000:0)+(f.properties._trendAnomaly?20000:0)+(f.properties.review_candidate?1000:0)+Math.min(999,Number(f.properties.frp)||0);
                const current=groups.get(key);
                if (!current) groups.set(key,{feature:f,score,count:1});
                else {current.count++;if(score>current.score){current.feature=f;current.score=score;}}
            }
            cell=Math.ceil(cell*1.25);
        } while(groups.size>budget);
        return {selected,visible:Array.from(groups.values()).map(g=>({...g.feature,properties:{...g.feature.properties,_displayObservationCount:g.count}})),grouped:true};
    }
    function clusterCandidates(features,hours,now=Date.now()) {
        const groups=[],seen=new Set();
        for(const f of features) {
            const p=f.properties;
            if(p.oil_gas_scope?.in_scope !== true || !p._isCluster || !inWindow(f,hours,now) || !['nominal','high'].includes(p.confidence)) continue;
            const [lon,lat]=f.geometry.coordinates;
            const key=`${Math.round(lon/.025)}:${Math.round(lat/.025)}:${p.satellite}:${p.acq_time.slice(0,13)}`;
            if(seen.has(key))continue; seen.add(key);
            groups.push({name:'Thermal observation group for verification',lat,lon,fires:p._clusterCount,peakFrp:p.frp??'—',time:p.acq_time,observed_at:p.acq_time,distKm:p._minInfraDistKm?.toFixed(1)??'unknown',environment:'Grouped satellite pixels; physical sources and cause require verification'});
        }
        return groups.sort((a,b)=>Date.parse(b.observed_at)-Date.parse(a.observed_at));
    }
    return {Index,identity,age,inWindow,viewport,clusterCandidates};
});
