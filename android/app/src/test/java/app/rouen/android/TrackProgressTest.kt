package app.rouen.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class TrackProgressTest {
    @Test fun nowPlayingChecksTheTrackBoundaryWithoutSpinningOrPollingPausedSongsFaster() {
        fun next(position: Long, playing: Boolean = true) = TrackProgress(180000, position).nextPollMs(playing)
        assertEquals(5000L, next(90000))
        assertEquals(1500L, next(178500))
        assertEquals(500L, next(180000))
        assertEquals(5000L, next(179900, false))
        assertEquals(5000L, TrackProgress(0, 0).nextPollMs(true))
    }

    @Test fun previewArtworkSurvivesStreamOpenUntilTheMatchingCoverArrives() {
        val cover = byteArrayOf(1, 2, 3)
        val old = RoonPlayer.Now("Song", "Artist", "Album", TrackProgress(200000, 41000), cover, imageKey = "A")
        val live = old.copy(art = null, progress = TrackProgress(200000, 42000))
        val shown = live.withArtworkFrom(old)
        assertSame(cover, shown.art)
        assertSame(live.progress, shown.progress)
        assertNull(live.copy(album = "Other").withArtworkFrom(old).art)
        assertNull(live.copy(title = "Next").withArtworkFrom(old).art)
        assertNull(live.copy(imageKey = "B").withArtworkFrom(old).art)
        val fresh = byteArrayOf(4)
        assertSame(fresh, live.copy(art = fresh).withArtworkFrom(shown).art)
    }

    @Test fun roonSecondsBecomeMediaSessionMilliseconds() {
        val track = TrackProgress.fromRoon(JSONObject("""{"length":240,"seek":93.25}"""))
        assertEquals(240000L, track.durationMs)
        assertEquals(93250L, track.positionMs)
        assertEquals(94250L, track.positionAt(500000, 501000))
    }

    @Test fun pauseBufferAndResumeUseTheAudioClock() {
        val track = TrackProgress(240000, 90000)
        assertEquals(93000L, track.positionAt(600000, 603000))
        // A poll while paused supplies a new anchor at the same audio position.
        val paused = TrackProgress.fromRoon(JSONObject("""{"length":240,"seek":93,"state":"paused"}"""))
        assertEquals(93000L, paused.positionAt(603000, 603000))
        assertEquals(94100L, paused.positionAt(603000, 604100))
    }

    @Test fun nextTrackAndRemoteSeekUseFreshAnchors() {
        val next = TrackProgress.fromRoon(JSONObject("""{"length":180,"seek":0}"""))
        assertEquals(0L, next.positionAt(450000, 450000))
        assertEquals(1200L, next.positionAt(450000, 451200))
        val seek = TrackProgress.fromRoon(JSONObject("""{"length":180,"seek":177}"""))
        assertEquals(177000L, seek.positionAt(451200, 451200))
        assertEquals(180000L, seek.positionAt(451200, 457000))
        assertEquals(177000L, seek.positionAt(451200, 0))
    }

    @Test fun noDurationMeansNoInventedProgress() {
        assertNull(TrackProgress.fromRoon(JSONObject("""{"length":null,"seek":5}""")).positionAt(0, 1000))
        assertNull(TrackProgress.fromRoon(JSONObject()).positionAt(0, 1000))
        assertEquals(0L, TrackProgress.fromRoon(JSONObject("""{"length":123,"seek":-1}""")).positionMs)
        assertEquals(5000L, TrackProgress(5000, 5500).positionAt(20, 100))
    }
}
