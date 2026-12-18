package app.rouen.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import androidx.media3.common.Player

/** Only the system package replacement broadcast can arm a restart. */
class UpdatePlayback : BroadcastReceiver() {
    companion object {
        private fun store(c: Context) = c.getSharedPreferences("update-playback", Context.MODE_PRIVATE)
        private var pending: Runnable? = null
        internal fun handle() = pending?.also { pending = null }?.run()

        internal fun fresh(age: Long, wallAge: Long, sameServer: Boolean) =
            sameServer && age in 0..30000L && wallAge in 0..30000L

        internal fun clear(c: Context) = store(c).edit().clear().apply()
    }

    private var active = false
    private var timeline: Any? = null
    private var last = 0L

    internal fun record(service: PlayerService, p: Player, remote: Boolean) {
        val local = service.local.on
        if ((!remote && !local) || !p.playWhenReady || p.playbackSuppressionReason != 0 ||
            (p.playbackState != Player.STATE_READY && p.playbackState != Player.STATE_BUFFERING)) {
            if (active) clear(service)
            active = false
            timeline = null
            return
        }
        val now = SystemClock.elapsedRealtime()
        val changed = timeline !== p.currentTimeline
        val prefs = store(service)
        val index = p.currentMediaItemIndex
        if (active && !changed && now - last < 2000 && prefs.getInt("index", -1) == index &&
            kotlin.math.abs(p.currentPosition - prefs.getLong("position", 0)) < 2500) return
        val edit = prefs.edit()
        if (changed || !active) edit.putString("queue", if (local) service.local.checkpoint(p) else null)
        edit.putLong("time", now).putLong("wall", System.currentTimeMillis())
            .putString("server", Prefs.server(service)).putInt("index", index)
            .putLong("position", p.currentPosition).apply()
        timeline = p.currentTimeline
        active = true
        last = now
    }

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED || PlayerService.running) return
        val c = context.applicationContext
        if (PlaybackSetup.selected(c)) { clear(c); return }
        val prefs = store(c)
        val server = Prefs.server(c) ?: return
        val prefsServer = prefs.getString("server", null)
        val time = prefs.getLong("time", -1)
        val wall = prefs.getLong("wall", -1)
        val queue = prefs.getString("queue", null)
        val index = prefs.getInt("index", -1)
        val position = prefs.getLong("position", 0)
        clear(c)
        if (!fresh(SystemClock.elapsedRealtime() - time, System.currentTimeMillis() - wall,
                server == prefsServer)) return
        pending = Runnable {
            val service = PlayerService.current ?: return@Runnable
            val manager = c.getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(NotificationChannel("resume", "Playback recovery", NotificationManager.IMPORTANCE_LOW))
            val note = Notification.Builder(c, "resume").setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle("Resuming Rouen playback").build()
            service.startForeground(1001, note)
            service.recoverPlayback(queue, index, position)
        }
        runCatching { c.startForegroundService(Intent(c, PlayerService::class.java)) }
            .onFailure { pending = null; AppLog.line("PLAYER", "Update restart failed: $it", anomaly = true) }
    }
}
