// @ts-check
"use strict";
// FFmpeg's continuous, non-seekable output. Remember about one independent
// boundary a second. A second decoder can start there with fresh timestamps,
// without a second encoder. The normal stream and its byte ranges never change.
const { Transform } = require("node:stream");

/** @param {number} width @param {number} polynomial */
function checksum(width, polynomial) {
  const mask = 2**width - 1;
  const table = Array.from({length:256}, (_,i) => {
    let n = i << (width - 8);
    for (let j=0;j<8;j++) n = (n << 1) ^ (n & (1 << (width-1)) ? polynomial : 0);
    return n;
  });
  return (/** @type {Buffer} */ bytes) => {
    let n = 0;
    for (const b of bytes) n = (n << 8) ^ table[((n >>> (width-8)) & 255) ^ b];
    return (n & mask) >>> 0;
  };
}
const crc8 = checksum(8,7), crc16 = checksum(16,0x8005), oggCrc = checksum(32,0x04c11db7);

/** @param {number} n */
function numberBytes(n) {
  const bytes = [];
  while (n >= (bytes.length ? 64 >>> bytes.length : 128)) {
    bytes.unshift(128 | (n & 63));
    n >>>= 6;
    if (bytes.length > 5) throw new Error("FLAC frame index too large");
  }
  return Buffer.from([bytes.length ? (256 - (128 >>> bytes.length)) | n : n,...bytes]);
}

/** @param {Buffer} b @param {number} at @param {Buffer} number */
function frameHeader(b,at,number) {
  if (b[at] !== 255 || b[at+1] !== 248 || !b.subarray(at+4,at+4+number.length).equals(number)) return 0;
  const block = b[at+2] >> 4, rate = b[at+2] & 15;
  const len = 4 + number.length + (block === 6 ? 1 : block === 7 ? 2 : 0) + (rate === 12 ? 1 : rate > 12 ? 2 : 0);
  return crc8(b.subarray(at,at+len)) === b[at+len] ? len : 0;
}

/** @param {Buffer} b @param {number} index @param {number} start */
function flacFrame(b,index,start) {
  const original = numberBytes(index), number = numberBytes(index-start);
  const len = frameHeader(b,0,original);
  if (!len || crc16(b) !== 0) throw new Error("Damaged FLAC frame");
  const out = Buffer.concat([b.subarray(0,4),number,b.subarray(4+original.length)]);
  const end = len + number.length - original.length;
  out[end] = crc8(out.subarray(0,end));
  out.writeUInt16BE(crc16(out.subarray(0,-2)),out.length-2);
  return out;
}

/** @param {Buffer} b @param {number} index @param {number} samples */
function oggPage(b,index,samples) {
  const out = Buffer.from(b);
  out.writeBigInt64LE(b.readBigInt64LE(6)-BigInt(samples),6);
  out.writeUInt32LE(index + 2,18);
  out.writeUInt32LE(0,22);
  out.writeUInt32LE(oggCrc(out),22);
  return out;
}

/** @typedef {{index:number,offset:number,samples:number,ms:number}} Anchor */
// A parser is used both on the encoder and independently on each new suffix.
/** @param {boolean} flac @param {number} first @param {(b:Buffer,index:number)=>void} emit */
function packets(flac,first,emit) {
  let pending = Buffer.alloc(0), index = first, scan = 6;
  return (/** @type {Buffer} */ input, end = false) => {
    pending = Buffer.concat([pending,input]);
    while (pending.length) {
      let length;
      if (flac) {
        const next = numberBytes(index+1);
        const minimum = end ? 6 : 16;
        while (scan+minimum <= pending.length && !frameHeader(pending,scan,next)) scan++;
        if (scan+16 > pending.length && !end) break;
        length = scan+minimum <= pending.length ? scan : pending.length;
        scan = 6;
      } else {
        if (pending.length < 27) break;
        if (pending.toString("ascii",0,4) !== "OggS" || (pending[5] & 1)) throw new Error("Unsupported Ogg page");
        const header = 27 + pending[26];
        if (pending.length < header) break;
        length = header;
        for (let i=27;i<header;i++) length += pending[i];
        if (pending.length < length) break;
      }
      emit(pending.subarray(0,length),index++);
      pending = pending.subarray(length);
    }
    if (pending.length > 262144 || (end && pending.length)) throw new Error("Incomplete audio packet");
  };
}

/** @param {boolean} flac */
function createIndex(flac) {
  /** @type {Map<number,Anchor>} */
  const points = new Map();
  let header = Buffer.alloc(0), offset = 0, samples = 0, last = 0, rate = 48000, block = 0, disabled = false;
  let frames = 0;
  const read = packets(flac,0,(b,index) => {
    frames = index + 1;
    if (!flac && index < 2) {
      header = Buffer.concat([header,b]);
      offset += b.length;
      return;
    }
    if (flac && !frameHeader(b,0,numberBytes(index))) throw new Error("Unsupported FLAC frame");
    const ms = Math.floor(samples * 1000 / rate);
    if (ms >= last + 1000) {
      points.set(ms,{index,offset,samples,ms});
      last = ms;
    }
    offset += b.length;
    samples = flac ? samples + block : Number(b.readBigInt64LE(6));
  });
  /** @param {Buffer} b */
  function add(b) {
    if (disabled) return;
    try {
      if (flac && !offset) {
        header = Buffer.concat([header,b]);
        if (header.length > 524288) throw new Error("Unsupported FLAC metadata");
        if (header.length < 42) return;
        block = header.readUInt16BE(10);
        rate = header.readUIntBE(18,3) >>> 4;
        if (header.toString("ascii",0,4) !== "fLaC" || block < 16 || block !== header.readUInt16BE(8) || !rate)
          throw new Error("Unsupported FLAC format");
        let n = 4;
        for (;;) {
          if (n+4 > header.length) return;
          const done = header[n] & 128;
          n += 4 + header.readUIntBE(n+1,3);
          if (n > header.length) return;
          if (done) break;
        }
        offset = n;
        b = header.subarray(n);
        header = Buffer.from(header.subarray(0,42));
        header[4] = 128;
        header.fill(0,12,18);
        header[21] &= 240;
        header.fill(0,22);
      }
      read(b);
    } catch {
      // An unsupported encoder format only disables acceleration.
      disabled = true;
    }
  }
  /** @param {number} position */
  function near(position) {
    if (disabled || position < 15000) return null;
    let found = null;
    for (const point of points.values()) {
      if (point.ms > position-1000) break;
      found = point;
    }
    return found && position-found.ms < 4000 ? found : null;
  }
  /** @param {number} ms @param {number} skip */
  function suffix(ms,skip) {
    const start = points.get(ms);
    if (!start) return null;
    // A retry's offset belongs to the new representation. Jump to the
    // closest indexed packet, accounting for shorter FLAC frame numbers.
    let at = start;
    const needsHeader = skip < header.length;
    if (!needsHeader) {
      skip -= header.length;
      for (const p of points.values()) {
        if (p.ms <= start.ms) continue;
        const size = p.offset - at.offset - (flac ? savings(at.index,p.index,start.index) : 0);
        if (size > skip) break;
        at = p;
        skip -= size;
      }
    }
    const parse = packets(flac,at.index,(b,i) => send(flac ? flacFrame(b,i,start.index) : oggPage(b,i-start.index,start.samples)));
    const stream = new Transform({
      transform(chunk,enc,done) {
        try { parse(chunk); done(); } catch { done(new Error("Invalid rejoin packet")); }
      },
      flush(done) {
        try { parse(Buffer.alloc(0),true); done(); } catch { done(new Error("Invalid final packet")); }
      },
    });
    function send(/** @type {Buffer} */ b) {
      if (skip < b.length) stream.push(b.subarray(skip));
      skip = Math.max(0,skip-b.length);
    }
    return { stream, offset:at.offset, sendHeader:() => { if (needsHeader) send(header); } };
  }
  /** Size in the rebased representation. The streaming FLAC parser retains
   * the final frame until the encoder closes.
   * @param {number} ms @param {number} bytes @param {boolean} finished */
  function size(ms, bytes, finished) {
    const start = points.get(ms);
    if (!start || disabled) return null;
    const count = frames + (finished && offset < bytes ? 1 : 0);
    return header.length + bytes - start.offset - (flac ? savings(start.index, count, start.index) : 0);
  }
  return {add,near,suffix,size};
}

/** Bytes saved by renumbering [a,b) from frame zero.
 * @param {number} a @param {number} b @param {number} base */
function savings(a,b,base) {
  let saved = 0;
  for (const limit of [128,2048,65536,2097152,67108864])
    saved += Math.max(0, Math.min(b,limit+base) - Math.max(a,limit));
  return saved;
}
module.exports = {createIndex};
