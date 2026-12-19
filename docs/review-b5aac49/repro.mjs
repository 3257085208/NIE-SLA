import * as r from './worker/src/public-history-rollups.js'
import {backfillPublicHistoryRollups} from './worker/src/metrics.js'
import {statsFromDailySummaries} from './worker/src/storage.js'
const h=Date.UTC(2026,0,1)/1000
const data=new Map(), env={ARCHIVE:{async get(k){let s=data.get(k);return s?{json:async()=>JSON.parse(s)}:null},async put(k,s){data.set(k,String(s))}}}
const m=t=>r.storePublicMetricRollupHour(env,'demo',t,[{ts:t+1,cpu:10}])
await m(h); await m(h+3600)
console.log('serial',Object.keys(JSON.parse([...data.values()][0]).hours))
const p=(dt,ok)=>({target_id:'ping',ts:h+dt,ok,latency_ms:ok?100:null})
await r.storePublicPingRollupHour(env,'demo',h,[p(1,0),p(2000,1)])
console.log('partial',await r.readPublicPingRollups(env,'demo',h+1800,h+86400))
console.log('ping',r.buildPingPublicRollup([p(1,0),p(2,1)]).points)
console.log('temp',r.buildMetricPublicRollup([{ts:h,cpu_temp:60},{ts:h+1}]).points[0].cpu_temp)
console.log('fallback',await backfillPublicHistoryRollups({DB:{},ARCHIVE:{async get(k){if(k.endsWith('telemetry.json'))return null;throw Error('R2 transient')}}},{agent_id:'demo',since:h,until:h}))
console.log('24h midnight',statsFromDailySummaries({'2026-01-01':{total:1,ok_count:0},'2026-01-02':{total:1,ok_count:1}},'2026-01-02',1))
console.log("explicit null",r.buildMetricPublicRollup([{ts:h,cpu_temp:60},{ts:h+1,cpu_temp:null}]).points[0].cpu_temp)
await r.storePublicPingRollupHour(env,"demo",h,[p(1801,0),p(2000,1)])
console.log("inside bucket",await r.readPublicPingRollups(env,"demo",h+1900,h+86400))
console.log('7d',statsFromDailySummaries({'2026-01-01':{total:1,ok_count:0},'2026-02-01':{total:1,ok_count:1}},'2026-02-01',7))
import {processAgentMetricsPayload,persistAgentTraffic} from './worker/src/metrics.js'
import {TelemetryBuffer} from './worker/src/telemetry-buffer.js'
import {trafficSettingsFromTarget} from './worker/src/traffic.js'
import {DatabaseSync} from 'node:sqlite'
import {financeSummary} from './worker/src/admin/finance.js'
import {runScheduledTasks} from './worker/src/index.js'
import {getAgentPingsBatch} from './worker/src/admin/ping-targets.js'
const dummy={ARCHIVE:{get:async()=>null,put:async()=>{}},DB:{prepare(sql){return {bind(){return this},async first(){return sql.includes('SELECT enabled, no_public_ip')?{enabled:1,no_public_ip:0}:null},async all(){return {results:sql.includes('FROM targets t')&&!sql.includes('no_public_ip, 0) = 0')?[{id:'demo',enabled:1,no_public_ip:1}]:[]}},async run(){return {meta:{changes:0}}}}},async batch(){return []}}}
const run=await runScheduledTasks(dummy,'* * * * *')
console.log('agent only',run.followups,run.alerts)
Date.now=()=>Date.UTC(2026,0,15,12,0,0)
const now=Math.floor(Date.now()/1000)
const samples=Array.from({length:900},(_,i)=>({ts:now-(900-i)*120,cpu:25,mem:12}))
const result=await processAgentMetricsPayload(dummy,{agent_id:'demo',metrics:{cpu_percent:25,samples}},null,'demo',{wss:true,skipStateD1:true,returnLatestState:true})
console.log('900 samples',result.ok,result.mapped_points.length,result.dropped,result.storage_warning)
console.log('annual',financeSummary([{price:100,currency:'CNY',billing_cycle:'annually'}]))
const db=new DatabaseSync(':memory:')
db.exec(`CREATE TABLE targets (id TEXT PRIMARY KEY, traffic_enabled INTEGER, traffic_quota_gb REAL,traffic_mode TEXT,traffic_reset_day INTEGER,expires_at INTEGER);
INSERT INTO targets VALUES('demo',1,10,'total',1,NULL);
CREATE TABLE agent_traffic_monthly(agent_id,month,rx_bytes,tx_bytes,last_rx_bytes,last_tx_bytes,active_day,day_rx_bytes,day_tx_bytes,updated_at,primary key(agent_id,month));
CREATE TABLE agent_traffic_daily(agent_id,day,rx_bytes,tx_bytes,updated_at,primary key(agent_id,day));`)
const e={TIMEZONE_OFFSET_MINUTES:0,DB:{prepare(sql){const p=db.prepare(sql);return {bind(...a){return {first:()=>p.get(...a),all:()=>({results:p.all(...a)}),run:()=>({meta:p.run(...a)})}}}},batch:ss=>ss.map(s=>s.run())}}
const b=new TelemetryBuffer({storage:{}},e)
const old=Date.now
Date.now=()=>1000*(h+60)
const set=(await b.loadTrafficSettingsMap(['demo'])).get('demo')
Date.now=old
const at=h-60
console.log('billing period',set.month,trafficSettingsFromTarget({traffic_reset_day:1},e,at).month)
await persistAgentTraffic(e,'demo',{net:{rx_bytes:100,tx_bytes:0}},at,{settings:set})
console.log(db.prepare('select month,active_day from agent_traffic_monthly').get())
for(const [i,n] of [1000,1500,100,400].entries()){
 await persistAgentTraffic(e,'demo',{net:{rx_bytes:n,tx_bytes:0}},h+3600*i)
}
console.log('after reset',db.prepare('select rx_bytes,last_rx_bytes from agent_traffic_monthly').get())
for(const ids of ['demo','demo,b']){
 const keys=[]
 const response=await getAgentPingsBatch({...dummy,ARCHIVE:{get:async k=>{keys.push(k);return null}}},new URL('https://example.invalid/?hours=72&agent_ids='+ids))
 console.log('batch',ids,response.hours,keys.filter(k=>k.includes('/demo/')).length)
}
import {archiveDay} from './worker/src/admin/archive.js'
import {reconcileOpenIncidents} from './worker/src/admin/check-buckets.js'
db.exec(`alter table targets add column enabled default 1; alter table targets add column name; alter table targets add column group_name;
create table incident_events(id,target_id,started_at,recovered_at,sort_at);
create table check_buckets(target_id,bucket_at,last_ok,last_latency_ms,last_status_code,last_error,probe_region,total,ok_count);
alter table targets add column no_public_ip default 1;
create table agent_daily_availability(agent_id,day,total_sec,online_sec,updated_at,primary key(agent_id,day));`)
e.DB.prepare=((prepare)=>sql=>{const s=prepare(sql);return {...s,all:()=>s.bind().all()}})(e.DB.prepare)
const ar={...e,ARCHIVE:env.ARCHIVE}
const day=t=>new Date(t*1000).toISOString().slice(0,10)
for(const t of [now-4*86400,now-1200,now-300,now])db.prepare("insert into check_buckets values('demo',?,1,20,200,null,'auto',1,1)").run(t)
db.prepare("insert into incident_events values('long','demo',?,?,0)").run(now-6*86400,now-2*86400)
console.log('4d archive',await archiveDay(ar,day(now-4*86400)))
db.prepare("insert into incident_events values('open','demo',?,null,0)").run(now-1700)
await reconcileOpenIncidents(e)
console.log('recover delay',db.prepare("select recovered_at from incident_events where id='open'").get().recovered_at-(now-1200))
console.log('healthy archive',await archiveDay(ar,day(now)))
db.exec('alter table check_buckets rename to unavailable')
console.log('failed read archive',await archiveDay(ar,day(now)))
const map=new Map()
const storage={async get(k){return map.get(k)},async put(k,v){map.set(k,structuredClone(v))},async delete(k){map.delete(k)},async list({prefix=''}){return new Map([...map].filter(([k])=>k.startsWith(prefix)))},async transaction(cb){return cb(storage)},async getAlarm(){return 0},async setAlarm(){}}
const buf=new TelemetryBuffer({storage},e)
for(const i of [1,2]){
 buf.persistLatestState=async()=>({persisted:i===2})
 buf.memReports.push({agent_id:'demo',ts:h+i*60,prev_report_at:h+(i-1)*60,state:{updated_at:new Date((h+i*60)*1000).toISOString()},points:[],pings:[]})
 await buf.drainPendingReports()
 console.log('availability',i,buf.memReports.length,db.prepare('select sum(total_sec) as seconds from agent_daily_availability').get())
}

import {incidentWriteStatements} from './worker/src/admin/check-buckets.js'
const incidents = new DatabaseSync(':memory:')
incidents.exec('CREATE TABLE incident_events(id TEXT PRIMARY KEY,target_id,started_at,last_checked_at,start_colo,last_error,created_at,updated_at,sort_at,recovered_at,recover_colo)')
const incidentEnv={DB:{prepare:sql=>({bind:(...params)=>()=>incidents.prepare(sql).run(...params)})}}
function event(action,started_at,recovered_at) {
  for(const execute of incidentWriteStatements(incidentEnv,'demo',{action,started_at,recovered_at},recovered_at||started_at))execute()
}
event('started',100)
event('recovered',100,200)
event('started',300)
event('recovered',100,200)
console.log('replayed recovery', incidents.prepare('select started_at,recovered_at from incident_events order by started_at').all())
