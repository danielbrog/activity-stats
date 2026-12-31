package com.danielbrog.activitystats.location

import com.danielbrog.activitystats.stats.StatsEngine

/** A ride whose recording was cut off, waiting for the rider to continue or finish it. */
data class CutOffRide(
    val id: String,
    val title: String,
    /** When it was cut off; see [cutOffTime]. */
    val cutOffAtMillis: Long,
    val distanceMeters: Double,
) {
    /**
     * Whether the ride can still be continued: up to [CONTINUE_LIMIT_HOURS] after the cut-off.
     * After that it can only be finished. If the phone's clock was set back to before the
     * cut-off, there is no telling how long ago it was, so the rider may decide.
     */
    fun canContinue(nowMillis: Long): Boolean = nowMillis - cutOffAtMillis <= CONTINUE_LIMIT_HOURS * 3_600_000L

    companion object {
        /** How long after the cut-off a ride can still be continued. */
        const val CONTINUE_LIMIT_HOURS = 12
    }
}

/**
 * The fixes the stats are worked out from: all but the inaccurate ones, which say nothing about
 * where or when the rider was riding.
 */
fun trustedFixes(points: List<GpsData>): List<GpsData> = points.filter { it.status != FixStatus.DroppedAccuracy }

/** When a ride with the saved [points] was cut off: at its last trusted fix, or its start if it has none. */
fun cutOffTime(startedAtMillis: Long, points: List<GpsData>): Long =
    trustedFixes(points).maxOfOrNull { it.timeMillis }?.coerceAtLeast(startedAtMillis) ?: startedAtMillis

/** What the recording service needs to carry on a ride that was cut off, rebuilt by [restoreRecording]. */
class RestoredRecording(
    /** Has seen every saved fix, so its totals carry on from the cut-off. */
    val stats: StatsEngine,
    /** The highest [GpsData.seq] saved. New fixes must go on from it: a repeated one isn't saved. */
    val lastSeq: Int,
    /** The [GpsData.stretch] for the fixes from here on, so nothing across the gap is counted. */
    val nextStretch: Int,
    val cutOffAtMillis: Long,
    /** Time in manual pauses before the cut-off, without the gap after it. */
    val pausedBeforeCutOffMs: Long,
    /** The live state to carry on from, with the gap up to now counted as paused time. */
    val state: TrackingUiState,
)

/**
 * Rebuilds a recording from its saved [points], to continue it at [nowMillis]. The gap since the
 * cut-off is treated like a manual pause: a new stretch, whose distance and time aren't counted.
 * Earlier pauses are measured between the fixes around them, which is close enough for the Time
 * on screen. The live fix list holds the newest [maxFixes].
 */
fun restoreRecording(
    startedAtMillis: Long,
    points: List<GpsData>,
    nowMillis: Long,
    maxFixes: Int,
): RestoredRecording {
    val ordered = points.sortedBy { it.seq }
    val engine = StatsEngine(startedAtMillis)
    ordered.forEach(engine::add)
    val cutOffAt = cutOffTime(startedAtMillis, ordered)
    val pausedBefore = trustedFixes(ordered).zipWithNext().sumOf { (a, b) ->
        if (a.stretch == b.stretch) 0L else (b.timeMillis - a.timeMillis).coerceAtLeast(0L)
    }
    val stats = engine.snapshot(cutOffAt).copy(currentSpeedMps = 0.0, isPaused = false)
    return RestoredRecording(
        stats = engine,
        lastSeq = ordered.lastOrNull()?.seq ?: 0,
        nextStretch = (ordered.maxOfOrNull { it.stretch } ?: -1) + 1,
        cutOffAtMillis = cutOffAt,
        pausedBeforeCutOffMs = pausedBefore,
        state = TrackingUiState(
            isTracking = true,
            fixes = ordered.takeLast(maxFixes).reversed(),
            route = Route.startLine(Route.of(ordered)),
            totalCount = ordered.size,
            keptCount = ordered.count { it.status == FixStatus.Kept },
            startedAtMillis = startedAtMillis,
            stats = stats,
            pausedMs = pausedBefore + (nowMillis - cutOffAt).coerceAtLeast(0L),
        ),
    )
}
