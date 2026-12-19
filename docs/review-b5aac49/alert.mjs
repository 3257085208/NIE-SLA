globalThis.fetch=async()=>new Response('unavailable',{status:503})
database.exec("create trigger noqueue before insert on app_meta when new.key='alert_pending_deliveries' begin select raise(ABORT,'queue write failed'); end")
try {await runAlertChecks(env)} catch(err){console.log(err.message)}
database.exec('drop trigger noqueue')
console.log('active',database.prepare('select rule_key,status from alert_state').all(),'pending',readMeta('alert_pending_deliveries'))
let calls=0
globalThis.fetch=async()=>{calls++;return Response.json({id:'ok'})}
expireBackoff()
console.log('followup sent',(await runAlertChecks(env)).sent,'calls',calls)
