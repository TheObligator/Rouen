package app.rouen.android

import android.app.Activity
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageInstaller.SessionParams
import android.media.AudioManager
import android.os.Build
import java.io.File
import java.lang.ref.WeakReference
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** Only the UI package installs its own bundled Playback APK. Keep first installs explicit. */
internal object PlaybackInstaller {
    private const val JOB = 4401
    private const val PLAYER = PlaybackBridge.PLAYER
    private val work = Executors.newSingleThreadExecutor()
    @Volatile private var screen = WeakReference<Activity>(null)
    private fun prefs(c: Context) = c.getSharedPreferences("playback-install", Context.MODE_PRIVATE)
    private val version get() = BuildConfig.VERSION_CODE

    fun visible(a: Activity) { screen = WeakReference(a) }
    private fun foreground() = screen.get()?.takeUnless { it.isDestroyed || it.isFinishing }
    fun hidden(a: Activity) { if (screen.get() === a) screen.clear() }
    fun busy(c: Context) = c.getSystemService(AudioManager::class.java).isMusicActive

    internal fun eligible(sdk: Int, installed: Long?, bundled: Long, allowed: Boolean,
                          owner: Boolean, approvalNeeded: Boolean, shizuku: Boolean = false): Boolean =
        installed != null && installed < bundled &&
            ((sdk >= 29 && shizuku) || (sdk >= 31 && allowed && owner && !approvalNeeded))

    internal fun idle(active: Boolean, state: String?, supported: Boolean) =
        !active && (!supported || state == "idle")

    fun status(c: Context): String {
        val p = prefs(c)
        if (p.getInt("target", -1) != version) return ""
        return p.getString("status", "").orEmpty()
    }

    internal fun automaticInstall(automatic: Boolean, installed: Long) =
        automatic && installed == version.toLong()

    // Match the actual installed APK. Reinstalling the same version must clear the claim.
    fun updatedAutomatically(c: Context, info: android.content.pm.PackageInfo): Boolean =
        info.longVersionCode == version.toLong() && info.lastUpdateTime > 0 &&
            prefs(c).getLong("automaticUpdateTime", 0) == info.lastUpdateTime

    private fun state(c: Context, message: String) {
        prefs(c).edit().putInt("target", version).putString("status", message).apply()
        AppLog.line("PLAYER", message)
        android.os.Handler(c.mainLooper).post { AppUpdate.changed?.invoke() }
    }

    // Runs on the installer worker. Old players only have the system music signal.
    private fun quiet(c: Context, installer: PackageInstaller): Boolean {
        val supported = c.packageManager.getPackageInfo(PLAYER, 0).longVersionCode >= 201001146L
        val phase = if (supported) PlaybackBridge.call(c, "installState") else null
        if (!idle(busy(c), phase, supported)) {
            state(c, "Automatic update waiting for playback and Android Auto to be idle.")
            return false
        }
        if (Build.VERSION.SDK_INT < 34) return true
        // Android grants the OS interaction check only to the installer of record.
        // Other installers need the companion's own idle signal (including Android Auto).
        if (c.packageManager.getInstallSourceInfo(PLAYER).installingPackageName != c.packageName)
            return supported && UpdateInstaller.authorized()
        val constraint = idleConstraints(supported)
        val ready = CompletableFuture<Boolean>()
        installer.checkInstallConstraints(listOf(PLAYER), constraint, { it.run() }) {
            ready.complete(it.areAllConstraintsSatisfied())
        }
        val ok = try { ready.get(5, TimeUnit.SECONDS) } catch (_: TimeoutException) { false }
        if (!ok) state(c, "Android is waiting for Rouen Playback to be idle.")
        return ok
    }

    // Android counts recent network traffic as interaction, including the idle
    // command poll. Modern players report car use and audio transitions directly.
    @androidx.annotation.RequiresApi(34)
    internal fun idleConstraints(supported: Boolean) = PackageInstaller.InstallConstraints.Builder().apply {
        if (supported) setAppNotTopVisibleRequired() else setAppNotInteractingRequired()
        setNotInCallRequired()
    }.build()

    private fun automatic(c: Context, shizuku: Boolean = UpdateInstaller.authorized()): Boolean {
        if (Build.VERSION.SDK_INT < 29 || PlaybackBridge.standalone) return false
        val pm = c.packageManager
        return runCatching {
            val info = pm.getPackageInfo(PLAYER, 0)
            val owner = Build.VERSION.SDK_INT >= 31 && pm.getInstallSourceInfo(PLAYER).installingPackageName == c.packageName
            if (Build.VERSION.SDK_INT >= 34 && !owner && info.longVersionCode < 201001146L) return false
            info.applicationInfo?.enabled == true && eligible(Build.VERSION.SDK_INT, info.longVersionCode,
                version.toLong(), pm.canRequestPackageInstalls(), owner, prefs(c).getInt("approval", -1) == version, shizuku)
        }.getOrDefault(false)
    }

    private fun pendingUpdate(c: Context): Boolean {
        if (PlaybackBridge.standalone || Build.VERSION.SDK_INT < 29) return false
        if (prefs(c).getInt("unconfirmed", -1) == version) return false
        return PlaybackSetup.present(c) && PlaybackSetup.needsResumeUpdate(c)
    }

    // MY_PACKAGE_REPLACED may run before Shizuku delivers the binder to the new process.
    // Schedule on version mismatch, then check live permission in the job.
    fun schedule(c: Context, replacePending: Boolean = false) {
        if (!pendingUpdate(c)) return
        val scheduler = c.getSystemService(JobScheduler::class.java)
        if (!replacePending && scheduler.getPendingJob(JOB) != null) return
        val job = JobInfo.Builder(JOB, ComponentName(c, PlaybackUpdateJob::class.java))
            .setMinimumLatency(3000)
            .setPersisted(true)
            .setBackoffCriteria(30000, JobInfo.BACKOFF_POLICY_LINEAR)
            .build()
        if (!runCatching { scheduler.schedule(job) == JobScheduler.RESULT_SUCCESS }.getOrDefault(false))
            state(c, "Couldn’t schedule the background update. Tap Update to try manually.")
    }

    fun installerConnected(c: Context) {
        val p = prefs(c)
        val waiting = p.getInt("waitingForInstaller", -1) == version
        if (waiting) p.edit().remove("waitingForInstaller").apply()
        schedule(c, replacePending = waiting)
    }

    private fun waitForAccess(c: Context): Boolean {
        if (!pendingUpdate(c)) return false
        val retry = UpdateInstaller.awaitingConnection(c) || automatic(c)
        prefs(c).edit().putInt("waitingForInstaller", version).apply()
        state(c, if (retry) "Waiting for the background installer to reconnect."
            else "Automatic installation unavailable. Tap Update to continue.")
        return retry
    }

    fun install(a: Activity) {
        visible(a)
        submit(a.applicationContext, false) {}
    }

    fun submit(c: Context, background: Boolean, done: (Boolean) -> Unit) {
        work.execute {
            val retry = runCatching { stage(c, background) }.getOrElse {
                AppLog.line("PLAYER", "Playback update failed: $it", anomaly = true)
                state(c, "Playback installation failed. Try again from Settings.")
                false
            }
            done(retry)
        }
    }

    /** Only a busy player or temporary installer outage needs another job. */
    private fun stage(c: Context, background: Boolean): Boolean {
        if (background && !pendingUpdate(c)) return false
        if (background && !automatic(c)) return waitForAccess(c)
        prefs(c).edit().remove("waitingForInstaller").apply()
        val pm = c.packageManager
        val installer = pm.packageInstaller
        val p = prefs(c)
        val pending = p.getInt("session", -1)
        for (old in installer.mySessions.filter { it.appPackageName == PLAYER }) {
            // An interrupted copy has no callback. Only wait for a sealed session.
            if (old.isSealed && old.sessionId == pending && p.getInt("version", -1) == version) return false
            installer.abandonSession(old.sessionId)
        }
        if (PlaybackSetup.present(c) && !PlaybackSetup.needsResumeUpdate(c)) return false
        if (background) {
            if (!PlaybackSetup.trusted(c)) {
                state(c, "Couldn’t verify the installed player. Tap Update to replace it manually.")
                return false
            }
            if (!quiet(c, installer)) return true
            // A short gap while changing songs should not trigger replacement.
            Thread.sleep(3000)
            if (!quiet(c, installer)) return true
        }
        if (UpdateInstaller.authorized()) {
            val result = viaShizuku(c, background, installer)
            when (result) {
                UpdateInstaller.Result.INSTALLED -> {
                    completed(c, background)
                    return false
                }
                UpdateInstaller.Result.DEFERRED -> return background && pendingUpdate(c)
                UpdateInstaller.Result.UNAVAILABLE -> AppLog.line("PLAYER", "Using Android installer")
                else -> {
                    state(c, "Playback installation unconfirmed. Check the version before retrying.")
                    // A lost reply may still mean Android is installing. Never resubmit automatically.
                    prefs(c).edit().putInt("unconfirmed", version).apply()
                    return false
                }
            }
        }
        // Losing Shizuku access must never transfer its eligibility to the standard installer.
        if (background && !automatic(c, false)) return waitForAccess(c)
        if (!background && !pm.canRequestPackageInstalls()) {
            foreground()?.let { a -> a.runOnUiThread { if (foreground() === a) PlaybackSetup.requestAndroidInstall(a) } }
            return false
        }
        val params = SessionParams(SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(PLAYER)
            if (Build.VERSION.SDK_INT >= 31 && background)
                setRequireUserAction(SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        var committed = false
        try {
            val callback = Intent(c, PlaybackInstallResult::class.java).putExtra("version", version)
                .putExtra("session", id).putExtra("automatic", background)
            val mutable = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
            val sender = PendingIntent.getBroadcast(c, id, callback, PendingIntent.FLAG_UPDATE_CURRENT or mutable).intentSender
            installer.openSession(id).use { session ->
                c.assets.open("playback.apk").use { input ->
                    session.openWrite("base.apk", 0, -1).use { out ->
                        input.copyTo(out)
                        session.fsync(out)
                    }
                }
                // Keep the job alive through the OS check. Deferring the commit itself can
                // strand a sealed session if Android freezes the UI process after jobFinished.
                if (background && !automatic(c, false)) return waitForAccess(c)
                if (background && !quiet(c, installer)) return true
                state(c, "Installing Rouen Playback…")
                check(p.edit().putInt("session", id).putInt("version", version).putBoolean("automatic", background).commit())
                session.commit(sender)
                committed = true
            }
            return false
        } finally {
            if (!committed) installer.abandonSession(id)
        }
    }

    private fun viaShizuku(c: Context, background: Boolean, installer: PackageInstaller): UpdateInstaller.Result {
        val apk = File.createTempFile("playback-", ".apk", c.cacheDir)
        try {
            c.assets.open("playback.apk").use { input -> apk.outputStream().use { input.copyTo(it) } }
            UpdateApk.verify(c, apk, true, BuildConfig.VERSION_NAME)
            return UpdateInstaller.install(c, apk, true) {
                val ready = if (background) automatic(c) && quiet(c, installer)
                    else !PlaybackSetup.present(c) || PlaybackSetup.needsResumeUpdate(c)
                if (ready) state(c, "Installing Rouen Playback via Shizuku…")
                ready
            }
        } finally { apk.delete() }
    }

    private fun completed(c: Context, automatic: Boolean) {
        val p = prefs(c)
        // Pin only after replacement. Cancellation leaves the old APK trusted.
        check(PlaybackSetup.trusted(c))
        val info = c.packageManager.getPackageInfo(PLAYER, 0)
        check(info.longVersionCode == version.toLong())
        val silent = automaticInstall(automatic, info.longVersionCode)
        p.edit().remove("approval").remove("unconfirmed").remove("waitingForInstaller")
            .putLong("automaticUpdateTime", if (silent) info.lastUpdateTime else 0L).apply()
        AppLog.line("PLAYER", "Rouen Playback updated to ${BuildConfig.VERSION_NAME}" + if (silent) " automatically" else "")
        val a = screen.get()
        a?.runOnUiThread {
            if (screen.get() === a && a is MainActivity && Prefs.server(a) != null) PlaybackSetup.start(a)
        }
        android.os.Handler(c.mainLooper).post { AppUpdate.changed?.invoke() }
    }

    // Both the recorded session and its callback must describe a manual request.
    internal fun manualConfirmation(recordedAutomatic: Boolean, callbackAutomatic: Boolean) =
        !recordedAutomatic && !callbackAutomatic

    @Suppress("DEPRECATION")
    fun result(c: Context, intent: Intent, done: () -> Unit) {
        val id = intent.getIntExtra("session", -1)
        val p = prefs(c)
        if (id < 0 || id != p.getInt("session", -1) || intent.getIntExtra("version", -1) != version) {
            done()
            return
        }
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val automatic = !manualConfirmation(p.getBoolean("automatic", true), intent.getBooleanExtra("automatic", true))
        if (!automatic && status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
            val a = foreground()
            if (a != null && confirm != null && runCatching { a.startActivity(confirm) }.isSuccess) {
                done()
                return
            }
        }
        work.execute {
            try {
                if (p.getInt("session", -1) != id) return@execute
                p.edit().remove("session").apply()
                if (status == PackageInstaller.STATUS_SUCCESS) {
                    completed(c, automatic)
                } else {
                    runCatching { c.packageManager.packageInstaller.abandonSession(id) }
                    AppLog.line("PLAYER", "Playback installer status $status", anomaly = true)
                    if (automatic && status == PackageInstaller.STATUS_FAILURE_TIMEOUT) {
                        state(c, "Android timed out. The background update will retry.")
                        schedule(c)
                    } else if (automatic) {
                        // Android cannot proceed silently. This restriction belongs to this
                        // installer only. A late Shizuku connection can still finish the job.
                        p.edit().putInt("approval", version).apply()
                        if (waitForAccess(c)) schedule(c, replacePending = true)
                    } else state(c, "Update incomplete. Tap Update to try again.")
                }
            } catch (e: Exception) {
                AppLog.line("PLAYER", "Playback installer result: $e", anomaly = true)
            } finally { done() }
        }
    }
}

class PlaybackInstallResult : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val pending = goAsync()
        PlaybackInstaller.result(context.applicationContext, intent) { pending.finish() }
    }
}

class PlaybackUpdateJob : JobService() {
    override fun onStartJob(params: JobParameters): Boolean {
        PlaybackInstaller.submit(applicationContext, true) { retry -> jobFinished(params, retry) }
        return true
    }
    override fun onStopJob(params: JobParameters) = true
}
