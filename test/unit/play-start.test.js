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
