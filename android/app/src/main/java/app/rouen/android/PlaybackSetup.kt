package app.rouen.android

import android.app.Activity
import android.app.AlertDialog
import android.content.*
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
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
    fun warm(c: Context) {
        // Pin a matching player before the next main-app update, even before server setup.
        if (!PlaybackBridge.standalone) work.execute { if (candidate(c) || !prefs(c).contains("digest")) trusted(c) }
    }

    // SHA-256 of assets/playback.apk in verified releases. A missing pin otherwise
    // prevents even the idle check after the main app replaces its bundled copy.
    internal fun publishedPlayer(digest: String): Boolean = when (digest) {
        "hLlCEPuPy3vS/tv6iigIGSpeKnwMEoS8Y7O3Jtxyuyg=", // t19
        "MALR38qWRJH/EbZs/SSVx6oTiRj7uhYn1zro93fivdI=", // t55
        "cnPuWq4uckjfzcC+cWN+jHtr3ZKG4zLkzoMmEuVkgNA=", // t56
        "myO8l9vXgTOKp7v5O9nzerZU91Ot28/8G2A8jlmeIeU=" -> true // t57
        else -> false
    }

    @Synchronized fun trusted(c: Context): Boolean {
        val path = installed(c) ?: return false
        if (verified == path) return true
        val expected = prefs(c).getString("digest", null)
        val actual = runCatching { digest(File(path)) }.getOrNull() ?: return false
        if (actual != expected && !publishedPlayer(actual)) {
            val bundled = runCatching { c.assets.open("playback.apk").use { stream ->
                android.util.Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(stream.readBytes()), android.util.Base64.NO_WRAP)
            } }.getOrNull()
            if (actual != bundled) return false
        }
        if (actual != expected && !prefs(c).edit().putString("digest", actual).commit()) return false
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

    fun isConfigured(c: Context) = prefs(c).getBoolean("configured", false)
    fun routed(c: Context) = isConfigured(c) && selected(c)

    // Car binding may only reuse a digest checked for this exact package path.
    fun verifiedCandidate(c: Context) = candidate(c) && installed(c)?.let { it == verified } == true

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

    // Keep the installed companion in step even on future UI-only releases.
    internal fun needsResumeUpdate(installedVersion: Long) =
        installedVersion < maxOf(201001159L, BuildConfig.VERSION_CODE.toLong())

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
        val status = statusPayload(installed, info?.versionName, available, BuildConfig.VERSION_NAME, enabled(c))
        return when {
            available -> org.json.JSONObject(status).put("detail", PlaybackInstaller.status(c)).toString()
            info != null && PlaybackInstaller.updatedAutomatically(c, info) ->
                org.json.JSONObject(status).put("automatic", true).toString()
            else -> status
        }
    }

    /** Resuming can finish a manual permission trip, but never opens an update offer. */
    fun onResume(a: Activity) {
        if (a.isFinishing || a.isDestroyed) return
        PlaybackInstaller.visible(a)
        val p = prefs(a)
        if (p.getInt("manualInstall", -1) == BuildConfig.VERSION_CODE) {
            p.edit().remove("manualInstall").apply()
            if (a.packageManager.canRequestPackageInstalls() && (!present(a) || needsResumeUpdate(a))) {
                install(a)
                return
            }
        }
        PlaybackInstaller.schedule(a)
    }

    /** Only explicit setup or Update taps reach this path. */
    fun offer(a: Activity) {
        val updating = needsResumeUpdate(a)
        if ((!updating && installed(a) != null) || a.isFinishing || a.isDestroyed) return
        AlertDialog.Builder(a).setTitle(if (updating) "Update Rouen Playback" else "Keep music playing during updates")
            .setMessage(if (updating) "Update the player for uninterrupted streaming, byte-accurate reconnects, and smoother transitions. Updating the player stops any music playing now."
                else "Install Rouen Playback to run your queue separately. Android may ask you to allow installs from Rouen. Playback has no launcher icon.")
            .setPositiveButton(if (updating) "Update" else "Install") { _, _ ->
                if (!updating) select(a, true)
                if (UpdateInstaller.authorized() || a.packageManager.canRequestPackageInstalls()) install(a)
                else requestAndroidInstall(a)
            }.setNegativeButton("Skip", null).show()
    }

    internal fun requestAndroidInstall(a: Activity) {
        prefs(a).edit().putInt("manualInstall", BuildConfig.VERSION_CODE).apply()
        runCatching {
            a.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${a.packageName}")))
        }.onFailure {
            prefs(a).edit().remove("manualInstall").apply()
            failed(a, it)
        }
    }

    private fun install(a: Activity) = PlaybackInstaller.install(a)

    private fun failed(a: Activity, error: Throwable) {
        if (!present(a)) select(a, false)
        AppLog.line("PLAYER", "Companion setup failed: $error", anomaly = true)
    }
}


// The t19 component overrides survive APK replacement. Repair them before a cold car bind.
class RestoreCarService : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        PlaybackInstaller.schedule(context, replacePending = true)
        val pending = goAsync()
        PlaybackSetup.restoreCar(context.applicationContext) { pending.finish() }
    }
}
