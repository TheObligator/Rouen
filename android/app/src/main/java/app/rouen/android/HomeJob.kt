package app.rouen.android

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.PersistableBundle
import android.util.Log
import java.io.IOException
import java.net.InetAddress

/**
 * The phone's queue home with the app closed (dev/design/queue-transfer.md §2.5, 2.1.1-t91; the owner, 2027-01-01: "yes,
 * try the wifi option"). The player stops itself after 15 idle minutes and Android then clears the app away, so nothing
 * of Rouen runs at the door. Android keeps this job for it: once the phone is away, to be run when it is next on Wi-Fi.
 *
 * It starts no player. On Rouen's own network it asks for the queue to go home, as an arrival nobody saw ([HomeAway]),
 * and Rouen joins Roon for the phone meanwhile (`join`). On any other Wi-Fi it looks again later ([Handover.wifiAgainMs]).
 */
class HomeJob : JobService() {
    companion object {
        private const val TAG = "HomeJob"
        private const val JOB = 9151
        /** How often this trip's queue was asked for at home without an answer about it. */
        private const val ASKED = "asked"

        /**
         * The phone is away: wake at the next Wi-Fi. [fresh]: it has just left, or is on no Wi-Fi now, so that the next may
         * be home: at once then, in place of a later look left by another Wi-Fi. Else a job waiting already is kept.
         */
        fun watch(c: Context, fresh: Boolean) {
            val s = c.getSystemService(JobScheduler::class.java) ?: return
            if (fresh || s.getPendingJob(JOB) == null) schedule(c, null)
        }

        /** [asked]: looked already, and not again at once ([Handover.wifiAgainMs]); null: at the next Wi-Fi. */
        private fun schedule(c: Context, asked: Int?) {
            val s = c.getSystemService(JobScheduler::class.java) ?: return
            fun put(expedited: Boolean): Boolean = runCatching {
                val b = JobInfo.Builder(JOB, ComponentName(c, HomeJob::class.java))
                // With a VPN up, the app's network is the VPN over Wi-Fi, which a request shuts out unless told.
                if (Build.VERSION.SDK_INT >= 28) b.setRequiredNetwork(
                    NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                        .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                        .addCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED).build()
                ) else b.setRequiredNetworkType(JobInfo.NETWORK_TYPE_UNMETERED)
                if (asked != null) b.setMinimumLatency(Handover.wifiAgainMs(asked))
                    .setExtras(PersistableBundle().apply { putInt(ASKED, asked) })
                // Run at once though the phone sleeps in a pocket, while Android allows it.
                else if (expedited && Build.VERSION.SDK_INT >= 31) b.setExpedited(true)
                s.schedule(b.build()) == JobScheduler.RESULT_SUCCESS
            }.onFailure { Log.w(TAG, "not scheduled", it) }.getOrDefault(false)
            if (!put(true) && !put(false)) ResumeTrace.record("Android refused to wake Rouen at home")
        }
    }

    /** The run in hand, or null once it ended or Android stopped it. */
    @Volatile private var running: JobParameters? = null

    override fun onStartJob(params: JobParameters): Boolean {
        running = params
        Thread({
            val asked = params.extras.getInt(ASKED)
            val again = try { look(asked) { running === params } } catch (e: RuntimeException) { Log.w(TAG, "failed", e); asked }
            // Stopped by Android (the Wi-Fi went): it runs the job again itself.
            if (running === params) {
                running = null
                jobFinished(params, false)
                if (again != null) schedule(applicationContext, again)
            }
        }, "home-job").start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean { running = null; return true }

    /** What [schedule] takes for the next look, or null when there is nothing more to do. */
    private fun look(asked: Int, going: () -> Boolean): Int? {
        val c = applicationContext
        val step = Handover.wake(Handover.owed(Prefs.awayAt(c), System.currentTimeMillis()), playerRuns()) { atHome(c) }
        Log.i(TAG, "on Wi-Fi: ${step.name.lowercase()}")
        if (step != Handover.Wake.ASK) return if (step == Handover.Wake.LATER) asked else null
        ResumeTrace.record("Woken by Wi-Fi at home")
        val server = Prefs.server(c) ?: return null
        val away = Prefs.awayAt(c)
        // The player started meanwhile (Rouen opened, the car): its own arrival asks.
        val settled = HomeAway.tell(c, leaving = false, late = true, join = true, going = { going() && !playerRuns() }) { Prefs.base(server) }
        if (settled && Prefs.awayAt(c) == away) Prefs.setAwayAt(c, 0)
        return if (settled) null else asked + 1
    }

    /** The player runs and follows the network: [HomeAway] sees the phone arrive. */
    private fun playerRuns() = PlayerService.current != null

    /**
     * On the server's own network, and Rouen answers there. A server known by name is looked up: nobody is watching, and
     * a name may answer from anywhere (a tailnet's, over a cafe's Wi-Fi).
     */
    private fun atHome(c: Context): Boolean {
        val server = Prefs.server(c) ?: return false
        val at = try { InetAddress.getAllByName(server.substringBeforeLast(':')).mapNotNull { it.hostAddress } } catch (e: IOException) {
            return false   // a name this network doesn't know: not home
        }
        val mine = Finder.interfaceV4s()
        if (at.none { Way.sameSubnet(it, mine) == true }) return false
        return Finder.isRouen(server, 3000, 3000) || run { Thread.sleep(Handover.AGAIN_MS); Finder.isRouen(server, 3000, 3000) }
    }
}
