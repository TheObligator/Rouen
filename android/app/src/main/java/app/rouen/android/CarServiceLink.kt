package app.rouen.android

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Build
import android.os.IBinder
import android.util.Log
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Android Auto remembers Rouen's component. Give it the companion's actual browser
 * binder so the car owns its connection and commands keep the original caller UID.
 * The companion never holds a binding back to the package that gets replaced.
 */
internal class CarServiceLink(private val context: Context) {
    private val connections = mutableListOf<ServiceConnection>()
    private val callbacks = Executors.newSingleThreadExecutor()

    private val verified = callbacks.submit<Boolean> {
        when {
            PlaybackSetup.routed(context) -> true
            !PlaybackSetup.selected(context) -> false
            else -> PlaybackBridge.sync(context, false)
        }
    }

    fun accepts(action: String?) = action in actions

    fun connect(action: String?): IBinder? {
        if (Build.VERSION.SDK_INT < 29 || !accepts(action)) return null
        // The car can be the first caller after installation or an upgrade from the built-in player.
        val deadline = android.os.SystemClock.elapsedRealtime() + 3000L
        if (runCatching { verified.get(3, TimeUnit.SECONDS) }.getOrNull() != true) return null
        if (!PlaybackSetup.verifiedCandidate(context)) return null
        if (!PlaybackSetup.isConfigured(context)) PlaybackSetup.configured(context)
        val ready = CountDownLatch(1)
        var result: IBinder? = null
        val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, service: IBinder) {
                result = service
                ready.countDown()
            }
            override fun onNullBinding(name: ComponentName) = ready.countDown()
            override fun onBindingDied(name: ComponentName) = ready.countDown()
            override fun onServiceDisconnected(name: ComponentName) = ready.countDown()
        }
        val intent = Intent(action).setClassName(PlaybackBridge.PLAYER, PlayerService::class.java.name)
        // onBind must return a binder synchronously. The callback must never queue
        // on this same main thread. Bound the wait and fall back on a failed bind.
        return runCatching {
            if (!context.bindService(intent, Context.BIND_AUTO_CREATE, callbacks, connection)) return null
            connections.add(connection)
            val ok = ready.await(deadline - android.os.SystemClock.elapsedRealtime(), TimeUnit.MILLISECONDS)
            AppLog.line("CAR", "Companion bind took ${android.os.SystemClock.elapsedRealtime() - deadline + 3000} ms")
            if (ok) result?.takeIf { it.isBinderAlive } else null
        }.onFailure { Log.w("RouenCar", "Companion bind failed", it) }.getOrNull()
    }

    fun close() {
        connections.forEach { context.unbindService(it) }
        connections.clear()
        callbacks.shutdown()
    }

    companion object {
        private val actions = setOf("android.media.browse.MediaBrowserService",
            "androidx.media3.session.MediaLibraryService", "androidx.media3.session.MediaSessionService")
    }
}
