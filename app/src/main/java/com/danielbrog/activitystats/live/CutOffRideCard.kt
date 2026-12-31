package com.danielbrog.activitystats.live

import android.text.format.DateFormat
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.danielbrog.activitystats.history.RideFormat
import com.danielbrog.activitystats.location.CutOffRide
import com.danielbrog.activitystats.stats.DistanceUnit
import com.danielbrog.activitystats.stats.Format
import com.danielbrog.activitystats.ui.theme.ActivityStatsTheme

/**
 * In place of Start while a ride that was cut off waits for an answer: continue it or finish it.
 * It can't be dismissed, so the ride is never forgotten. Without [canContinue] (it was cut off
 * too long ago) it only offers Finish. The buttons do nothing unless [enabled].
 */
@Composable
fun CutOffRideCard(
    ride: CutOffRide,
    canContinue: Boolean,
    enabled: Boolean,
    unit: DistanceUnit,
    onContinue: () -> Unit,
    onFinish: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val cutOffAt = RideFormat.cutOffAt(
        ride.cutOffAtMillis,
        nowMillis = System.currentTimeMillis(),
        use24Hour = DateFormat.is24HourFormat(LocalContext.current),
    )
    val recorded = "${Format.distance(ride.distanceMeters, unit)} recorded."
    Card(modifier = modifier.fillMaxWidth()) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Your ride was cut off $cutOffAt", style = MaterialTheme.typography.titleMedium)
            Text(
                if (canContinue) {
                    "$recorded Continue it, or finish and save it?"
                } else {
                    "$recorded That was more than ${CutOffRide.CONTINUE_LIMIT_HOURS} hours ago, so it can't be " +
                        "continued. Finish to save it."
                },
                style = MaterialTheme.typography.bodyMedium,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                val buttonModifier = Modifier.weight(1f).height(64.dp)
                if (canContinue) {
                    Button(onClick = onContinue, enabled = enabled, modifier = buttonModifier) {
                        Text("Continue", style = MaterialTheme.typography.titleLarge)
                    }
                }
                FilledTonalButton(onClick = onFinish, enabled = enabled, modifier = buttonModifier) {
                    Text("Finish", style = MaterialTheme.typography.titleLarge)
                }
            }
        }
    }
}

@Preview
@Composable
private fun CutOffRideCardPreview() {
    ActivityStatsTheme {
        CutOffRideCard(
            ride = CutOffRide("id", "Morning ride", cutOffAtMillis = 1_793_000_000_000L, distanceMeters = 12_430.0),
            canContinue = true,
            enabled = true,
            unit = DistanceUnit.Km,
            onContinue = {},
            onFinish = {},
        )
    }
}
