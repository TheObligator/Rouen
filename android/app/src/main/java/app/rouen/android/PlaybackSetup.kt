package app.rouen.android

import android.app.Activity
import android.app.AlertDialog
import android.content.*
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors

/** Only launch the exact APK offered by this install, including across later UI updates. */
object PlaybackSetup {
    private val work = Executors.newSingleThreadExecutor()
    private fun prefs(c: Context) = c.getSharedPreferences("companion", 0)
    private fun installed(c: Context) = runCatching {
        c.packageManager.getApplicationInfo(PlaybackBridge.PLAYER, 0).takeIf { it.enabled }?.sourceDir
    }.getOrNull()

    private fun digest(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(65536)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return android.util.Base64.encodeToString(md.digest(), android.util.Base64.NO_WRAP)
    }

    @Volatile private var verified: String? = null
    fun trusted(c: Context): Boolean {
        val path = installed(c) ?: return false
        if (verified == path) return true
        val expected = prefs(c).getString("digest", null)
        val actual = runCatching { digest(File(path)) }.getOrNull() ?: return false
        // Also recognize the published t19 APK after a reinstall lost the original pin.
        if (actual != expected && actual != "hLlCEPuPy3vS/tv6iigIGSpeKnwMEoS8Y7O3Jtxyuyg=") {
            val bundled = runCatching { c.assets.open("playback.apk").use { stream ->
                android.util.Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(stream.readBytes()), android.util.Base64.NO_WRAP)
            } }.getOrNull()
            if (actual != bundled) return false
            prefs(c).edit().putString("digest", actual).apply()
        }
        verified = path
        return true
    }

    private fun fallback(c: Context, enabled: Boolean) {
        val pm = c.packageManager
        val state = if (enabled) PackageManager.COMPONENT_ENABLED_STATE_DEFAULT else PackageManager.COMPONENT_ENABLED_STATE_DISABLED
        for (name in listOf(PlayerService::class.java.name, "androidx.media3.session.MediaButtonReceiver", UpdatePlayback::class.java.name)) {
            val component = ComponentName(c, name)
            val desired = if (name == PlayerService::class.java.name) PackageManager.COMPONENT_ENABLED_STATE_DEFAULT else state
            if (pm.getComponentEnabledSetting(component) != desired)
                pm.setComponentEnabledSetting(component, desired, PackageManager.DONT_KILL_APP)
        }
    }

    private fun useBuiltIn(a: Activity) {
        prefs(a).edit().remove("configured").apply()
        PlaybackBridge.remote = false
        fallback(a, true)
        if (!a.isFinishing && !a.isDestroyed) runCatching { a.startService(Intent(a, PlayerService::class.java)) }
            .onFailure { AppLog.line("PLAYER", "Built-in player unavailable: $it", anomaly = true) }
    }

    @Volatile private var sessionFallback = false

    /** Fall back to the built-in player for this session without erasing the user's companion preference. */
    fun fallbackForSession(c: Context) {
        sessionFallback = true
        PlaybackBridge.remote = false
        fallback(c, true)
    }

    fun recoverBuiltIn(c: Context) {
        sessionFallback = false
        select(c, false)
        PlaybackBridge.remote = false
        fallback(c, true)
        work.execute { if (!enabled(c) && trusted(c)) PlaybackBridge.park(c) }
    }

    fun restoreCar(c: Context, done: () -> Unit) {
        if (routed(c)) { fallback(c, false); done(); return }
        fallback(c, true)
        work.execute {
            try {
                if (!enabled(c) && trusted(c)) PlaybackBridge.park(c)
            } finally { done() }
        }
    }

    fun enabled(c: Context) = android.os.Build.VERSION.SDK_INT >= 29 && prefs(c).getBoolean("useCompanion", present(c))

    fun candidate(c: Context) = !sessionFallback && enabled(c) && Prefs.server(c) != null
    fun selected(c: Context) = candidate(c) && trusted(c)

    fun routed(c: Context) = prefs(c).getBoolean("configured", false) && selected(c)

    fun configured(c: Context) {
        prefs(c).edit().putBoolean("configured", true).apply()
        fallback(c, false)
    }

    fun select(c: Context, useCompanion: Boolean) {
        if (useCompanion) sessionFallback = false
        val edit = prefs(c).edit().putBoolean("useCompanion", useCompanion)
        if (!useCompanion) edit.remove("configured")
        edit.apply()
    }

    fun start(a: Activity) {
        if (installed(a) == null) {
            useBuiltIn(a)
            return
        }
        if (sessionFallback && PlayerService.current?.let { !it.local.on && !it.sessionOpen() } != false) {
            sessionFallback = false
        }
        if (!enabled(a)) {
            PlaybackBridge.remote = false
            fallback(a, true)
            work.execute {
                if (trusted(a)) PlaybackBridge.park(a)
                a.runOnUiThread { if (!enabled(a)) useBuiltIn(a) }
            }
            return
        }
        if (PlaybackBridge.remote && routed(a)) {
            refresh(a.applicationContext)
            runCatching { wake(a) }.onFailure { AppLog.line("PLAYER", "Could not wake companion: $it", anomaly = true) }
            return
        }
        val current = PlayerService.current
        if (current != null && (current.local.on || current.sessionOpen())) return
        work.execute {
            val ready = enabled(a) && trusted(a) && PlaybackBridge.sync(a, true)
            a.runOnUiThread {
                if (a.isDestroyed || a.isFinishing || a.isChangingConfigurations) return@runOnUiThread
                if (!enabled(a)) return@runOnUiThread
                if (!ready) {
                    if (!routed(a)) { recoverBuiltIn(a); useBuiltIn(a) }
                    return@runOnUiThread
                }
                val player = PlayerService.current
                if (player != null && (player.local.on || player.sessionOpen())) return@runOnUiThread
                runCatching {
                    // A bound service survives stopService, including its long poll and audio focus.
                    player?.handOff()
                    a.stopService(Intent(a, PlayerService::class.java))
                    wake(a)
                    configured(a)
                    PlaybackBridge.remote = true
                }.onFailure {
                    AppLog.line("PLAYER", "Companion unavailable: $it", anomaly = true)
                    if (!routed(a)) { recoverBuiltIn(a); useBuiltIn(a) }
                }
            }
        }
    }

    fun wake(c: Context) {
        val intent = Intent("app.rouen.android.READY").setClassName(PlaybackBridge.PLAYER, PlayerService::class.java.name)
        check(c.startForegroundService(intent) != null)
    }

    fun refresh(c: Context, visible: Boolean = true) {
        if (PlaybackBridge.remote) work.execute { if (enabled(c) && trusted(c)) PlaybackBridge.sync(c, visible) }
    }

    fun present(c: Context) = installed(c) != null

    // UI and player releases have separate lifetimes. Only request a player
    // replacement for a change the installed playback service actually needs.
    internal fun needsResumeUpdate(installedVersion: Long) = installedVersion < 201001141L

    fun needsResumeUpdate(c: Context) = android.os.Build.VERSION.SDK_INT >= 29 && runCatching {
        needsResumeUpdate(c.packageManager.getPackageInfo(PlaybackBridge.PLAYER, 0).longVersionCode)
    }.getOrDefault(false)

    internal fun statusPayload(installed: Boolean, version: String?, available: Boolean, bundled: String, enabled: Boolean): String =
        org.json.JSONObject()
            .put("installed", installed)
            .put("version", version ?: org.json.JSONObject.NULL)
            .put("available", available)
            .put("bundled", bundled)
            .put("enabled", enabled)
            .toString()

    fun statusJson(c: Context): String {
        val info = if (android.os.Build.VERSION.SDK_INT >= 29) runCatching {
            c.packageManager.getPackageInfo(PlaybackBridge.PLAYER, 0)
        }.getOrNull() else null
        val installed = info != null
        val available = installed && needsResumeUpdate(info!!.longVersionCode)
        return statusPayload(installed, info?.versionName, available, BuildConfig.VERSION_NAME, enabled(c))
    }

    /** Offer a bundled companion update once per app version when opening Rouen, or resume after permission grant. */
    fun offerUpdateIfNeeded(a: Activity) {
        if (a.isFinishing || a.isDestroyed) return
        val p = prefs(a)
        if (p.getBoolean("permission", false)) {
            offer(a)
            return
        }
        if (!needsResumeUpdate(a)) return
        val code = BuildConfig.VERSION_CODE.toLong()
        if (p.getLong("promptedCode", 0L) >= code) return
        p.edit().putLong("promptedCode", code).apply()
        offer(a, manual = true)
    }

    fun offer(a: Activity, manual: Boolean = false) {
        val updating = needsResumeUpdate(a)
        if ((!updating && installed(a) != null) || a.isFinishing || a.isDestroyed) return
        val p = prefs(a)
        if (p.getBoolean("permission", false)) {
            p.edit().remove("permission").apply()
            if (a.packageManager.canRequestPackageInstalls()) install(a)
            return
        }
        if (!manual) return
        AlertDialog.Builder(a).setTitle(if (updating) "Update Rouen Playback" else "Keep music playing during updates")
            .setMessage(if (updating) "Update the player for uninterrupted streaming, byte-accurate reconnects, and smoother transitions. Updating the player stops any music playing now."
                else "Install Rouen Playback to run your queue separately. Android may ask you to allow installs from Rouen. Playback has no launcher icon.")
            .setPositiveButton(if (updating) "Update" else "Install") { _, _ ->
                if (!updating) select(a, true)
                if (a.packageManager.canRequestPackageInstalls()) install(a)
                else {
                    p.edit().putBoolean("permission", true).apply()
                    runCatching {
                        a.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${a.packageName}")))
                    }.onFailure { failed(a, it) }
                }
            }.setNegativeButton("Skip", null).show()
    }

    private fun install(a: Activity) {
        work.execute {
            runCatching {
                val file = File(a.cacheDir, "updates/playback.apk")
                file.parentFile!!.mkdirs()
                a.assets.open("playback.apk").use { input -> file.outputStream().use { input.copyTo(it) } }
                // A cancelled replacement must leave the existing companion trusted.
                // trusted() recognizes the new APK by its bundled digest after install.
                if (!present(a)) check(prefs(a).edit().putString("digest", digest(file)).commit())
                val uri = FileProvider.getUriForFile(a, a.packageName + ".files", file)
                a.runOnUiThread {
                    if (!a.isFinishing && !a.isDestroyed) runCatching {
                        a.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
                    }.onFailure { failed(a, it) }
                }
            }.onFailure { failed(a, it) }
        }
    }

    private fun failed(a: Activity, error: Throwable) {
        if (!present(a)) select(a, false)
        AppLog.line("PLAYER", "Companion setup failed: $error", anomaly = true)
    }
}


// The t19 component overrides survive APK replacement. Repair them before a cold car bind.
class RestoreCarService : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        val pending = goAsync()
        PlaybackSetup.restoreCar(context.applicationContext) { pending.finish() }
    }
}
