package com.danielbrog.activitystats.sync

import com.danielbrog.activitystats.account.AccountHttp.HttpException
import com.danielbrog.activitystats.data.SegmentStatus
import java.io.IOException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext

/**
 * How a batch of submits (or one withdraw) went. Immutable. The screen turns it into a message
 * (see `reviewMessage` in segments/ui), so no user-facing text lives in the sync layer.
 */
data class ReviewTally(
    val done: Int = 0,
    val notFound: Int = 0,
    val notAllowed: Int = 0,
    val failed: Int = 0,
    /** Stopped early: the day's limit was reached. */
    val limited: Boolean = false,
    /** Stopped early: the server didn't accept the sign-in (it is refreshed for the next try). */
    val signInRejected: Boolean = false,
    /** Stopped early: the server couldn't be reached, so the rest would fail the same way. */
    val unreachable: Boolean = false,
) {
    fun add(result: ReviewResult): ReviewTally = when (result) {
        is ReviewResult.Done -> copy(done = done + 1)
        ReviewResult.NotFound -> copy(notFound = notFound + 1)
        is ReviewResult.NotAllowed -> copy(notAllowed = notAllowed + 1)
        is ReviewResult.LimitReached -> copy(limited = true)
        is ReviewResult.Rejected -> copy(failed = failed + 1)
    }

    /** The server answered, but with trouble worth retrying later (a race, a server error). */
    fun addFailure(): ReviewTally = copy(failed = failed + 1)

    fun withSignInRejected(): ReviewTally = copy(signInRejected = true)

    fun withUnreachable(): ReviewTally = copy(unreachable = true)

    /** Stop sending: nothing more will get through today, with this sign-in, or without a connection. */
    val stopped: Boolean get() = limited || signInRejected || unreachable
}

/**
 * Sends submits or withdraws one segment at a time and saves each review the server replies
 * with through [save] (a [SegmentStatus] this version doesn't know is skipped, as the sync does).
 * Plain Kotlin with an interface for the server, so tests use a fake, like [SegmentUploader].
 */
class SegmentReviewer(
    private val api: SegmentReviewApi,
    private val save: suspend (CloudReview, SegmentStatus) -> Unit,
) {
    /** What happened, and the ids the server answered for (whatever the answer). */
    data class Report(val tally: ReviewTally, val answered: List<String>)

    /**
     * Sends [call] for each of [ids] in turn. Stops early at the day's limit, a refused sign-in,
     * no connection, when [stillSignedIn] turns false, or when cancelled. A request already sent
     * always finishes and its reply is saved, even if the caller is cancelled meanwhile: the
     * server has acted on it, so the phone must know.
     */
    suspend fun run(
        ids: List<String>,
        call: suspend SegmentReviewApi.(String) -> ReviewResult,
        stillSignedIn: () -> Boolean = { true },
    ): Report {
        var tally = ReviewTally()
        val answered = mutableListOf<String>()
        for (id in ids) {
            if (tally.stopped || !stillSignedIn() || !currentCoroutineContext().isActive) break
            tally = try {
                val result = withContext(NonCancellable) {
                    api.call(id).also { saveReviewOf(it) }
                }
                answered += id
                tally.add(result)
            } catch (e: SignInRejectedException) {
                tally.withSignInRejected()
            } catch (e: HttpException) {
                // The server answered. API Gateway's own rate limit means stop; anything else
                // (a race's 503, a server error) only concerns this segment.
                if (e.code == 429) tally.addFailure().withUnreachable() else tally.addFailure()
            } catch (e: IOException) {
                // No answer at all: every later request would wait for the same timeout.
                tally.withUnreachable()
            }
        }
        return Report(tally, answered)
    }

    private suspend fun saveReviewOf(result: ReviewResult) {
        val review = when (result) {
            is ReviewResult.Done -> result.review
            is ReviewResult.NotAllowed -> result.current ?: return
            else -> return
        }
        val status = SegmentStatus.fromServer(review.status) ?: return
        save(review, status)
    }
}
