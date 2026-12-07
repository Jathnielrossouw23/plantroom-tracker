'use strict';
const express=require('express'),path=require('path'),{Pool}=require('pg');
const KEY=process.env.ACCESS_KEY||'',ADMIN=process.env.ADMIN_KEY||'';
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.DATABASE_URL&&!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL)?{rejectUnauthorized:false}:false});
const app=express();
app.use(express.json({limit:'1mb'}));
const ok=(req)=>!KEY||req.get('x-key')===KEY||req.query.k===KEY;
const guard=(req,res,next)=>ok(req)?next():res.status(401).json({error:'key required'});
const clients=new Set();
const ping=col=>{for(const r of clients)r.write('data: '+JSON.stringify({col})+'\n\n')};
setInterval(()=>{for(const r of clients)r.write(': keep\n\n')},25000);

app.get('/healthz',(q,r)=>r.send('ok'));
process.on('unhandledRejection',e=>console.log('unhandled',e&&e.code));
app.get('/go/:id',(req,res)=>res.sendFile(path.join(__dirname,'public','scan.html')));   // tiny page a phone camera opens
app.use(express.static(path.join(__dirname,'public'),{index:'index.html'}));   // page + map (no model, no data)

// models (kept out of git; uploaded once per site with the admin key)
const SITE_KEYS=['mallusk','banbridge','scarva1','scarva2','gilford','coes'];
app.get('/model/:name.b64.txt',guard,async(req,res)=>{
  const n=req.params.name;if(!SITE_KEYS.includes(n))return res.status(404).send('unknown site');
  let r=await pool.query("select data from docs where col='_assets' and id=$1",['model-'+n]);
  if(!r.rows.length&&n==='mallusk')r=await pool.query("select data from docs where col='_assets' and id='model'");
  if(!r.rows.length)return res.status(404).send('model not uploaded');
  res.type('text/plain').send(r.rows[0].data.b64);
});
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
app.post('/api/scan/:id',guard,async(req,res)=>{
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
app.get('/api/unit/:id',guard,async(req,res)=>{
  try{const id=normId(req.params.id);const r=await pool.query("select data from docs where col='plantrooms' and id=$1",[id]);
    if(!r.rows.length)return res.status(404).json({ok:false,msg:'No plantroom '+id});
    const u=r.rows[0].data,st=statusOf(u);
    let est=null;try{est=await estDelivery(u)}catch(e){}
    res.json({ok:true,id,name:u.name||'',status:st,label:LABEL[st],work:workOf(u),items:WORK.map(([key,label])=>({key,label})),est,dest:u.dest&&u.dest.name||''});
  }catch(e){res.status(500).json({ok:false,msg:'Server error'})}
});
app.post('/api/work/:id',guard,async(req,res)=>{
  try{
    const id=normId(req.params.id),key=String((req.body||{}).key||''),done=!!(req.body||{}).done;
    const item=WORK.find(w=>w[0]===key);if(!item)return res.status(400).json({ok:false,msg:'Unknown workstream'});
    const r=await pool.query("select data from docs where col='plantrooms' and id=$1",[id]);
    if(!r.rows.length)return res.status(404).json({ok:false,msg:'No plantroom '+id});
    const u=r.rows[0].data,from=statusOf(u),now=new Date().toISOString(),by=String((req.body||{}).by||'phone scan').slice(0,40);
    if(done&&from==='not_started'&&by==='dashboard')return res.status(409).json({ok:false,msg:'Scan the plantroom into place before ticking steps'});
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

// one-tap scan: ticks the next unfinished workstream (in order) and reports where the plantroom is now
app.post('/api/tap/:id',guard,async(req,res)=>{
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
    const it=wantIt||pend[0];work[it[0]]={at:now,by};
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
app.get('/m/:id',(req,res)=>res.sendFile(path.join(__dirname,'public','mat.html')));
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
app.get('/api/mat/:id',guard,async(req,res)=>{
  const r=await pool.query("select data from docs where col='stock' and id=$1",[req.params.id]);
  if(!r.rows.length)return res.status(404).json({ok:false,msg:'Unknown stock tag'});
  const it=r.rows[0].data,used=await usedOf(req.params.id);
  const l=await pool.query("select data from docs where col='matlog' and data->>'item'=$1 order by data->>'t' desc limit 5",[req.params.id]);
  res.json({ok:true,id:req.params.id,name:it.name,group:it.group,unit:it.unit,total:it.total,low:it.low||0,used,remaining:Math.round((it.total-used)*100)/100,recent:l.rows.map(x=>x.data)});
});
app.post('/api/mat/:id',guard,async(req,res)=>{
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
app.get('/api/route',guard,async(req,res)=>{
  const f=String(req.query.from||'').split(',').map(Number),t=String(req.query.to||'').split(',').map(Number);
  if(f.length!==2||t.length!==2||[...f,...t].some(x=>!isFinite(x)))return res.json(null);
  const key='route:'+[...f,...t].map(x=>x.toFixed(4)).join(',');
  try{
    const v=await cached(key,async()=>{
      const r=await fetch('https://router.project-osrm.org/route/v1/driving/'+f[1]+','+f[0]+';'+t[1]+','+t[0]+'?overview=simplified&geometries=geojson',{headers:{'user-agent':UA}});
      const j=await r.json();const rt=j&&j.routes&&j.routes[0];
      return rt?{distance:rt.distance,duration:rt.duration,coords:rt.geometry.coordinates}:null;
    });
    res.json(v);
  }catch(e){console.log('route',e.message);res.json(null)}
});
app.use((e,q,r,n)=>{console.error(e);r.status(500).json({error:'server error'})});
app.listen(process.env.PORT||3000,()=>console.log('listening'));
(async()=>{
  for(let i=0;i<60;i++){
    try{await pool.query('create table if not exists docs(col text not null,id text not null,data jsonb not null,primary key(col,id))');console.log('db ready');try{const c=await pool.query("select 1 from docs where col='programme' limit 1");if(!c.rows.length){const seed=JSON.parse(require('fs').readFileSync(path.join(__dirname,'public','programme-seed.json'),'utf8'));for(const d of seed)await pool.query("insert into docs(col,id,data) values('programme',$1,$2) on conflict do nothing",[d.id,d]);console.log('programme seeded',seed.length)}}catch(e){console.log('seed',e.message)}return}
    catch(e){console.log('db not ready yet: '+e.code);await new Promise(r=>setTimeout(r,5000))}
  }
})();
