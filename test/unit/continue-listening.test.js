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

test("second car start prefers the renamed phone's queue after home listening and restart",async t=>{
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
  const {r,zones,leave}=setup({isPhone:z=>z.zone_id==="phone"});
  const home=await leave();
  Object.assign(zones.phone,{state:"paused",now_playing:item("C"),queue_items_remaining:1});
  r.observe(zones.phone);
  assert.equal(r.row("me").offset,home.offset);
  zones.phone={zone_id:"phone",state:"stopped"};
  assert.equal(r.preview("me","phone").now_playing.line1,"C");
});

test("pause during a saved restore prevents a late play and releases the zone", async () => {
  const {r,leave,calls} = setup({ tracks:async () => { r.cancel("phone"); return [{title:"B"}]; } });
  await assert.rejects(r.restore("me","phone",await leave()));
  assert.deepEqual(calls,[]);
  assert.equal(r.busy("phone"),false);
});
