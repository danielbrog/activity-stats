package com.danielbrog.activitystats.location

import com.danielbrog.activitystats.stats.displayTimeMs
import com.danielbrog.activitystats.stats.summarize
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Continuing a ride that was cut off: the gap counts for nothing, and what was ridden is kept. */
class CutOffRideTest {

    private val start = 1_000_000_000L
    private val hourMs = 3_600_000L
    private val metresPerDegreeLatitude = 111_195.0

    private fun fix(
        seq: Int,
        second: Int,
        northMeters: Double,
        speed: Float = 10f,
        stretch: Int = 0,
        status: FixStatus = FixStatus.Kept,
    ) = GpsData(
        seq = seq,
        timeMillis = start + second * 1_000L,
        latitude = 43.65 + northMeters / metresPerDegreeLatitude,
        longitude = -79.38,
        accuracyMeters = 5f,
        speedMps = speed,
        status = status,
        stretch = stretch,
    )

    /** One fix a second at 10 m/s for 100 s: 1 km. */
    private val firstKm = (0..100).map { fix(seq = it + 1, second = it, northMeters = it * 10.0) }

    private fun restore(points: List<GpsData>, atSecond: Int, maxFixes: Int = 1_000) =
        restoreRecording(start, points, nowMillis = start + atSecond * 1_000L, maxFixes = maxFixes)

    private fun rideCutOffAt(millis: Long) = CutOffRide("id", "Morning ride", millis, distanceMeters = 0.0)

    @Test
    fun canBeContinuedForTwelveHours() {
        val ride = rideCutOffAt(start)
        assertTrue(ride.canContinue(start + 12 * hourMs - 1))
        assertTrue(ride.canContinue(start + 12 * hourMs))
        assertFalse(ride.canContinue(start + 12 * hourMs + 1))
    }

    @Test
    fun canBeContinuedWhenTheClockWasSetBack() {
        assertTrue(rideCutOffAt(start).canContinue(start - 48 * hourMs))
    }

    @Test
    fun theRestoredStatsAreTheOnesFinishWouldSave() {
        assertEquals(summarize(start, firstKm), restore(firstKm, atSecond = 700).state.stats)
    }

    @Test
    fun nothingAcrossTheGapIsCounted() {
        val restored = restore(firstKm, atSecond = 700)
        // Carried 5 km while the app was dead, then another 1 km ridden in 100 s.
        (0..100).forEach {
            val seq = restored.lastSeq + 1 + it
            restored.stats.add(fix(seq, 700 + it, 6_000.0 + it * 10, stretch = restored.nextStretch))
        }
        val stats = restored.stats.snapshot(start + 800_000L)
        assertEquals(2_000.0, stats.distanceMeters, 1.0)
        assertEquals(200_000L, stats.movingMs)
        assertEquals(10.0, stats.maxSpeedMps, 0.1)
        // Elapsed includes the gap, as it does a manual pause.
        assertEquals(800_000L, stats.elapsedMs)
    }

    @Test
    fun standingStillAfterContinueAddsOnlyElapsedTime() {
        val restored = restore(firstKm, atSecond = 700)
        // The new stretch's first good fix is always kept; the rest are dropped as standing still.
        (0..60).forEach {
            val status = if (it == 0) FixStatus.Kept else FixStatus.DroppedStationary
            val seq = restored.lastSeq + 1 + it
            restored.stats.add(fix(seq, 700 + it, 6_000.0, speed = 0f, restored.nextStretch, status))
        }
        val stats = restored.stats.snapshot(start + 760_000L)
        assertEquals(restored.state.stats.distanceMeters, stats.distanceMeters, 0.0)
        assertEquals(100_000L, stats.movingMs)
        assertEquals(760_000L, stats.elapsedMs)
    }

    @Test
    fun theTimeWithoutAutoPauseLeavesOutPausesAndTheGap() {
        // Ridden 0-100 s, paused to 160 s, ridden to 200 s, cut off, continued at 1,000 s.
        val points = firstKm + (160..200).map { fix(it, it, it * 10.0, stretch = 1) }
        val restored = restore(points, atSecond = 1_000)
        assertEquals(60_000L, restored.pausedBeforeCutOffMs)
        assertEquals(860_000L, restored.state.pausedMs)
        val time = displayTimeMs(
            autoPause = false,
            isTracking = true,
            stats = restored.state.stats,
            startedAtMillis = start,
            nowMillis = start + 1_010_000L,
            pausedMs = restored.state.pausedMs,
        )
        assertEquals(150_000L, time) // 100 s + 40 s + the 10 s since Continue
        assertEquals(2, restored.nextStretch)
    }

    @Test
    fun aClockSetBackGivesNoNegativeGap() {
        assertEquals(0L, restore(firstKm, atSecond = -500).state.pausedMs)
    }

    @Test
    fun aRideWithNoFixesWasCutOffAtItsStart() {
        val restored = restore(emptyList(), atSecond = 30)
        assertEquals(start, restored.cutOffAtMillis)
        assertEquals(0, restored.lastSeq)
        assertEquals(0, restored.nextStretch)
        assertEquals(30_000L, restored.state.pausedMs)
        assertEquals(0.0, restored.state.stats.distanceMeters, 0.0)
    }

    @Test
    fun inaccurateFixesDoNotMoveTheCutOff() {
        // Continued once already, but only inaccurate fixes came before it was cut off again.
        val poor = (1..5).map {
            fix(101 + it, 900 + it, 5_000.0, stretch = 1, status = FixStatus.DroppedAccuracy)
        }
        val points = firstKm + poor
        assertEquals(start + 100_000L, cutOffTime(start, points))
        assertEquals(start, cutOffTime(start, poor))
        // What Finish saves: elapsed runs exactly to the cut-off.
        assertEquals(100_000L, summarize(start, trustedFixes(points)).elapsedMs)
        // Their numbers are still taken, so new fixes don't reuse them.
        val restored = restore(points, atSecond = 1_000)
        assertEquals(106, restored.lastSeq)
        assertEquals(2, restored.nextStretch)
    }

    @Test
    fun aCutOffBeforeTheStartIsTheStart() {
        // The phone's clock was ahead of the GPS's when Start was pressed.
        assertEquals(start, cutOffTime(start, listOf(fix(1, second = -20, northMeters = 0.0))))
    }

    @Test
    fun anAutoPauseBeforeTheCutOffIsNotShown() {
        val stopped = (101..110).map { fix(it + 1, it, 1_000.0, speed = 0f, status = FixStatus.DroppedStationary) }
        assertFalse(restore(firstKm + stopped, atSecond = 700).state.stats.isPaused)
    }

    @Test
    fun theLiveScreenGetsTheRouteAndTheNewestFixes() {
        val state = restore(firstKm, atSecond = 700, maxFixes = 10).state
        assertTrue(state.isTracking)
        assertEquals(101, state.totalCount)
        assertEquals(101, state.keptCount)
        assertEquals((101 downTo 92).toList(), state.fixes.map { it.seq })
        // An empty line at the end, so the map shows a break at the gap.
        assertEquals(listOf(101, 0), state.route.map { it.size })
    }
}
