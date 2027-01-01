"use strict";
// A saved session Rouen can't start is not offered (2.1.1-t87). On 2026-12-31 the offline PC had been playing a
// streaming album that isn't in the library. The phone was offered it, every Play was refused, and it was offered
// again, while the phone's own paused queue could have played all along.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createContinue } = require("../../lib/continue-listening");
const { startup, restoreHandler } = require("../../lib/phone/start");
const item = (title, album) => ({ three_line:{line1:title,line2:"Band",line3:album}, image_key:"cover", seek_position:92, length:200 });
const settled = () => new Promise(resolve => { setImmediate(resolve); });

/** The phone paused on last night's queue, and a PC that played something newer and then left Roon. */
async function away(overrides = {}) {
  const zones = {};
  const lists = { phone:[item("Last night","Own"),item("Old","Own")], pc:[item("B","Streamed"),item("C","Streamed")] };
  const sent = [];
  let clock = 1;
  const deps = {
    now:()=>clock, zones:()=>zones, radio:new Set(), pending:()=>false, owner:()=>"me", allowed:()=>true,
    isPhone:z=>z.zone_id==="phone", queue:async id=>lists[id], sleep:async()=>{},
    resolve:t=>t.album==="Streamed" ? null : {title:t.album,offset:10},
    tracks:async()=>["B","C"].map(title=>({title})),
    invoke:async(a,i,t,id,kind)=>{ sent.push([kind,t.title]); Object.assign(zones[id],{state:"playing",now_playing:item(t.title,a.title)}); },
    seek:async()=>{}, follow:()=>{}, refresh:()=>{}, ...overrides,
  };
  const r = createContinue(deps);
  const phone = {zone_id:"phone",display_name:"Car",state:"playing",now_playing:lists.phone[0],queue_items_remaining:2};
  zones.phone = phone;
  r.observe(phone);
  await settled();
  clock += 3600000;
  zones.phone = {...phone,state:"paused"};
  zones.pc = {zone_id:"pc",state:"playing",now_playing:lists.pc[0],queue_items_remaining:2};
  r.observe(zones.pc);
  await settled();
  r.gone(zones.pc);
  const pc = zones.pc;
  delete zones.pc;
  return {r,zones,deps,sent,lists,pc};
}

/** One Play from the phone, as its app sends it: what was asked for, and what Rouen did with it. */
function press(r, zones, seconds, title, album) {
  const d = "a".repeat(32), link = "b".repeat(32);
  const s = startup({ lookup:()=>zones.phone, preview:id=>r.preview("me",id), cancel:()=>{}, current:()=>true, play:()=>{} });
  const req = { method:"POST", path:"/api/phone/resume-play", url:"/api/phone/resume-play",
    body:{device_id:d,link_id:link,title,artist:"Band",album,image:"cover",position:seconds*1000} };
  const out = {};
  s.middleware(req,{status(code) { out.code = code; return this; },json(body) { out.body = body; }},()=>{ out.url = req.url; });
  return {...out,sent:req.body};
}

test("a saved session whose album isn't in the library leaves Play to the phone's own queue", async () => {
  const {r,zones} = await away();
  assert.equal(r.preview("me","phone"),null);
  const got = press(r,zones,92,"Last night","Own");
  assert.equal(got.url,"/api/phone/control");
  assert.equal(got.sent.op,"play");
});

test("Recently played doesn't offer a session that can't be started", async () => {
  const {r} = await away();
  assert.equal(r.row("me"),null);
});

test("a library album is still offered, and so is any album until the library has been read", async () => {
  const library = await away({ resolve:t=>({title:t.album,offset:10}) });
  assert.equal(library.r.preview("me","phone").now_playing.line1,"B");
  const unread = await away({ libraryRead:()=>false });
  assert.equal(unread.r.preview("me","phone").now_playing.line1,"B");
});

test("an empty phone keeps its own session on offer, and a Play that can't start it is refused at once", async () => {
  const {r,zones,sent} = await away({ resolve:()=>null });
  zones.phone = {zone_id:"phone",state:"stopped",queue_items_remaining:0};
  const own = r.preview("me","phone");
  assert.equal(own.now_playing.line1,"Last night");
  await assert.rejects(r.restore("me","phone",own),/isn't in your library/);
  assert.deepEqual(sent,[]);
});

test("a saved session refused once gives way to the phone's queue, whatever the reason", async () => {
  const {r,zones,sent} = await away({ resolve:t=>({title:t.album,offset:10}), tracks:async()=>[{title:"Renamed"}] });
  const offer = r.preview("me","phone");
  assert.equal(offer.from_home,true);
  await assert.rejects(r.restore("me","phone",offer),/saved track or zone changed/);
  assert.deepEqual(sent,[]);
  assert.equal(r.preview("me","phone"),null);
  assert.equal(press(r,zones,92,"Last night","Own").url,"/api/phone/control");
  // Still there for a tap of its own in Recently played.
  assert.equal(r.row("me").title,"Continue listening");
});

test("newer listening is offered again after a refusal", async () => {
  const {r,zones,deps,lists,pc} = await away({ resolve:t=>({title:t.album,offset:10}), tracks:async()=>[] });
  await assert.rejects(r.restore("me","phone",r.preview("me","phone")));
  assert.equal(r.preview("me","phone"),null);
  lists.pc = [item("D","Another")];
  zones.pc = {...pc,now_playing:lists.pc[0],queue_items_remaining:1};
  r.observe(zones.pc);
  await settled();
  r.gone(zones.pc);
  delete zones.pc;
  deps.tracks = async()=>[{title:"D"}];
  assert.equal(r.preview("me","phone").now_playing.line1,"D");
});

test("a Pause during a restore is not a refusal", async () => {
  const held = await away({ resolve:t=>({title:t.album,offset:10}) });
  held.deps.tracks = async()=>{ held.r.cancel("phone"); return [{title:"B"}]; };
  await assert.rejects(held.r.restore("me","phone",held.r.preview("me","phone")));
  assert.equal(held.r.preview("me","phone").now_playing.line1,"B");
});

test("the log says why a saved session was refused", async t => {
  const lines = [];
  t.mock.method(console,"warn",line=>lines.push(line));
  const handler = restoreHandler({ recovery:()=>({reserved:()=>true,restore:async()=>{ throw new Error("The phone queue changed"); }}),
    ensure:async()=>{}, viewer:()=>"me", changed:()=>{} });
  await assert.rejects(handler(1,"phone",{}),/phone queue changed/);
  assert.deepEqual(lines,["[continue] a saved session not started: The phone queue changed"]);
});

test("a Play from a phone not in Roon yet says so in the log", async t => {
  const {r} = await away();
  const lines = [];
  t.mock.method(console,"log",line=>lines.push(line));
  assert.equal(press(r,{},92,"Last night","Own").code,409);
  assert.deepEqual(lines,["[command] a phone's Play not sent: the phone is not in Roon yet"]);
});

test("the server asks the library it has read", () => {
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname,"../../index.js"),"utf8");
  assert.match(src,/libraryRead: isIndexBuilt, resolve: t => findSharedAlbum\(t\.album, t\.artist\),/);
});
