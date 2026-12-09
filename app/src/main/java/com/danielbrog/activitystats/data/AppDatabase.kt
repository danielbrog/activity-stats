package com.danielbrog.activitystats.data

import android.content.Context
import androidx.room.AutoMigration
import androidx.room.Database
import androidx.room.RenameColumn
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.AutoMigrationSpec

/**
 * Version history (schemas in app/schemas):
 * 8. The baseline: every release so far shipped it. Older databases (debug builds only) are no
 *    longer migrated; Room refuses to open them. The steps up to 8 are in git history and
 *    docs/database/phone.md.
 * 9. Names the boxes' columns in full (minLatitude, maxLatitude, minLongitude, maxLongitude) on
 *    activities and verified_segments. Automatic, with [RenameBoxCoordinateColumns]: the values
 *    are kept.
 */
@Database(
    entities = [
        ActivityEntity::class,
        TrackPointEntity::class,
        BestEffortEntity::class,
        SegmentEntity::class,
        SegmentEffortEntity::class,
        VerifiedSegmentEntity::class,
        CatalogTileEntity::class,
    ],
    version = 9,
    exportSchema = true,
    autoMigrations = [
        AutoMigration(from = 8, to = 9, spec = AppDatabase.RenameBoxCoordinateColumns::class),
    ],
)
abstract class AppDatabase : RoomDatabase() {
    abstract fun activityDao(): ActivityDao
    abstract fun trackPointDao(): TrackPointDao
    abstract fun bestEffortDao(): BestEffortDao
    abstract fun segmentDao(): SegmentDao
    abstract fun verifiedSegmentDao(): VerifiedSegmentDao

    /** Tells the 8 → 9 automatic migration that the box columns were renamed, not dropped and added. */
    @RenameColumn.Entries(
        RenameColumn(tableName = "activities", fromColumnName = "minLat", toColumnName = "minLatitude"),
        RenameColumn(tableName = "activities", fromColumnName = "maxLat", toColumnName = "maxLatitude"),
        RenameColumn(tableName = "activities", fromColumnName = "minLon", toColumnName = "minLongitude"),
        RenameColumn(tableName = "activities", fromColumnName = "maxLon", toColumnName = "maxLongitude"),
        RenameColumn(tableName = "verified_segments", fromColumnName = "minLat", toColumnName = "minLatitude"),
        RenameColumn(tableName = "verified_segments", fromColumnName = "maxLat", toColumnName = "maxLatitude"),
        RenameColumn(tableName = "verified_segments", fromColumnName = "minLon", toColumnName = "minLongitude"),
        RenameColumn(tableName = "verified_segments", fromColumnName = "maxLon", toColumnName = "maxLongitude"),
    )
    class RenameBoxCoordinateColumns : AutoMigrationSpec

    companion object {
        fun create(context: Context): AppDatabase =
            Room.databaseBuilder(context.applicationContext, AppDatabase::class.java, "activity_stats.db")
                .build()
    }
}
