"use strict";
// Roon says a phone that rejoins is stopped with nothing queued, then loads its queue and doesn't say so (2.1.1-t88,
// queue-transfer.md §2.2): 234 of 242 rejoins in the owner's logs, December 2026. Rouen took it for an empty phone and
// rebuilt the queue from its own copy, or refused to, over the whole queue Roon still held. Play goes to Roon first.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createContinue } = require("../../lib/continue-listening");
const { SUPERSEDED } = require("../../lib/phone/commands");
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
    invoke:async(a,i,t,id,kind)=>{ sent.push([kind,t.title]); if (kind==="play_now") change({state:"playing",now_playing:item(t.title)}); },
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

test("a queue that only now shows, still paused, is never replaced", async () => {
  const {r,sent} = await rejoined(change => change({state:"paused",now_playing:item("B"),queue_items_remaining:2}));
  await r.restore("me","phone",r.preview("me","phone"));
  assert.deepEqual(sent,[["play","phone"]]);
});

test("a phone Roon holds nothing for, or whose Play it refuses, is rebuilt from the saved copy", async () => {
  for (const roon of [()=>{}, ()=>{ throw new Error("NotAllowed"); }]) {
    const {r,sent} = await rejoined(roon);
    await r.restore("me","phone",r.preview("me","phone"));
    await settled();
    assert.deepEqual(sent,[["play","phone"],["play_now","B"],["seek",33],["queue","C"]]);
  }
});

test("a Pause while Roon is asked starts nothing else", async () => {
  const {r,sent} = await rejoined((change,c) => c.cancel("phone"));
  await assert.rejects(r.restore("me","phone",r.preview("me","phone")));
  assert.deepEqual(sent,[["play","phone"]]);
  assert.equal(r.busy("phone"),false);
});

test("a Next pressed meanwhile is not followed by a rebuilt queue", async () => {
  const {r,sent} = await rejoined(()=>{ throw new Error(SUPERSEDED); });
  await assert.rejects(r.restore("me","phone",r.preview("me","phone")),/newer control/);
  assert.deepEqual(sent,[["play","phone"]]);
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
  assert.match(src,/play: id => new Promise\(\(resolve, reject\) => \{ nativeFirst\.control\(id, "play", err => \(err \? reject\(new Error\(String\(err\)\)\) : resolve\(\)\), "phone"\); \}\),/);
});
