package app.rouen.android

import java.io.IOException

/** A manifest can be shared while it is being requested. Each later load must revalidate with Rouen. */
internal class PageChecks {
    data class Source(val server: String, val base: String, val generation: Long, val loginHash: String)
    class Answer(val source: Source, val etag: String?, val listing: PageStore.Listing)

    private val requests = InFlight<Source, Answer>()
    @Volatile var latest: Answer? = null
        private set

    fun check(source: Source, timeout: Int, current: () -> Boolean, get: (String?) -> Api.Reply): Answer? {
        val answer = requests.join(source, timeout) {
            val sent = latest?.takeIf { it.source == source }
            val reply = try { get(sent?.etag) } catch (_: IOException) { return@join null }
            val result = when (reply.code) {
                304 -> sent?.takeIf { it.etag != null }
                200 -> PageStore.Listing.parse(reply.text)?.let { Answer(source, reply.etag, it) }
                else -> null
            }
            if (!current()) return@join null
            latest = result
            result
        }
        return answer?.takeIf { current() && latest === it }
    }
}
