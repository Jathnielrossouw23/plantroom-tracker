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
app.get('/go/:id',(req,res)=>res.redirect('/'+(req.query.k?'?k='+encodeURIComponent(req.query.k):'')+'#go-'+encodeURIComponent(req.params.id)));
app.use(express.static(path.join(__dirname,'public'),{index:'index.html'}));   // page + map (no model, no data)

// model (kept out of git; uploaded once with the admin key)
app.get('/warehouse.b64.txt',guard,async(req,res)=>{
  const r=await pool.query("select data from docs where col='_assets' and id='model'");
  if(!r.rows.length)return res.status(404).send('model not uploaded');
  res.type('text/plain').send(r.rows[0].data.b64);
});
app.put('/admin/model',express.text({limit:'20mb',type:'*/*'}),async(req,res)=>{
  if(!ADMIN||req.get('x-admin')!==ADMIN)return res.status(401).send('admin key required');
  await pool.query("insert into docs(col,id,data) values('_assets','model',$1) on conflict(col,id) do update set data=$1",[{b64:req.body}]);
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

// geocoding + road routing (public OpenStreetMap services), cached in the database
const UA='7EW-plantroom-tracker/1.0';
async function cached(key,fn){
  const r=await pool.query("select data from docs where col='_cache' and id=$1",[key]);
  if(r.rows.length)return r.rows[0].data;
  const v=await fn();
  if(v)await pool.query("insert into docs(col,id,data) values('_cache',$1,$2) on conflict do nothing",[key,v]);
  return v;
}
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
    try{await pool.query('create table if not exists docs(col text not null,id text not null,data jsonb not null,primary key(col,id))');console.log('db ready');return}
    catch(e){console.log('db not ready yet: '+e.code);await new Promise(r=>setTimeout(r,5000))}
  }
})();
