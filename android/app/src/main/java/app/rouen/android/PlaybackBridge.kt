package app.rouen.android

import android.content.*
import android.database.Cursor
import android.net.Uri
import android.os.*
import android.webkit.CookieManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException

/** Short-lived calls only. Playback never binds to the lifetime of the UI. */
class PlaybackBridge : ContentProvider() {
    companion object {
        const val UI = "app.rouen.android"
        const val PLAYER = "$UI.player"
        const val LIBRARY = "$UI.library"
        private const val ENGINE = "$PLAYER.bridge"
        val standalone get() = BuildConfig.APPLICATION_ID == PLAYER
        @Volatile var remote = false
        @Volatile var localActive = false

        @Volatile private var endpoint: IBinder? = null

        // Release the provider before the player requests audio focus. Android 15 treats
        // a provider serving a visible UI as bound-top, even with a foreground service.
        private fun command(c: Context, method: String, data: Bundle): String? {
            // An old Binder can look alive while Android has frozen the idle player.
            // Keep it awake for maintenance and diagnostics, which never request audio focus.
            if (method == "installState" || method == "resumeTrace" || method == "resumeLogging") {
                return c.contentResolver.acquireUnstableContentProviderClient(ENGINE)?.use {
                    val live = it.call("endpoint", null, Bundle())?.getBinder("endpoint") ?: return@use null
                    transact(live, method, data)
                }
            }
            val binder = endpoint?.takeIf { it.isBinderAlive } ?: c.contentResolver
                .acquireUnstableContentProviderClient(ENGINE)?.use {
                    it.call("endpoint", null, Bundle())?.getBinder("endpoint")
                }?.also { endpoint = it } ?: return null
            return transact(binder, method, data)
        }

        private fun transact(binder: IBinder, method: String, data: Bundle): String? {
            val request = Parcel.obtain()
            val reply = Parcel.obtain()
            try {
                request.writeString(method)
                request.writeBundle(data)
                if (!binder.transact(IBinder.FIRST_CALL_TRANSACTION, request, reply, 0)) return null
                reply.readException()
                return reply.readString()
            } finally {
                request.recycle()
                reply.recycle()
            }
        }

        fun wakeFromUi(c: Context) {
            if (standalone) send(c, LIBRARY, "wake", Bundle())
        }

        // Only the active signed companion registers. No service start or
        // persistent binding is needed when the UI's loopback becomes ready.
        @Volatile private var waiting: Pair<String, IBinder>? = null
        private val ready = object : Binder() {
            override fun onTransact(code: Int, request: Parcel, reply: Parcel?, flags: Int): Boolean {
                if (code != FIRST_CALL_TRANSACTION) return super.onTransact(code, request, reply, flags)
                val server = request.readString() ?: return false
                Away.forwardAvailable(server)
                return true
            }
        }

        fun forwardAvailable(server: String) {
            val request = waiting?.takeIf { it.first == server } ?: return
            waiting = null
            val data = Parcel.obtain()
            try {
                data.writeString(server)
                request.second.transact(IBinder.FIRST_CALL_TRANSACTION, data, null, IBinder.FLAG_ONEWAY)
            } catch (_: RemoteException) {
                // A disconnected companion checks again when it starts.
            } finally { data.recycle() }
        }

        fun forwardReady(c: Context, server: String, car: Boolean): String? =
            if (!standalone) null else send(c, LIBRARY, "forward", Bundle().apply {
                putString("server", server)
                putBoolean("car", car)
                if (car) putBinder("ready", ready)
            })

        private fun send(c: Context, authority: String, method: String, data: Bundle): String? = runCatching {
            val expected = if (authority == ENGINE) PLAYER else UI
            check(c.packageManager.resolveContentProvider(authority, 0)?.packageName == expected)
            if (authority == ENGINE) {
                check(PlaybackSetup.trusted(c))
                return command(c, method, data)
            }
            c.contentResolver.acquireUnstableContentProviderClient(authority)?.use {
                it.call(method, null, data)?.getString("result")
            }
        }.onFailure { android.util.Log.w("PlaybackBridge", method, it) }.getOrNull()

        // The original companion understands configure. A blank server also prevents
        // Android Auto from reopening its old phone link after the UI takes over.
        fun park(c: Context) {
            val data = Bundle().apply {
                putString("settings", JSONObject().put("server", "").toString())
                putBoolean("visible", false)
            }
            send(c, ENGINE, "configure", data)
            runCatching { c.stopService(Intent().setClassName(PLAYER, PlayerService::class.java.name)) }
                .onFailure { android.util.Log.w("PlaybackBridge", "Stop companion", it) }
        }

        fun sync(c: Context, visible: Boolean): Boolean {
            val server = Prefs.server(c) ?: return false
            Prefs.deviceId(c)
            val base = Prefs.base(server)
            val cookie = Api(base, CookieManager.getInstance(), PageRelay.loginBase(base), server).cookie()
            val values = c.getSharedPreferences("rouen", 0).all.filterKeys {
                it in PhoneChoices.DEFAULTS || it in setOf("server", "device_id", "name", "away_address", "quality")
            }
            val args = Bundle().apply {
                putString("settings", JSONObject(values).toString())
                putString("cookie", Way.sessionValue(cookie))
                putBoolean("visible", visible)
                putBoolean("logging", AppLog.on)
            }
            val zone = send(c, ENGINE, "configure", args) ?: return false
            Prefs.setRoonZone(c, zone)
            return true
        }

        fun call(c: Context, method: String, vararg args: String?): String {
            if (method in setOf("localPlay", "localAdd", "playLibrary", "localJump") ||
                method == "localControl" && args.firstOrNull() in setOf("play", "playpause")) {
                runCatching { PlaybackSetup.wake(c) }.onFailure { android.util.Log.w("PlaybackBridge", "Wake", it) }
            }
            val data = Bundle().apply { args.forEachIndexed { i, value -> putString("arg$i", value) } }
            val result = send(c, ENGINE, method, data)
                ?: return if (method == "localQueue") "[]" else """{"error":"Playback service unavailable"}"""
            if (method == "localState") {
                val state = JSONObject(result)
                localActive = state.optString("state", "stopped") != "stopped"
                if (!state.isNull("roon_zone")) Prefs.setRoonZone(c, state.optString("roon_zone"))
            }
            return result
        }

        fun albums(c: Context, key: String? = null): List<DownloadStore.Album> {
            if (!standalone) return if (key == null) DownloadStore.all(c) else listOfNotNull(DownloadStore.find(c, key))
            val raw = send(c, LIBRARY, "albums", Bundle().apply { putString("key", key) }) ?: return emptyList()
            val list = JSONArray(raw)
            return (0 until list.length()).map { i ->
                val item = list.getJSONObject(i)
                if (key == null) DownloadStore.Album(item.getString("key"), item.getString("title"),
                    item.getString("artist"), "", "", "done", emptyList(), "", 0L, c.filesDir)
                else UpdateQueue.decode(item.getString("data")).albums.getValue(key)
            }
        }
    }

    private fun authorize(): Context {
        val c = requireNotNull(context)
        val other = if (standalone) UI else PLAYER
        val pm = c.packageManager
        if (pm.getPackageUid(other, 0) != Binder.getCallingUid() ||
            pm.checkSignatures(c.packageName, other) != android.content.pm.PackageManager.SIGNATURE_MATCH ||
            (!standalone && !PlaybackSetup.trusted(c))) throw SecurityException("Unrecognized playback client")
        return c
    }

    private val endpointBinder = object : Binder() {
        override fun onTransact(code: Int, request: Parcel, reply: Parcel?, flags: Int): Boolean {
            if (code != FIRST_CALL_TRANSACTION || reply == null) return super.onTransact(code, request, reply, flags)
            val c = authorize()
            check(standalone)
            val method = requireNotNull(request.readString())
            val data = requireNotNull(request.readBundle(javaClass.classLoader))
            val token = Binder.clearCallingIdentity()
            try {
                val result = if (method == "configure") configure(c, data) else control(c, method, data)
                reply.writeNoException()
                reply.writeString(result)
            } finally { Binder.restoreCallingIdentity(token) }
            return true
        }
    }

    override fun call(method: String, arg: String?, extras: Bundle?): Bundle {
        val c = authorize()
        if (standalone && method == "endpoint") return Bundle().apply { putBinder("endpoint", endpointBinder) }
        val data = requireNotNull(extras)
        val token = Binder.clearCallingIdentity()
        try {
            val result = if (!standalone) {
                if (method == "wake") {
                    if (remote) PlaybackSetup.wake(c)
                    return Bundle.EMPTY
                }
                if (method == "forward") {
                    val target = Prefs.awayAddress(c)
                    val ready = Prefs.server(c) == data.getString("server") && target != null &&
                        Prefs.engineOn(c) && TailscaleEngine.signedIn(c)
                    val car = data.getBoolean("car")
                    if (ready && (car || !Away.following())) Handler(Looper.getMainLooper()).post {
                        if (!Away.following()) Away.start(c)
                        if (car) Away.carReady(c)
                    }
                    if (car && ready) data.getBinder("ready")?.let { waiting = data.getString("server").orEmpty() to it }
                    val state = when {
                        !ready -> "false"
                        TailscaleEngine.reached(target) -> "true"
                        car && !TailscaleEngine.needsLogin -> "connecting"
                        else -> "false"
                    }
                    if (state != "connecting") waiting = null
                    return Bundle().apply { putString("result", if (state == "connecting" && waiting != null) "watching" else state) }
                }
                require(method == "albums")
                val key = data.getString("key")
                require(key == null || key.matches(Regex("[0-9a-f]{20}")))
                val out = JSONArray()
                for (a in albums(c, key).filter { it.state == "done" }) {
                    val o = JSONObject().put("key", a.key).put("title", a.title).put("artist", a.artist)
                    if (key != null) o.put("data", UpdateQueue.encode(a.tracks.map { LocalQueue.id(key, it.n) }, mapOf(key to a)))
                    out.put(o)
                }
                out.toString()
            } else error("Unknown request")
            return Bundle().apply { putString("result", result) }
        } finally { Binder.restoreCallingIdentity(token) }
    }

    private fun configure(c: Context, data: Bundle): String {
        ResumeTrace.enable(data.getBoolean("logging"))
        val settings = JSONObject(data.getString("settings")!!)
        val old = Prefs.server(c)
        val previousName = Prefs.name(c)
        val edit = c.getSharedPreferences("rouen", 0).edit()
        if (old != settings.optString("server")) edit.remove("away_address")
        for (key in settings.keys()) when (val v = settings.get(key)) {
            is String -> edit.putString(key, v)
            is Boolean -> edit.putBoolean(key, v)
            is Int -> edit.putInt(key, v)
        }
        edit.apply()
        val value = data.getString("cookie")
        val age = if (value == null) 0 else 34560000
        val cookies = CookieManager.getInstance()
        cookies.setCookie(PageRelay.BASE, "${Way.SESSION_COOKIE}=${value.orEmpty()}; Path=/; Max-Age=$age; HttpOnly")
        cookies.flush()
        if (old != null && (old != Prefs.server(c) || previousName != Prefs.name(c))) c.stopService(Intent(c, PlayerService::class.java))
        Handler(Looper.getMainLooper()).post {
            PlayerService.setAppVisible(data.getBoolean("visible"))
            if (Prefs.server(c) == null) PlayerService.current?.handOff()
        }
        return Prefs.roonZone(c).orEmpty()
    }

    private fun control(c: Context, method: String, data: Bundle): String {
        if (method == "installState") return PlayerService.installState
        if (method == "resumeTrace") return ResumeTrace.snapshot()
        if (method == "resumeLogging") {
            ResumeTrace.enable(data.getString("arg0") == "true")
            return ""
        }
        val phone = RouenPhone(c).apply { origin = PageRelay.ADDRESS }
        fun arg(i: Int) = data.getString("arg$i")
        return when (method) {
            "localPlay" -> phone.localPlay(arg(0), arg(1), arg(2))
            "localAdd" -> phone.localAdd(arg(0), arg(1), arg(2), arg(3))
            "playLibrary" -> phone.playLibrary(arg(0), arg(1))
            "localState" -> phone.localState()
            "localQueue" -> phone.localQueue()
            "localJump" -> phone.localJump(arg(0))
            "localControl" -> phone.localControl(arg(0))
            "localSeek" -> phone.localSeek(arg(0))
            else -> error("Unknown playback command")
        }
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        val c = authorize()
        require(!standalone && mode == "r")
        val key = uri.pathSegments.first()
        require(key.matches(Regex("[0-9a-f]{20}")))
        val album = DownloadStore.find(c, key) ?: throw FileNotFoundException()
        val track = album.tracks.firstOrNull { it.done && it.n.toString() == uri.lastPathSegment } ?: throw FileNotFoundException()
        val file = File(album.dir, track.file).canonicalFile
        require(file.parentFile == album.dir.canonicalFile && file.isFile)
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun onCreate() = true
    override fun getType(uri: Uri): String? = null
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
}
