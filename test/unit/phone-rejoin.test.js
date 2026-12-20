"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createIndex } = require("../../lib/phone/rejoin");

async function render(index, audio, ms, skip) {
  const { stream, offset, sendHeader } = index.suffix(ms,skip);
  const chunks = [];
  stream.on("data",b => chunks.push(b));
  sendHeader();
  for (let i=offset;i<audio.length;i+=701) stream.write(audio.subarray(i,i+701));
  stream.end();
  await require("node:events").once(stream,"end");
  return Buffer.concat(chunks);
}

test("unsupported framing preserves the ordinary stream", () => {
  for (const lossless of [true,false]) {
    const index = createIndex(lossless);
    index.add(Buffer.alloc(500000));
    assert.equal(index.near(30000),null);
    assert.equal(index.suffix(1234,0),null);
  }
});

const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const unavailable = spawnSync(ffmpeg,["-version"]).error?.code === "ENOENT";
for (const fmt of ["flac","ogg"]) test("a " + fmt + " rejoin decodes independently and byte retries are exact", {skip:unavailable}, async () => {
  const flags = fmt === "ogg" ? ["-c:a","libopus","-page_duration","100000"] : ["-c:a","flac"];
  const result = spawnSync(ffmpeg,["-v","error","-f","lavfi","-i","sine=sample_rate=48000:duration=42",
    "-ac","2",...flags,"-f",fmt,"pipe:1"],{maxBuffer:4000000});
  assert.equal(result.status,0,result.stderr.toString());
  const index = createIndex(fmt === "flac"), audio = result.stdout;
  for (let i=0;i<audio.length;i+=713) index.add(audio.subarray(i,i+713));
  assert.equal(index.near(10000),null);
  const {ms,offset} = index.near(24000);
  assert.ok(ms >= 21800 && ms <= 23000);
  assert.ok(offset > audio.length/3);
  const all = await render(index,audio,ms,0);
  assert.equal(index.size(ms, audio.length, true), all.length);
  assert.ok(index.size(ms, audio.length, false) >= all.length);
  assert.equal((await render(index,audio,ms,all.length)).length, 0);
  for (const n of [8,719,Math.floor(all.length*0.85)]) {
    const retry = await render(index,audio,ms,n);
    assert.ok(retry.equals(all.subarray(n)));
  }
  const decoded = spawnSync(ffmpeg,["-v","error","-xerror","-i","pipe:0","-f","s16le","pipe:1"],{input:all,maxBuffer:5000000});
  assert.equal(decoded.status,0,decoded.stderr.toString());
  assert.ok(Math.abs(decoded.stdout.length/192 - (42000-ms)) < 20);
});
