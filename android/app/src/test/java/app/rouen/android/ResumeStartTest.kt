package app.rouen.android

import org.junit.Assert.*
import org.junit.Test

class ResumeStartTest {
    private val track = LastTrack("Song", "Artist", "Album", 240000, 144000, "art")

    @Test fun onlyAnAcknowledgedPlayCanStartCachedAudio() {
        assertEquals(ResumeReply.ACCEPTED, ResumeReply.read(Api.Reply(200, """{"ok":true}""")))
        assertEquals(ResumeReply.REFRESH, ResumeReply.read(Api.Reply(409, """{"refresh":true}""")))
        assertEquals(ResumeReply.FAILED, ResumeReply.read(Api.Reply(409, """{"ok":true}""")))
        assertEquals(ResumeReply.FAILED, ResumeReply.read(Api.Reply(200, "<html>login</html>")))
        assertEquals(ResumeReply.FAILED, ResumeReply.read(null))
    }

    @Test fun localAudioRequiresConfirmationOfThisExactRequest() {
        val gate = ResumeStart()
        assertFalse(gate.allowed(track, 7, 100))
        gate.confirm(track, 7, 200)
        assertTrue(gate.allowed(track, 7, 100))
        assertFalse(gate.allowed(track, 7, 200))
        assertFalse(gate.allowed(track.copy(), 7, 100))
        assertFalse(gate.allowed(track, 8, 100))
        assertFalse(gate.allowed(null, 7, 100))
    }

    @Test fun warmPlayerNeedsFreshContactAndReserveDuringReconnect() {
        assertTrue(ResumeStart.ready(true, false, 349))
        assertFalse(ResumeStart.ready(true, true, 0))
        assertFalse(ResumeStart.ready(false, true, 349))
        assertTrue(ResumeStart.ready(false, true, 350))
        assertFalse(ResumeStart.ready(false, false, 30000))
    }

    @Test fun stagingReportsOnlyAConfirmedEmptyLiveStartDuringCachedPlayback() {
        assertTrue(ResumeStart.waitingForAudio(true, true, 0, 0))
        assertFalse(ResumeStart.waitingForAudio(false, true, 0, 0))
        assertFalse(ResumeStart.waitingForAudio(true, false, 0, 0))
        assertFalse(ResumeStart.waitingForAudio(true, true, 5000, 0))
        assertFalse(ResumeStart.waitingForAudio(true, true, 0, 100))
    }

    @Test fun pausedReplayRequiresTheSameRecordingAndPosition() {
        assertTrue(ResumeStart.replayMatches(track, track.copy(position = 143125)))
        assertFalse(ResumeStart.replayMatches(track, null))
        assertFalse(ResumeStart.replayMatches(track, track.copy(position = 0)))
        assertFalse(ResumeStart.replayMatches(track, track.copy(image = "other")))
        assertFalse(ResumeStart.replayMatches(track, track.copy(length = 300000)))
    }

    @Test fun preparingClipUsesItsStoredBounds() {
        assertEquals(2200L, ResumeStart.target(4000, -1800, Long.MIN_VALUE, 26000))
        assertNull(ResumeStart.target(4000, -4100, Long.MIN_VALUE, 26000))
        assertNull(ResumeStart.target(4000, 20000, Long.MIN_VALUE, 26000))
        assertNull(ResumeStart.target(4000, 5000, 11000, 26000))
    }
}
