package com.danielbrog.activitystats.segments.ui

import com.danielbrog.activitystats.data.SegmentEntity
import com.danielbrog.activitystats.data.SegmentStatus
import com.danielbrog.activitystats.sync.ReviewTally

// What the Public segments screen says after sending: kept here, with the screen, rather than in the sync layer.

/**
 * One message for a press of the button: how the submits in [submitted] and the withdraws in
 * [withdrawn] went. Plain Kotlin, unit-tested.
 */
fun reviewMessage(submitted: ReviewTally, withdrawn: ReviewTally): String = listOfNotNull(
    submitted.done.takeIf { it > 0 }?.let { "Submitted ${segments(it)} for review." },
    submitted.notFound.takeIf { it > 0 }?.let { "${segments(it)} not on the server yet: try again once backed up." },
    submitted.notAllowed.takeIf { it > 0 }?.let { "${segments(it)} already public." },
    submitted.failed.takeIf { it > 0 }?.let { "${segments(it)} couldn't be submitted. Try again." },
    "Today's submit limit is reached; the rest can go tomorrow.".takeIf { submitted.limited },
    withdrawn.done.takeIf { it > 0 }?.let { "Withdrew ${segments(it)}: private again." },
    withdrawn.notAllowed.takeIf { it > 0 }?.let { "${segments(it)} no longer waiting for review." },
    withdrawn.notFound.takeIf { it > 0 }?.let { "${segments(it)} not on the server." },
    withdrawn.failed.takeIf { it > 0 }?.let { "${segments(it)} couldn't be withdrawn. Try again." },
    "Today's edit limit is reached; withdraw the rest tomorrow.".takeIf { withdrawn.limited },
    "Couldn't confirm your sign-in. Try again.".takeIf { submitted.signInRejected || withdrawn.signInRejected },
    "Couldn't reach the server. Try again.".takeIf { submitted.unreachable || withdrawn.unreachable },
).joinToString(" ").ifEmpty { "Nothing was sent." }

/** The button's label for [plan]: what pressing it does, like "Submit 2 · Withdraw 1". */
internal fun buttonLabelOf(plan: ReviewPlan): String = listOfNotNull(
    plan.submit.size.takeIf { it > 0 }?.let { "Submit $it" },
    plan.withdraw.size.takeIf { it > 0 }?.let { "Withdraw $it" },
).joinToString("  ·  ").ifEmpty { "Tick segments to submit or withdraw" }

/** A segment's status as its row shows it. Plain Kotlin, unit-tested. */
internal fun statusTextOf(segment: SegmentEntity): String = when {
    // Only a segment that could still go up says so; one waiting or public is there already.
    segment.status in NOT_YET_SENT && !reachesServer(segment) -> "Not backed up yet"
    else -> when (segment.status) {
        SegmentStatus.PRIVATE -> "Private"
        SegmentStatus.SUBMITTED -> "Waiting for review"
        SegmentStatus.PUBLIC -> "Public"
        SegmentStatus.REJECTED -> "Not approved"
        SegmentStatus.UNPUBLISHED -> "Taken down"
    }
}

/** The statuses a segment can be submitted from. */
private val NOT_YET_SENT = setOf(SegmentStatus.PRIVATE, SegmentStatus.REJECTED, SegmentStatus.UNPUBLISHED)

private fun segments(n: Int) = if (n == 1) "1 segment" else "$n segments"
