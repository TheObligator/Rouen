"use strict";
// Roon says a phone that rejoins is stopped with nothing queued, then loads its queue and doesn't say so (2.1.1-t88,
// queue-transfer.md §2.2): 234 of 242 rejoins in the owner's logs, December 2026. Rouen took it for an empty phone and
// rebuilt the queue from its own copy, or refused to, over the whole queue Roon still held. Play goes to Roon first.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createContinue } = require("../../lib/continue-listening");
const { createPhoneCommands } = require("../../lib/phone/commands");
const { startup } = require("../../lib/phone/start");
const item = title => ({ three_line:{line1:title,line2:"Band",line3:"Night"}, seek_position:33, length:200 });
const settled = () => new Promise(resolve => { setImmediate(resolve); });

/** A phone back in Roon. `roon` is what its Play does to the zone. */
async function rejoined(roon, overrides = {}) {
  const zones = {}, sent = [];
  let r;
  const change = patch => { Object.assign(zones.phone,patch); r.observe(zones.phone); };
  const deps = { zones:()=>zones, radio:new Set(), pending:()=>false, owner:()=>"me", allowed:()=>true, isPhone:z=>z.zone_id==="phone",
    queue:async()=>[item("B"),item("C")], sleep:async()=>{}, follow:()=>{}, refresh:()=>{},
    resolve:t=>({title:t.album,offset:1}), tracks:async()=>["A","B","C"].map(title=>({title})),
    invoke:async(a,i,t,id,kind,guard)=>{ assert.ok(guard()); sent.push([kind,t.title]); if (kind==="play_now") change({state:"playing",now_playing:item(t.title)}); },
    seek:async(id,s)=>sent.push(["seek",s]),
    play:async id=>{ sent.push(["play",id]); await roon(change,r); }, ...overrides };
  r = createContinue(deps);
  zones.phone = {zone_id:"phone",state:"playing",now_playing:item("B"),queue_items_remaining:2};
  r.observe(zones.phone);
  await settled();
  r.gone(zones.phone);
  zones.phone = {zone_id:"phone",state:"stopped",queue_items_remaining:0};
  r.observe(zones.phone);
  return {r,zones,sent};
}

test("THE one: Play resumes the queue Roon still holds and replaces nothing", async () => {
  for (const state of ["playing","loading"]) {
    const {r,sent} = await rejoined(change => change({state,now_playing:item("B"),queue_items_remaining:2}));
    assert.equal((await r.restore("me","phone",r.preview("me","phone"))).ok,true);
    await settled();
    assert.deepEqual(sent,[["play","phone"]],state);
    assert.equal(r.busy("phone"),false);
  }
});

test("it needs no album of that name", async () => {
  const {r,sent} = await rejoined(change => change({state:"playing",now_playing:item("B"),queue_items_remaining:2}),{resolve:()=>null});
  await r.restore("me","phone",r.preview("me","phone"));
  assert.deepEqual(sent,[["play","phone"]]);
});

test("a queue that shows but stays paused is never replaced, and the phone is told it isn't playing", async () => {
  const {r,sent} = await rejoined(change => change({state:"paused",now_playing:item("B"),queue_items_remaining:2}));
  await assert.rejects(r.restore("me","phone",r.preview("me","phone")),/didn't start/);
  assert.deepEqual(sent,[["play","phone"]]);
});

test("a queue that shows paused on its way to playing is waited for", async () => {
  let turns = 0;
  const w = await rejoined(change => change({state:"paused",now_playing:item("B"),queue_items_remaining:2}),
    { sleep:async()=>{ if (++turns === 20) Object.assign(w.zones.phone,{state:"playing"}); } });
  assert.equal((await w.r.restore("me","phone",w.r.preview("me","phone"))).ok,true);
  assert.deepEqual(w.sent,[["play","phone"]]);
});

test("a phone Roon holds nothing for, or whose Play it refuses, is rebuilt from the saved copy", async () => {
  for (const roon of [()=>{}, ()=>{ throw new Error("NotAllowed"); }]) {
    const {r,sent} = await rejoined(roon);
    await r.restore("me","phone",r.preview("me","phone"));
    await settled();
    assert.deepEqual(sent,[["play","phone"],["play_now","B"],["seek",33],["queue","C"]]);
  }
});

test("a Pause, a skip or an album chosen while Roon is asked stands, and nothing is rebuilt", async () => {
  for (const op of ["pause","stop","next","previous","album"]) {
    let w, commands;
    const at = () => {
      if (op !== "album") return commands.control("phone",op,()=>{},"phone");
      const s = startup({ lookup:()=>null, preview:()=>null, cancel:id=>w.r.cancel(id), current:()=>true, play:()=>{},
        queued:id=>commands.newQueue(id), restores:b=>w.r.reserved(b.offset) });
      s.middleware({method:"POST",path:"/api/play",body:{kind:"play_now",offset:5,zone_or_output_id:"phone"}},{},()=>{});
    };
    const asked = [];
    w = await rejoined(()=>{},{ play:id => new Promise((resolve,reject) => {
      commands.control(id,"play",err=>(err ? reject(new Error(String(err))) : resolve()),"phone");
      setImmediate(at);
    }), sleep:()=>settled() });
    commands = createPhoneCommands({ control:(id,what,cb)=>{ asked.push(what); cb(null,{via:"roon"}); }, seek() {} },
      { zones:()=>w.zones, isPhone:()=>true, paused:id=>w.r.cancel(id), log() {} });
    assert.equal((await w.r.restore("me","phone",w.r.preview("me","phone"))).ok,true,op);
    await settled();
    assert.deepEqual(asked,op === "album" ? ["play"] : ["play",op]);
    assert.deepEqual(w.sent,[],op);
    assert.equal(w.r.busy("phone"),false,op);
  }
});

test("a restore's own request touches nothing under way; the old Play is let go only as the copy is sent", async () => {
  const told = [];
  const {r,sent} = await rejoined(()=>{},{ newQueue:id=>told.push(["new queue",id,sent.length]) });
  const s = startup({ lookup:()=>null, preview:()=>null, cancel:id=>told.push(["cancel",id]), current:()=>true, play:()=>{},
    queued:id=>{ told.push(["queued",id]); return id; }, restores:b=>r.reserved(b.offset) });
  const ask = body => s.middleware({method:"POST",path:"/api/play",body:{kind:"play_now",zone_or_output_id:"phone",...body}},{},()=>{});
  const offer = r.preview("me","phone");
  ask(offer);
  assert.deepEqual(told,[]);
  await r.restore("me","phone",offer);
  assert.deepEqual(told,[["new queue","phone",1]]);
  ask({offset:5});
  assert.deepEqual(told.slice(1),[["queued","phone"],["cancel","phone"]]);
});

test("a Pause holds though the song only shows as the Play it cancelled starts", async t => {
  t.mock.timers.enable({apis:["setTimeout","Date"]});
  const zones = {phone:{zone_id:"phone",state:"stopped",queue_items_remaining:0}}, asked = [];
  const c = createPhoneCommands({ control:(id,what,cb)=>{ asked.push(what); cb(null,{via:"roon"}); }, seek() {} },
    { zones:()=>zones, isPhone:()=>true, log() {} });
  c.control("phone","play",()=>{},"phone");
  c.control("phone","pause",()=>{},"phone");
  Object.assign(zones.phone,{state:"playing",now_playing:item("B"),queue_items_remaining:2});
  c.observe(zones.phone);
  assert.deepEqual(asked,["play","pause","pause"]);
});

test("Roon's queue showing while the album is looked up is kept, and not an error", async () => {
  let show;
  const {r,sent} = await rejoined(change => { show = change; },{ tracks:async()=>{
    show({state:"playing",now_playing:item("B"),queue_items_remaining:2});
    return [{title:"B"}];
  } });
  assert.equal((await r.restore("me","phone",r.preview("me","phone"))).ok,true);
  assert.deepEqual(sent,[["play","phone"]]);
});

test("Play waits for a phone that has only just joined, since it is sent once", async () => {
  let clock = 0, asked = 0;
  const {r} = await rejoined(change => { asked = clock; change({state:"playing",now_playing:item("B"),queue_items_remaining:2}); },
    { now:()=>clock, sleep:async ms=>{ clock += ms; } });
  await r.restore("me","phone",r.preview("me","phone"));
  assert.equal(asked,1500);
});

test("2026-12-31: a PC's streaming session is passed over and the rejoined phone plays what Roon kept", async () => {
  const streamed = {three_line:{line1:"Half Light II",line2:"Arcade Fire",line3:"The Suburbs"},seek_position:144,length:267};
  const {r,zones,sent} = await rejoined(change => change({state:"playing",now_playing:item("B"),queue_items_remaining:14}),{resolve:()=>null});
  const pc = {zone_id:"pc",state:"playing",now_playing:streamed,queue_items_remaining:9};
  zones.pc = pc;
  r.observe(pc);
  await settled();
  r.gone(pc);
  delete zones.pc;
  const offer = r.preview("me","phone");
  assert.equal(offer.from_home,false);
  await r.restore("me","phone",offer);
  assert.deepEqual(sent,[["play","phone"]]);
});

test("newer listening from a home zone is still built on the phone, not the phone's old queue played", async () => {
  const {r,zones,sent} = await rejoined(()=>{});
  const pc = {zone_id:"pc",state:"playing",now_playing:item("C"),queue_items_remaining:1};
  zones.pc = pc;
  r.observe(pc);
  await settled();
  r.gone(pc);
  delete zones.pc;
  const offer = r.preview("me","phone");
  assert.equal(offer.from_home,true);
  await r.restore("me","phone",offer);
  assert.deepEqual(sent.slice(0,1),[["play_now","C"]]);
});

test("the server sends that Play as the person's own", () => {
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname,"../../index.js"),"utf8");
  assert.match(src,/play: id => new Promise\(\(resolve, reject\) => \{ nativeFirst\.control\(id, "play", err => \(err \? reject\(new Error\(typeof err === "string" \? err : JSON\.stringify\(err\)\)\) : resolve\(\)\), "phone"\); \}\),/);
  assert.match(src,/newQueue: id => nativeFirst\.newQueue\(id\),/);
});
