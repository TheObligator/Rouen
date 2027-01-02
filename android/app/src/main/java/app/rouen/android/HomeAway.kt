package app.rouen.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import android.widget.Toast
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors

/**
 * The queue follows the phone, home and away (dev/design/queue-transfer.md §2.5, 2.0.9-t12; the owner, 2026-12-12:
 * "Yes, build it that way"), after Mandarin's HomeAway.kt (its item 570). The rules are [Handover]'s; this asks.
 *
 * It follows [Away]'s way to Rouen. Leaving home, if the phone was seen at home in the last 10 minutes, Rouen's server is
 * asked to put the last zone's queue on this phone's Roon zone, paused; coming home, to give that queue to the home
 * zone, paused, and a home zone that is playing is said in a toast. The first way decided in a run is only noted, so an
 * app opened already away takes nothing. Started by the player service, so it works with the screen off.
 *
 * Android may close the app between the trip and the door. So a trip is kept ([Prefs.awayAt]) until Rouen has answered
 * for its queue: an app next opened at home asks then, and one Rouen didn't answer asks again each minute (2.1.1-t90).
 * And Android is asked to wake the closed app on the next Wi-Fi ([HomeJob], 2.1.1-t91).
 */
object HomeAway {
    /** How often, while at home, the time last seen at home is noted. */
    private const val TICK_MS = 60_000L
    private const val TIMEOUT_MS = 30_000
    private val main = Handler(Looper.getMainLooper())
    private val work = Executors.newSingleThreadExecutor { r -> Thread(r, "home-away").apply { isDaemon = true } }
    @Volatile private var app: Context? = null
    /** The way last decided: home (true), away (false), none yet this run (null). Main thread. */
    private var last: Boolean? = null
    /** When the phone was last seen at home (0: not this run). */
    @Volatile private var homeAt = 0L
    /** Moves on at each crossing, so asking for one stops when the phone crosses back. */
    @Volatile private var trip = 0
    /** Nothing saw the phone arrive, or Rouen has been asked before: the server lets newer listening stand. Main thread. */
    private var late = false
    /** The following of the network ([Away.follows]) the way last decided belongs to. Main thread. */
    private var followed = 0
    /** Asking for the queue to go home now. Main thread. */
    private var arriving = false

    /** Follow the way from now on (main thread; again is harmless). */
    fun start(c: Context) {
        if (app != null) return
        app = c.applicationContext
        Away.listen { a -> heard(a) }
        Away.active(c)?.let { heard(it) }
        main.postDelayed(tick, TICK_MS)
        // The screen coming on is the phone picked up: still at home then counts, though the minute's tick slept with it.
        val f = IntentFilter(Intent.ACTION_SCREEN_ON)
        val a = c.applicationContext
        if (Build.VERSION.SDK_INT >= 33) a.registerReceiver(screenOn, f, Context.RECEIVER_NOT_EXPORTED) else a.registerReceiver(screenOn, f)
    }

    /**
     * Still at home, or still away, noted from a way that has settled ([Away.settled]): a phone left asleep at home
     * overnight and woken away takes nothing, and one woken away still showing home until its new look settles is not
     * counted at home. At home with a trip not yet settled, its queue is asked for again.
     */
    private fun still() {
        val c = app ?: return
        // The player stopped: the way stands where it was then, and says nothing of now.
        if (!Away.following()) return
        val home = Away.settled(c)?.let { Handover.homeOf(it.kind, it.reach, it.onLan) } ?: return
        val now = System.currentTimeMillis()
        if (!home) return Prefs.setAwayAt(c, now)
        homeAt = now
        if (last == true && Handover.owed(Prefs.awayAt(c), now)) arrive(c)
    }

    /** Every minute while the phone is awake. */
    private val tick = object : Runnable {
        override fun run() {
            still()
            main.postDelayed(this, TICK_MS)
        }
    }

    private val screenOn = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = still()
    }

    /** A way decided (main thread). */
    private fun heard(a: Away.Active) {
        val c = app ?: return
        val home = Handover.homeOf(a.kind, a.reach, a.onLan) ?: return
        val now = System.currentTimeMillis()
        // The player stopped while away and started again: what came between was not seen, as if the app had been closed.
        if (followed != Away.follows && last == false) last = null
        followed = Away.follows
        val crossing = Handover.crossing(last, home, Handover.owed(Prefs.awayAt(c), now))
        if (crossing == Handover.Crossing.ARRIVING) late = last == null
        last = home
        if (!home) {
            Prefs.setAwayAt(c, now)
            HomeJob.watch(c, fresh = crossing == Handover.Crossing.LEAVING || !Away.onWifi(c))
        }
        when (crossing) {
            Handover.Crossing.LEAVING -> {
                val n = ++trip
                if (Handover.leaving(homeAt, now)) work.execute { ask(c, true, n, false) }
                else AppLog.line("AWAY", "away, but not just from home: no zone's queue taken")
            }
            Handover.Crossing.ARRIVING -> {
                ++trip
                if (late) AppLog.line("PHONE", "home: back from a trip the app was closed on")
                arrive(c)
            }
            Handover.Crossing.NONE -> {}
        }
        if (home) homeAt = now
    }

    /** Ask for the phone's queue to go home, once at a time (main thread). What settles it ends the trip. */
    private fun arrive(c: Context) {
        if (arriving) return
        arriving = true
        val n = trip
        val unseen = late
        work.execute {
            val settled = ask(c, false, n, unseen)
            main.post {
                arriving = false
                if (n == trip) { if (settled) Prefs.setAwayAt(c, 0) else late = true }
                else if (last == true) arrive(c)   // away and home again meanwhile: that arrival's turn
            }
        }
    }

    /** Ask on the way in use at each try, until the phone crosses back ([work] thread). */
    private fun ask(c: Context, leaving: Boolean, n: Int, late: Boolean): Boolean =
        tell(c, leaving, late, join = false, going = { n == trip }) { Away.active(c)?.takeIf { it.reach == Way.Reach.YES }?.base }

    /**
     * Ask the server, where [base] finds it at each try, until it answers or [going] says no. True when the answer
     * settles it ([Handover.settles]). [late]: an arrival nobody saw, which the server takes with care. [join]: no player
     * runs here, so Rouen joins Roon for this phone.
     */
    internal fun tell(c: Context, leaving: Boolean, late: Boolean, join: Boolean, going: () -> Boolean, base: () -> String?): Boolean {
        val path = if (leaving) Handover.TAKE else Handover.GIVE
        val cat = if (leaving) "AWAY" else "PHONE"
        val tries = if (leaving) Handover.LEAVE_TRIES else Handover.ARRIVE_TRIES
        val body = JSONObject().put("device_id", Prefs.deviceId(c))
        if (late) body.put("late", true).put("away_ms", maxOf(0, System.currentTimeMillis() - Prefs.awayAt(c)))
        if (join) body.put("join", JSONObject().put("name", Prefs.name(c)).put("quality", Prefs.helloQuality(c, Way.Kind.HOME, true)))
        for (i in 0 until tries) {
            if (!going()) return false
            val at = base()
            val r = if (at == null) null else try {
                Api(at, CookieManager.getInstance(), PageRelay.loginBase(at)).post(path, body, TIMEOUT_MS)
            } catch (e: IOException) {
                null   // not reached this time: asked again below, and said if it never is
            }
            // Nowhere to give it yet (the PC still off): five seconds won't change that.
            if (r?.code == 503 && r.json()?.optBoolean("later") == true) return false
            when (Handover.next(r?.code)) {
                Handover.Next.DONE -> {
                    val j = r?.json()
                    val moved = j?.optBoolean("moved") == true
                    val waits = j?.optBoolean("pending") == true
                    AppLog.line(cat, Handover.said(leaving, moved, j?.optString("name").orEmpty(), j?.optString("why").orEmpty(), waits))
                    trace(leaving, if (moved) "moved" else if (waits) "waits for the home zone" else "nothing moved")
                    return true
                }
                Handover.Next.STOP -> {
                    val err = r?.json()?.optString("error").orEmpty()
                    AppLog.line(cat, (if (leaving) "away: no zone's queue taken: " else "home: the phone's queue stayed on it: ") + err)
                    trace(leaving, "stayed, HTTP ${r?.code}")
                    if (!leaving && r?.code == 409) main.post { Toast.makeText(c, Handover.stayed(err), Toast.LENGTH_LONG).show() }
                    return Handover.settles(r?.code)
                }
                Handover.Next.AGAIN -> if (i < tries - 1) Thread.sleep(Handover.AGAIN_MS)
            }
        }
        AppLog.line(cat, if (leaving) "away: Rouen wasn't reached to take a zone's queue" else "home: Rouen wasn't reached to give it the phone's queue", anomaly = true)
        trace(leaving, "no answer")
        return false
    }

    /** The outcome without names, for the log the phone shares: the lines above stay in the Playback app's own. */
    private fun trace(leaving: Boolean, what: String) {
        if (PlaybackBridge.standalone) ResumeTrace.record((if (leaving) "Left home" else "Came home") + ", queue: " + what)
    }
}
