import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {Bridge} from '../server/bridge.ts';
import {LocationHistoryStore} from '../server/history/store.ts';
import {bridgeServer} from '../server/http.ts';
import {LocationContext} from '../server/location.ts';
import {WeatherContext,WEATHER_TERMS} from '../server/weather/context.ts';
import {WeatherService} from '../server/weather/service.ts';
import type {WeatherPoint} from '../server/weather/types.ts';
import {WebhookSender} from '../server/webhook.ts';

const day=86_400_000, owner='a'.repeat(64), other='b'.repeat(64);
const iso=(ms:number)=>new Date(ms).toISOString();
const measured={latitude:10.123456,longitude:20.987654,accuracy:7};
async function fixture(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'observed-forecast-'));
  const device=randomBytes(32).toString('hex'),mcp=randomBytes(32).toString('hex');
  const start=Date.now()-3*day;
  let now=start, archiveAttempts=0, pause:(()=>Promise<void>)|undefined;
  const calls:WeatherPoint[]=[];
  let pauseWebhook:(()=>Promise<void>)|undefined, queued:(()=>void)|undefined;
  const authorized=new Set([owner,other]);
  const sender=new WebhookSender(async(_url,body)=>{
    const event=JSON.parse(body);
    if(event.data?.text==='Synthetic queue barrier') await pauseWebhook?.();
    return {status:200,body:JSON.stringify(event.type==='verification'?{challenge:event.challenge}:{})};
  });
  const bridge=new Bridge(join(dir,'bridge.json'),sender,['callback.example.test'],undefined,{now:()=>now});
  const send=bridge.sendMessage.bind(bridge);
  bridge.sendMessage=(...args)=>{
    const result=send(...args);
    queued?.();
    return result;
  };
  const locations=new LocationContext(join(dir,'location.json'),sender,[],async()=>({}),()=>now,id=>authorized.has(id));
  const history=new LocationHistoryStore(join(dir,'history'),{now:()=>now,ownerAuthorized:id=>authorized.has(id),announce:async()=>({})});
  const weather=new WeatherContext(join(dir,'weather-consent'),new WeatherService(join(dir,'weather-cache'),{now:()=>now,provider:{
    id:'met-norway-locationforecast-2',
    async load(point) {
      calls.push(point);
      await pause?.();
      return {notModified:false,deprecated:false,forecast:{provider:'met-norway-locationforecast-2',point,elevation_m:null,
        updated_at:iso(now-3000),samples:[{valid_at:iso(now+60_000),temperature_c:25,humidity_percent:null,wind_m_s:null,
          wind_from_degrees:null,pressure_hpa:null,cloud_percent:null,precipitation:[]}]}};
    },
  }}),locations,{now:()=>now,ownerAuthorized:id=>authorized.has(id),automatic:false,archive:()=>{
    archiveAttempts++;return Object.assign(()=>{}, {since:start-1});
  }});
  const relay=bridgeServer(bridge,{device,mcp},undefined,locations,history,weather);
  relay.listen(0,'127.0.0.1');await once(relay,'listening');
  const base='http://127.0.0.1:'+(relay.address() as {port:number}).port;
  t.after(async()=>{relay.closeAllConnections();await new Promise<void>(resolve=>relay.close(()=>resolve()));
    weather.close();history.close();rmSync(dir,{recursive:true,force:true});});
  const call=async(name:string,args:unknown={})=>{
    const response=await fetch(base+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+mcp,'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
    assert.equal(response.status,200);const rpc=await response.json();return rpc.error??rpc.result.structuredContent;
  };
  const share=(enabled:boolean,id=owner)=>weather.control({protocol:1,epoch:weather.status(id).weatherEpoch,enabled,terms:WEATHER_TERMS},id);
  const control=(action:string)=>history.control({protocol:1,action,epoch:history.status(owner).historyEpoch},owner);
  control('enable');
  const session=randomUUID(), measuredAt=iso(start+1000);
  now=start+2000;
  history.ingest({...measured,measured_at:measuredAt},session,{protocol:1,epoch:history.status(owner).historyEpoch},owner);
  now=start+day;
  const window={start_at:iso(start),end_at:iso(start+3000)};
  const observations=async()=> (await call('get_location_history',{...window,detail:'observations'})).entries;
  const selected=async(fields:string[])=> (await call('get_factor_history',{...window,fields:{location:fields}})).sources.location.entries;
  const read=(point_ref:string)=>call('get_weather_context',{mode:'observed_point',point_ref});
  return {start,measuredAt,window,control,share,read,call,observations,selected,authorized,calls,weather,at:(time:number)=>{now=time;},
    get archiveAttempts(){return archiveAttempts;},blockProvider(){
      let notify!:()=>void,release!:()=>void;
      const entered=new Promise<void>(resolve=>{notify=resolve;});
      const blocked=new Promise<void>(resolve=>{release=resolve;});
      pause=async()=>{notify();await blocked;};
      return {entered,release};
    },async holdBridgeQueue(){
      let notify!:()=>void,release!:()=>void;
      const entered=new Promise<void>(resolve=>{notify=resolve;});
      const blocked=new Promise<void>(resolve=>{release=resolve;});
      pauseWebhook=async()=>{notify();await blocked;};
      const barrier=bridge.submit({id:randomUUID(),text:'Synthetic queue barrier'},owner);
      await entered;
      const attempted=new Promise<void>(resolve=>{queued=resolve;});
      return {attempted,finish:async()=>{queued=undefined;release();await barrier;}};
    },subscribe:()=>bridge.subscribe({name:'utterance.created',arguments:{session_id:'personal-g2'},
      delivery:{mode:'webhook',url:'https://callback.example.test/events',secret:'whsec_'+randomBytes(32).toString('base64')}})};
}

test('only a selected phone observation opens a present forecast; it neither reconstructs a visit nor copies a private point to weather history',async t=>{
  const f=await fixture(t);
  const summary=await f.call('get_location_history',f.window);
  assert(summary.entries.length>0);
  for(const row of [...summary.entries,...await f.selected(['motion','clock','geography'])]) assert.equal(row.point_ref,undefined);
  const [observation]=await f.observations(),[selected]=await f.selected(['position']);
  assert.match(observation.point_ref,/^[a-f0-9-]{36}$/);
  assert.notEqual(selected.point_ref,observation.point_ref);
  assert.equal(selected.source,'phone_location');
  const discover=(from:string,reference:string)=>f.call('discover_related_context',{from,reference,relation:'has_forecast_at_observed_point'});
  const fromRecent='get_location_history.entries[].point_ref', fromSelected='get_factor_history.sources.location.entries[].point_ref';
  assert.deepEqual((await discover(fromRecent,observation.point_ref)).capabilities,[]);
  assert.equal((await f.read(selected.point_ref)).data.reason,'weather_disabled');
  f.share(true,other);
  assert.equal((await f.read(selected.point_ref)).data.reason,'history_point_unavailable');
  assert.deepEqual((await discover(fromSelected,selected.point_ref)).capabilities,[]);
  f.weather.revokeOwner(other); f.share(true);
  for(const ref of [randomUUID(),selected.id]) assert.ok((await f.read(ref)).data.reason);
  assert.equal(f.calls.length,0);
  const [capability]=(await discover(fromRecent,observation.point_ref)).capabilities;
  assert.equal(capability.reader,'get_weather_context');
  assert.deepEqual(capability.handoff.arguments,{mode:'observed_point',point_ref:observation.point_ref});
  assert.deepEqual((await discover(fromSelected,selected.point_ref)).capabilities[0].handoff.arguments,{mode:'observed_point',point_ref:selected.point_ref});
  assert.equal(f.calls.length,0);
  const value=await f.call(capability.reader,capability.handoff.arguments);
  assert.equal(value.point_ref,observation.point_ref);
  assert.deepEqual(value.observation,{source:'phone_location',measured_at:f.measuredAt,latitude:measured.latitude,longitude:measured.longitude,accuracy_m:7});
  assert.equal(value.context_id,undefined);
  assert.equal(value.evidence.data_kind,'model_forecast');
  assert(value.evidence.forecast.every((sample:{valid_at:string})=>Date.parse(sample.valid_at)>Date.parse(f.measuredAt)));
  assert.equal(value.evidence.forecast[0].temperature_c,25);
  assert.deepEqual(f.calls,[{latitude:10.12,longitude:20.99}]);
  assert.equal(f.archiveAttempts,0);
  assert.equal((await f.read(selected.point_ref)).mode,'observed_point');
  assert.equal((await f.call('get_weather_context',{mode:'current'})).data.reason,'location_unavailable');

  await f.subscribe();
  const decision={...value.response_context.arguments,disposition:'announce',text:'A synthetic forecast for the previously observed point.'};
  assert.equal((await f.call('respond_to_context',decision)).stored_for_g2,true);
  assert.equal((await f.call('get_recent_announcements')).messages.length,1);
  f.at(f.start+day+300_001);
  assert.equal((await f.read(selected.point_ref)).data.reason,'history_point_unavailable');
  assert((await f.call('respond_to_context',decision)).data?.reason);
  assert.equal((await f.call('get_recent_announcements')).messages.length,1);
  f.control('disable');f.control('enable');
  assert.deepEqual((await f.call('get_recent_announcements')).messages,[]);
  const fresh=await f.read((await f.observations())[0].point_ref);
  assert.equal((await f.call('respond_to_context',{...fresh.response_context.arguments,disposition:'announce',text:'A new authorized decision.'})).stored_for_g2,true);
  f.share(false);f.share(true);
  assert.deepEqual((await f.call('get_recent_announcements')).messages,[]);
  const direct=await f.call('get_weather_context',{mode:'specified',place:{latitude:10.12,longitude:20.99,label:'Public square',
    source:'map_reference',reference:'fixture place'}});
  assert.equal(direct.mode,'specified');
  assert.equal(f.archiveAttempts,1);
});

test('deleting the source during the provider request withholds its response; re-enabling history cannot restore the old reference',async t=>{
  const f=await fixture(t); f.share(true);
  const {point_ref}=(await f.selected(['position']))[0];
  const paused=f.blockProvider();
  const running=f.read(point_ref);
  await paused.entered;
  try { f.control('delete');f.control('enable'); } finally {paused.release();}
  const result=await running;
  assert.ok(result.data?.reason);assert.equal(result.evidence,undefined);assert.equal(result.weather_read_id,undefined);
  assert.equal((await f.read(point_ref)).data.reason,'history_point_unavailable');
  assert.deepEqual(await f.observations(),[]);
  assert.equal(f.calls.length,1);assert.equal(f.archiveAttempts,0);
});

test('a formerly authorized weather answer queued for delivery rechecks the original observation at commit',async t=>{
  const f=await fixture(t); f.share(true);await f.subscribe();
  const row=(await f.observations())[0];
  const forecast=await f.read(row.point_ref);
  const queue=await f.holdBridgeQueue();
  const send=f.call('respond_to_context',{...forecast.response_context.arguments,disposition:'announce',text:'A now withdrawn synthetic forecast.'});
  try {
    await queue.attempted;
    f.control('delete');
  } finally {await queue.finish();}
  const result=await send;
  assert.ok(result.code<0);
  assert.deepEqual((await f.call('get_recent_announcements')).messages,[]);
});

test('weather withdrawal while fetching prevents returning the observation or a weather receipt',async t=>{
  const f=await fixture(t);f.share(true);
  const row=(await f.observations())[0], paused=f.blockProvider();
  const running=f.read(row.point_ref);
  await paused.entered;
  try { f.share(false); } finally {paused.release();}
  const result=await running;
  assert.ok(result.code<0);
  assert.equal(result.observation,undefined);assert.equal(result.weather_read_id,undefined);
  assert.equal(f.archiveAttempts,0);
});
