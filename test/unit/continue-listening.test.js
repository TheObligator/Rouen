"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createContinue } = require("../../lib/continue-listening");
const item = (title, album = "Night") => ({ three_line:{ line1:title,line2:"Band",line3:album }, seek_position:92 });
function setup(overrides = {}) {
  const zones = {
    pc:{zone_id:"pc", state:"playing", now_playing:item("B"), queue_items_remaining:3},
    phone:{zone_id:"phone",display_name:"Rouen Galaxy",state:"stopped"},
  };
  const calls = [], radio = new Set(["pc"]);
  const deps = {
    zones:()=>zones, radio, pending:()=>false, owner:()=>"me", allowed:()=>true,
    queue:async()=>[item("B"),item("C"),item("D","Morning")],
    tracks:async()=>["A","B","C"].map(title=>({title})),
    resolve:t=>({title:t.album,offset:10}), sleep:async()=>{},
    invoke:async(a,i,t,id,kind,guard)=>{
      assert.ok(guard());
      calls.push([kind,t.title,a.title]);
      if (kind === "play_now") Object.assign(zones[id],{state:"playing",now_playing:item(t.title,a.title)});
    },
    seek:async(id,s)=>calls.push(["seek",id,s]),
    follow:(a,b)=>calls.push(["radio",a,b]), refresh:()=>{}, ...overrides,
  };
  const r = createContinue(deps);
  async function leave() {
    r.observe(zones.pc);
    await Promise.resolve();
    r.gone(zones.pc);
    delete zones.pc;
    return {...r.row("me"),kind:"play_now"};
  }
  return {r,zones,calls,leave,deps};
}
const settled = () => new Promise(resolve => { setImmediate(resolve); });

test("connection, browsing and a generic play do not restore or change radio", async()=>{
  const {r,zones,calls,leave} = setup();
  r.observe(zones.pc);
  assert.equal(r.row("me"),null);
  const request = await leave();
  assert.equal(request.subtitle,"B · 1:32");
  assert.equal(r.row("other"),null);
  r.observe(zones.phone);
  await assert.rejects(r.restore("me","phone",{...request,kind:"play"}));
  await assert.rejects(r.restore("me","phone",{...request,offset:1}));
  await assert.rejects(r.restore("other","phone",request));
  assert.deepEqual(calls,[]);
});

test("one explicit tap resumes the right track, seeks, follows radio and preserves the queue order", async()=>{
  const {r,calls,leave} = setup();
  const req = await leave();
  await r.restore("me","phone",req);
  await settled();
  assert.deepEqual(calls,[["play_now","B","Night"],["seek","phone",92],["radio","pc","phone"],
    ["queue","C","Night"],["queue","D","Morning"]]);
  assert.equal(r.busy("phone"),false);
  await assert.rejects(r.restore("me","phone",req));
});

test("a returning source, an occupied phone, expired session or disabled handover blocks restoration",async()=>{
  for (const change of ["online","playing","expired","off"]) {
    let now=0, allowed=true;
    const {r,zones,calls,leave} = setup({now:()=>now,allowed:()=>allowed});
    const req=await leave();
    if(change==="online") zones.pc={zone_id:"pc"};
    if(change==="playing") zones.phone.state="playing";
    if(change==="expired") now=86400001;
    if(change==="off") allowed=false;
    await assert.rejects(r.restore("me","phone",req));
    assert.deepEqual(calls,[]);
  }
});

test("paused session survives server restart with final seek position",async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rouen-continue-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const {r,zones,deps}=setup({file:path.join(dir,"state.json")});
  r.observe(zones.pc);
  zones.pc.state="paused";
  zones.pc.now_playing.seek_position=131;
  r.gone(zones.pc);
  delete zones.pc;
  assert.equal(createContinue(deps).row("me").subtitle,"B · 2:11");
});

test("missing queue metadata falls back to the rest of the album",async()=>{
  const {r,calls,leave}=setup({queue:async()=>[]});
  await r.restore("me","phone",await leave());
  await settled();
  assert.deepEqual(calls.filter(c=>c[0]==="queue"),[["queue","C","Night"]]);
});

test("a changed zone during lookup cancels before playing",async()=>{
  const {r,zones,calls,leave}=setup({tracks:async()=>{zones.phone.state="playing";return [{title:"B"}];}});
  await assert.rejects(r.restore("me","phone",await leave()));
  assert.deepEqual(calls,[]);
});

test("an ambiguous song, missing album or different actual track never causes a seek",async()=>{
  for (const opts of [{tracks:async()=>[{title:"B"},{title:"B"}]}, {resolve:()=>null}, {invoke:async()=>{}}]){
    const {r,calls,leave}=setup(opts);
    await assert.rejects(r.restore("me","phone",await leave()));
    assert.deepEqual(calls,[]);
    assert.equal(r.busy("phone"),false);
  }
});

test("a second tap on another zone cannot start the same session twice",async()=>{
  const {r,zones,leave}=setup();
  zones.other={zone_id:"other",state:"stopped"};
  const req=await leave();
  const first=r.restore("me","phone",req);
  await assert.rejects(r.restore("me","other",req));
  await first;
  assert.equal(zones.other.state,"stopped");
});

test("a disconnected phone can resume on the PC without any connection-time playback",async()=>{
  const {r,zones,calls}=setup();
  zones.phone={...zones.pc,display_name:"Rouen Galaxy",zone_id:"phone"};
  zones.pc={zone_id:"pc",state:"stopped"};
  r.observe(zones.phone);
  r.gone(zones.phone);
  delete zones.phone;
  assert.deepEqual(calls,[]);
  await r.restore("me","pc",{...r.row("me"),kind:"play_now"});
  assert.deepEqual(calls[1],["seek","pc",92]);
});

test("the idle phone previews the PC's saved position without moving radio or starting playback",async()=>{
  const {r,zones,leave,calls}=setup({isPhone:z=>z.zone_id==="phone"});
  zones.pc.now_playing.length=243;
  await leave();
  const p=r.preview("me","phone");
  assert.equal(p.now_playing.line1,"B");
  assert.equal(p.now_playing.length,243);
  assert.equal(p.now_playing.seek_position,92);
  assert.equal(r.preview("other","phone"),null);
  zones.lounge={zone_id:"lounge",state:"stopped"};
  assert.equal(r.preview("me","lounge"),null);
  assert.deepEqual(calls,[]);
  await r.restore("me","phone",p);
  assert.deepEqual(calls.slice(0,2),[["play_now","B","Night"],["seek","phone",92]]);
});

test("a phone queue that changes while a preview is visible wins over the old session",async()=>{
  const {r,zones,leave,calls}=setup({isPhone:()=>true});
  await leave();
  const p=r.preview("me","phone");
  for(const patch of [{state:"paused"},{state:"loading"},{state:"stopped",queue_items_remaining:3},
    {state:"stopped",queue_items_remaining:0,now_playing:item("Other")}]){
    Object.assign(zones.phone,patch);
    assert.equal(r.preview("me","phone"),null);
    await assert.rejects(r.restore("me","phone",p));
  }
  assert.deepEqual(calls,[]);
});

test("turning off outgoing transfer retains the renamed phone's queue through home listening and restart",async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rouen-car-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const {r,zones,deps,calls}=setup({file:path.join(dir,"state.json"),isPhone:z=>z.zone_id==="phone"});
  Object.assign(zones.phone,{display_name:"Car",state:"playing",now_playing:item("B"),queue_items_remaining:3});
  r.observe(zones.phone);
  await settled();
  zones.phone.now_playing.seek_position=145;
  r.gone(zones.phone);
  zones.pc.now_playing=item("A");
  r.observe(zones.pc);
  r.gone(zones.pc);
  delete zones.pc;
  zones.phone={zone_id:"phone",state:"stopped",queue_items_remaining:0};
  const restarted=createContinue(deps);
  restarted.observe(zones.phone);
  assert.equal(restarted.preview("me","phone").subtitle,"A · 1:32");
  deps.allowed=()=>false;
  const p=restarted.preview("me","phone");
  assert.equal(p.subtitle,"B · 2:25");
  assert.deepEqual(calls,[]);
  await restarted.restore("me","phone",p);
  await settled();
  assert.deepEqual(calls,[["play_now","B","Night"],["seek","phone",145],
    ["queue","C","Night"],["queue","D","Morning"]]);
});

test("phone remembers a long queue across years, checkpoints and restarts until replaced",async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rouen-long-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let now=1;
  const file=path.join(dir,"state.json");
  const list=[item("B"),...Array.from({length:423},(_,i)=>item("Song "+i))];
  const {r,zones,deps}=setup({file,now:()=>now,isPhone:z=>z.zone_id==="phone",
    queue:async(id,n)=>list.slice(0,n)});
  Object.assign(zones.phone,{state:"playing",now_playing:item("B"),queue_items_remaining:424});
  r.observe(zones.phone);
  await settled();
  now+=365*86400000;
  zones.phone.state="stopped";
  zones.phone.queue_items_remaining=0;
  delete zones.phone.now_playing;
  r.checkpoint();
  assert.equal(JSON.parse(fs.readFileSync(file,"utf8"))[0].next.length,423);
  const restarted=createContinue(deps);
  assert.equal(restarted.preview("me","phone").subtitle,"B · 1:32");
  assert.equal(restarted.preview("other","phone"),null);
  Object.assign(zones.phone,{state:"playing",now_playing:item("C"),queue_items_remaining:1});
  restarted.observe(zones.phone);
  restarted.gone(zones.phone);
  zones.phone={zone_id:"phone",state:"stopped"};
  now+=365*86400000;
  assert.equal(createContinue(deps).preview("me","phone").subtitle,"C · 1:32");
});

test("first sight of a paused phone saves it without replacing the home suggestion",async()=>{
  const {r,zones,leave,deps}=setup({isPhone:z=>z.zone_id==="phone"});
  const home=await leave();
  Object.assign(zones.phone,{state:"paused",now_playing:item("C"),queue_items_remaining:1});
  r.observe(zones.phone);
  assert.equal(r.row("me").offset,home.offset);
  assert.equal(r.preview("me","phone"),null);
  zones.phone={zone_id:"phone",state:"stopped"};
  assert.equal(r.preview("me","phone").now_playing.line1,"B");
  deps.allowed=()=>false;
  assert.equal(r.preview("me","phone").now_playing.line1,"C");
});

test("pause during a saved restore prevents a late play and releases the zone", async () => {
  const {r,leave,calls} = setup({ tracks:async () => { r.cancel("phone"); return [{title:"B"}]; } });
  await assert.rejects(r.restore("me","phone",await leave()));
  assert.deepEqual(calls,[]);
  assert.equal(r.busy("phone"),false);
});

async function commute(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"rouen-return-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const { createHandover } = require("../../lib/phone/handover");
  const device = {device_id:"a".repeat(32),name:"Galaxy",quality:"opus",online:true};
  let now = 1, enabled = true, homeZone = "pc";
  const events = [], away = {};
  const queues = {pc:[item("B"),...Array.from({length:10},(_,i)=>item("Next "+i))]};
  const {zones,deps} = setup({now:()=>now,file:path.join(dir,"state.json"),
    isPhone:z=>z.zone_id==="phone", queue:async id=>queues[id] || []});
  zones.pc.queue_items_remaining = queues.pc.length;
  zones.pc.now_playing.seek_position = 181;
  const pc = {...zones.pc, state:"paused",display_name:"PC"};
  zones.pc.display_name = "PC";
  const devices = away.devices = {
    list:()=>[device], zoneFor:()=>zones.phone, zoneName:()=> "Rouen Galaxy", containsPhone:z=>z===zones.phone,
    hello:d=>{assert.equal(d.device_id,device.device_id);events.push("join"); device.online=true;}
  };
  away.handover = createHandover({devices, zones:deps.zones, now:deps.now,
    settings:{load:()=>({transferQueue:{homeZone,in:enabled}}),save:p=>{homeZone=p.transferQueue.homeZone;}}, every(){}, sleep:deps.sleep,log(){},
    control:(id,op,done)=>{events.push([op,id]);done(null);},
    transfer:(from,to,done)=>{
      events.push([from,to]);
      Object.assign(zones[to],{now_playing:zones[from].now_playing,queue_items_remaining:zones[from].queue_items_remaining});
      delete zones[from];
      done(null);
    }});
  deps.away = away;
  const r = createContinue(deps);
  r.observe({...zones.phone,state:"paused",now_playing:item("Older phone song")});
  r.observe(zones.pc);
  await settled();
  r.gone(pc);
  delete zones.pc;
  const request = {...r.row("me"),kind:"play_now"};
  queues.phone = [...queues.pc,...Array.from({length:9},(_,i)=>item("Radio "+i))];
  zones.phone.queue_items_remaining = queues.phone.length;
  await r.restore("me","phone",request);
  await settled();
  now += 6*3600000;
  queues.phone = [item("Later"),item("Next"),item("Third"),item("Fourth"),item("Fifth")];
  const phone = {...zones.phone,now_playing:{...item("Later"),seek_position:23},queue_items_remaining:queues.phone.length};
  zones.phone = phone;
  r.observe(phone);
  await settled();
  r.gone(phone);
  delete zones.phone;
  device.online = false;
  const restarted = createContinue(deps);
  const tick = async () => { restarted.checkpoint(); await settled(); };
  return {events,zones,queues,phone:{...phone,state:"paused"},pc,device,tick,restarted,deps,
    disable:()=>{enabled=false;},expire:()=>{now+=86400001;}};
}

test("a waking PC recovers the advanced phone queue even when Android never sent give",async t=>{
  const {zones,pc,phone,tick,events,restarted}=await commute(t);
  await tick();
  assert.deepEqual(events,[]);
  zones.pc=pc;
  restarted.observe(pc);
  await tick();
  assert.deepEqual(events,["join"]);
  zones.phone={...phone,state:"stopped",now_playing:null,queue_items_remaining:0};
  restarted.observe(zones.phone);
  await tick();
  zones.phone=phone;
  restarted.observe(phone);
  await tick();
  await tick();
  assert.deepEqual(events,["join",["phone","pc"],["pause","pc"],["pause","pc"]]);
  assert.equal(pc.state,"paused");
  assert.deepEqual(pc.now_playing,phone.now_playing);
  assert.equal(pc.queue_items_remaining,5);
});

test("a missed arrival cannot replace changed queues, interrupt playback or outrun a setting change",async t=>{
  for (const reason of ["off","expired","renamed","group","pc","seek","online","profile","different phone","song","position","tail","pc tail","race","away"]) {
    const {zones,pc,phone,tick,events,restarted,device,queues,disable,expire,deps}=await commute(t);
    zones.pc=pc;
    if(reason==="off") disable();
    if(reason==="expired") expire();
    if(reason==="renamed") deps.away.handover.setPrefs({homeZone:"kitchen"});
    if(reason==="group") pc.outputs=[{},{}];
    if(reason==="seek") pc.now_playing.seek_position+=30;
    if(reason==="pc") {
      restarted.observe({...pc,state:"playing"});
      restarted.observe(pc);
    }
    if(reason==="online") device.online=true;
    if(reason==="profile") deps.owner=()=>"someone else";
    await tick();
    zones.phone=phone;
    if(reason==="different phone") deps.away.devices.zoneFor=()=>null;
    if(reason==="song") phone.now_playing=item("Replacement");
    if(reason==="position") phone.now_playing.seek_position=0;
    if(reason==="tail") queues.phone[1]=item("Replacement");
    if(reason==="pc tail") queues.pc[1]=item("Replacement");
    if(reason==="away") deps.away.devices.superseded=()=>true;
    if(reason==="race") deps.queue=async id=>{pc.state="playing";return queues[id];};
    restarted.observe(phone);
    await tick();
    assert.deepEqual(events.filter(Array.isArray),[],reason);
    if(["off","expired","renamed","group","pc","seek","online","profile"].includes(reason)) assert.deepEqual(events,[],reason);
  }
});

test("wait for a loading output to allow seeking and retry only a definite SeekNotAllowed", async () => {
  for (const reason of ["loading","SeekNotAllowed","unknown","changed","cancelled"]) {
    const attempts=[];
    let opened;
    const opening = new Promise(resolve=>{opened=resolve;});
    const {r,zones,leave,deps}=setup({sleep:async()=>{opened();}});
    deps.invoke=async (a,i,t,id,kind)=>{
      if(kind==="play_now") Object.assign(zones.phone,{state:reason==="loading"?"loading":"playing",
        is_seek_allowed:reason!=="loading",now_playing:{...item("B"),seek_position:0}});
    };
    deps.seek=async (id,seconds)=>{
      attempts.push([zones.phone.state,seconds]);
      if(reason==="unknown") throw new Error("timeout");
      if(reason==="changed") zones.phone.now_playing=item("Other");
      if(reason==="cancelled") r.cancel(id);
      if(reason!=="loading" && attempts.length===1) throw new Error("SeekNotAllowed");
    };
    const request=await leave();
    const restoring=r.restore("me","phone",request);
    if(reason==="loading") {
      await opening;
      Object.assign(zones.phone,{state:"playing",is_seek_allowed:true});
      r.observe(zones.phone);
    }
    if(["changed","cancelled"].includes(reason)) await assert.rejects(restoring);
    else await restoring;
    assert.deepEqual(attempts,Array(reason==="SeekNotAllowed"?2:1).fill(["playing",92]),reason);
  }
});

async function outbound(t, paused) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"rouen-outbound-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let clock=1;
  const {r,zones,deps,calls}=setup({file:path.join(dir,"state.json"),now:()=>clock,
    isPhone:z=>z.zone_id==="phone",queue:async id=>id==="phone" ? [item("Last night"),item("Old")] :
      [item("B"),item("C"),item("D","Morning")]});
  const phone={zone_id:"phone",display_name:"Car",state:"playing",now_playing:item("Last night"),queue_items_remaining:2};
  zones.phone=phone;
  r.observe(phone);
  await settled();
  r.gone(phone);
  delete zones.phone;
  clock+=12*3600000;
  r.observe(zones.pc);
  await settled();
  zones.pc.state="paused";
  zones.pc.now_playing.seek_position=181;
  r.gone(zones.pc);
  delete zones.pc;
  clock+=300000;
  zones.phone=paused ? {...phone,state:"paused"} : {zone_id:"phone",state:"stopped",queue_items_remaining:0};
  const restarted=createContinue(deps);
  restarted.observe(zones.phone);
  return {r:restarted,zones,deps,calls,expire:()=>{clock+=86400001;}};
}

test("after PC shutdown the newest listening wins over last night's empty or paused car reconnect",async t=>{
  for(const paused of [false,true]) {
    const {r,zones,calls}=await outbound(t,paused);
    const p=r.preview("me","phone");
    assert.equal(p?.subtitle,"B · 3:01");
    assert.equal(r.preview("other","phone"),null);
    assert.deepEqual(calls,[]);
    await r.restore("me","phone",p);
    await settled();
    assert.deepEqual(calls,[["play_now","B","Night"],["seek","phone",181],["radio","pc","phone"],
      ["queue","C","Night"],["queue","D","Morning"]]);
    assert.equal(zones.phone.now_playing.three_line.line1,"B");
  }
});

test("outbound Play protects a changed phone and rechecks the PC and transfer setting",async t=>{
  for(const change of ["off","expired","PC online","playing","changed","seek","queue","tail","during lookup"]) {
    const {r,zones,deps,calls,expire}=await outbound(t,true);
    const p=r.preview("me","phone");
    assert.equal(p?.subtitle,"B · 3:01");
    if(change==="off") deps.allowed=()=>false;
    if(change==="expired") expire();
    if(change==="PC online") zones.pc={zone_id:"pc"};
    if(change==="playing") zones.phone.state="playing";
    if(change==="changed") zones.phone.now_playing=item("New");
    if(change==="seek") zones.phone.now_playing.seek_position++;
    if(change==="queue") zones.phone.queue_items_remaining++;
    if(change==="tail") deps.queue=async()=>[item("Last night"),item("Replacement")];
    if(change==="during lookup") deps.tracks=async()=>{zones.phone.now_playing=item("New");return [{title:"B"}];};
    else r.observe(zones.phone);
    await assert.rejects(r.restore("me","phone",p),undefined,change);
    assert.deepEqual(calls,[],change);
  }
});

test("a long offline PC queue reaches the car in order past the first 40 tracks",async()=>{
  const list=[item("B"),...Array.from({length:60},(_,i)=>item("Song "+i))];
  const {r,zones,leave,calls}=setup({isPhone:z=>z.zone_id==="phone",queue:async(id,n)=>list.slice(0,n)});
  zones.pc.queue_items_remaining=list.length;
  await leave();
  await r.restore("me","phone",r.preview("me","phone"));
  await settled();
  assert.deepEqual(calls.filter(([op])=>op==="queue").map(([,title])=>title),list.slice(1).map(t=>t.three_line.line1));
});

test("a paused queue edit survives a completed refresh and an empty phone filling during Play is protected",async t=>{
  const {r,zones,deps}=await outbound(t,true);
  deps.queue=async()=>[item("Last night")];
  zones.phone.queue_items_remaining=1;
  r.observe(zones.phone);
  await settled();
  assert.equal(r.preview("me","phone"),null);

  const other=await outbound(t,false);
  const p=other.r.preview("me","phone");
  other.deps.tracks=async()=>{
    Object.assign(other.zones.phone,{state:"paused",now_playing:item("Last night"),queue_items_remaining:2});
    return [{title:"B"}];
  };
  await assert.rejects(other.r.restore("me","phone",p));
  assert.deepEqual(other.calls,[]);
});
