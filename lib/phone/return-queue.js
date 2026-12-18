// @ts-check
"use strict";

// A saved continuation copies a sleeping PC's queue. If Android disappears
// before it can give the queue back, only the original, unchanged PC can
// receive it. Rejoin the existing software output, never start a saved song.
function createReturnQueue(d, track, now) {
  const {devices, handover} = d.away;
  const {pending} = handover;
  const attempts = new WeakMap();
  const grouped = z => (z.outputs || []).length > 1;
  const equal = (a,b) => !!a && !!b && a.title === b.title && a.album === b.album && a.artist === b.artist;
  const matches = (z,s) => z?.state === "paused" && !grouped(z) && equal(track(z.now_playing),s.current) &&
    Math.floor(z.now_playing.seek_position) === s.seconds && z.queue_items_remaining === s.count;
  const enabled = home => handover.prefs().in && pending.target() === home.key && now() < home.until;

  function origin(s, phone) {
    if (s.phone || !s.count || s.count !== s.next.length+1 || !handover.prefs().in || !pending.target()) return;
    const dev = devices.list().find(p => devices.zoneFor(p.device_id,d.zones()) === phone);
    if (!dev || grouped(phone)) return;
    const {device_id,name,quality} = dev;
    return {source:s.source,current:s.current,next:s.next,count:s.count,seconds:s.seconds,
      key:pending.target(),until:now()+24*60*60*1000,device:{device_id,name,quality}};
  }

  function changed(s,z) {
    const h = s.home;
    if (!h) return;
    if (z.zone_id === h.source && (z.state === "playing" || z.state === "loading" ||
        (z.now_playing && !matches(z,h)))) delete s.home;
    if (z.zone_id === s.source && attempts.has(h) && (z.state !== "stopped" || z.now_playing) &&
        !matches(z,s)) delete s.home;
  }

  async function verify(s) {
    const items = await d.queue(s.source,s.count+1);
    const expected = [s.current,...s.next];
    return items.length === s.count && items.length === expected.length &&
      items.every((item,i)=>equal(track(item),expected[i]));
  }

  async function check(s,current) {
    const h = s.home;
    if (!h) return;
    const id = h.device.device_id;
    const zones = d.zones();
    const pc = zones[h.source];
    const attempt = attempts.get(h);
    if (!enabled(h) || pending.occupied() || (attempt && now() >= attempt.until)) {
      delete s.home;
      return;
    }
    if (!pc || (!pc.now_playing && pc.state === "stopped")) return;
    const destination = () => pending.find(Object.values(d.zones())) === d.zones()[h.source] &&
      matches(d.zones()[h.source],h) && !devices.containsPhone(d.zones()[h.source]);
    if (d.owner(h.source) !== s.owner || !destination() || !s.count || s.count !== s.next.length+1 ||
        (equal(s.current,h.current) && s.seconds <= h.seconds)) {
      delete s.home;
      return;
    }
    if (!attempt) {
      if (zones[s.source] || devices.list().some(p=>p.device_id===id && p.online)) {
        delete s.home;
        return;
      }
      attempts.set(h,{until:now()+30000,checking:false});
      devices.hello(h.device);
      return;
    }
    const from = zones[s.source];
    if (attempt.checking || !from || (from.state === "stopped" && !from.now_playing)) return;
    const ready = () => current() && s.home === h && d.owner(h.source) === s.owner && enabled(h) && now() < attempt.until &&
      !pending.occupied() && !d.pending(s.source) && !d.pending(h.source) && destination() &&
      !devices.superseded?.(id,undefined) && devices.zoneFor(id,d.zones()) === d.zones()[s.source] &&
      matches(d.zones()[s.source],s);
    if (!ready()) { delete s.home; return; }
    attempt.checking = true;
    const verified = await Promise.all([verify(h),verify(s)]);
    const move = verified.every(Boolean) && ready();
    delete s.home;
    if (move) {
      console.log("[handover] verified both queues after the home output returned");
      await handover.give(id);
    }
  }
  return {origin,changed,check};
}
module.exports = { createReturnQueue };
