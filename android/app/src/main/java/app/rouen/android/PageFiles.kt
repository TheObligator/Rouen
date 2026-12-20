package app.rouen.android

import android.content.Context
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Rouen's page served from the phone (dev/design/phone-page.md §3.1, 2.0.9-t24): the WebView's requests to the page's
 * own address ([PageRelay.BASE]) for anything not under /api/ are answered from the [PageStore] folder chosen when the
 * page began to load, with no trip to Rouen; under /api/, its images from the [PageImages] cache (§3.3, 2.0.10-t43);
 * everything else under /api/, and any file not in that folder, goes on to Rouen through the relay as before.
 *
 * Rouen's list (`GET /api/page/files`) is asked as the app starts, whenever the way to Rouen changes, when the app comes
 * back on screen, and when the page is loaded; a new version is fetched behind ([PageStore.sync]) and used from the
 * next load. A load uses the phone's copy only when Rouen's answer for that load says it is Rouen's version: not
 * reached, slow (over [ASK_MS] to connect or answer) or not logged in, the page comes from Rouen, as before. A page
 * loaded offline is the APK's own copy ([OfflineSite], §4.19), as before.
 *
 * The phone's copy carries the app's own offline.js first in its <head> (§3.2, S2, 2.0.10-t44), the APK's, never Rouen's
 * (an older Rouen's answers every request from the phone): it answers the page from the phone only while Rouen can't be
 * reached, so a drop and Rouen back again need no load ([ownPage]). Its files keep coming from that copy while offline.
 */
object PageFiles {
    private const val ASK_MS = 1_500   // to connect, and again to answer: 3 s at most
    private const val FILE_MS = 20_000

    @Volatile private var app: Context? = null
    @Volatile private var store: PageStore? = null
    private val checks = PageChecks()
    @Volatile private var generation = 0L
    @Volatile private var lastWay: String? = null
    @Volatile private var own = false
    private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "page-files").apply { isDaemon = true } }
    private val queued = AtomicBoolean(false)

    /** Begun with the app (main thread; again is harmless): the store opened, Rouen asked, and asked again as the way changes. */
    fun start(c: Context) {
        if (app != null) return
        val a = c.applicationContext
        app = a
        store = PageStore(File(a.filesDir, "page"))
        Away.listen { w ->
            val way = "${w.server} ${w.base} ${w.reach}"
            if (way != lastWay) {
                lastWay = way
                generation++
                ask(a)
            }
        }
        ask(a)
    }

    /** Rouen's list asked, and the store brought to it, on a thread of its own (asked again meanwhile: once more after). */
    fun ask(c: Context) {
        val a = c.applicationContext
        if (queued.compareAndSet(false, true)) worker.execute {
            val started = generation
            val answer = try { hear(a) } finally {
                queued.set(false)
                if (generation != started) ask(a)
            }
            answer?.let { bringUp(a, it) }
        }
    }

    /**
     * A folder of Rouen's version as last heard is whole on the phone, and the page on show is not served from it: the
     * page is best loaded again (the app back on screen). Never while the page is not at its own address (then nothing
     * here serves it) or offline.
     */
    fun newer(): Boolean {
        val s = store ?: return false
        val answer = checks.latest ?: return false
        if (answer.source.generation != generation || answer.source.server != app?.let { Prefs.server(it) }) return false
        val v = answer.listing.version
        return !PageRelay.offline && PageRelay.running() && s.choose(v)?.let { it != s.pinned } == true
    }

    /** The page on show is the phone's copy of Rouen's page, with the app's offline.js in it (§3.2, S2). */
    fun ownPage(): Boolean = own

    /** The WebView's request answered from the phone, or null to let it go on (shouldInterceptRequest, any thread). */
    fun answer(request: WebResourceRequest): WebResourceResponse? {
        val a = app ?: return null
        val s = store ?: return null
        val url = request.url
        if (request.method != "GET" || url.scheme != "http" || "${url.host}:${url.port}" != PageRelay.ADDRESS) return null
        val path = url.path?.ifEmpty { "/" } ?: "/"
        if (path.equals("/api", ignoreCase = true)) return null
        if (path.startsWith("/api/", ignoreCase = true)) return PageImages.answer(a, request, path)   // its images: S3, §3.3
        val offline = PageRelay.offline
        if (request.isForMainFrame) {
            own = false
            // Stale-while-revalidate: serve a whole local copy on disk immediately (zero network block on cold start)
            // and check Rouen in the background so any newer version syncs for the next resume.
            val local = if (offline) null else s.current()
            val v = if (local != null) {
                s.pin(local)
            } else {
                val now = if (offline) null else hear(a)
                s.pin(now?.listing?.version)
            }
            AppLog.line("PAGE", when {
                v != null -> "the page from the phone's copy of Rouen $v"
                offline -> "the page from the app's own copy, offline"
                else -> "the page from Rouen (not yet whole on the phone)"
            })
            worker.execute {
                s.prune()
                if (!offline) ask(a)
            }
        }
        val v = s.pinned ?: return null
        if (path == OfflineSite.SCRIPT_PATH) return ownScript(a)
        val name = s.listing(v)?.fileFor(path) ?: return null
        val f = s.file(v, path) ?: return null
        // Only the entry page needs rewriting. WebView closes each other file's stream after consuming it.
        val body = try {
            if (name == "index.html") ByteArrayInputStream(OfflineSite.inject(f.readBytes())).also {
                if (request.isForMainFrame) own = true
            } else f.inputStream()
        } catch (_: IOException) { return null }   // gone under it: Rouen answers instead
        val type = OfflineSite.typeOf(name)
        return WebResourceResponse(type.substringBefore(';'), if (type.contains("charset")) "utf-8" else null, 200, "OK",
            mapOf("Cache-Control" to "no-cache"), body)
    }

    /** The APK's offline.js; a 404 should it be missing, never Rouen's (above). */
    private fun ownScript(a: Context): WebResourceResponse {
        val body = try { a.assets.open("page/offline.js").use { it.readBytes() } } catch (e: IOException) { null }
        return if (body != null) WebResourceResponse("text/javascript", "utf-8", 200, "OK", mapOf("Cache-Control" to "no-cache"), ByteArrayInputStream(body))
        else WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
    }

    /** Rouen's list, asked now with the ETag of the last; null when Rouen can't be asked or did not say. */
    private fun hear(a: Context): PageChecks.Answer? {
        val w = Away.active(a)?.takeIf { it.reach == Way.Reach.YES } ?: return null
        val api = api(w)
        val key = source(w, api)
        return checks.check(key, 2 * ASK_MS, { matches(a, key, api) }) { etag ->
            api.get("/api/page/files", ASK_MS, etag?.let { mapOf("If-None-Match" to it) } ?: emptyMap())
        }
    }

    private fun source(w: Away.Active, api: Api) = PageChecks.Source(w.server, w.base, generation,
        PageStore.sha(Way.sessionValue(api.cookie()).orEmpty().toByteArray()))

    private fun matches(a: Context, key: PageChecks.Source, api: Api): Boolean {
        val w = Away.active(a) ?: return false
        return w.reach == Way.Reach.YES && source(w, api) == key
    }

    private fun bringUp(a: Context, answer: PageChecks.Answer) {
        val s = store ?: return
        val l = answer.listing
        if (s.current() == l.version) return
        val w = Away.active(a) ?: return
        val api = api(w)
        fun valid() = checks.latest?.let { it.source == answer.source && it.listing.version == l.version } == true &&
            matches(a, answer.source, api)
        if (!valid()) return
        val out = s.sync(l,
            apk = { name -> try { a.assets.open("page/$name").use { it.readBytes() } } catch (e: IOException) { null } },
            fetch = { name -> if (!valid()) null else try { api.bytes("/$name", FILE_MS, "a page file") } catch (e: IOException) { null } },
            pack = if (org.json.JSONObject(l.json).optInt("pack") != 1) null else { ids ->
                val path = "/api/page/files?version=" + android.net.Uri.encode(l.version) + "&pack=" + ids.joinToString(",")
                if (!valid()) null else try { api.bytes(path, FILE_MS, "page changes") } catch (e: IOException) { null }
            },
            currentSource = ::valid)
        AppLog.line("PAGE", when (out) {
            PageStore.Outcome.READY -> "Rouen ${l.version}'s page is whole on the phone: used from the next load"
            PageStore.Outcome.FAILED -> "Rouen ${l.version}'s page not yet whole on the phone: taken up again at the next ask"
            PageStore.Outcome.SAME -> "Rouen ${l.version}'s page already on the phone"
        }, anomaly = out == PageStore.Outcome.FAILED)
    }

    private fun api(w: Away.Active) = Api(w.base, CookieManager.getInstance(), PageRelay.loginBase(w.base))
}
