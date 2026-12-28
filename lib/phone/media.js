// @ts-check
"use strict";

const { createHash } = require("node:crypto");
const { ZONE_LOOP_MODES } = require("../routes/zone-settings");

/**
 * @typedef {{ transport: Pick<ReturnType<typeof import("./commands").createPhoneCommands>, "seek" | "change_settings">,
 *   settings: (zone: any) => { shuffle: boolean, loop: string },
 *   applyAccepted: (zone: any, patch: Record<string, any>) => void }} PhoneMedia
 */

/** Bind a button press to the displayed song and destination. Position and playback state can change between polls.
 * @param {any} z @param {PhoneMedia} media */
function controlsFor(z, media) {
  const np = z?.now_playing;
  if (!np) return null;
  const lines = np.three_line || {};
  const track = createHash("sha256").update(JSON.stringify([
    z.zone_id, z.outputs?.[0]?.output_id, np.queue_item_id, lines.line1, lines.line2, lines.line3, np.image_key, np.length,
  ])).digest("hex");
  const { shuffle, loop } = media.settings(z);
  return { track, shuffle, loop, seekable: z.is_seek_allowed === true && Number.isFinite(np.length) && np.length > 0 };
}

/** @param {any} z @param {PhoneMedia} media @param {any} body @param {any} res */
function controlMedia(z, media, body, res) {
  const current = controlsFor(z, media);
  if (!current || current.track !== body.track) return res.status(409).json({ error: "Phone zone or track changed." });
  const { op, value } = body;
  /** @param {any} err */
  const done = (err) => err ? res.status(502).json({ error: "Roon refused it." }) : res.json({ ok: true });
  if (op === "seek" && Number.isFinite(value) && value >= 0) {
    if (!current.seekable) return res.status(409).json({ error: "Seeking is unavailable for this track." });
    const seconds = Math.min(Math.round(value), Math.ceil(z.now_playing.length) - 1);
    require("../zone-resume").cancel(z);
    require("./song-clock").clear(z);
    return media.transport.seek(z.zone_id, "absolute", seconds, done, "phone");
  }
  if ((op === "shuffle" && typeof value === "boolean") || (op === "loop" && ZONE_LOOP_MODES.includes(value))) {
    const patch = { [op]: value };
    return media.transport.change_settings(z.zone_id, patch, err => {
      if (!err) media.applyAccepted(z, patch);
      done(err);
    });
  }
  return res.status(400).json({ error: "Invalid media command or value." });
}

module.exports = { controlsFor, controlMedia };
