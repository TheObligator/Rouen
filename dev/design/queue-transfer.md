# Moving the queue between zones

Status: §1 built in 2.0.9-t9. §2 built in 2.0.9-t12 (the owner, 2026-12-12: "Yes, build it that way"). §3 built in
2.1.1-t86. Coming home with the app closed: 2.1.1-t90, and as you arrive: 2.1.1-t91 (the owner, 2027-01-01: "yes, try the
wifi option").

The owner (2026-12-11), item 2 of the list before the next release to `main`:

> Auto queue transfer, as in Mandarin

Mandarin has two kinds of move. One is by hand: choose another room, and the remote offers to bring the music along.
The other is automatic: Mandarin's "Transfer Queue" (its bug list item 570), where the queue follows the phone as it
leaves or reaches home Wi-Fi. Rouen has only the first, and it says nothing once you answer.

## 1. By hand: say where the music went (built, 2.0.9-t9)

Choosing another zone, in the top bar's list or either zone picker, switches the remote to it at once, as
before. If the zone left behind is playing an album, the remote asks "Move what's playing in A to B?". On Yes it asks the
server (`POST /api/transfer-zone`, Roon's `transfer_zone`). Then, as Mandarin does:

| What happened | What the remote says |
|---|---|
| Moved | "Moved to B" |
| The server refused | its reason, or "Couldn't move the music" when it gives none, as an error toast |
| No answer | "Couldn't reach the server to move the music", as an error toast |

Either way the zones are read again. Before 2.0.9-t9 a refusal went only to the browser's console. A reason that read
like "nothing is queued" was not even written there.

The offer is `public/zone-move.js` (`RouenZoneMove.offer`), moved out of `app.js`'s zone switch.

## 2. Automatic: the queue follows the phone (built, 2.0.9-t12)

The owner, 2026-12-12, on the proposal below: "Yes, build it that way".

In Rouen the phone is a Roon zone of its own, "Rouen <phone>" (`android-app.md` §4.23). So the move is Roon's own
`transfer_zone`, between a home zone and the phone's zone, in either direction. Nothing has to rebuild the queue, which
Mandarin must do.

### 2.1 The settings

**Settings → Audio Devices**, under the device cards and a divider, with no title of their own, as Mandarin lays them
out (`public/transfer-prefs.js`):

| Setting | Default | On | Off |
|---|---|---|---|
| **Transfer Queue (last playing zone)** | on | "Leaving home, its queue waits on this phone for Play." | "Off: leaving home takes no zone's queue." |
| **Away from Home Transfer Queue** | on | "Home again, the queue waits in the home zone for Play." | "Off: home again, this phone stops and keeps its queue." |
| **Default Home Zone** | Last playing zone | a list: "Last playing zone", then every zone that is not a phone's | (dimmed while Away from Home Transfer Queue is off) |

Under the Default Home Zone: "If that zone is playing, the queue stays on This phone." Each of the first two has an ⓘ
saying how a queue follows you. A change is saved on the server at once and put back if refused.

They are the server's, so the page and every phone share them: `settings.json` key `transferQueue`
(`{ out, in, homeZone }`), read and written at `GET`/`POST /api/settings/transfer`. Backups carry them in the settings
part, which takes every key not denied. `homeZone` is a zone id of this Core. When that zone is offline, Rouen
waits for it to return and the list still shows its id so the setting can be changed.

### 2.2 The last zone that played

The server looks at Roon's zones every 5 seconds (`lib/phone/handover.js`). The last zone is the one that most recently
began playing, among zones that are not a phone's (a zone whose name, or one of whose outputs' names, is a known phone's
Roon name, as the phone's own zone is found; a home zone grouped with a phone is the phone's). It is kept while it
pauses or stops, and forgotten if it leaves Roon. It lives in memory: after a restart, until a zone plays, it is any
zone that is paused with something on it.

If the last listening for this profile was on a home zone that went offline, offer its saved queue
for 24 hours while outgoing transfer is enabled. Capture the reported remaining queue, including
queues longer than 40 tracks. Otherwise keep the phone’s own saved session, which has no time limit.

Only Play restores a preview. The phone must be empty or still hold its older, unchanged session
paused or stopped. Check the track, position and count, then read and verify the entire occupied
queue on Play. Refuse a changed, unknown or grouped phone, a pending transfer or a returning source.
This recovery from a saved queue is separate from moving a live zone with `/api/phone/take` below.

**The phone's own queue is asked of Roon first (2.1.1-t88).** When a phone rejoins, Roon says its zone is stopped with
nothing queued, then loads the queue it kept and doesn't say so: 234 of 242 rejoins in the owner's logs (December
2026). So a phone that looks empty may hold everything. Play on the phone's own session is first sent to Roon as a
plain Play, once the phone has been in Roon for 1.5 seconds. Rouen waits 6.5 seconds for it to play, or 8 when the
album isn't in the library. Any sign of a queue by then (a song, a count, any state but stopped) and what Roon holds
is never replaced by Rouen's copy; if it is only paused, the phone is told Play failed and shows it paused. Only when
nothing shows, or Roon refuses, is the queue rebuilt from the library. A Pause, a skip or other music chosen meanwhile
stands, and nothing is rebuilt. A newer home session is still built at once.

**Only a session that can be started is offered (2.1.1-t87).** A saved session is started from the library, so one on
an album that isn't in it (streamed, as radio's discoveries are) is not offered from the home zone to the phone, nor
in Recently played. Until the library has been read, nothing is known to be missing from it, and the session is
offered. If a restore asked for by the phone's Play is refused for any other reason, the home session is not offered
to a phone again until that home zone plays; it stays in Recently played. A Pause is not a refusal. In each case Play
goes to the phone's own queue, which Roon still holds. An empty phone is still offered its own last session: Roon is
asked for its queue first, as above. On 2026-12-31 the phone was offered such a session from an offline PC, and four
Plays in a row were refused, with no reason shown or logged. Each refusal is now logged as `[continue] a saved session
not started: …`.

**The same for a move (2.1.1-t90).** Leaving home and coming home ask what the phone holds too, often in the second it
rejoins. A phone that looks empty is looked at for 3 seconds before it is taken for empty, and Roon's zones are read
afresh after the first second and at the end (`lib/phone/kept-queue.js`). Roon's logs of 16 December to 1 January have 257 rejoins: 248
were announced as stopped with nothing queued. Rouen's own connection to the server, and a fresh read, showed the queue.
All 5 queues moved while Roon had announced nothing else arrived whole, one of them a second after the phone rejoined.

### 2.3 Leaving home: `POST /api/phone/take { device_id }`

Answered `{ moved: true, name }`, `{ none: true, why }`, or an error:

1. Transfer Queue off: `{ none, why }`.
2. The phone's zone not in Roon yet: **503**. It joins Roon a few seconds after the phone's way in comes up through
   Tailscale, so the app asks again.
3. The phone's zone playing, loading or holding a queue (including paused): `{ none, why }`. What it plays is not replaced.
4. No last zone, or nothing on it: `{ none, why }`.
5. Otherwise the last zone is paused if it plays, its queue moved to the phone's zone with `transfer_zone`, and the
   phone's zone paused, at once and again 1.5 s later (Roon may start it as the move lands). Held there, paused.

### 2.4 Coming home: `POST /api/phone/give { device_id, late?, away_ms?, join? }`

1. Away from Home Transfer Queue off: the phone's zone is paused, keeping its queue; `{ none, why }`.
2. If the phone is still joining Roon, answer **503** for retry. An empty queue returns `{ none, why }`.
3. Wait up to 24 hours for a configured Default Home Zone or the server's named home output to return.
   Keep the phone paused and allow 30 seconds for its queue to reappear after a reconnect. If no destination is
   configured, use the last zone that played. If there is none, pause the phone and report why.
4. **The home zone is playing:** nothing moves, the phone's zone is paused, and the answer is **409** "B is playing".
   The app shows "B is playing, so your queue stayed on the phone."
5. Otherwise the phone's zone is paused, its queue moved to the home zone, and the home zone paused, at once and again
   1.5 s later. Held there, paused.

Both routes need Rouen's login, as every route does, and a phone that has said hello: one Rouen does not know yet (it
has just restarted, the phone's hello still to come) is answered **503**, so the app asks again. A failure inside
either is answered 500 with its reason. A setting that could not be saved is left as it was, in the store's memory too.

**An arrival nobody saw (`late`, 2.1.1-t90)** may be asked for hours after you came home (§2.5), so it gives way to what
you have done since. The queue stays on the phone, and nothing is paused, when the phone is playing or Play was pressed on
it in the last 10 seconds, or when the same listener has heard more than 60 seconds on other zones since the phone was
last away, `away_ms` ago (`lib/listening`, `heardElsewhere`). What was heard at home before the trip is no reason: its
queue was taken along. Trying the PC for a moment and finding the old queue there is not that:
on 2027-01-01 it was played for one second before the phone was opened.

**A phone whose player isn't running (`join`, 2.1.1-t91).** The phone's zone in Roon is kept by Rouen's server, and Roon
never speaks to the phone itself, so its queue can be moved while the phone sleeps. An app woken at the door (§2.5) sends
`join: { name, quality }`, as hello does, and the server joins Roon for it: 503, asked again 5 s later. A phone already
there is left alone, and the playback worker refuses a join that would displace a live player. The zone leaves again 45 s
later, as for any phone that says nothing, unless it waits for its home zone. Roon is not joined when Away from Home
Transfer Queue is off (`{ none, why }`), nor when no home zone is configured and there is no last zone (§2.2): **503** with
`later: true`, not to be asked again in seconds, since the PC may only be switched on after you come in. A configured
home zone that is off is waited for, as above. Nothing tells Rouen if you leave again meanwhile with the app closed: if the
zone comes back before you open Rouen away, the queue goes to it.

#### When Android disconnects before reporting arrival

Continue listening from an offline PC creates a separate queue on the phone. Wait up to three seconds for
the track to be seekable and retry a definite `SeekNotAllowed` once while the saved track is still active.
Keep the original queue with that phone session for up to 24 hours. If the PC is the configured home output
and returns paused while the phone is offline, rejoin the phone’s software player for up to 30 seconds. Check both live queues against
the saved tracks in order, including each current position. Use the normal paused transfer only when both
match and the phone has advanced. A new phone connection, playback on the PC, a group, a different destination,
an incomplete queue or a disabled return cancels recovery. Never start a saved track to recreate a missing queue.

### 2.5 The app

Rouen for Android starts it (`HomeAway.kt`, the rules in `Handover.kt`), so it works with the screen off, as Mandarin's
does. The player service starts it; it follows `Away`'s way to Rouen.

- **Home or away** is `Way.homeNetwork`, as the page's quality and the zone list use it, and only a way that reaches
  Rouen counts: one still connecting, or not reaching it, decides nothing.
- **A crossing** is a change from the way last decided. The first way decided in a run is only noted: an app opened
  already away takes nothing. The exception is an app opened at home after a trip, next.
- **A trip outlives the app (2.1.1-t90).** While away the app keeps when it was last there, for this server
  (`Prefs.awayAt`). Opened at home within 24 hours of that, it asks for its queue to go home, saying that the arrival is
  `late`. Only an answer about the queue ends the trip: no answer, a 5xx (the phone left again meanwhile, say) or a login still to come (401) does not. Until
  then it asks again every minute the phone is awake at home, and when its screen comes on. Asking again is `late` too, and
  so is an arrival after the player stopped itself on the way (idle for 15 minutes) with its process still there. On 2027-01-01 Android closed
  the app on the way home; it was next opened at home, hours later, and asked for nothing.
- **Woken at the door (2.1.1-t91, `HomeJob.kt`).** The player stops itself after 15 idle minutes and Android then clears the
  app away, so nothing of Rouen runs when you arrive. While away the app leaves Android a job for the next Wi-Fi: an
  expedited one, run though the phone sleeps. Woken, it looks whether this is the server's own network and Rouen answers,
  then asks as a `late` arrival with `join`. It starts no player and shows nothing (a 409's toast only if Android lets a closed app
  show one). On any other Wi-Fi, or with the player running (it sees the arrival itself), it looks again 15 minutes later;
  at home without an answer, after 15 minutes, 30, then every hour; until the trip is settled or a day old. The app can't
  tell one Wi-Fi from another without asking for the phone's location, so it goes by the server's address, looked up if
  it is a name. Android allows no delayed job to be expedited, so a later look may wait while the phone sleeps, until it
  is picked up; the app, seen away on no Wi-Fi, makes the next one immediate again. A VPN is no hindrance. Android forgets the
  job at a restart or a force stop (Samsung's "deep sleeping apps" are one): the queue then waits for Rouen to be opened.
- **Leaving** takes the queue only when the phone was seen at home in the last 10 minutes. While at home, the app notes
  the time every minute the phone is awake and when its screen comes on (picked up), so a phone left asleep at home
  overnight and woken on mobile data takes nothing. It notes it only from a way that has settled (`Away.settled`): a
  phone woken away still shows home until the look its network change asked for has settled, and that is not home.
- **Asking again:** leaving, every 5 seconds for 2 minutes; coming home, every 5 seconds for 30 seconds
  at a time. Only an
  unanswered request or a 5xx is asked again; a 4xx is the answer. A crossing back cancels the asking.
- **Said:** each outcome goes to the app's log, and without names to the log the phone shares, which is all there is of it
  with Rouen Playback installed. A 409 coming home is shown as a toast.

One difference from Mandarin: its **Stop Transfer Zone Playing** switch leaves the home room playing a copy unless it
is on. Roon's `transfer_zone` moves the queue and never copies it, so the zone left behind always stops. Rouen leaves
the switch out.

### Explicit playback during a transfer (2.1.1-t28)

The delayed pause only guards against an automatic start. A newer explicit Play on the
destination supersedes that hold. Continue to protect the source, unrelated zones and
pending transfers back to the home output.

## 3. Random Album Radio's switch (2.1.1-t86)

The owner, 2026-12-29: "Why is random album radio getting toggled off? that should be the default and not get changed by
things".

**What happened.** From 2.1.0 the switch went with the queue: on in the new zone, off in the one left behind. On the
owner's server that took it off a zone 21 times between 2026-12-16 and 2026-12-29. Continue listening usually brought it
back to the phone, but plain Play on the phone did not, so its radio stayed off.

**The rule** (`lib/radio-choice.js`):

- **On for every zone,** new ones included, unless you switched it off there. The zones switched off are what is kept
  (`settings.json` `radioOff`). The older list of zones switched on (`radioZones`) is no longer read, so a zone it had
  lost is on again. Neither goes in a backup: they name this Core's zones.
- **Only you change it,** in Rouen's Settings or on Roon's settings page for the extension. Each change is logged with
  where it came from.
- **A transfer changes neither zone's switch.** Radio goes on in the new zone if it is on there. If Roon Radio is on in
  the new zone and Random Album Radio was running in the old one, Roon Radio is turned off there, as before.
- **The zone left behind starts nothing.** Roon stops it as the queue leaves, which looks like a queue that ran out.
  For 10 seconds after the move its radio does nothing, then the zone is looked at once: something played there
  meanwhile gets its radio, and a stop does not start an album (`lib/radio-gate.js`, `left`).
- **Roon Radio makes it wait.** Both fill the same queue, so only one runs. While Roon Radio is on, Rouen's switch shows
  off and Roon's page says "waiting"; when Roon Radio goes off, Random Album Radio goes on again. Rouen does not turn
  Roon Radio off in a zone by itself, only for a transfer (above) or when you switch Random Album Radio on.
