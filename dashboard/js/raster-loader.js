/* Keep slow native imagery requests from occupying every browser connection. */
(function(root, factory) {
    const api=factory();
    if(typeof module==='object' && module.exports)module.exports=api;
    else root.OilWatchRaster=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(){
    'use strict';
    const aborted=()=>Object.assign(new Error('Tile no longer visible'),{name:'AbortError'});
    class Scheduler {
        constructor(limit=3){this.limit=limit;this.active=0;this.queue=[];}
        run(task,signal){
            return new Promise((resolve,reject)=>{
                const job={task,signal,resolve,reject,started:false};
                job.abort=()=>{
                    if(!job.started){this.queue=this.queue.filter(item=>item!==job);reject(aborted());}
                };
                if(signal?.aborted){reject(aborted());return;}
                signal?.addEventListener('abort',job.abort,{once:true});
                this.queue.push(job);this.pump();
            });
        }
        pump(){
            while(this.active<this.limit && this.queue.length){
                const job=this.queue.shift();
                if(job.signal?.aborted){job.reject(aborted());continue;}
                job.started=true;this.active++;
                Promise.resolve().then(()=>job.task(job.signal)).then(job.resolve,job.reject).finally(()=>{
                    job.signal?.removeEventListener('abort',job.abort);
                    this.active--;this.pump();
                });
            }
        }
    }
    const scheduler=new Scheduler(3);
    const overviewScheduler=new Scheduler(1), overviews=new Map();
    function overviewCoordinates(coords){
        if(coords.z<7)return null;
        const z=Math.min(8,coords.z-1), scale=2**(coords.z-z);
        return {z,x:Math.floor(coords.x/scale),y:Math.floor(coords.y/scale)};
    }
    function ensureOverview(url,signal){
        let entry=overviews.get(url);
        if(entry?.controller.signal.aborted){overviews.delete(url);entry=null;}
        if(!entry){
            entry={controller:new AbortController(),refs:0};
            entry.promise=overviewScheduler.run(()=>fetchNative(url,entry.controller.signal),entry.controller.signal)
                .finally(()=>{if(overviews.get(url)===entry)overviews.delete(url);});
            overviews.set(url,entry);
        }
        entry.refs++;
        let released=false;
        const release=()=>{
            if(released)return;released=true;
            signal.removeEventListener('abort',release);
            if(--entry.refs===0)entry.controller.abort();
        };
        signal.addEventListener('abort',release,{once:true});
        if(signal.aborted)release();
        return entry.promise.finally(release);
    }
    function pause(ms,signal){
        return new Promise((resolve,reject)=>{
            const cancel=()=>{clearTimeout(timer);reject(aborted());};
            const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},ms);
            signal.addEventListener('abort',cancel,{once:true});
            if(signal.aborted)cancel();
        });
    }
    async function fetchNative(url,signal){
        for(let attempt=0;attempt<3;attempt++){
            try{
                const response=await fetch(url,{signal,priority:'low'});
                if(!response.ok)throw new Error(`Satellite tile HTTP ${response.status}`);
                return await response.blob();
            }catch(error){
                if(signal.aborted || error.name==='AbortError')throw aborted();
                if(attempt===2)throw error;
                await pause(400*2**attempt,signal);
            }
        }
    }
    function createLayer(L,url,options,onChange=()=>{}){
        const Layer=L.TileLayer.extend({
            createTile:function(coords,done){
                const tile=document.createElement('img');
                tile.alt='';tile.setAttribute('role','presentation');
                tile.dataset.quality='loading';
                const controller=new AbortController(), signal=controller.signal;
                tile._oilwatchController=controller;
                const nativeUrl=this.getTileUrl(coords);
                let nativeAssigned=false,finished=false;
                const objects=[];
                tile._oilwatchRevoke=()=>objects.forEach(value=>URL.revokeObjectURL(value));
                const display=(blob,native)=>{
                    if(signal.aborted || (!native && nativeAssigned))return;
                    const object=URL.createObjectURL(blob);objects.push(object);
                    if(native)nativeAssigned=true;
                    tile.onload=()=>{
                        if(signal.aborted || tile.src!==object)return;
                        tile.dataset.quality=native?'native':finished?'coarse_preview_error':'coarse_preview';
                        // A preview is display-only: never mark the native request done.
                        L.DomUtil.addClass(tile,'leaflet-tile-loaded');
                        if(native && !finished){finished=true;done(null,tile);}
                        onChange();
                    };
                    tile.onerror=()=>{
                        if(native && !finished && !signal.aborted){finished=true;done(new Error('Invalid tile image'),tile);}
                    };
                    tile.src=object;
                };
                const preview=nativeUrl.replace('/api/gee/tiles/','/api/gee/preview/');
                fetch(preview,{signal,priority:'high'}).then(async response=>{
                    if(response.status===200){display(await response.blob(),false);return;}
                    const parent=overviewCoordinates(coords);
                    if(response.status!==204 || !parent || nativeAssigned || signal.aborted)return;
                    // One shared coarse request covers many detailed tiles on a
                    // first visit. It is actual same-layer data, never a substitute
                    // stored under the native URL or counted as native completion.
                    const overview=nativeUrl.replace(/\/\d+\/\d+\/\d+\.png/,
                        `/${parent.z}/${parent.x}/${parent.y}.png`);
                    await ensureOverview(overview,signal);
                    if(nativeAssigned || signal.aborted)return;
                    const cached=await fetch(preview,{signal,cache:'reload',priority:'high'});
                    if(cached.status===200)display(await cached.blob(),false);
                }).catch(()=>{});
                scheduler.run(()=>fetchNative(nativeUrl,signal),signal).then(blob=>display(blob,true)).catch(error=>{
                    if(signal.aborted || finished)return;
                    finished=true;
                    if(tile.dataset.quality==='coarse_preview')tile.dataset.quality='coarse_preview_error';
                    done(error,tile);onChange();
                });
                return tile;
            }
        });
        const layer=new Layer(url,options);
        layer.on('tileunload',event=>{
            event.tile._oilwatchController?.abort();
            event.tile._oilwatchRevoke?.();
        });
        return layer;
    }
    return {Scheduler,createLayer,overviewCoordinates};
});
