package app.rouen.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.os.Handler
import androidx.media3.common.Player

/** Android 15 checks foreground status before granting focus. Media3 takes over once playing. */
internal class PlaybackStart(private val service: Service, private val main: Handler, private val player: () -> Player?) {
    private val expire = Runnable {
        if (player()?.playWhenReady != true) service.stopForeground(Service.STOP_FOREGROUND_REMOVE)
    }

    fun expireWhenIdle() {
        main.removeCallbacks(expire)
        main.postDelayed(expire, 30_000)
    }

    fun promote() {
        if (player()?.isPlaying == true) return
        val manager = service.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel("opening", "Starting playback", NotificationManager.IMPORTANCE_LOW))
        val note = Notification.Builder(service, "opening").setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle("Rouen Playback ready").build()
        runCatching { service.startForeground(1001, note) }
            .onSuccess { expireWhenIdle() }
            .onFailure { AppLog.line("PLAYER", "Unable to enter foreground: $it", anomaly = true) }
    }
}
