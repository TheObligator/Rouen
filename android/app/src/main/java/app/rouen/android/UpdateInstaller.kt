package app.rouen.android

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Parcel
import android.os.ParcelFileDescriptor
import rikka.shizuku.Shizuku
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/** Main app only. The WebView can request access, never specify what gets installed. */
internal object UpdateInstaller {
    private const val REQUEST = 5701
    private val main by lazy { Handler(Looper.getMainLooper()) }
    private var pending: Runnable? = null
    private fun clearRequest() {
        pending?.let { main.removeCallbacks(it) }
        pending = null
    }
    @Volatile private var connected = false

    fun start(c: Context) {
        if (PlaybackBridge.standalone) return
        Shizuku.addRequestPermissionResultListener { code, _ ->
            if (code == REQUEST) {
                clearRequest()
                changed(c)
            }
        }
        Shizuku.addBinderDeadListener {
            connected = false
            clearRequest()
            AppUpdate.changed?.invoke()
        }
        Shizuku.addBinderReceivedListenerSticky {
            connected = runCatching { Shizuku.getVersion() >= 13 }.getOrDefault(false)
            if (connected) changed(c)
        }
    }

    private fun changed(c: Context) {
        val granted = authorized()
        if (connected) c.getSharedPreferences("installer", Context.MODE_PRIVATE)
            .edit().putBoolean("granted", granted).apply()
        AppUpdate.changed?.invoke()
        if (granted) PlaybackInstaller.installerConnected(c)
    }

    fun authorized() = connected && runCatching {
        Shizuku.pingBinder() && Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
    }.getOrDefault(false)

    fun method() = when {
        authorized() -> "shizuku"
        connected -> "permission"
        else -> "android"
    }

    // Previous authorization is a reason to retry, never permission to install.
    fun awaitingConnection(c: Context): Boolean {
        val p = c.getSharedPreferences("installer", Context.MODE_PRIVATE)
        return !connected && p.getBoolean("granted", p.getBoolean("asked", false))
    }

    /** Only the explicit Updates & Logging button may ask for Shizuku access. */
    fun request(a: Activity) {
        if (!connected || authorized() || pending != null || a.isFinishing || a.isDestroyed) return
        val c = a.applicationContext
        runCatching {
            val timeout = Runnable { clearRequest(); changed(c) }
            pending = timeout
            main.postDelayed(timeout, 60_000)
            Shizuku.requestPermission(REQUEST)
        }.onFailure {
            clearRequest()
            AppLog.line("UPDATE", "Shizuku unavailable. Using Android installer.")
        }
    }

    enum class Result { UNAVAILABLE, DEFERRED, INSTALLED, FAILED, UNKNOWN }

    /** Serialize both callers. Only a failure before submission can fall through to another installer. */
    @Synchronized fun install(c: Context, apk: File, player: Boolean, ready: () -> Boolean): Result {
        if (!authorized()) return Result.UNAVAILABLE
        val args = Shizuku.UserServiceArgs(ComponentName(c, RouenInstallService::class.java))
            .daemon(false).processNameSuffix("installer").version(BuildConfig.VERSION_CODE)
        val connectedService = CompletableFuture<IBinder>()
        val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, service: IBinder) { connectedService.complete(service) }
            override fun onServiceDisconnected(name: ComponentName) { connectedService.cancel(false) }
        }
        var submitted = false
        try {
            Shizuku.bindUserService(args, connection)
            val service = connectedService.get(8, TimeUnit.SECONDS)
            if (!authorized() || !service.isBinderAlive) return Result.UNAVAILABLE
            if (!ready()) return Result.DEFERRED
            AppLog.line("UPDATE", "Installing " + (if (player) "Rouen Playback" else "Rouen") + " via Shizuku")
            submitted = true
            return send(service, apk, player)
        } catch (e: Exception) {
            AppLog.line("UPDATE", "Shizuku install interrupted (${e.javaClass.simpleName})", anomaly = true)
            return if (submitted) Result.UNKNOWN else Result.UNAVAILABLE
        } finally {
            runCatching { Shizuku.unbindUserService(args, connection, true) }
        }
    }

    // A pipe works across Android sandbox boundaries without sharing the private cache path.
    internal fun send(service: IBinder, apk: File, player: Boolean): Result {
        val (read, write) = ParcelFileDescriptor.createPipe()
        read.use {
            val length = apk.length()
            val copy = CompletableFuture.runAsync {
                ParcelFileDescriptor.AutoCloseOutputStream(write).use { output ->
                    apk.inputStream().use { input -> check(input.copyTo(output, 65536) == length) }
                }
            }
            val result = CompletableFuture.supplyAsync {
                val data = Parcel.obtain()
                val reply = Parcel.obtain()
                try {
                    data.writeInterfaceToken(RouenInstallService.TOKEN)
                    data.writeInt(if (player) 1 else 0)
                    data.writeLong(length)
                    read.writeToParcel(data, 0)
                    check(service.transact(IBinder.FIRST_CALL_TRANSACTION, data, reply, 0))
                    reply.readException()
                    reply.readInt() == 1
                } finally {
                    data.recycle()
                    reply.recycle()
                }
            }
            if (!result.get(120, TimeUnit.SECONDS)) return Result.FAILED
            copy.get(5, TimeUnit.SECONDS)
            return Result.INSTALLED
        }
    }
}
