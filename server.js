'use strict';
const express=require('express'),path=require('path'),{Pool}=require('pg');
const KEY=process.env.ACCESS_KEY||'',ADMIN=process.env.ADMIN_KEY||'';
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.DATABASE_URL&&!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL)?{rejectUnauthorized:false}:false});
const app=express();
app.use(express.json({limit:'1mb'}));
const ckie=req=>{const m=/(?:^|;\s*)ok7=([^;]+)/.exec(req.get('cookie')||'');return m?decodeURIComponent(m[1]):''};
const ok=(req)=>!KEY||req.get('x-key')===KEY||req.query.k===KEY||ckie(req)===KEY;
const guard=(req,res,next)=>ok(req)?next():res.status(401).json({error:'key required'});
/* Scan links: a phone that scans a tag gets a token for THAT plantroom (or stock tag) only. It opens the scan page and the few actions on that one item,
   and nothing else: no dashboard, no other plantrooms, no model, no map or routes. Only the owner key reaches those. */
const crypto=require('crypto');
const OLDKEY=process.env.SCAN_LEGACY||'';              // old owner key already written on earlier tags: accepted for scan actions only
const SECRET=process.env.SCAN_SECRET||KEY;
const tokenFor=(kind,id)=>crypto.createHmac('sha256',SECRET).update(kind+':'+String(id).toUpperCase()).digest('base64url').slice(0,22);
const tokOk=(req,kind,id)=>{const t=String(req.query.t||req.get('x-scan')||'');if(t.length!==22)return false;try{return crypto.timingSafeEqual(Buffer.from(t),Buffer.from(tokenFor(kind,id)))}catch(e){return false}};
const legacyOk=req=>!!OLDKEY&&(req.query.k===OLDKEY||req.get('x-key')===OLDKEY);
const scanGuard=kind=>(req,res,next)=>{const id=String(req.params.id||'');return(ok(req)||tokOk(req,kind,id)||legacyOk(req))?next():res.status(401).json({error:'key required'})};

const clients=new Set();
const ping=col=>{for(const r of clients)r.write('data: '+JSON.stringify({col})+'\n\n')};
setInterval(()=>{for(const r of clients)r.write(': keep\n\n')},25000);

app.get('/healthz',(q,r)=>r.send('ok'));
process.on('unhandledRejection',e=>console.log('unhandled',e&&e.code));
app.get('/api/scan-token/:kind/:id',guard,(req,res)=>{const kind=req.params.kind==='M'?'M':'P';res.json({t:tokenFor(kind,req.params.id)})});
/* Nothing under public/ is served openly any more. The app pages, scripts and assets only go to the owner key (kept in a cookie after the first visit);
   a scan page only goes to someone holding that one item's token. Everybody else gets an empty 404, so there is nothing to read or copy. */
const PUB=path.join(__dirname,'public');
const nope=(req,res)=>res.status(404).type('text/plain').set('Cache-Control','no-store').send('Not found');
const own=file=>(req,res)=>{
  if(!ok(req))return nope(req,res);
  if(req.query.k===KEY)res.set('Set-Cookie','ok7='+encodeURIComponent(KEY)+'; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000');
  res.set({'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'});res.sendFile(path.join(PUB,file));
};
app.get(['/','/index.html'],own('index.html'));
app.get('/nfc.html',own('nfc.html'));
app.get('/admin.html',own('admin.html'));
app.get('/logo-wrap.png',own('logo-wrap.png'));
app.get('/uk.json',own('uk.json'));
app.get('/go/:id',(req,res)=>{const id=String(req.params.id||'');if(!(ok(req)||tokOk(req,'P',id)||legacyOk(req)))return nope(req,res);res.set({'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'});res.sendFile(path.join(PUB,'scan.html'))});

// models (kept out of git; uploaded once per site with the admin key)
const SITE_KEYS=['mallusk','banbridge','scarva1','scarva2','gilford','coes'];
app.get('/model/:name.b64.txt',guard,async(req,res)=>{
  const n=req.params.name;if(!SITE_KEYS.includes(n))return res.status(404).send('unknown site');
  let r=await pool.query("select data from docs where col='_assets' and id=$1",['model-'+n]);
  if(!r.rows.length&&n==='mallusk')r=await pool.query("select data from docs where col='_assets' and id='model'");
  if(!r.rows.length)return res.status(404).send('model not uploaded');
  res.type('text/plain').send(r.rows[0].data.b64);
});
app.get('/asset/:name.glb',guard,(req,res)=>{const n=String(req.params.name||'');if(!['worker','tractor','forklift','sitter'].includes(n))return nope(req,res);res.set({'Cache-Control':'private, max-age=3600','X-Robots-Tag':'noindex, nofollow'});res.type('model/gltf-binary').sendFile(path.join(__dirname,'assets',n+'.glb'))});
app.get('/warehouse.b64.txt',(req,res)=>res.redirect('/model/mallusk.b64.txt'+(req.query.k?'?k='+encodeURIComponent(req.query.k):'')));
app.put('/admin/model/:name',express.text({limit:'30mb',type:'*/*'}),async(req,res)=>{
  if(!ADMIN||req.get('x-admin')!==ADMIN)return res.status(401).send('admin key required');
  const n=req.params.name;if(!SITE_KEYS.includes(n))return res.status(400).send('unknown site');
  await pool.query("insert into docs(col,id,data) values('_assets',$1,$2) on conflict(col,id) do update set data=$2",['model-'+n,{b64:req.body}]);
  res.send(n+': stored '+req.body.length+' bytes');
});
app.put('/admin/model',express.text({limit:'30mb',type:'*/*'}),async(req,res)=>{
  if(!ADMIN||req.get('x-admin')!==ADMIN)return res.status(401).send('admin key required');
  await pool.query("insert into docs(col,id,data) values('_assets','model-mallusk',$1) on conflict(col,id) do update set data=$1",[{b64:req.body}]);
  res.send('stored '+req.body.length+' bytes');
});

// generic document store
app.get('/api/stream',guard,(req,res)=>{res.set({'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive'});res.flushHeaders();res.write('retry: 2000\n\n');clients.add(res);req.on('close',()=>clients.delete(res))});
app.get('/api/col/:col',guard,async(req,res)=>{
  const r=await pool.query('select id,data from docs where col=$1',[req.params.col]);
  res.json(r.rows.map(x=>Object.assign({_id:x.id},x.data)));
});
app.put('/api/col/:col/:id',guard,async(req,res)=>{
  await pool.query('insert into docs(col,id,data) values($1,$2,$3) on conflict(col,id) do update set data=$3',[req.params.col,req.params.id,req.body]);
  ping(req.params.col);res.json({ok:true});
});
app.post('/api/col/:col',guard,async(req,res)=>{
  const id='e'+Date.now().toString(36)+Math.random().toString(36).slice(2,7);
  await pool.query('insert into docs(col,id,data) values($1,$2,$3)',[req.params.col,id,req.body]);
  ping(req.params.col);res.json({id});
});
app.delete('/api/col/:col/:id',guard,async(req,res)=>{
  await pool.query('delete from docs where col=$1 and id=$2',[req.params.col,req.params.id]);
  ping(req.params.col);res.json({ok:true});
});

// phone scan: advance one plantroom to its next stage on the server, so no dashboard has to be open
const NEXT={not_started:'started',started:'built',built:'shipped',shipped:'on_site',on_site:'complete'};
const LABEL={not_started:'Received',started:'Started',built:'Built',shipped:'Sent for delivery',on_site:'On site',complete:'In place'};
const LEGACY={in_warehouse:'started',delivered:'complete'};
const placeCandidates=name=>{
  const n=String(name||'').replace(/\bplant\s*rooms?\b/ig,'').replace(/[-–_,]+/g,' ').replace(/\s+/g,' ').trim();
  const w=n.split(' ').filter(Boolean),out=[];for(let i=w.length;i>=1;i--)out.push(w.slice(0,i).join(' '));
  return out.filter(x=>x.length>2).slice(0,4);
};
async function geo(q){
  return cached('geo:'+q.toLowerCase(),async()=>{
    const r=await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=gb,ie&q='+encodeURIComponent(q),{headers:{'user-agent':UA}});
    const a=await r.json();return a&&a[0]?{lat:+a[0].lat,lon:+a[0].lon,label:a[0].display_name}:null;
  });
}
const WH={lat:54.6713261,lon:-5.972174};
const dayKey=d=>new Date(d).toLocaleDateString('en-CA',{timeZone:'Europe/London'});
const distM=(a,b)=>{const R=6371000,t=x=>x*Math.PI/180,dl=t(b.lat-a.lat),dn=t(b.lon-a.lon),h=Math.sin(dl/2)**2+Math.cos(t(a.lat))*Math.cos(t(b.lat))*Math.sin(dn/2)**2;return 2*R*Math.asin(Math.sqrt(h))};
const MIN_AWAY=300,MIN_MOVE=30;
app.post('/api/scan/:id',scanGuard('P'),async(req,res)=>{
  try{
    const id=String(req.params.id||'').toUpperCase().replace(/[^A-Z0-9_-]/g,'');
    const r=await pool.query("select data from docs where col='plantrooms' and id=$1",[id]);
    if(!r.rows.length)return res.status(404).json({ok:false,msg:'No plantroom '+id});
    const u=r.rows[0].data,from=LEGACY[u.status]||(LABEL[u.status]?u.status:'not_started'),nx=NEXT[from];
    const body=req.body||{};
    if(!nx)return res.json({ok:true,done:true,id,name:u.name||'',to:from,label:LABEL[from],msg:id+' is already in place'});
    if(u.updatedAt&&Date.now()-new Date(u.updatedAt).getTime()<8000&&u.updatedBy==='phone scan')
      return res.json({ok:true,repeat:true,id,name:u.name||'',to:from,label:LABEL[from],msg:id+' was just updated'});
    const g=body.gps&&isFinite(body.gps.lat)&&isFinite(body.gps.lon)?body.gps:null;
    if((nx==='on_site'||nx==='complete')&&!g)return res.json({ok:true,needGps:true,id,name:u.name||'',to:nx,label:LABEL[nx]});
    if(nx==='shipped'&&qaOpen(u).length)return res.json({ok:false,msg:qaOpen(u).length+' open QA defect(s). Correct and re-check them before sending for delivery.'});
    const now=new Date().toISOString();
    const placed=nx==='on_site'&&!!body.placed;
    if(nx==='started'||nx==='built'){
      if(u.lastAdvanceAt&&dayKey(u.lastAdvanceAt)===dayKey(now))
        return res.json({ok:false,msg:id+' was already updated today. One update per day.'});
    }
    if(nx==='on_site'||nx==='complete'){
      if(!g)return res.json({ok:false,msg:'Location needed. Turn on location and scan again.'});
      if(nx==='on_site'&&distM(g,WH)<MIN_AWAY)return res.json({ok:false,msg:'Still at the warehouse. Scan again on site.'});
      if(nx==='complete'&&u.arrived&&isFinite(u.arrived.lat)&&distM(g,u.arrived)<MIN_MOVE)return res.json({ok:false,msg:'Same location as arrival. Move the plantroom into position, then scan.'});
    }
    const next=Object.assign({},u,{status:placed?'complete':nx,updatedAt:now,updatedBy:'phone scan'});
    if(nx==='started'||nx==='built')next.lastAdvanceAt=now;
    let siteName='',lat=null,lon=null;
    if(nx==='started'||nx==='built'){if(nx==='started')next.pos=null;next.completed=null;next.arrived=null}
    else next.pos=null;
    if(nx==='shipped'){
      let d=u.dest&&isFinite(u.dest.lat)?u.dest:null;
      if(!d)for(const c of placeCandidates(u.name||u.id)){const x=await geo(c).catch(()=>null);if(x){d={name:c,lat:x.lat,lon:x.lon,guessed:true,label:x.label};break}}
      if(d){next.dest=d;siteName=d.name;lat=d.lat;lon=d.lon}
      next.completed=null;next.arrived=null;
    }
    if(nx==='on_site'||nx==='complete'){
      const m=u.dest||{};
      const name=(nx==='complete'&&u.arrived&&u.arrived.name)||(u.dest&&u.dest.name)||(g?'Scanned location':'Location not captured');
      lat=g?g.lat:(isFinite(m.lat)?m.lat:null);lon=g?g.lon:(isFinite(m.lon)?m.lon:null);
      if(lat!==null&&!next.dest)next.dest={name,lat,lon};
      const rec={name,lat,lon,at:now,fromGps:!!g,acc:g&&g.acc?g.acc:null};
      if(placed){rec.placed=true;next.arrived=rec;next.completed=rec}
      else if(nx==='on_site'){next.arrived=rec;next.completed=null}else{next.completed=rec;next.arrived=u.arrived||null}
      siteName=name+(g?' (GPS)':'');
    }
    await pool.query("update docs set data=$2 where col='plantrooms' and id=$1",[id,next]);
    await pool.query("insert into docs(col,id,data) values('events',$1,$2)",['e'+Date.now().toString(36)+Math.random().toString(36).slice(2,7),
      {unit:id,name:u.name||'',from:u.status,to:placed?'complete':nx,site:siteName,lat,lon,gps:!!g,by:'phone scan',at:now,note:placed?'placed in position on delivery':'scanned'}]);
    ping('plantrooms');ping('events');
    const fin=placed?'complete':nx;res.json({ok:true,id,name:u.name||'',from,to:fin,label:LABEL[fin],site:siteName});
  }catch(e){console.log('scan',e.message);res.status(500).json({ok:false,msg:'Server error'})}
});

// work packages: every plantroom is built through the workstreams, ticked off by phone or dashboard
const WORK=[['steel','Structural Steel & Base Frame'],['enclosure','Enclosure & Cladding'],['joinery','Joinery & Architectural Fit-Out'],['plant','Major Plant Positioning'],['pipework','Mechanical & Pipework Fabrication'],['lagging','Thermal Insulation & Cladding (Lagging)'],['controls','Electrical, Controls & BMS'],['qa','Quality Assurance, FAT & Dispatch'],['wrap','Wrapping & Protection']];
const normId=x=>String(x||'').toUpperCase().replace(/[^A-Z0-9_-]/g,'');
const statusOf=u=>LEGACY[u.status]||(LABEL[u.status]?u.status:'not_started');
const workOf=u=>{if(u.work)return u.work;const w={};if(['built','shipped','on_site','complete'].includes(statusOf(u)))WORK.forEach(([k])=>{w[k]={at:null,by:'earlier'}});return w};

/* ---- Quality assurance: recorded checks + defects. Defects block QA and everything after it (and sending for delivery) until corrected and re-checked by a scan ---- */
const QA_CHECKS=[
 ['itp','Inspection & test plan (ITP) issued for this job, hold points signed','Documents & compliance'],
 ['matcert','Material certificates (EN 10204 3.1) on file: steel, pipe, fittings, valves','Documents & compliance'],
 ['dims','Overall size and dimensions to drawing','Build'],
 ['steel','Steelwork and welds inspected (welds to WPS by qualified welders, weld map and records, EN 1090 / ISO 3834)','Build'],
 ['plant','Plant positioned and fixed to drawing','Build'],
 ['pipe_test','Pipework pressure test, certificate with gauge calibration ID','Test'],
 ['pipe_clean','Pipework flushed and cleaned, records kept (BSRIA BG 29)','Test'],
 ['pipe_id','Pipework labelled, flow direction marked','Build'],
 ['lagging','Insulation and cladding complete','Build'],
 ['fire','Fire performance certificates on file for cladding and insulation (EN 13501 class)','Documents & compliance'],
 ['elec','Electrical tests: insulation, continuity, earth (BS 7671 / BS EN 60204-1)','Test'],
 ['panel','Control panel built to BS EN 61439, rating plate and test record','Documents & compliance'],
 ['fgas','Refrigerant circuits leak tested and F-gas records (mark N/A if none fitted)','Test'],
 ['fat','Controls and BMS factory acceptance test','Test'],
 ['lift','Lifting points, weight plate and lifting certificates (LOLER) checked','Dispatch'],
 ['finish','Finish, paint and cleanliness','Build'],
 ['dop','Declaration of conformity and marking applied: CE / UKNI in Northern Ireland, UKCA or CE in Great Britain; pressure equipment assessment (PED) where it applies','Documents & compliance'],
 ['labels','Nameplates, labels and O&M data pack','Documents & compliance'],
 ['dispatch','Dispatch pack complete: drawings, certificates, O&M, risk assessment and method statement','Dispatch']
];
{const _o=['Documents & compliance','Build','Test','Dispatch'];QA_CHECKS.sort((x,y)=>_o.indexOf(x[2])-_o.indexOf(y[2]))}
const qaOf=u=>{const q=u.qa||{};return {checks:q.checks||{},defects:q.defects||[]}};
const qaOpen=u=>qaOf(u).defects.filter(d=>d.status!=='closed');
const qaPassed=u=>{const c=qaOf(u).checks;return QA_CHECKS.filter(([k])=>c[k]&&(c[k].res==='pass'||c[k].res==='na')).length};
const qaStamp=u=>(u.qa&&u.qa.stamp&&!u.qa.stamp.voided)?u.qa.stamp:null;
const QA_IDX=WORK.findIndex(w=>w[0]==='qa');
function qaGate(u,key){      // message if this step may not be recorded yet, else null
  const idx=WORK.findIndex(w=>w[0]===key);if(idx<QA_IDX)return null;
  const o=qaOpen(u);if(o.length)return o.length+' open QA defect'+(o.length>1?'s':'')+': correct each one, then scan the plantroom again to re-check it';
  if(idx>=QA_IDX&&qaPassed(u)<QA_CHECKS.length)return 'Record every QA check first ('+qaPassed(u)+' of '+QA_CHECKS.length+' passed)';
  if(idx>=QA_IDX&&!qaStamp(u))return 'The quality assurance approval stamp is needed first';
  return null}
const qaView=u=>{const q=qaOf(u);return {stamp:qaStamp(u),checks:QA_CHECKS.map(([key,label,group])=>Object.assign({key,label,group},q.checks[key]||{})),defects:q.defects,passed:qaPassed(u),total:QA_CHECKS.length,open:qaOpen(u).length}};
function looseDate(v){v=String(v||'').trim();if(!v)return null;let m=v.match(/^(\d{4})-(\d{2})-(\d{2})/);if(m)return +new Date(m[0]);
  m=v.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);if(m){let y=+m[3];if(y<100)y+=2000;return Date.UTC(y,+m[2]-1,+m[1])}
  const MON={jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};m=v.match(/^(\d{1,2})[ \-]([A-Za-z]{3})[a-z]*[ \-](\d{2,4})$/);
  if(m){let y=+m[3];if(y<100)y+=2000;return Date.UTC(y,MON[m[2].toLowerCase()],+m[1])}return null}
// estimated delivery: programme despatch date, else the planned finish of the plantroom
async function estDelivery(u){
  const r=await pool.query("select data from docs where col='programme'");
  const ps=r.rows.map(x=>x.data).filter(d=>d&&d.kind==='project');
  let p=null;
  if(u.project)p=ps.find(x=>x.id===u.project)||ps.find(x=>x.title===u.project)||null;
  if(!p){const key=((u.name||'')+' '+(u.job||'')).toLowerCase();p=ps.find(x=>x.title&&key.includes(x.title.toLowerCase().trim()))||null}
  const desp=p&&p.asm?looseDate(p.asm.despatch):null;
  if(desp)return {date:new Date(desp).toISOString().slice(0,10),basis:'planned despatch'};
  if(u.plan&&u.plan.to){const d=+new Date(u.plan.to);if(!isNaN(d))return {date:new Date(d).toISOString().slice(0,10),basis:'planned finish'}}
  if(p&&p.runs&&p.runs.length){const run=p.runs.slice().sort((a,b)=>b.spaces-a.spaces||(b.to>a.to?1:-1))[0];const d=+new Date(run.to)+6*86400000;if(!isNaN(d))return {date:new Date(d).toISOString().slice(0,10),basis:'planned finish'}}
  return null;
}
app.get('/api/unit/:id',scanGuard('P'),async(req,res)=>{
  try{const id=normId(req.params.id);const r=await pool.query("select data from docs where col='plantrooms' and id=$1",[id]);
    if(!r.rows.length)return res.status(404).json({ok:false,msg:'No plantroom '+id});
    const u=r.rows[0].data,st=statusOf(u);
    let est=null;try{est=await estDelivery(u)}catch(e){}
    res.json({ok:true,id,name:u.name||'',status:st,label:LABEL[st],work:workOf(u),items:WORK.map(([key,label])=>({key,label})),est,dest:u.dest&&u.dest.name||'',qa:qaView(u)});
  }catch(e){res.status(500).json({ok:false,msg:'Server error'})}
});
app.post('/api/work/:id',scanGuard('P'),async(req,res)=>{
  try{
    const id=normId(req.params.id),key=String((req.body||{}).key||''),done=!!(req.body||{}).done;
    const item=WORK.find(w=>w[0]===key);if(!item)return res.status(400).json({ok:false,msg:'Unknown workstream'});
    const r=await pool.query("select data from docs where col='plantrooms' and id=$1",[id]);
    if(!r.rows.length)return res.status(404).json({ok:false,msg:'No plantroom '+id});
    const u=r.rows[0].data,from=statusOf(u),now=new Date().toISOString(),by=String((req.body||{}).by||'phone scan').slice(0,40);
    if(done&&from==='not_started'&&by==='dashboard')return res.status(409).json({ok:false,msg:'Scan the plantroom into place before ticking steps'});
    if(done){const g=qaGate(u,key);if(g)return res.status(409).json({ok:false,qaBlocked:true,msg:g})}
    const work=Object.assign({},workOf(u));
    if(done)work[key]={at:now,by};else{delete work[key]}
    const n=WORK.filter(w=>work[w[0]]).length;
    const next=Object.assign({},u,{work,updatedAt:now,updatedBy:by});
    if(!done&&u.lastTap&&u.lastTap.key===key)next.lastTap=null;
    let to=from;
    if(['not_started','started','built'].includes(from)){
      to=n===WORK.length?'built':n>0?'started':'not_started';
      if(to!==from){next.status=to;next.lastAdvanceAt=now;if(from==='not_started')next.pos=null;next.completed=null;next.arrived=null}
    }
    await pool.query("update docs set data=$2 where col='plantrooms' and id=$1",[id,next]);
    await pool.query("insert into docs(col,id,data) values('events',$1,$2)",['e'+Date.now().toString(36)+Math.random().toString(36).slice(2,7),
      {unit:id,name:u.name||'',work:(done?'Done: ':'Reopened: ')+item[1],by,at:now,note:done?'workstream done':'workstream reopened'}]);
    if(to!==from)await pool.query("insert into docs(col,id,data) values('events',$1,$2)",['e'+Date.now().toString(36)+Math.random().toString(36).slice(2,7)+'s',{unit:id,name:u.name||'',from,to,site:'',by,at:now,note:'all workstreams done'===''?'':(to==='built'?'all '+WORK.length+' workstreams done':'workstreams under way')}]);
    ping('plantrooms');ping('events');
    res.json({ok:true,id,status:to,label:LABEL[to],work,done:n,total:WORK.length});
  }catch(e){console.log('work',e.message);res.status(500).json({ok:false,msg:'Server error'})}
});


async function savePhoto(unit,data){
  const m=/^data:image\/jpeg;base64,([A-Za-z0-9+\/=]+)$/.exec(String(data||''));if(!m||m[1].length>700000)return null;
  const pid='p'+Date.now().toString(36)+Math.random().toString(36).slice(2,7);
  await pool.query("insert into docs(col,id,data) values('qaphotos',$1,$2)",[pid,{unit,img:data,at:new Date().toISOString()}]);return pid}
app.get('/api/qaphoto/:pid',async(req,res)=>{
  try{const r=await pool.query("select data from docs where col='qaphotos' and id=$1",[String(req.params.pid).replace(/[^a-z0-9]/gi,'')]);
    if(!r.rows.length)return res.status(404).end();if(!(ok(req)||tokOk(req,'P',r.rows[0].data.unit)||legacyOk(req)))return res.status(401).end();const m=/^data:image\/jpeg;base64,(.+)$/.exec(r.rows[0].data.img||'');if(!m)return res.status(404).end();
    res.set('content-type','image/jpeg');res.set('cache-control','private, max-age=86400');res.send(Buffer.from(m[1],'base64'))}catch(e){res.status(500).end()}});
app.post('/api/qa/:id',scanGuard('P'),async(req,res)=>{
  try{
    const id=normId(req.params.id),b=req.body||{},act=String(b.action||''),by=String(b.by||'phone scan').slice(0,40),via=b.via==='scan'?'scan':'dashboard';
    const r=await pool.query("select data from docs where col='plantrooms' and id=$1",[id]);
    if(!r.rows.length)return res.status(404).json({ok:false,msg:'No plantroom '+id});
    const u=r.rows[0].data,now=new Date().toISOString(),q=qaOf(u),checks=Object.assign({},q.checks),defects=q.defects.map(d=>Object.assign({},d));
    const note=String(b.note||'').trim().slice(0,300);let log='',stampNew=null;
    const newId=()=>'D'+(defects.reduce((m,d)=>Math.max(m,+String(d.id).slice(1)||0),0)+1);
    const raise=(text,check)=>{const d={id:newId(),check:check||null,text,raised:{at:now,by},status:'open'};defects.push(d);return d};
    if(act==='check'){
      const c=QA_CHECKS.find(x=>x[0]===b.key);if(!c)return res.status(400).json({ok:false,msg:'Unknown check'});
      if(b.res==='na'){if(!note)return res.status(400).json({ok:false,msg:'Say why it does not apply'});checks[c[0]]={res:'na',at:now,by,note};log='QA check not applicable: '+c[1]+' ('+note+')'}
      else if(b.res==='fail'){if(!note)return res.status(400).json({ok:false,msg:'Describe the defect'});checks[c[0]]={res:'fail',at:now,by,note};
        if(!defects.some(d=>d.check===c[0]&&d.status!=='closed'))raise(c[1]+': '+note,c[0]);log='QA check failed: '+c[1]+' ('+note+')'}
      else{const cur=checks[c[0]];if(cur&&cur.res==='fail')return res.status(409).json({ok:false,msg:'This check failed. Correct the defect and re-check it by scanning the plantroom.'});
        checks[c[0]]={res:'pass',at:now,by,note};log='QA check passed: '+c[1]}
    }else if(act==='approve'){
      if(by==='dashboard'||by.length<2)return res.status(400).json({ok:false,msg:'Enter the approver\u2019s name'});
      if(qaOpen(u).length)return res.status(409).json({ok:false,msg:'Open defects must be cleared before approval'});
      if(qaPassed(u)<QA_CHECKS.length)return res.status(409).json({ok:false,msg:'Record every check first ('+qaPassed(u)+' of '+QA_CHECKS.length+')'});
      const seq=((u.qa&&u.qa.stampSeq)||0)+1;stampNew={no:'QA-'+id+'-'+String(seq).padStart(2,'0'),by,at:now,seq,checks:QA_CHECKS.length,rev:note||''};
      log='QA APPROVED and stamped '+stampNew.no+' by '+by}
    else if(act==='defect'){if(!note)return res.status(400).json({ok:false,msg:'Describe the defect'});const d=raise(note,null);log='QA defect raised '+d.id+': '+note}
    else{
      const d=defects.find(x=>x.id===b.defectId);if(!d)return res.status(404).json({ok:false,msg:'No such defect'});
      if(act==='photo'){const pid=await savePhoto(id,b.photo);if(!pid)return res.status(400).json({ok:false,msg:'Photo not accepted'});d.photo=pid;log='Photo added to QA defect '+d.id}
      else if(act==='fix'){if(d.status!=='open')return res.status(409).json({ok:false,msg:'Defect '+d.id+' is not open'});const pid=await savePhoto(id,b.photo);if(!pid)return res.status(400).json({ok:false,msg:'Take a photo of the corrected defect first'});d.status='fixed';d.fixed={at:now,by,note,photo:pid};log='QA defect '+d.id+' corrected, photo recorded, awaiting re-check'+(note?' ('+note+')':'');log='QA defect '+d.id+' corrected, awaiting re-check'+(note?' ('+note+')':'')}
      else if(act==='reopen'){if(d.status==='closed')return res.status(409).json({ok:false,msg:'Already closed'});d.status='open';d.reopened={at:now,by,note};log='QA defect '+d.id+' still faulty on re-check'+(note?' ('+note+')':'')}
      else if(act==='verify'){
        if(via!=='scan')return res.status(409).json({ok:false,msg:'The re-check must be recorded by scanning the plantroom barcode or NFC tag'});
        if(d.status!=='fixed')return res.status(409).json({ok:false,msg:'Record the correction of '+d.id+' first'});
        d.status='closed';d.verified={at:now,by};if(d.check)checks[d.check]={res:'pass',at:now,by,note:'re-checked after '+d.id};log='QA defect '+d.id+' re-checked by scan and closed'}
      else return res.status(400).json({ok:false,msg:'Unknown action'})}
    let stamp=u.qa&&u.qa.stamp||null,stampSeq=(u.qa&&u.qa.stampSeq)||0;
    if(stampNew){stamp=stampNew;stampSeq=stampNew.seq}
    else if(stamp&&!stamp.voided&&(act==='defect'||act==='reopen'||(act==='check'&&b.res==='fail'))){stamp=Object.assign({},stamp,{voided:{at:now,by,why:log}});log+=' - approval stamp '+stamp.no+' withdrawn'}
    const next=Object.assign({},u,{qa:{checks,defects,stamp,stampSeq},updatedAt:now,updatedBy:by});
    // a defect raised after QA was ticked takes QA (and later steps) back off until it is cleared
    await pool.query("update docs set data=$2 where col='plantrooms' and id=$1",[id,next]);
    await pool.query("insert into docs(col,id,data) values('events',$1,$2)",['e'+Date.now().toString(36)+Math.random().toString(36).slice(2,7),{unit:id,name:u.name||'',work:log,by,at:now,note:'quality assurance'}]);
    ping('plantrooms');ping('events');
    res.json({ok:true,qa:qaView(next)});
  }catch(e){console.log('qa',e.message);res.status(500).json({ok:false,msg:'Server error'})}
});

// one-tap scan: ticks the next unfinished workstream (in order) and reports where the plantroom is now
app.post('/api/tap/:id',scanGuard('P'),async(req,res)=>{
  try{
    const id=normId(req.params.id);
    const r=await pool.query("select data from docs where col='plantrooms' and id=$1",[id]);
    if(!r.rows.length)return res.status(404).json({ok:false,msg:'No plantroom '+id});
    const u=r.rows[0].data,from=statusOf(u),now=new Date().toISOString(),by='phone scan';
    const work=Object.assign({},workOf(u)),pend=WORK.filter(w=>!work[w[0]]);
    if(!['not_started','started','built'].includes(from)||!pend.length)return res.json({ok:true,advance:true,id,status:from});
    const want=String((req.body||{}).key||'');
    const wantIt=want?WORK.find(w=>w[0]===want):null;
    if(wantIt&&work[want]){
      // the confirmed step is already recorded (double tap / double read): report it, do not tick another
      const nx=pend[0];
      return res.json({ok:true,repeat:true,id,name:u.name||'',status:from,label:LABEL[from],key:want,step:wantIt[1],idx:WORK.findIndex(w=>w[0]===want)+1,done:WORK.length-pend.length,total:WORK.length,next:nx?{key:nx[0],label:nx[1]}:null});
    }
    if(!wantIt&&u.lastTap&&u.lastTap.at&&Date.now()-new Date(u.lastTap.at).getTime()<10000){
      const k=u.lastTap.key,it=WORK.find(w=>w[0]===k),nx=pend[0];
      return res.json({ok:true,repeat:true,id,name:u.name||'',status:from,label:LABEL[from],key:k,step:it?it[1]:'',idx:WORK.findIndex(w=>w[0]===k)+1,done:WORK.length-pend.length,total:WORK.length,next:nx?{key:nx[0],label:nx[1]}:null});
    }
    const it=wantIt||pend[0];
    {const g=qaGate(u,it[0]);if(g)return res.status(409).json({ok:false,qaBlocked:true,msg:g})}
    work[it[0]]={at:now,by};
    const n=WORK.length-pend.length+1;
    let to=from;const next=Object.assign({},u,{work,updatedAt:now,updatedBy:by,lastTap:{key:it[0],at:now}});
    to=n===WORK.length?'built':'started';
    if(to!==from){next.status=to;next.lastAdvanceAt=now;if(from==='not_started')next.pos=null;next.completed=null;next.arrived=null}
    await pool.query("update docs set data=$2 where col='plantrooms' and id=$1",[id,next]);
    await pool.query("insert into docs(col,id,data) values('events',$1,$2)",['e'+Date.now().toString(36)+Math.random().toString(36).slice(2,7),{unit:id,name:u.name||'',work:'Done: '+it[1],by,at:now,note:'workstream done (one-tap scan)'}]);
    if(to!==from)await pool.query("insert into docs(col,id,data) values('events',$1,$2)",['e'+Date.now().toString(36)+Math.random().toString(36).slice(2,7)+'s',{unit:id,name:u.name||'',from,to,site:'',by,at:now,note:to==='built'?'all '+WORK.length+' workstreams done':'workstreams under way'}]);
    ping('plantrooms');ping('events');
    const nx=WORK.filter(w=>!work[w[0]])[0];
    res.json({ok:true,id,name:u.name||'',status:to,label:LABEL[to],key:it[0],step:it[1],idx:WORK.findIndex(w=>w[0]===it[0])+1,done:n,total:WORK.length,next:nx?{key:nx[0],label:nx[1]}:null});
  }catch(e){console.log('tap',e.message);res.status(500).json({ok:false,msg:'Server error'})}
});

// geocoding + road routing (public OpenStreetMap services), cached in the database
const UA='7EW-plantroom-tracker/1.0';
async function cached(key,fn){
  const r=await pool.query("select data from docs where col='_cache' and id=$1",[key]);
  if(r.rows.length)return r.rows[0].data;
  const v=await fn();
  if(v)await pool.query("insert into docs(col,id,data) values('_cache',$1,$2) on conflict do nothing",[key,v]);
  return v;
}

// ---- materials: stock items (col 'stock') + usage log (col 'matlog'); NFC tag per item opens /m/:id
app.get('/m/:id',(req,res)=>{const id=String(req.params.id||'');if(!(ok(req)||tokOk(req,'M',id)||legacyOk(req)))return nope(req,res);res.set({'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'});res.sendFile(path.join(PUB,'mat.html'))});
const SEED=[];
[['15',50],['22',100],['28',100],['35',50],['42',50],['54',50],['76',30],['108',30]].forEach(a=>SEED.push({name:'Copper pipe '+a[0]+'mm',group:'Pipe',unit:'m',total:a[1]*3,low:a[1]*0.5}));
['DN50','DN80','DN100','DN150'].forEach(d=>SEED.push({name:'Steel pipe '+d,group:'Pipe',unit:'m',total:120,low:30}));
['25mm','32mm','50mm'].forEach(t=>SEED.push({name:'Pipe insulation '+t,group:'Insulation',unit:'m',total:200,low:50}));
SEED.push({name:'Aluminium flashing',group:'Cladding',unit:'m',total:300,low:60},{name:'Cladding sheet',group:'Cladding',unit:'m',total:300,low:60},
 {name:'Pipe brackets (clips)',group:'Fixings',unit:'no',total:500,low:100},{name:'Unistrut',group:'Fixings',unit:'m',total:200,low:40},
 {name:'Light fittings',group:'Electrical',unit:'no',total:60,low:10},{name:'Cable tray',group:'Electrical',unit:'m',total:150,low:30},{name:'Cable (SWA)',group:'Electrical',unit:'m',total:500,low:100});
async function stockRows(){const r=await pool.query("select id,data from docs where col='stock'");return r.rows.map(x=>Object.assign({id:x.id},x.data))}
async function usedOf(id){const r=await pool.query("select data from docs where col='matlog' and data->>'item'=$1",[id]);return r.rows.reduce((s,x)=>s+(Number(x.data.qty)||0),0)}
app.post('/api/mat-seed',guard,async(req,res)=>{
  const have=await stockRows();if(have.length)return res.json({ok:true,seeded:0});
  for(const it of SEED){const id='s'+Math.random().toString(36).slice(2,9);await pool.query('insert into docs(col,id,data) values($1,$2,$3)',['stock',id,it])}
  ping('stock');res.json({ok:true,seeded:SEED.length});
});
app.get('/api/mat/:id',scanGuard('M'),async(req,res)=>{
  const r=await pool.query("select data from docs where col='stock' and id=$1",[req.params.id]);
  if(!r.rows.length)return res.status(404).json({ok:false,msg:'Unknown stock tag'});
  const it=r.rows[0].data,used=await usedOf(req.params.id);
  const l=await pool.query("select data from docs where col='matlog' and data->>'item'=$1 order by data->>'t' desc limit 5",[req.params.id]);
  const pl=await pool.query("select id from docs where col='plantrooms' order by id");
  res.json({ok:true,plantrooms:pl.rows.map(x=>x.id),id:req.params.id,name:it.name,group:it.group,unit:it.unit,total:it.total,low:it.low||0,used,remaining:Math.round((it.total-used)*100)/100,recent:l.rows.map(x=>x.data)});
});
app.post('/api/mat/:id',scanGuard('M'),async(req,res)=>{
  const q=Number(req.body.qty),mode=req.body.mode==='add'?'add':'use';
  if(!(q>0)||q>100000)return res.status(400).json({ok:false,msg:'Enter a quantity'});
  const r=await pool.query("select data from docs where col='stock' and id=$1",[req.params.id]);
  if(!r.rows.length)return res.status(404).json({ok:false,msg:'Unknown stock tag'});
  const it=r.rows[0].data,used=await usedOf(req.params.id);
  if(mode==='use'&&q>it.total-used+1e-9&&!req.body.force)return res.json({ok:false,over:true,remaining:Math.round((it.total-used)*100)/100,msg:'More than the '+Math.round((it.total-used)*100)/100+' '+it.unit+' left'});
  const id='l'+Date.now().toString(36)+Math.random().toString(36).slice(2,6);
  await pool.query('insert into docs(col,id,data) values($1,$2,$3)',['matlog',id,{item:req.params.id,qty:mode==='use'?q:-q,plantroom:String(req.body.plantroom||'').slice(0,60),mode,t:new Date().toISOString()}]);
  ping('matlog');
  const u2=await usedOf(req.params.id);res.json({ok:true,remaining:Math.round((it.total-u2)*100)/100,unit:it.unit,name:it.name,low:it.low||0});
});
app.get('/api/geocode',guard,async(req,res)=>{
  const q=String(req.query.q||'').trim().slice(0,200);if(!q)return res.json(null);
  try{
    const v=await cached('geo:'+q.toLowerCase(),async()=>{
      const r=await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=gb,ie&q='+encodeURIComponent(q),{headers:{'user-agent':UA}});
      const a=await r.json();return a&&a[0]?{lat:+a[0].lat,lon:+a[0].lon,label:a[0].display_name}:null;
    });
    res.json(v);
  }catch(e){console.log('geocode',e.message);res.json(null)}
});
/* ---- road routes with restrictions: OSRM routes (fastest + alternatives), OpenStreetMap height / width / weight limits along each, and a compliant detour when the fastest route has a limit the load cannot pass ---- */
const hav=(a,b)=>{const R=6371000,r=Math.PI/180,dl=(b[0]-a[0])*r,dn=(b[1]-a[1])*r,x=Math.sin(dl/2)**2+Math.cos(a[0]*r)*Math.cos(b[0]*r)*Math.sin(dn/2)**2;return 2*R*Math.asin(Math.sqrt(x))};
function limNum(v,kind){v=String(v||'').trim().toLowerCase();if(!v||/^(none|default|no|unsigned|below_default)$/.test(v))return null;
  let m=v.match(/^(\d+)\s*'\s*(\d+)?/);if(m)return kind==='w'?null:(+m[1]*0.3048+(+m[2]||0)*0.0254);   // feet and inches
  m=v.match(/^([\d.,]+)\s*(m|t|kg|st)?/);if(!m)return null;let n=parseFloat(m[1].replace(',','.'));if(!isFinite(n))return null;
  if(kind==='kg'){if(m[2]==='kg')n/=1000;else if(m[2]==='st')n*=0.9072;}   // weight limits in tonnes
  return n}
function densify(coords,step){const o=[];for(let k=0;k<coords.length;k++){const p=[coords[k][1],coords[k][0]];o.push(p);if(k){const a=[coords[k-1][1],coords[k-1][0]],n=Math.floor(hav(a,p)/step);for(let s=1;s<n;s++)o.push([a[0]+(p[0]-a[0])*s/n,a[1]+(p[1]-a[1])*s/n])}}return o}
function distToPoly(p,poly){let best=1e9;for(let k=0;k<poly.length;k++){const d=hav(p,poly[k]);if(d<best)best=d}return best}
function sampleRoute(coords,step){const o=[];let last=null,acc=0;coords.forEach((c,k)=>{const p=[c[1],c[0]];if(!last){o.push(p);last=p;return}acc+=hav(last,p);last=p;if(acc>=step||k===coords.length-1){o.push(p);acc=0}});return o}
const OVC=new Map(),EMPTYOK=new Set();
async function limitsAlong(coords,load){
  const w=limitsAlong0(coords,load);w.catch(()=>{});
  return Promise.race([w,new Promise((_,rej)=>setTimeout(()=>rej(new Error('limits deadline')),12000))])}
async function limitsAlong0(coords,load){
  const pts=sampleRoute(coords,400);if(pts.length<2)return {ok:true,fails:[],spots:[]};
  const OVP=['https://overpass.openstreetmap.fr/api/interpreter','https://maps.mail.ru/osm/tools/overpass/api/interpreter','https://overpass.kumi.systems/api/interpreter','https://overpass-api.de/api/interpreter','https://z.overpass-api.de/api/interpreter','https://lz4.overpass-api.de/api/interpreter','https://overpass.private.coffee/api/interpreter','https://overpass.osm.ch/api/interpreter','https://overpass.nchc.org.tw/api/interpreter','https://overpass.openstreetmap.ru/api/interpreter'];
  const ovq=async poly=>{
    let s0=90,w0=190,n0=-90,e0=190;w0=1e9;e0=-1e9;poly.forEach(p=>{s0=Math.min(s0,p[0]);n0=Math.max(n0,p[0]);w0=Math.min(w0,p[1]);e0=Math.max(e0,p[1])});
    const m=0.0004,bb=[s0-m,w0-m,n0+m,e0+m].map(x=>x.toFixed(5)).join(',');
    const q='[out:json][timeout:50][bbox:'+bb+'];(way["maxheight"];way["maxwidth"];way["maxweight"];way["route"="ferry"];way["bridge"]["bridge"!="no"]["name"];way["tunnel"]["tunnel"!="no"]["name"];node["maxheight"];node["maxwidth"];node["maxweight"];node["railway"="level_crossing"];);out tags geom;';let err='';
    const ck='ov:'+bb;const hit=OVC.get(ck);if(hit&&Date.now()-hit.t<6*3600e3)return hit.v;
    const one=async u=>{const r=await fetch(u,{method:'POST',headers:{'user-agent':UA,'content-type':'application/x-www-form-urlencoded'},body:'data='+encodeURIComponent(q),signal:AbortSignal.timeout(15000)});
      if(!r.ok)throw new Error(u+' '+r.status);const tx=await r.text();let j;try{j=JSON.parse(tx)}catch(e){throw new Error(u+' body:'+tx.replace(/\s+/g,' ').replace(/<[^>]+>/g,' ').slice(0,120))}if(j.remark&&/error|timed out|out of memory/i.test(j.remark))throw new Error(u+' remark:'+String(j.remark).slice(0,80));const el=j.elements||[];if(!el.length){EMPTYOK.add(ck);throw new Error(u+' empty')}return el};
    for(let rd=0;rd<2;rd++){if(rd)await new Promise(r=>setTimeout(r,1500));
      try{const v=await Promise.any(OVP.map(one));OVC.set(ck,{t:Date.now(),v});return v}catch(e){if(EMPTYOK.has(ck)&&(e.errors||[]).filter(x=>/ empty$/.test(x.message)).length>=2){OVC.set(ck,{t:Date.now(),v:[]});return []}err=(e.errors||[e]).map(x=>x.message+(x.cause?' ('+(x.cause.code||x.cause.message)+')':'')).join(' | ')}}
    console.log('overpass failed',bb,err);throw new Error('overpass '+err)};
  const chunks=[];for(let i=0;i<pts.length-1;i+=50)chunks.push(pts.slice(i,Math.min(pts.length,i+51)));
  const els=[];let ci=0;await Promise.all([0,1,2,3].map(async()=>{while(ci<chunks.length){const c=chunks[ci++];els.push(...await ovq(c))}}));
  const seenE=new Set();const j={elements:els.filter(e=>{const k=e.type+e.id;if(seenE.has(k))return false;seenE.add(k);return true})};const fails=[],spots=[];const dense=densify(coords,12);
  (j.elements||[]).forEach(e=>{
    const tg=e.tags||{};const pos=e.type==='node'?[[e.lat,e.lon]]:(e.geometry||[]).map(g=>[g.lat,g.lon]);if(!pos.length)return;
    const near=pos.filter(p=>distToPoly(p,dense)<=16);
    if(e.type==='way'&&near.length<2&&tg.route!=='ferry')return;if(!near.length)return;   // a road crossing over or under the route is not on it
    const mid=near[Math.floor(near.length/2)];
    const lims=[];let bad=false;
    [['maxheight','h',load.h,'height'],['maxwidth','w',load.w,'width'],['maxweight','kg',load.kg,'weight']].forEach(([tag,kd,need,kind])=>{
      if(tg[tag]==null)return;if(tg['hgv:conditional']&&tag==='maxweight')return;
      const lim=limNum(tg[tag],kd==='kg'?'kg':kd);if(lim==null)return;
      const fail=need>0&&need>lim;lims.push({kind,limit:lim,fail});
      if(fail){bad=true;fails.push({lat:mid[0],lon:mid[1],kind,limit:lim,load:need,name:tg.name||tg.ref||'',bridge:!!tg.bridge||tg.tunnel==='yes'||tg.man_made==='bridge'})}
    });
    let type=null;
    if(tg.route==='ferry')type='ferry';else if(tg.railway==='level_crossing')type='crossing';
    else if(tg.bridge&&tg.bridge!=='no')type='bridge';else if(tg.tunnel&&tg.tunnel!=='no')type='tunnel';
    else if(lims.length)type=tg.bridge?'bridge':'limit';
    if(type)spots.push({lat:mid[0],lon:mid[1],type,name:tg.name||tg.ref||'',lims,bad,
      ferry:type==='ferry'?{op:tg.operator||'',dur:tg.duration||'',veh:tg.motor_vehicle||tg.vehicle||tg.hgv||''}:undefined});
  });
  // one marker per spot
  const out=[];fails.forEach(f=>{if(!out.some(o=>o.kind===f.kind&&hav([o.lat,o.lon],[f.lat,f.lon])<60))out.push(f)});
  const sp=[];spots.forEach(f=>{const d=sp.find(o=>(o.type===f.type&&hav([o.lat,o.lon],[f.lat,f.lon])<(f.type==='ferry'?3000:80))||(o.name&&o.name===f.name&&o.type===f.type&&hav([o.lat,o.lon],[f.lat,f.lon])<400));
    if(d){f.lims.forEach(l=>{if(!d.lims.some(x=>x.kind===l.kind))d.lims.push(l)});d.bad=d.bad||f.bad}else sp.push(f)});
  return {ok:true,fails:out,spots:sp.slice(0,60)};
}
async function osrm(pts,alt){
  const path=pts.map(p=>p[1]+','+p[0]).join(';');
  const r=await fetch('https://router.project-osrm.org/route/v1/driving/'+path+'?overview=full&geometries=geojson&alternatives='+(alt?3:'false'),{headers:{'user-agent':UA}});
  const j=await r.json();return (j&&j.routes)||[]}
const thin=(c,n)=>{if(c.length<=n)return c;const o=[],s=(c.length-1)/(n-1);for(let k=0;k<n;k++)o.push(c[Math.round(k*s)]);return o};
async function roadRoute(f,t,load,via){
  const T0=Date.now(),cand=[];
  const add=async(rt,label)=>{let lim;try{lim=await limitsAlong(rt.geometry.coordinates,load)}catch(e){lim=null}
    cand.push({label,distance:rt.distance,duration:rt.duration,coords:thin(rt.geometry.coordinates,1600),fails:lim?lim.fails:null,spots:lim?lim.spots:[],checked:!!lim,full:rt.geometry.coordinates})};
  const base=await osrm(via&&via.length?[f,...via,t]:[f,t],!(via&&via.length));if(!base.length)return null;
  for(const rt of base.slice(0,3)){await add(rt,'osrm');if(Date.now()-T0>35000||!cand[cand.length-1].checked)break}
  let good=cand.find(c=>c.checked&&!c.fails.length);
  // no clean route among the alternatives: detour round the restriction through a via point either side of it
  if(!good&&!(via&&via.length)&&cand[0].checked&&cand[0].fails.length&&load&&Date.now()-T0<30000){
    const fp=cand[0].fails[0],p=[fp.lat,fp.lon];let tries=0;
    outer:for(const off of [2500,5000,9000]){
      const a=cand[0].full,k=Math.max(1,Math.min(a.length-1,a.findIndex(c=>hav([c[1],c[0]],p)<80)));const A=a[k-1],B=a[Math.min(a.length-1,k+1)];
      const dx=B[0]-A[0],dy=B[1]-A[1],L=Math.hypot(dx,dy)||1,nx=-dy/L,ny=dx/L,dLat=off/111320,dLon=off/(111320*Math.cos(p[0]*Math.PI/180));
      for(const sgn of [1,-1]){if(++tries>5||Date.now()-T0>40000)break outer;
        const via=[p[0]+ny*sgn*dLat*1,p[1]+nx*sgn*dLon*1];let rts;try{rts=await osrm([f,via,t],false)}catch(e){continue}
        if(!rts.length)continue;await add(rts[0],'detour');const c=cand[cand.length-1];if(c.checked&&!c.fails.length){good=c;break outer}}
    }
  }
  const prim=cand[0];
  const strip=c=>c?{distance:c.distance,duration:c.duration,coords:c.coords,fails:c.fails,spots:c.spots,checked:c.checked}:null;
  const unchecked=cand.some(c=>!c.checked);
  return {distance:prim.distance,duration:prim.duration,coords:prim.coords,fails:prim.fails,spots:prim.spots||[],checked:prim.checked,
          alt:good&&good!==prim?strip(good):null,noClear:!good&&cand.every(c=>c.checked)&&prim.fails&&prim.fails.length>0,
          partial:unchecked,load}
}

/* ---- Irish Sea crossings: for a site in Great Britain the load goes warehouse -> NI port -> ferry -> GB port -> site, on the real P&O and Stena Line routes ---- */
const FERRY_PORTS={larne:[54.8485,-5.7982],belfast:[54.6356,-5.8816],cairnP:[54.9657,-5.0152],cairnS:[54.9851,-5.0348],birk:[53.4005,-3.0150],heys:[54.0333,-2.9138]};
const SEA_CAIRN=[[55.04,-5.17],[55.035,-5.10],[55.02,-5.04],[55.0,-5.03]];
const FERRIES=[
 {id:'po-larne',op:'P&O Ferries',name:'Larne – Cairnryan',a:'larne',b:'cairnP',aN:'Larne Harbour',bN:'Cairnryan (P&O)',cross:120,checkin:60,
  sea:[[54.8485,-5.7982],[54.86,-5.76],[54.90,-5.66],[54.97,-5.45],[55.02,-5.25],...SEA_CAIRN,[54.9657,-5.0152]],
  lim:{w:4.9,h:5.2,kg:98},phone:'+44 (0)1304 863875',email:'freightsupport@poferries.com',
  notes:['Published maximum 4.9 m wide, 5.2 m high, 98 t','Over 3 m wide needs special arrangement booked direct with the freight office','Over 50 t has extra charges','Cairnryan has no storage for abnormal loads: arrive no earlier than 60 min before sailing and leave straight after']},
 {id:'stena-cairn',op:'Stena Line',name:'Belfast – Cairnryan',a:'belfast',b:'cairnS',aN:'Belfast (Victoria Terminal 4)',bN:'Cairnryan (Loch Ryan Port)',cross:135,checkin:60,
  sea:[[54.6356,-5.8816],[54.645,-5.85],[54.665,-5.78],[54.69,-5.70],[54.71,-5.60],[54.76,-5.50],[54.86,-5.32],[54.96,-5.22],...SEA_CAIRN,[54.9851,-5.0348]],
  lim:null,phone:'+44 (0)28 9088 4062',email:'',
  notes:['Stena Line publishes no maximum size or weight','Abnormal load: send the abnormal loads clearance request form, at least 24 h before sailing','Check in 60 min before sailing']},
 {id:'stena-liv',op:'Stena Line',name:'Belfast – Liverpool (Birkenhead)',a:'belfast',b:'birk',aN:'Belfast (Victoria Terminal 4)',bN:'Birkenhead (Twelve Quays)',cross:480,checkin:180,
  sea:[[54.6356,-5.8816],[54.645,-5.85],[54.665,-5.78],[54.69,-5.70],[54.71,-5.58],[54.60,-5.20],[54.30,-5.05],[54.02,-4.95],[53.85,-4.60],[53.65,-4.00],[53.55,-3.55],[53.50,-3.25],[53.44,-3.08],[53.4005,-3.0150]],
  lim:null,phone:'+44 (0)28 9078 6095',email:'',
  notes:['Overnight crossing, about 8 h','Stena Line publishes no maximum size or weight: abnormal load clearance form needed','Freight cut-off 3 h before sailing']},
 {id:'stena-heys',op:'Stena Line',name:'Belfast – Heysham (freight only)',a:'belfast',b:'heys',aN:'Belfast (Victoria Terminal 4)',bN:'Heysham',cross:480,checkin:180,
  sea:[[54.6356,-5.8816],[54.645,-5.85],[54.665,-5.78],[54.69,-5.70],[54.71,-5.58],[54.60,-5.20],[54.30,-5.05],[54.02,-4.95],[53.90,-4.50],[53.90,-3.80],[54.00,-3.20],[54.0333,-2.9138]],
  lim:null,phone:'+44 (0)28 9078 6095',email:'',
  notes:['Dedicated freight service, suits hazardous cargo','Stena Line publishes no maximum size or weight: abnormal load clearance form needed']}
];
const inGB=t=>t[1]>-5.3||(t[0]>55.3&&t[1]>-6.2);
const inNI=f=>f[0]>53.9&&f[0]<55.4&&f[1]>-8.3&&f[1]<-5.3;
async function ferryRoute(f,t,load,via){
  via=via||[];const vA=via.filter(inNI),vB=via.filter(v=>!inNI(v));
  const T0=Date.now(),need=['larne','belfast'],legA={},legB={};
  await Promise.all([...new Set(FERRIES.map(x=>x.a))].map(async k=>{try{const r=await osrm([f,...vA,FERRY_PORTS[k]],false);if(r[0])legA[k]=r[0]}catch(e){}}));
  await Promise.all([...new Set(FERRIES.map(x=>x.b))].map(async k=>{try{const r=await osrm([FERRY_PORTS[k],...vB,t],false);if(r[0])legB[k]=r[0]}catch(e){}}));
  const opts=[];
  FERRIES.forEach(fe=>{const A=legA[fe.a],B=legB[fe.b];if(!A||!B)return;
    const fails=[];const L=load||{};
    if(fe.lim){if(L.w&&L.w>fe.lim.w)fails.push({kind:'width',limit:fe.lim.w,load:L.w});if(L.h&&L.h>fe.lim.h)fails.push({kind:'height',limit:fe.lim.h,load:L.h});if(L.kg&&L.kg/1000>fe.lim.kg)fails.push({kind:'weight',limit:fe.lim.kg,load:L.kg/1000})}
    const seaMin=fe.cross+fe.checkin,roadMin=(A.duration+B.duration)/60;
    opts.push({fe,A,B,fails,seaMin,roadMin,total:roadMin+seaMin});
  });
  if(!opts.length)return null;
  opts.sort((x,y)=>(x.fails.length>0)-(y.fails.length>0)||x.total-y.total);
  const best=opts[0],fe=best.fe;
  const roadA=best.A.geometry.coordinates,roadB=best.B.geometry.coordinates,seaC=fe.sea.map(p=>[p[1],p[0]]);
  const a=thin(roadA,700),b=thin(roadB,900),coords=a.concat(seaC,b),sea=[a.length-1,a.length+seaC.length];
  // road limits (height / width / weight signs) on both road legs
  let fails=[],spots=[],checked=true;
  for(const leg of [roadA,roadB]){try{const lim=await limitsAlong(leg,load||{});fails=fails.concat(lim.fails);spots=spots.concat(lim.spots)}catch(e){checked=false}if(Date.now()-T0>50000)break}
  spots=spots.filter(s=>s.type!=='ferry');
  const mk=(ll,nm,lims)=>({lat:ll[0],lon:ll[1],type:'ferry',name:nm,lims:lims,bad:best.fails.length>0,ferry:{op:fe.op,dur:Math.round(fe.cross/60*10)/10+' h crossing',route:fe.name,notes:fe.notes,phone:fe.phone,email:fe.email,sea:true}});
  const lims=fe.lim?[{kind:'width',limit:fe.lim.w,fail:best.fails.some(x=>x.kind==='width')},{kind:'height',limit:fe.lim.h,fail:best.fails.some(x=>x.kind==='height')},{kind:'weight',limit:fe.lim.kg,fail:best.fails.some(x=>x.kind==='weight')}]:[];
  spots.unshift(mk(FERRY_PORTS[fe.b],fe.op+' '+fe.name+' – arrive '+fe.bN,[]),mk(FERRY_PORTS[fe.a],fe.op+' '+fe.name+' – sails from '+fe.aN,lims));
  best.fails.forEach(x=>fails.push({lat:FERRY_PORTS[fe.a][0],lon:FERRY_PORTS[fe.a][1],kind:x.kind,limit:x.limit,load:x.load,name:fe.op+' '+fe.name,bridge:false}));
  const options=opts.map(o=>({id:o.fe.id,op:o.fe.op,name:o.fe.name,from:o.fe.aN,to:o.fe.bN,crossH:Math.round(o.fe.cross/6)/10,checkinMin:o.fe.checkin,totalMin:Math.round(o.total),roadKm:Math.round((o.A.distance+o.B.distance)/1000),
    blocked:o.fails.map(x=>({kind:x.kind,limit:x.limit,load:x.load})),limitKnown:!!o.fe.lim,limits:o.fe.lim||null,notes:o.fe.notes,phone:o.fe.phone,email:o.fe.email,chosen:o===best}));
  return {distance:best.A.distance+best.B.distance,duration:best.roadMin*60,seaMin:best.seaMin,coords,sea,fails,spots:spots.slice(0,60),checked,partial:!checked,
          alt:null,noClear:best.fails.length>0,ferry:{chosen:fe.id,options},load}
}
app.get('/api/route',guard,async(req,res)=>{
  const f=String(req.query.from||'').split(',').map(Number),t=String(req.query.to||'').split(',').map(Number);
  if(f.length!==2||t.length!==2||[...f,...t].some(x=>!isFinite(x)))return res.json(null);
  const num=k=>{const v=parseFloat(req.query[k]);return isFinite(v)&&v>0?Math.round(v*10)/10:0};
  const load={h:num('h'),w:num('w'),kg:num('kg'),l:num('l')};
  const via=String(req.query.via||'').split(';').filter(Boolean).slice(0,8).map(x=>x.split(',').map(Number)).filter(a=>a.length===2&&a.every(isFinite));
  const vk=via.map(a=>a[0].toFixed(4)+','+a[1].toFixed(4)).join(';');
  const key='route6:'+[...f,...t].map(x=>x.toFixed(4)).join(',')+':'+load.h+':'+load.w+':'+load.kg+':'+load.l+(vk?':v'+vk:'');
  try{
    const hit=await pool.query("select data from docs where col='_cache' and id=$1",[key]);
    if(hit.rows.length)return res.json(hit.rows[0].data);
    let v=null;if(inNI(f)&&inGB(t)){try{v=await ferryRoute(f,t,load,via)}catch(e){console.log('ferry',e.message)}}
    if(!v)v=await roadRoute(f,t,load,via);
    if(v&&!v.partial&&((v.spots||[]).length||(v.fails||[]).length))await pool.query("insert into docs(col,id,data) values('_cache',$1,$2) on conflict do nothing",[key,v]);
    res.json(v);
  }catch(e){console.log('route',e.message);res.json(null)}
});
app.use((q,r)=>nope(q,r));
app.use((e,q,r,n)=>{console.error(e);r.status(500).json({error:'server error'})});
app.listen(process.env.PORT||3000,()=>console.log('listening'));
(async()=>{
  for(let i=0;i<60;i++){
    try{await pool.query('create table if not exists docs(col text not null,id text not null,data jsonb not null,primary key(col,id))');console.log('db ready');try{const c=await pool.query("select 1 from docs where col='programme' limit 1");if(!c.rows.length){const seed=JSON.parse(require('fs').readFileSync(path.join(__dirname,'public','programme-seed.json'),'utf8'));for(const d of seed)await pool.query("insert into docs(col,id,data) values('programme',$1,$2) on conflict do nothing",[d.id,d]);console.log('programme seeded',seed.length)}}catch(e){console.log('seed',e.message)}return}
    catch(e){console.log('db not ready yet: '+e.code);await new Promise(r=>setTimeout(r,5000))}
  }
})();
