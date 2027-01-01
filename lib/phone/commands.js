// @ts-check
"use strict";
/*
 * commands.js — the one owner of what Rouen asks Roon to do on a phone's zone (dev/design/android-app.md §4.10.1,
 * 2.1.1-t84). Play, Pause, Stop, skips and seeks come from the phone's buttons, the web page, stall recovery, a
 * cut-off song's continuation, a saved queue, the queue's handover and Random Album Radio. Each used to reach Roon
 * alone, with its own idea of what to repeat; two of them at once is how a song ended up paused or a zone hung.
 *
 * It has the native-first transport's shape (lib/routes/transport.js) and stands in front of it, so nothing has to
 * remember to use it: a zone with a phone in it goes through here, any other straight on.
 *
 *   - Every command has a number and a reason, and the log says both, and how it ended.
 *   - One is in flight on a zone. A person's newer one takes over at once. An automatic one waits its turn, or is
 *     dropped when what the person asked has made it stale.
 *   - A Play asked while a Play is still opening joins it: Roon is sent one. If that one never plays, the later one goes.
 *   - A Pause or Stop takes away a Play not yet sent, however it was waiting.
 *   - The only repeats are of a Pause or Stop, once, while it is still the newest: when Roon was sent it and never showed
 *     it (the official way), and when Roon starts after all the Play it had just cancelled. That Play showed the zone
 *     paused all along, so seeing it paused proves nothing. A Play never repeats (2.1.1-t75), nor a skip or a seek.
 */

/** A Play is held as opening this long: the slowest the owner's phone logged was 6.2 s. The app asks again after about 5
 * s, or 12 when the first answer was lost. An unanswered command stops holding the zone after it too. */
const HOLD_MS = 8000;
/** How long the seek that corrects a resume may hold up its Play (2.1.1-t78). */
const CORRECT_MS = 1500;
/** What stops a zone. */
const STOPS = new Set(["pause", "stop"]);
/** Why a command was not carried out: a newer one made it stale. */
const SUPERSEDED = "A newer control followed it.";

/** Who asks, as the log names them. */
const REASONS = Object.freeze({
  phone: "phone button", web: "web page", handover: "queue handover", skip: "radio album skipped",
  stall: "stall recovery", fragment: "cut-off song", saved: "saved position", radio: "Random Album Radio",
});
/** Asked by no one: these never take over from a person. @type {Set<string>} */
const AUTOMATIC = new Set(["stall", "fragment", "saved", "radio"]);

/**
 * @typedef {ReturnType<typeof import("../routes/transport").createNativeFirst>} Transport
 * @typedef {keyof typeof REASONS} Reason
 * @typedef {(err: any, via?: any) => void} Done
 * @typedef {{ at: number, still: () => boolean }} Fix  seek to `at` seconds before the Play, while still() holds
 * @typedef {{ n: number, zone: string, name: string, op: string, how: string, seconds: number, why: Reason, fix: Fix | null,
 *   song: string, at: number, asked: Done[], timer: ReturnType<typeof setTimeout> | null,
 *   correcting: boolean, answered: boolean, opening: boolean, loading: boolean, shown: boolean, guard: boolean, over: boolean, cancelled: boolean, again: Command | null }} Command
 *   again: a Play asked after this one was answered but not shown, to go if this one never plays
 *   guard: a Pause or Stop that cancelled a Play still on its way, watched until that Play can no longer start
 */

/** @param {any} zone */
function songOf(zone) {
  const np = zone?.now_playing;
  return JSON.stringify([np?.queue_item_id, np?.three_line?.line1, np?.three_line?.line3]);
}
/** No song shown. */
const NOTHING = songOf(null);

/**
 * @param {Transport} transport
 * @param {{ zones: () => Record<string, any>, isPhone: (zone: any) => boolean, paused?: (zoneId: string) => void,
 *   log?: (line: string) => void, now?: () => number }} d
 *   paused: a Pause, a Stop or a skip was asked of any zone (a saved queue being restored there stops)
 */
function createPhoneCommands(transport, d) {
  const now = d.now || Date.now;
  const log = d.log || ((/** @type {string} */ line) => { console.log("[command] " + line); });
  /** In flight, by zone. @type {Map<string, Command>} */
  const current = new Map();
  /** An automatic one waiting for it, by zone. @type {Map<string, Command>} */
  const waiting = new Map();
  /** Asked of the transport and not answered: one of these can still be on its way to being sent. @type {Set<Command>} */
  const unanswered = new Set();
  /** Until when a Play sent to a zone may still start, though Roon shows it paused. @type {Map<string, number>} */
  const starting = new Map();
  let count = 0;

  /** The zone when it has a phone in it, by its id or an output's. @param {string} id */
  function phoneZone(id) {
    const zones = d.zones();
    const z = zones[id] || Object.values(zones).find((x) => (x?.outputs || []).some((/** @type {any} */ o) => o.output_id === id));
    return z && d.isPhone(z) ? z : null;
  }

  /** @param {Command} c */
  const named = (c) => "#" + c.n + " " + c.op;
  /** @param {Command} c */
  const took = (c) => (now() - c.at) + " ms";
  /** Everyone who asked for it, once. One answer that throws does not keep another from its own.
   * @param {Command} c @param {any} err @param {any} [via] */
  function answer(c, err, via) {
    for (const done of c.asked.splice(0)) {
      try { done(err, via); } catch (e) { log(named(c) + ": the answer failed: " + /** @type {Error} */ (e).message); }
    }
  }

  /** It no longer holds the zone: what waited for it goes, if it is still about the same song. @param {Command} c */
  function release(c) {
    c.over = true;
    if (c.timer) clearTimeout(c.timer);
    if (current.get(c.zone) !== c) return;
    current.delete(c.zone);
    const zone = d.zones()[c.zone];
    const next = waiting.get(c.zone);
    waiting.delete(c.zone);
    if (c.again && zone && zone.state !== "playing" && songOf(zone) === c.again.song) {
      if (next) { log(named(next) + " dropped: the zone isn't playing"); answer(next, SUPERSEDED); }
      log(named(c.again) + " goes now: " + named(c) + " never played");
      return begin(c.again);
    }
    if (!next) return;
    // A seek at a zone that never opened is how one was hung (2.1.1-t80). Radio's Play is for whatever is queued.
    const stale = next.op !== "play" && songOf(zone) !== next.song ? "another song is playing"
      : next.op === "seek" && zone?.state !== "playing" ? "the zone isn't playing" : "";
    if (!stale) return begin(next);
    log(named(next) + " dropped: " + stale);
    answer(next, SUPERSEDED);
  }

  /** @param {Command} c @param {any} err @param {any} [via] */
  function settle(c, err, via) {
    if (c.answered) return;
    c.answered = true;
    unanswered.delete(c);
    if (c.op === "play" && via?.unseen !== undefined) {
      // Sent, and Roon still shows it paused. It can be opening the stream: the caller is told it went (the phone keeps
      // its cached audio and looks for itself), and another Play waits on this one rather than closing the stream.
      err = null;
      c.opening = !c.over && !c.shown;
      if (c.opening) log(named(c) + ": not shown after " + took(c) + ", so held as opening and not sent again");
      via = { via: via.via, why: via.unseen };
    } else if (!c.over) {
      // The official API answers for the command, not for the sound: that Play can be opening just the same.
      const state = d.zones()[c.zone]?.state;
      c.opening = c.op === "play" && !err && !c.shown && !!state && state !== "playing";
      c.loading = state === "loading";
      log(named(c) + (err ? " failed after " + took(c) + ": " + (typeof err === "string" ? err : JSON.stringify(err))
        : ": taken after " + took(c)) + (via?.why ? " (" + via.why + ")" : ""));
    }
    if (err || c.over) c.guard = false;
    answer(c, err, via);
    if (c.guard) enforce(c); else if (!c.opening) release(c);
  }

  /** The cancelled Play started after all: the Pause once more. Other music is not that Play. @param {Command} c */
  function enforce(c) {
    const zone = d.zones()[c.zone];
    if (c.over || !c.answered || zone?.state !== "playing") return;
    c.guard = false;
    // A phone that has just rejoined shows its song only as it starts (queue-transfer.md §2.2).
    if (c.song !== NOTHING && songOf(zone) !== c.song) return release(c);
    log(named(c) + " again: the Play it cancelled started after " + took(c));
    hold(c);   // its own time to be seen, whatever is left of the first's
    transport.control(c.zone, c.op, () => release(c), { wanted: () => !c.over, again: () => !c.over });
  }

  /** From here on the zone waits for this one, but not for ever. @param {Command} c */
  function hold(c) {
    if (c.timer) clearTimeout(c.timer);
    c.at = now();
    c.timer = setTimeout(() => {
      if (!c.over) log(named(c) + ": no longer waited for after " + took(c));
      release(c);
    }, HOLD_MS);
    c.timer.unref?.();
  }

  /** @param {Command} c */
  function begin(c) {
    current.set(c.zone, c);
    hold(c);
    if (c.fix) correct(c, c.fix); else send(c);
  }

  /** @param {Command} c */
  function send(c) {
    const reply = (/** @type {any} */ err, /** @type {any} */ via) => settle(c, err, via);
    const owner = { wanted: () => !c.cancelled, again: () => STOPS.has(c.op) && !c.over };
    unanswered.add(c);
    if (c.op === "play") starting.set(c.zone, now() + HOLD_MS);
    if (c.op === "seek") transport.seek(c.zone, c.how, c.seconds, reply, owner);
    else transport.control(c.zone, c.op, reply, owner);
  }

  /** The place first, then Play. The seek is a correction, not a condition: a suspended decoder can leave it unanswered.
   * @param {Command} c @param {Fix} fix */
  function correct(c, fix) {
    c.correcting = true;
    let done = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const then = (/** @type {any} */ err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (c.over) return;
      c.correcting = false;
      if (!fix.still()) {
        log(named(c) + " dropped: the phone, the song or its position changed");
        c.answered = true;
        answer(c, SUPERSEDED);
        return release(c);
      }
      if (err) log(named(c) + ": the seek to " + fix.at + "s wasn't confirmed; Play goes without it");
      if (d.zones()[c.zone]?.state === "playing") return settle(c, null, { via: "roon" });
      hold(c);
      send(c);
    };
    timer = setTimeout(() => then("timeout"), CORRECT_MS);
    transport.seek(c.zone, "absolute", fix.at, then, { wanted: () => !done && !c.over, again: () => false });
  }

  /** What a newer command undoes, so an older one not sent yet must not go. @param {string} op @param {string} by */
  function undone(op, by) {
    if (by === "queue") return true;
    if (op === "play") return STOPS.has(by);
    if (STOPS.has(op)) return by === "play";
    return op === "seek" && ["seek", "next", "previous"].includes(by);
  }

  /** @param {string} zone @param {string} op @param {string} by  as the log names it */
  function takeOver(zone, op, by) {
    const behind = waiting.get(zone);
    if (behind) {
      waiting.delete(zone);
      log(named(behind) + " dropped: " + by + " followed");
      answer(behind, SUPERSEDED);
    }
    // Every one still on its way, not only the newest: Play, Next, Pause must not end with the Play.
    for (const old of unanswered) if (old.zone === zone && undone(old.op, op)) old.cancelled = true;
    const c = current.get(zone);
    if (!c) return;
    if (c.timer) clearTimeout(c.timer);
    current.delete(zone);
    c.over = true;
    if (!c.answered || c.opening) log(named(c) + " overtaken by " + by + " after " + took(c));
    if (c.correcting) { c.answered = true; answer(c, SUPERSEDED); }
  }

  /** What becomes of a command asked while another holds the zone. @param {Command} first @param {Command} c */
  function meeting(first, c) {
    if (c.op === "play" && first.op === "play" && !(first.correcting && first.fix && !first.fix.still())) return "join";
    if (!AUTOMATIC.has(c.why)) return "over";
    if (STOPS.has(first.op) || first.correcting || waiting.has(c.zone)) return "drop";
    if (c.op === "play") return "wait";
    // A recovery's own Pause follows its seek, never what a person just asked for.
    if (c.op === "pause") return AUTOMATIC.has(first.why) ? "wait" : "drop";
    return first.op === "play" ? "wait" : "drop";
  }

  /** Whether a Play sent here may still start though Roon shows the zone paused. @param {any} zone */
  const mayStart = (zone) => zone.state !== "playing" && (starting.get(zone.zone_id) || 0) > now();

  /** @param {any} zone @param {string} op @param {Reason} why @param {Done[]} asked @param {Partial<Command>} [more] @returns {Command} */
  function make(zone, op, why, asked, more) {
    return { n: ++count, zone: zone.zone_id, name: zone.display_name || zone.zone_id, op, how: "absolute", seconds: 0, why,
      fix: null, song: songOf(zone), at: now(), asked, timer: null, correcting: false, answered: false, opening: false,
      loading: false, shown: false, guard: false, over: false, cancelled: false, again: null, ...more };
  }

  /** @param {any} zone @param {string} op @param {Reason} why @param {Done} done @param {Partial<Command>} [more] */
  function ask(zone, op, why, done, more) {
    const c = make(zone, op, why, [done], more);
    const first = current.get(c.zone);
    const what = first ? meeting(first, c) : "over";
    const at = op === "seek" ? " to " + c.seconds + "s" : c.fix ? " after a seek to " + c.fix.at + "s" : "";
    const line = named(c) + at + " on " + c.name + " (" + REASONS[why] + ")";
    if (first && what === "join") {
      log(line + ": joins #" + first.n + ", already on its way");
      if (!first.answered) { first.asked.push(done); return; }
      answer(c, null, { via: "roon", why: "Play is already on its way." });
      // Its position was corrected, if it needed to be, by the first.
      if (!AUTOMATIC.has(why)) first.again = { ...c, fix: null, asked: [], at: now() };
      return;
    }
    if (first && what === "wait") {
      log(line + ": waits for #" + first.n);
      waiting.set(c.zone, c);
      return;
    }
    if (first && what === "drop") {
      log(line + ": not sent, " + named(first) + " came first");
      return answer(c, SUPERSEDED);
    }
    log(line);
    c.guard = STOPS.has(op) && mayStart(zone);
    takeOver(c.zone, op, named(c));
    begin(c);
  }

  return {
    ...transport,
    /** @param {string} id @param {string} command @param {Done} cb @param {Reason} [why] @param {Fix | null} [fix] */
    control(id, command, cb, why = "web", fix = null) {
      const zone = phoneZone(id);
      let op = command;
      // Sent as a toggle it could undo what is on its way. The phone and the page both show a Play as soon as it is
      // pressed, so one still on its way counts as playing: pressed again, it is a Pause.
      if (zone && op === "playpause") {
        const first = current.get(zone.zone_id);
        const playing = first && (first.op === "play" || STOPS.has(first.op)) ? first.op === "play"
          : zone.state === "playing" || zone.state === "loading";
        op = playing ? "pause" : "play";
      }
      if (STOPS.has(op) || op === "next" || op === "previous") d.paused?.(zone ? zone.zone_id : id);
      if (!zone) return transport.control(id, op, cb);
      ask(zone, op, why, cb, op === "play" && fix ? { fix } : {});
    },
    /** @param {string} id @param {string} how @param {number} seconds @param {Done} cb @param {Reason} [why] */
    seek(id, how, seconds, cb, why = "web") {
      const zone = phoneZone(id);
      if (!zone) return transport.seek(id, how, seconds, cb);
      ask(zone, "seek", why, cb, { how, seconds });
    },
    /** What Roon shows, every time it changes. @param {any} zone */
    observe(zone) {
      const c = current.get(zone.zone_id);
      if (zone.state === "playing") starting.delete(zone.zone_id);
      if (c?.guard) return enforce(c);
      if (!c || c.op !== "play" || c.correcting || c.shown) return;
      if (zone.state === "loading") { c.loading = true; return; }
      if (zone.state === "playing") {
        c.shown = true;
        log(named(c) + ": playing after " + took(c));
      } else if (!c.loading) return;   // as it was when asked: still opening
      c.loading = false;
      // Playing, or Roon gave the opening up: either way the next Play is a new one.
      if (c.answered) release(c);
    },
    /** Something new is put on a phone's zone: nothing asked for the old queue may follow it.
     * @param {string} id  the zone's, an output's, or the zone's name
     * @returns {string | undefined} the phone's zone, when it is one */
    newQueue(id) {
      const zone = phoneZone(id) || Object.values(d.zones()).find((z) => z?.display_name === id && d.isPhone(z));
      if (!zone) return;
      starting.delete(zone.zone_id);
      takeOver(zone.zone_id, "queue", "a new queue");
      return zone.zone_id;
    },
    /** Every zone is being paused at once, past this owner. */
    pausingAll() {
      for (const zone of new Set([...current.keys(), ...waiting.keys()])) takeOver(zone, "pause", "Pause all");
      for (const zone of Object.values(d.zones())) {
        d.paused?.(zone.zone_id);
        // Nothing to send, but a Play that opens after it is paused as after any other Pause.
        if (!mayStart(zone)) continue;
        const c = make(zone, "pause", "web", [], { answered: true, guard: true });
        log(named(c) + " on " + c.name + " (Pause all): a Play was still on its way");
        current.set(c.zone, c);
        hold(c);
      }
    },
  };
}

module.exports = { createPhoneCommands, SUPERSEDED, HOLD_MS, CORRECT_MS, AUTOMATIC, REASONS };
