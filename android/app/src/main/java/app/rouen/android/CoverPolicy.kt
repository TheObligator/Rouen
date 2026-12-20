package app.rouen.android

internal object CoverPolicy {
    fun prepare(playing: Boolean, slow: Boolean, reserve: Long, buffering: Boolean) =
        playing && (buffering || slow && reserve in 1..6000)

    fun retry(active: Any?, staging: Boolean, warming: Any?) =
        (active ?: warming.takeIf { staging })?.toString()
}
