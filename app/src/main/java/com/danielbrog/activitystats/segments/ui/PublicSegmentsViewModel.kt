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

/** What the Public segments screen offers for one of your segments. */
enum class ReviewAction {
    /**
     * Private, rejected or taken down, and synced or waiting to sync: can be ticked and submitted.
     * One waiting to sync is usually already on the server (a rename waiting to go up); if it
     * isn't yet, the server says so and the screen asks to try again once backed up.
     */
    Submit,

    /** Could be submitted, but isn't going to the server: no account, or the server refused it. */
    NotBackedUp,

    /** Waiting for review: can be withdrawn. */
    Withdraw,

    /** Public already: nothing to do here. */
    None,
}

/** Plain Kotlin, unit-tested: what [segment] can do on the Public segments screen. */
internal fun reviewActionOf(segment: SegmentEntity): ReviewAction = when (segment.status) {
    SegmentStatus.SUBMITTED -> ReviewAction.Withdraw
    SegmentStatus.PUBLIC -> ReviewAction.None
    SegmentStatus.PRIVATE, SegmentStatus.REJECTED, SegmentStatus.UNPUBLISHED ->
        when (segment.syncState) {
            SyncState.SYNCED, SyncState.PENDING -> ReviewAction.Submit
            SyncState.LOCAL_ONLY, SyncState.FAILED -> ReviewAction.NotBackedUp
        }
}

/** The segments [userId] owns, not deleted: the ones the screen lists. Plain Kotlin, unit-tested. */
internal fun ownedSegmentsOf(segments: List<SegmentEntity>, userId: String): List<SegmentEntity> =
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
        submit = ticked.filter { reviewActionOf(it) == ReviewAction.Submit }.map { it.id },
        withdraw = ticked.filter { reviewActionOf(it) == ReviewAction.Withdraw }.map { it.id },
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
                ownedSegmentsOf(all, account.userId),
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
        if (plan.isEmpty || _busy.value) return
        _busy.value = true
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
