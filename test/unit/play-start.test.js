"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createTurns } = require("../../lib/roon-direct/turns");

test("play jumps queued reads without interrupting the active turn or reordering controls", async () => {
  const turn = createTurns(), seen = [];
  let finish;
  const first = turn(() => new Promise(resolve => { finish = resolve; }));
  const read = turn(async () => seen.push("read"));
  const play = turn(async () => seen.push("play"), true);
  const pause = turn(async () => seen.push("pause"), true);
  assert.deepEqual(seen, []);
  finish();
  await Promise.all([first,read,play,pause]);
  assert.deepEqual(seen, ["play","pause","read"]);
});

test("the phone destination is resolved before profile attribution and never guessed", async () => {
  const { destination } = require("../../lib/phone/start");
  const id = "a".repeat(32);
  let current = null, sent = 0;
  const run = destination(() => current);
  const res = { status(n) { this.code=n; return this; }, json() {} };
  const req = { method:"POST", path:"/api/play", body:{ phone_device:id, kind:"play_now" } };
  await run(req,res,()=>sent++);
  assert.equal(res.code,409);
  assert.equal(sent,0);
  current = { zone_id:"correct" };
  await run(req,res,()=>sent++);
  assert.equal(req.body.zone_or_output_id,"correct");
  assert.equal(sent,1);
  req.body.zone_or_output_id="wrong";
  await run(req,res,()=>sent++);
  assert.equal(sent,1);
});

test("official recovery reads a track list once and refuses duplicate names", async () => {
  const { createAlbumOpen } = require("../../lib/provider/public/album-open");
  const items = [{title:"A",item_key:"a"}, {title:"B",item_key:"b"}];
  let reads = 0;
  const calls = [];
  const api = createAlbumOpen({withBrowseSession:fn=>fn("one"), isTrackItem:()=>true,
    loadAlbumSession:async()=>{ reads++; return {hierarchy:"browse",items}; },
    stripTrackNumber:s=>s, normalize:s=>s.toLowerCase(),
    browse:async b=>{calls.push(b.item_key); return {action:"list"};},
    load:async()=>({items:[{title:"Play Now",item_key:"go"}]})});
  const play = () => api.invokeTrackAction(37,-1,"B","z","play_now",null,null);
  const got = await play();
  assert.equal(reads,1);
  assert.equal(got.index,1);
  items.push({title:"B",item_key:"c"});
  await assert.rejects(play());
  assert.deepEqual(calls,["b","go"]);
});

test("an explicit resume validates the connection and track before dispatch and falls back only before sending", () => {
  const {startup} = require("../../lib/phone/start");
  const device_id = "a".repeat(32), link_id = "b".repeat(32);
  const zone = {zone_id:"z",state:"paused",now_playing:{three_line:{line1:"A",line2:"B",line3:"C"},seek_position:5}};
  const plays = [];
  let saved;
  const api = startup({lookup:id=>id===device_id ? zone : null, current:(id,link)=>link===link_id,
    preview:()=>saved,play:id=>plays.push(id)});
  function run(extra) {
    let outcome;
    const req = {method:"POST",url:"/api/phone/resume-play",get path(){return this.url;},
      body:{device_id,link_id,title:"A",artist:"B",album:"C",image:"",position:5100,...extra}};
    api.middleware(req,{status(code){assert.equal(code,409);return this;}, json(data){outcome = data;}},
      ()=>{outcome = [req.path,req.body];});
    return outcome;
  }
  for (const wrong of [{link_id:"old"},{device_id:"other"},{title:"X"},{position:9000},{image:"other"}])
    assert.deepEqual(run(wrong),{refresh:true});
  assert.deepEqual(run(),["/api/phone/control",{device_id,link_id,op:"play"}]);
  zone.state="playing";
  assert.deepEqual(run(),{refresh:true});
  zone.state="stopped";
  saved = {kind:"play_now",zone_or_output_id:"z",now_playing:{...zone.now_playing.three_line,seek_position:5}};
  assert.deepEqual(run(),["/api/play",saved]);
  assert.deepEqual(plays,["z"]);
});

test("registration wakes a waiting phone immediately and includes the preview in hello", () => {
  const {startup} = require("../../lib/phone/start");
  let zone;
  const api = startup({lookup:()=>zone,preview:()=>({offset:15})});
  const got = [];
  const res = {statusCode:200, set(){},once(){},json(value){got.push(value);}};
  api.resume({query:{device_id:"id",wait:"1"}},res);
  assert.equal(got.length,0);
  zone = {zone_id:"z"};
  api.changed();
  api.changed();
  assert.equal(got.length,1);
  api.middleware({method:"POST",path:"/api/phone/hello",body:{device_id:"id",startup:true}},res,()=>res.json({device_id:"id"}));
  assert.equal(got[1].resume_play,true);
  assert.equal(got[1].preview.offset,15);
  assert.equal(got[0].zone.zone_id,"z");
});

test("a newer PC preview supersedes a paused replay and rejects the old cached Play", () => {
  const device_id="a".repeat(32),link_id="b".repeat(32);
  const zone={zone_id:"phone",state:"paused",now_playing:{three_line:{line1:"Old",line2:"Artist",line3:"Album"},seek_position:5}};
  const saved={preview:true,from_home:true,zone_or_output_id:"phone",kind:"play_now",
    now_playing:{line1:"New",line2:"Artist",line3:"Album",seek_position:5}};
  const api=require("../../lib/phone/start").startup({lookup:()=>zone,current:()=>true,preview:()=>saved,play(){}});
  let reply;
  const res={statusCode:200,status(code){this.statusCode=code;return this;},json(data){reply=data;}};
  const hello={method:"POST",path:"/api/phone/hello",body:{device_id,link_id,startup:true}};
  api.middleware(hello,res,()=>res.json({device_id,open:{play:false}}));
  assert.equal(reply.preview,saved);
  assert.equal(reply.open,null);
  const req={method:"POST",url:"/api/phone/resume-play",get path(){return this.url;},
    body:{device_id,link_id,title:"Old",artist:"Artist",album:"Album",image:"",position:5000}};
  api.middleware(req,res,()=>assert.fail("stale Play reached the phone"));
  assert.deepEqual(reply,{refresh:true});
  req.body.title="New";
  api.middleware(req,res,()=>{reply=req.path;});
  assert.equal(reply,"/api/play");
  assert.equal(req.body,saved);
});

test("a new queue and Pause all are told before their route runs, adding to a queue is not", () => {
  const told = [];
  const api = require("../../lib/phone/start").startup({lookup:()=>null,preview:()=>null,cancel(){},play(){},
    queued:id=>told.push(id),pausingAll:()=>told.push("all")});
  const post = (path, body, field="zone_or_output_id") => { told.length = 0; api.middleware({method:"POST",path,body:{[field]:"z",...body}},{},()=>told.push("next")); return told.join(); };
  for (const [path, body, field] of [["/api/play",{kind:"play_now"}],["/api/play-track",{kind:"play_now"}],["/api/playlist/play",{kind:"shuffle"}],
    ["/api/playlist/play-ordered",{kind:"play_now"}],["/api/streaming/play-track",{kind:"play_now"}],["/api/play-from-here",{}],["/api/play-multi",{kind:"play_now"}],
    ["/api/play-unheard",{},"zone"],["/api/album/version-play",{},"zone_id"],["/api/transfer-zone",{},"to_zone"]])
    assert.equal(post(path, body, field), "z,next", path);
  told.length = 0;
  api.middleware({method:"GET",path:"/api/shortcut/play-random",query:{zone:"Den"}},{locals:{}},()=>told.push("next"));
  assert.deepEqual(told, ["Den","next"]);
  assert.equal(post("/api/radio", {}, "zone"), "next");
  for (const [path, body] of [["/api/play",{kind:"queue"}],["/api/play-track",{kind:"play_next"}],["/api/control",{command:"next"}],["/api/seek",{}]])
    assert.equal(post(path, body), "next", path);
  assert.equal(post("/api/pause-all", {}), "all,next");
});
