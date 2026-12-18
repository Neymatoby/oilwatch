const assert=require('node:assert/strict');
const {Scheduler,overviewCoordinates}=require('../dashboard/js/raster-loader.js');
(async()=>{
    const queue=new Scheduler(2), releases=[];
    let active=0,peak=0,ranAborted=false;
    const task=()=>new Promise(resolve=>{
        peak=Math.max(peak,++active);
        releases.push(()=>{active--;resolve();});
    });
    const first=queue.run(task),second=queue.run(task);
    const controller=new AbortController();
    const cancelled=queue.run(()=>{ranAborted=true;},controller.signal).catch(e=>e.name);
    controller.abort();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(peak,2);
    assert.equal(releases.length,2);
    releases.splice(0).forEach(release=>release());
    await Promise.all([first,second]);
    assert.equal(await cancelled,'AbortError');
    assert.equal(ranAborted,false,'Panned-away queued tiles must never fetch');
    await assert.rejects(queue.run(()=>{throw new Error('upstream failure');}));
    assert.equal(await queue.run(()=>42),42,'A failed request must not stall the queue');
    assert.deepEqual(overviewCoordinates({z:14,x:8514,y:7974}),{z:8,x:133,y:124});
    assert.deepEqual(overviewCoordinates({z:8,x:133,y:124}),{z:7,x:66,y:62});
    assert.equal(overviewCoordinates({z:6,x:33,y:31}),null);
    console.log('Raster queue concurrency, cancellation and failure recovery passed');
})().catch(error=>{console.error(error);process.exitCode=1;});
