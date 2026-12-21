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
    fun foreground() = screen.get()?.takeUnless { it.isDestroyed || it.isFinishing }
    fun hidden(a: Activity) { if (screen.get() === a) screen.clear() }
    fun busy(c: Context) = c.getSystemService(AudioManager::class.java).isMusicActive

    internal fun eligible(sdk: Int, installed: Long?, bundled: Long, allowed: Boolean,
                          owner: Boolean, approvalNeeded: Boolean, shizuku: Boolean = false): Boolean =
        installed != null && installed < bundled && !approvalNeeded &&
            ((sdk >= 29 && shizuku) || (sdk >= 31 && allowed && owner))

    internal fun idle(active: Boolean, state: String?, supported: Boolean) =
        !active && (!supported || state == "idle")

    fun status(c: Context): String {
        val p = prefs(c)
        if (p.getInt("approval", -1) == version) return "Approval required. Tap Update to continue."
        if (p.getInt("target", -1) != version) return ""
        return p.getString("status", "").orEmpty()
    }

    internal fun automaticInstall(automatic: Boolean, unattended: Boolean, installed: Long) =
        automatic && unattended && installed == version.toLong()

    // Match the actual installed APK. Reinstalling the same version must clear the claim.
    fun updatedAutomatically(c: Context, info: android.content.pm.PackageInfo): Boolean =
        info.longVersionCode == version.toLong() && info.lastUpdateTime > 0 &&
            prefs(c).getLong("automaticUpdateTime", 0) == info.lastUpdateTime

    private fun state(c: Context, message: String) {
        prefs(c).edit().putInt("target", version).putString("status", message).apply()
        AppLog.line("PLAYER", message)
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
        val constraint = PackageInstaller.InstallConstraints.Builder().setAppNotInteractingRequired().build()
        val ready = CompletableFuture<Boolean>()
        installer.checkInstallConstraints(listOf(PLAYER), constraint, { it.run() }) {
            ready.complete(it.areAllConstraintsSatisfied())
        }
        val ok = try { ready.get(5, TimeUnit.SECONDS) } catch (_: TimeoutException) { false }
        if (!ok) state(c, "Android is waiting for Rouen Playback to be idle.")
        return ok
    }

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

    /** Android may replace the UI while it is closed, including through Obtainium. */
    fun schedule(c: Context): Boolean {
        if (!automatic(c)) return false
        val scheduler = c.getSystemService(JobScheduler::class.java)
        if (scheduler.getPendingJob(JOB) != null) return true
        val job = JobInfo.Builder(JOB, ComponentName(c, PlaybackUpdateJob::class.java))
            .setMinimumLatency(1000)
            .setOverrideDeadline(15000)
            .setBackoffCriteria(60000, JobInfo.BACKOFF_POLICY_LINEAR)
            .build()
        return runCatching { scheduler.schedule(job) == JobScheduler.RESULT_SUCCESS }.getOrDefault(false)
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
                if (background) requireApproval(c)
                false
            }
            done(retry)
        }
    }

    /** Return true only when the job should retry after playback has gone quiet. */
    private fun stage(c: Context, background: Boolean): Boolean {
        if (background && !automatic(c)) return false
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
            if (!quiet(c, installer)) return true
            // A short gap while changing songs should not trigger replacement.
            Thread.sleep(3000)
            if (!quiet(c, installer)) return true
        }
        if (UpdateInstaller.authorized()) {
            val result = viaShizuku(c, background, installer)
            when (result) {
                UpdateInstaller.Result.INSTALLED -> {
                    completed(c, background, true)
                    return false
                }
                UpdateInstaller.Result.DEFERRED -> return background
                UpdateInstaller.Result.UNAVAILABLE -> AppLog.line("PLAYER", "Using Android installer")
                else -> {
                    state(c, "Playback installation unconfirmed. Check the version before retrying.")
                    if (background) prefs(c).edit().putInt("approval", version).apply()
                    return false
                }
            }
        }
        // Losing Shizuku access must never transfer its eligibility to the standard installer.
        if (background && !automatic(c, false)) {
            requireApproval(c)
            return false
        }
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
                if (background && !automatic(c, false)) return false
                if (background && !quiet(c, installer)) return true
                state(c, "Installing Rouen Playback…")
                check(p.edit().putInt("session", id).putInt("version", version).putBoolean("unattended", background).commit())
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

    private fun completed(c: Context, automatic: Boolean, unattended: Boolean) {
        val p = prefs(c)
        // Pin only after replacement. Cancellation leaves the old APK trusted.
        check(PlaybackSetup.trusted(c))
        val info = c.packageManager.getPackageInfo(PLAYER, 0)
        check(info.longVersionCode == version.toLong())
        val silent = automaticInstall(automatic, unattended, info.longVersionCode)
        p.edit().putLong("automaticUpdateTime", if (silent) info.lastUpdateTime else 0L).apply()
        AppLog.line("PLAYER", "Rouen Playback updated to ${BuildConfig.VERSION_NAME}" + if (silent) " automatically" else "")
        val a = screen.get()
        a?.runOnUiThread {
            if (screen.get() === a && a is MainActivity && Prefs.server(a) != null) PlaybackSetup.start(a)
        }
        android.os.Handler(c.mainLooper).post { AppUpdate.changed?.invoke() }
    }

    private fun requireApproval(c: Context) {
        prefs(c).edit().putInt("approval", version).apply()
        screen.get()?.let { a -> a.runOnUiThread {
            if (screen.get() === a) PlaybackSetup.offerUpdateIfNeeded(a)
        } }
    }

    @Suppress("DEPRECATION")
    fun result(c: Context, intent: Intent, done: () -> Unit) {
        val id = intent.getIntExtra("session", -1)
        val p = prefs(c)
        if (id < 0 || id != p.getInt("session", -1) || intent.getIntExtra("version", -1) != version) {
            done()
            return
        }
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val automatic = intent.getBooleanExtra("automatic", false)
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            p.edit().putBoolean("unattended", false).apply()
            val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
            val a = screen.get()
            if (a != null && !a.isFinishing && !a.isDestroyed && confirm != null && (!automatic || !busy(c)) &&
                runCatching { a.startActivity(confirm) }.isSuccess) {
                // A declined system prompt must not immediately open another on resume.
                if (automatic) PlaybackSetup.prompted(c)
                done()
                return
            }
        }
        work.execute {
            try {
                if (p.getInt("session", -1) != id) return@execute
                p.edit().remove("session").apply()
                if (status == PackageInstaller.STATUS_SUCCESS) {
                    completed(c, automatic, p.getBoolean("unattended", false))
                } else {
                    runCatching { c.packageManager.packageInstaller.abandonSession(id) }
                    AppLog.line("PLAYER", "Playback installer status $status", anomaly = true)
                    state(c, "Update incomplete. Tap Update to try again.")
                    if (automatic && status == PackageInstaller.STATUS_FAILURE_TIMEOUT) schedule(c)
                    else if (automatic) requireApproval(c)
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
