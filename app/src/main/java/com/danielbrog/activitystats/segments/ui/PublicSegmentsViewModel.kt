package com.danielbrog.activitystats.segments.ui

import android.app.Application
import android.database.sqlite.SQLiteException
import android.util.Log
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.danielbrog.activitystats.ActivityStatsApp
import com.danielbrog.activitystats.account.AccountState
import com.danielbrog.activitystats.account.AuthConfig
import com.danielbrog.activitystats.data.SegmentEntity
import com.danielbrog.activitystats.data.SegmentStatus
import com.danielbrog.activitystats.data.SyncState
import com.danielbrog.activitystats.settings.DisplaySettingsRepository
import com.danielbrog.activitystats.stats.DistanceUnit
import com.danielbrog.activitystats.sync.CloudReview
import com.danielbrog.activitystats.sync.HttpSyncApi
import com.danielbrog.activitystats.sync.ReviewTally
import com.danielbrog.activitystats.sync.SegmentReviewApi
import com.danielbrog.activitystats.sync.SegmentReviewer
import java.io.IOException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * What ticking a segment on the Public segments screen does: an action, not a status (that is
 * [SegmentStatus]). Why there is nothing to do, such as not being backed up, is shown in its
 * row's text ([statusTextOf]), not here.
 */
enum class SegmentReviewAction {
    /**
     * Private, rejected or taken down, and going to the server: ticking submits it. One waiting
     * to sync is usually already there (a rename waiting to go up); if it isn't yet, the server
     * says so and the screen asks to try again once backed up.
     */
    Submit,

    /** Waiting for review: ticking withdraws it. */
    Withdraw,

    /** Nothing to do: public already, or not going to the server (no account, or refused). */
    None,
}

/**
 * Whether [segment] is, or is about to be, on the server: synced, or waiting to sync. One made
 * without an account, or that the server refused, isn't going there.
 */
internal fun reachesServer(segment: SegmentEntity): Boolean =
    segment.syncState == SyncState.SYNCED || segment.syncState == SyncState.PENDING

/** Plain Kotlin, unit-tested: what ticking [segment] does on the Public segments screen. */
internal fun segmentReviewActionOf(segment: SegmentEntity): SegmentReviewAction = when (segment.status) {
    SegmentStatus.SUBMITTED -> SegmentReviewAction.Withdraw
    SegmentStatus.PUBLIC -> SegmentReviewAction.None
    SegmentStatus.PRIVATE, SegmentStatus.REJECTED, SegmentStatus.UNPUBLISHED ->
        if (reachesServer(segment)) SegmentReviewAction.Submit else SegmentReviewAction.None
}

/**
 * [userId]'s active segments: the ones they own that aren't deleted, which the screen lists.
 * "Active" as in `SegmentDao.activeSegments`. Plain Kotlin, unit-tested.
 */
internal fun activeSegmentsOf(segments: List<SegmentEntity>, userId: String): List<SegmentEntity> =
    segments.filter { it.userId == userId && it.deletedAt == null }

/** The screen's lists, in the order shown. */
enum class SegmentSection(val title: String) {
    /** Never sent: private, or not backed up yet. */
    ToSubmit("To submit"),

    /** Sent and waiting for an admin. Ticking withdraws. */
    Waiting("Waiting for review"),

    /** Rejected or taken down, with the reason. Ticking submits again. */
    NotApproved("Not approved"),

    /** Public. Nothing to do yet. */
    Approved("Approved"),
}

/** Which list [segment] goes in, by its review status. */
internal fun sectionOf(segment: SegmentEntity): SegmentSection = when (segment.status) {
    SegmentStatus.PRIVATE -> SegmentSection.ToSubmit
    SegmentStatus.SUBMITTED -> SegmentSection.Waiting
    SegmentStatus.REJECTED, SegmentStatus.UNPUBLISHED -> SegmentSection.NotApproved
    SegmentStatus.PUBLIC -> SegmentSection.Approved
}

/** [segments] split into the screen's lists, in order, leaving out empty ones. Plain Kotlin, unit-tested. */
internal fun sectionsOf(segments: List<SegmentEntity>): List<Pair<SegmentSection, List<SegmentEntity>>> {
    val bySection = segments.groupBy(::sectionOf)
    return SegmentSection.entries.mapNotNull { section -> bySection[section]?.let { section to it } }
}

/** What pressing the screen's one button sends: the ids to submit, then those to withdraw. */
internal data class ReviewPlan(val submit: List<String>, val withdraw: List<String>) {
    val isEmpty: Boolean get() = submit.isEmpty() && withdraw.isEmpty()
}

/**
 * The plan for the ticked [selected] among [segments], from what each can do now (a row may have
 * changed since it was ticked): ticked ones that can be submitted are, ticked waiting ones are
 * withdrawn, anything else is left alone. Plain Kotlin, unit-tested.
 */
internal fun reviewPlanOf(segments: List<SegmentEntity>, selected: Set<String>): ReviewPlan {
    val ticked = segments.filter { it.id in selected }
    return ReviewPlan(
        submit = ticked.filter { segmentReviewActionOf(it) == SegmentReviewAction.Submit }.map { it.id },
        withdraw = ticked.filter { segmentReviewActionOf(it) == SegmentReviewAction.Withdraw }.map { it.id },
    )
}

/** The screen's state: who is signed in, and their segments (null while loading). */
sealed interface PublicSegmentsScreenState {
    data object NotConfigured : PublicSegmentsScreenState
    data object Loading : PublicSegmentsScreenState
    data object SignedOut : PublicSegmentsScreenState

    /** [segments] are [userId]'s own. */
    data class Ready(val userId: String, val segments: List<SegmentEntity>) : PublicSegmentsScreenState
}

/**
 * The "Public segments" screen, opened from Settings: lists your segments, and its one button
 * submits the ticked ones not yet sent and withdraws the ticked ones waiting for review. Each answer is saved on the phone at once, so its
 * row changes, and a sync is asked for, which also corrects it should a sync already running
 * have written an older status over it.
 */
class PublicSegmentsViewModel(application: Application) : AndroidViewModel(application) {

    private val app = application as ActivityStatsApp
    private val auth = app.authRepository
    private val segments = app.segmentRepository

    val state: StateFlow<PublicSegmentsScreenState> = combine(auth.state, segments.allSegments) { account, all ->
        when (account) {
            AccountState.NotConfigured -> PublicSegmentsScreenState.NotConfigured
            AccountState.Loading -> PublicSegmentsScreenState.Loading
            AccountState.SignedOut -> PublicSegmentsScreenState.SignedOut
            is AccountState.SignedIn -> PublicSegmentsScreenState.Ready(
                account.userId,
                activeSegmentsOf(all, account.userId),
            )
        }
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000L), PublicSegmentsScreenState.Loading)

    val unit: StateFlow<DistanceUnit> = DisplaySettingsRepository(application).settings
        .map { it.unit }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000L), DistanceUnit.Km)

    private val _selected = MutableStateFlow<Set<String>>(emptySet())

    /** Ids of the ticked segments. */
    val selected: StateFlow<Set<String>> = _selected.asStateFlow()

    private val _busy = MutableStateFlow(false)

    /** True while requests are being sent; the buttons are off meanwhile. */
    val busy: StateFlow<Boolean> = _busy.asStateFlow()

    private val _message = MutableStateFlow<String?>(null)

    /** A message to show once, then clear with [messageShown]. */
    val message: StateFlow<String?> = _message.asStateFlow()

    fun toggle(id: String) {
        _selected.update { if (id in it) it - id else it + id }
    }

    fun messageShown() {
        _message.value = null
    }

    /**
     * Submits the ticked segments that can be submitted, then withdraws the ticked ones waiting
     * for review, one by one. Submitting stops early at the day's limit; withdrawing still goes
     * ahead then (it counts as an edit), but not after sign-in or connection trouble.
     */
    fun applySelected() {
        val listed = (state.value as? PublicSegmentsScreenState.Ready) ?: return
        val plan = reviewPlanOf(listed.segments, _selected.value)
        // One batch at a time: claims busy only if it was free, in one atomic step.
        if (plan.isEmpty || !_busy.compareAndSet(expect = false, update = true)) return
        viewModelScope.launch {
            try {
                val config = AuthConfig.current
                if (config == null) {
                    _message.value = "This build has no server."
                    return@launch
                }
                val session = try {
                    auth.freshSession()
                } catch (e: IOException) {
                    _message.value = "Couldn't reach the server. Try again."
                    return@launch
                }
                // Signed out, or signed in as someone else since the list was shown.
                if (session == null || session.userId != listed.userId) {
                    _message.value = "Sign in again to continue."
                    return@launch
                }
                val reviewer = SegmentReviewer(HttpSyncApi(config.apiUrl, session.accessToken), ::saveReview)
                val stillSignedIn = { auth.signedInUserId == session.userId }
                val submitted = reviewer.run(plan.submit, SegmentReviewApi::submitSegment, stillSignedIn)
                val withdrawn = if (submitted.tally.signInRejected || submitted.tally.unreachable) {
                    SegmentReviewer.Report(ReviewTally(), emptyList())
                } else {
                    reviewer.run(plan.withdraw, SegmentReviewApi::withdrawSegment, stillSignedIn)
                }
                // A refused token is refreshed before the next try, as the sync does.
                if (submitted.tally.signInRejected || withdrawn.tally.signInRejected) auth.tokenRejected()
                _selected.update { it - (submitted.answered + withdrawn.answered).toSet() }
                _message.value = reviewMessage(submitted.tally, withdrawn.tally)
            } finally {
                // Whatever happened, even leaving the screen part way: brings the phone in line.
                auth.requestSyncIfSignedIn()
                _busy.value = false
            }
        }
    }

    /**
     * Saves a review the server replied with, so its row changes before the next sync. A
     * database error is only logged: the sync brings the same review down anyway.
     */
    private suspend fun saveReview(review: CloudReview, status: SegmentStatus) {
        try {
            segments.applyReview(review, status)
        } catch (e: SQLiteException) {
            Log.w(TAG, "Couldn't save the review of ${review.segmentId}", e)
        }
    }

    private companion object {
        const val TAG = "PublicSegments"
    }
}
