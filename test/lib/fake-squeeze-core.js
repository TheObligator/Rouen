"use strict";
// A Roon Core as a Squeezebox player meets it, for the probe player's tests (v1.9.72-t1): the SlimProto server on a
// port of its own, and the HTTP server the audio comes from. It writes what Lyrion's server writes, in Squeezelite's
// layouts. It is a fake: what it sends is the test's choice, not evidence of what Roon sends (CLAUDE.md, "Tests").
const net = require("net");

/** A strm's payload, as the server writes one. */
function strm(o) {
  const d = Buffer.alloc(24);
  d.write(o.cmd || "s", 0, "latin1");
  d.write(o.autostart || "1", 1, "latin1");
  d.write(o.format || "f", 2, "latin1");
  d.write(o.size || "?", 3, "latin1");
  d.write(o.rate || "?", 4, "latin1");
  d.write(o.ch || "?", 5, "latin1");
  d.write(o.endian || "?", 6, "latin1");
  d[7] = o.threshold || 255;
  d[9] = 3;
  d.write("1", 10, "latin1");
  d.writeUInt32BE(o.gain || 0, 14);
  d.writeUInt16BE(o.port || 9000, 18);
  (o.ip || [0, 0, 0, 0]).forEach((x, i) => { d[20 + i] = x; });
  return Buffer.concat([d, Buffer.from(o.request || "", "latin1")]);
}

/** A FLAC header (STREAMINFO, no length) and then `ms` of "sound" at Opus's 384 bytes a ms. */
function flac(rate, bits, ms) {
  const h = Buffer.alloc(42);
  h.write("fLaC", 0, "latin1");
  h[4] = 0x80; h.writeUIntBE(34, 5, 3);
  const s = h.subarray(8);
  s[10] = rate >> 12; s[11] = (rate >> 4) & 0xff; s[12] = ((rate & 0x0f) << 4) | (1 << 1) | ((bits - 1) >> 4); s[13] = ((bits - 1) & 0x0f) << 4;
  return Buffer.concat([h, Buffer.alloc(Math.max(0, 384 * ms - 42), 1)]);
}

/** A server on a free port of its own; resolves with the port. */
const listen = (server) => new Promise((resolve) => { server.listen(0, "127.0.0.1", () => resolve(server.address().port)); });

/**
 * What Roon has done to the owner's phone, on request (dev/quality.md, "The phone's tests"):
 *   { data, hold: true }   the connection stays open and nothing more comes
 *   { data, after: ms }    nothing at all for that long, then the audio: a slow open
 *   { data, torn: true }   the connection breaks off instead of ending
 *   an empty stream is flac(rate, bits, 0), a cut-off song a flac() shorter than the zone says
 *   stops(times)           Roon's repeated stops, `times` ms apart
 * @param {Record<string, Buffer | { data: Buffer, hold?: boolean, after?: number, torn?: boolean }>} bodies  the audio for each request path
 */
async function createFakeCore(bodies) {
  /** Every player message, in order: { op, event (STAT's), payload }. */
  const got = [];
  const requests = [];
  const waiters = [];
  const held = [];
  let player = null;
  const note = () => { for (const w of waiters.slice()) if (w.test()) { waiters.splice(waiters.indexOf(w), 1); w.done(); } };

  const control = net.createServer((c) => {
    player = c;
    let held = Buffer.alloc(0);
    c.on("data", (chunk) => {
      held = Buffer.concat([held, chunk]);
      while (held.length >= 8) {
        const len = held.readUInt32BE(4);
        if (held.length < 8 + len) break;
        const op = held.toString("latin1", 0, 4), payload = held.subarray(8, 8 + len);
        got.push({ op, event: op === "STAT" ? payload.toString("latin1", 0, 4) : null, payload, at: Date.now() });
        held = held.subarray(8 + len);
      }
      note();
    });
    c.on("error", () => { /* the player going away mid-test is the test's own doing */ });
  });
  const audio = net.createServer((c) => {
    let head = "";
    c.on("data", (chunk) => {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      const line = head.split("\r\n")[0];
      requests.push(line);
      // A body given as { data, hold: true } is sent and the connection kept open: a stream that stalls.
      const given = bodies[line.split(" ")[1]] || Buffer.alloc(0);
      const body = Buffer.isBuffer(given) ? given : given.data;
      const all = Buffer.concat([Buffer.from("HTTP/1.0 200 OK\r\nContent-Type: audio/L16\r\n\r\n", "latin1"), body]);
      if (given.after) setTimeout(() => c.end(all), given.after);
      else if (given.torn) c.write(all, () => c.resetAndDestroy());
      else if (given.hold) { c.write(all); held.push(c); }
      else c.end(all);
      note();
    });
    c.on("error", () => { /* as above */ });
  });
  const port = await listen(control), streamPort = await listen(audio);

  return {
    port, streamPort, got, requests,
    /** Server → player: a 2-byte length, the opcode, the payload. */
    send(op, data) {
      const h = Buffer.alloc(2);
      h.writeUInt16BE(4 + data.length);
      player.write(Buffer.concat([h, Buffer.from(op, "latin1"), data]));
    },
    /** A strm that starts this path. @param {string} request */
    open(request) { this.send("strm", strm({ format: "f", threshold: 1, port: streamPort, request: "GET " + request + " HTTP/1.0\r\n\r\n" })); },
    /** One stop at once and one after each gap. @param {number[]} [gaps] */
    async stops(gaps = []) {
      this.send("strm", strm({ cmd: "q" }));
      for (const gap of gaps) { await new Promise((r) => { setTimeout(r, gap); }); this.send("strm", strm({ cmd: "q" })); }
    },
    events: () => got.filter((m) => m.op === "STAT" && m.event !== "STMt").map((m) => m.event),
    /** Resolves once test() is true, or fails after ms. */
    waitFor(test, ms = 4000, what = "a condition") {
      if (test()) return Promise.resolve();
      return new Promise((resolve, reject) => {
        let timer = null;
        const w = { test, done: () => { clearTimeout(timer); resolve(); } };
        timer = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error("timed out waiting for " + what)); }, ms);
        waiters.push(w);
      });
    },
    close() {
      if (player) player.destroy();
      for (const c of held) c.destroy();
      control.close();
      audio.close();
    },
  };
}

module.exports = { strm, flac, createFakeCore };
