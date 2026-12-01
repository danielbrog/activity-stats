package com.danielbrog.activitystats.segments.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.danielbrog.activitystats.R
import com.danielbrog.activitystats.data.SegmentEntity
import com.danielbrog.activitystats.data.SegmentStatus
import com.danielbrog.activitystats.data.SyncState
import com.danielbrog.activitystats.stats.DistanceUnit
import com.danielbrog.activitystats.stats.Format
import com.danielbrog.activitystats.ui.theme.ActivityStatsTheme

/**
 * "Public segments", opened from Settings: your segments, to tick and send for review so they
 * can become public. Out of the way on purpose; nothing else in the app asks you to submit.
 * Needs an account ([onOpenAccount] when signed out).
 */
@Composable
fun PublicSegmentsScreen(
    onBack: () -> Unit,
    onOpenAccount: () -> Unit,
    modifier: Modifier = Modifier,
    viewModel: PublicSegmentsViewModel = viewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val selected by viewModel.selected.collectAsStateWithLifecycle()
    val busy by viewModel.busy.collectAsStateWithLifecycle()
    val unit by viewModel.unit.collectAsStateWithLifecycle()
    val message by viewModel.message.collectAsStateWithLifecycle()
    val snackbarHostState = remember { SnackbarHostState() }
    LaunchedEffect(message) {
        val text = message ?: return@LaunchedEffect
        // Cleared only once shown: clearing first changes the key and cancels this effect,
        // which would take the snackbar straight down again.
        snackbarHostState.showSnackbar(text)
        viewModel.messageShown()
    }
    Box(modifier.fillMaxSize()) {
        PublicSegmentsContent(
            state = state,
            selected = selected,
            busy = busy,
            unit = unit,
            onBack = onBack,
            onOpenAccount = onOpenAccount,
            onToggle = viewModel::toggle,
            onApply = viewModel::applySelected,
        )
        SnackbarHost(snackbarHostState, modifier = Modifier.align(Alignment.BottomCenter))
    }
}

@Composable
private fun PublicSegmentsContent(
    state: PublicSegmentsScreenState,
    selected: Set<String>,
    busy: Boolean,
    unit: DistanceUnit,
    onBack: () -> Unit,
    onOpenAccount: () -> Unit,
    onToggle: (String) -> Unit,
    onApply: () -> Unit,
) {
    var confirming by rememberSaveable { mutableStateOf(false) }
    Column(modifier = Modifier.fillMaxSize().padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onBack) {
                Icon(painterResource(R.drawable.ic_arrow_back), contentDescription = "Back")
            }
            Text(
                "Public segments",
                style = MaterialTheme.typography.headlineSmall,
                modifier = Modifier.semantics { heading() },
            )
        }
        Spacer(Modifier.height(8.dp))
        Text(
            "Send your segments for review. Once approved, a segment becomes public: anyone can " +
                "ride it and compare with themselves. Your own copy and efforts stay yours.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(16.dp))

        when (state) {
            PublicSegmentsScreenState.Loading -> Centered { CircularProgressIndicator() }
            PublicSegmentsScreenState.NotConfigured -> Centered {
                Note("This build has no server, so segments can't be submitted.")
            }
            PublicSegmentsScreenState.SignedOut -> Centered {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Note("Submitting a segment needs an account, so the server has your segment.")
                    Spacer(Modifier.height(16.dp))
                    Button(onClick = onOpenAccount) { Text("Sign in") }
                }
            }
            is PublicSegmentsScreenState.Ready -> if (state.segments.isEmpty()) {
                Centered { Note("No segments yet. Open a ride and choose Create segment from its menu.") }
            } else {
                // Three lists, each only when it has segments: what can still go, what waits, what's public.
                val sections = listOf(
                    "To submit" to state.segments.filter {
                        reviewActionOf(it).let { o -> o == ReviewAction.Submit || o == ReviewAction.NotBackedUp }
                    },
                    "Waiting for review" to state.segments.filter { reviewActionOf(it) == ReviewAction.Withdraw },
                    "Approved" to state.segments.filter { reviewActionOf(it) == ReviewAction.None },
                ).filter { (_, list) -> list.isNotEmpty() }
                LazyColumn(
                    modifier = Modifier.weight(1f),
                    contentPadding = PaddingValues(vertical = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    sections.forEach { (title, list) ->
                        item(key = title) {
                            Text(
                                title,
                                style = MaterialTheme.typography.titleSmall,
                                color = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.padding(top = 12.dp, bottom = 4.dp).semantics { heading() },
                            )
                        }
                        items(list, key = { it.id }) { segment ->
                            SegmentRow(
                                segment = segment,
                                checked = segment.id in selected,
                                busy = busy,
                                unit = unit,
                                onToggle = { onToggle(segment.id) },
                            )
                        }
                    }
                }
                Spacer(Modifier.height(8.dp))
                // Only ticks still offered count, so a row that changed since isn't sent.
                val plan = reviewPlanOf(state.segments, selected)
                Button(
                    onClick = { confirming = true },
                    enabled = !plan.isEmpty && !busy,
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(buttonLabelOf(plan)) }
                if (confirming) {
                    ConfirmDialog(
                        plan = plan,
                        onConfirm = {
                            confirming = false
                            onApply()
                        },
                        onDismiss = { confirming = false },
                    )
                }
            }
        }
    }
}

/** Asks before sending, saying what will happen, with the privacy warning when anything is submitted. */
@Composable
private fun ConfirmDialog(plan: ReviewPlan, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (plan.submit.isEmpty()) "Withdraw from review?" else "Submit for review?") },
        text = {
            Text(
                listOfNotNull(
                    plan.submit.size.takeIf { it > 0 }?.let {
                        "${count(it)} will be sent for review. Once approved, a segment's line becomes " +
                            "public: avoid segments that start or end near your home or anywhere else private."
                    },
                    plan.withdraw.size.takeIf {
                        it > 0
                    }?.let { "${count(it)} will be taken out of review and stay private." },
                ).joinToString("\n\n"),
            )
        },
        confirmButton = { TextButton(onClick = onConfirm) { Text(buttonLabelOf(plan)) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

private fun count(n: Int) = if (n == 1) "1 segment" else "$n segments"

/**
 * One segment: a tick box when there is something to do with it (submit it, or withdraw it while
 * it waits), and its distance and status. The box sits in a fixed slot, empty on rows with nothing
 * to do, so every name lines up.
 */
@Composable
private fun SegmentRow(
    segment: SegmentEntity,
    checked: Boolean,
    busy: Boolean,
    unit: DistanceUnit,
    onToggle: () -> Unit,
) {
    val option = reviewActionOf(segment)
    val canTick = option == ReviewAction.Submit || option == ReviewAction.Withdraw
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            // A row with something to do ticks as a whole, so it's easy to hit; the box only shows
            // the state. Others aren't checkboxes at all, so TalkBack doesn't call them disabled ones.
            .then(
                if (canTick) {
                    Modifier.toggleable(value = checked, enabled = !busy, role = Role.Checkbox, onValueChange = {
                        onToggle()
                    })
                } else {
                    Modifier
                },
            )
            .padding(vertical = 4.dp),
    ) {
        Box(Modifier.size(TICK_SLOT), contentAlignment = Alignment.Center) {
            if (canTick) Checkbox(checked = checked, onCheckedChange = null, enabled = !busy)
        }
        Column(modifier = Modifier.weight(1f).padding(start = 8.dp)) {
            Text(segment.name, style = MaterialTheme.typography.titleMedium)
            Text(
                "${Format.distance(segment.distanceMeters, unit)}  ·  ${statusText(segment, option)}",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            segment.reviewNote
                ?.takeIf { segment.status == SegmentStatus.REJECTED || segment.status == SegmentStatus.UNPUBLISHED }
                ?.let { note ->
                    Text(
                        "Reason: $note",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
        }
    }
}

/** The same width on every row, box or not, so the names line up. */
private val TICK_SLOT = 48.dp

private fun statusText(segment: SegmentEntity, option: ReviewAction): String = when {
    option == ReviewAction.NotBackedUp -> "Not backed up yet"
    else -> when (segment.status) {
        SegmentStatus.PRIVATE -> "Private"
        SegmentStatus.SUBMITTED -> "Waiting for review"
        SegmentStatus.PUBLIC -> "Public"
        SegmentStatus.REJECTED -> "Not approved"
        SegmentStatus.UNPUBLISHED -> "Taken down"
    }
}

@Composable
private fun Centered(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { content() }
}

@Composable
private fun Note(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodyLarge,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        textAlign = TextAlign.Center,
    )
}

@Preview(showBackground = true, heightDp = 640)
@Composable
private fun PublicSegmentsPreview() {
    fun segment(
        id: String,
        name: String,
        status: SegmentStatus,
        sync: SyncState = SyncState.SYNCED,
        note: String? = null,
    ) = SegmentEntity(
        id = id,
        userId = "u",
        name = name,
        path = "",
        distanceMeters = 1_240.0,
        createdAt = 0,
        updatedAt = 0,
        syncState = sync,
        status = status,
        reviewNote = note,
    )
    ActivityStatsTheme {
        PublicSegmentsContent(
            state = PublicSegmentsScreenState.Ready(
                userId = "u",
                segments = listOf(
                    segment("a", "Bayview climb", SegmentStatus.PRIVATE),
                    segment("b", "Lakeshore sprint", SegmentStatus.SUBMITTED),
                    segment("c", "Ridge road", SegmentStatus.REJECTED, note = "Starts on private land"),
                    segment("d", "New loop", SegmentStatus.PRIVATE, sync = SyncState.LOCAL_ONLY),
                    segment("e", "Harbour hill", SegmentStatus.PUBLIC),
                ),
            ),
            selected = setOf("a"),
            busy = false,
            unit = DistanceUnit.Km,
            onBack = {},
            onOpenAccount = {},
            onToggle = {},
            onApply = {},
        )
    }
}
