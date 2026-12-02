package com.beaconmesh.sos

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase

@Entity(tableName = "sos_cases")
data class SosCaseEntity(
    @PrimaryKey val sosId: String,
    val senderId: String,
    val senderName: String,
    val deviceId: String,
    val emergencyType: String,
    val message: String,
    val latitude: Double,
    val longitude: Double,
    val accuracyMeters: Double,
    val geohash: String,
    val status: String,
    val hopCount: Int,
    val maxHops: Int,
    val hopCountRemaining: Int,
    val createdAtClientMs: Long,
    val expiresAtMs: Long,
    val pendingSync: Boolean,
    val voiceLocalPath: String?,
    val packetJson: String
)

@Entity(tableName = "pending_voice_payloads")
data class PendingVoicePayloadEntity(
    @PrimaryKey val audioId: String,
    val sosId: String,
    val filePath: String,
    val mimeType: String,
    val sizeBytes: Long,
    val uploaded: Boolean,
    val createdAtMs: Long
)

@Entity(tableName = "message_receipts")
data class MessageReceiptEntity(
    @PrimaryKey val receiptId: String,
    val sosId: String,
    val packetId: String,
    val senderDeviceId: String,
    val receiverDeviceId: String,
    val transport: String,
    val includesVoice: Boolean,
    val status: String,
    val failureReason: String?,
    val createdAtMs: Long,
    val confirmedAtMs: Long?
)

@Entity(tableName = "nearby_peers")
data class NearbyPeerEntity(
    @PrimaryKey val peerId: String,
    val displayName: String,
    val transport: String,
    val status: String,
    val lastSeenMs: Long
)

@Dao
interface FieldLinkDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun upsertSosCase(entity: SosCaseEntity)

    @Query("SELECT * FROM sos_cases ORDER BY createdAtClientMs DESC")
    fun getAllSosCases(): List<SosCaseEntity>

    @Query("SELECT * FROM sos_cases WHERE sosId = :sosId LIMIT 1")
    fun getSosCase(sosId: String): SosCaseEntity?

    @Query("SELECT COUNT(*) FROM sos_cases WHERE pendingSync = 1")
    fun getPendingSyncCount(): Int

    @Query("UPDATE sos_cases SET pendingSync = 0, status = :status WHERE sosId = :sosId")
    fun markCaseSynced(sosId: String, status: String)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun upsertVoicePayload(entity: PendingVoicePayloadEntity)

    @Query("SELECT * FROM pending_voice_payloads WHERE sosId = :sosId LIMIT 1")
    fun getVoicePayloadForSos(sosId: String): PendingVoicePayloadEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun upsertReceipt(entity: MessageReceiptEntity)

    @Query("SELECT * FROM message_receipts ORDER BY createdAtMs DESC LIMIT 100")
    fun getRecentReceipts(): List<MessageReceiptEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    fun upsertNearbyPeer(entity: NearbyPeerEntity)

    @Query("SELECT * FROM nearby_peers ORDER BY lastSeenMs DESC")
    fun getAllNearbyPeers(): List<NearbyPeerEntity>

    @Query("DELETE FROM sos_cases WHERE expiresAtMs < :nowMs AND status = 'PENDING'")
    fun deleteExpiredPendingCases(nowMs: Long): Int
}

@Database(
    entities = [
        SosCaseEntity::class,
        PendingVoicePayloadEntity::class,
        MessageReceiptEntity::class,
        NearbyPeerEntity::class
    ],
    version = 1,
    exportSchema = false
)
abstract class FieldLinkDatabase : RoomDatabase() {
    abstract fun dao(): FieldLinkDao

    companion object {
        @Volatile
        private var INSTANCE: FieldLinkDatabase? = null

        fun getInstance(context: Context): FieldLinkDatabase {
            return INSTANCE ?: synchronized(this) {
                INSTANCE ?: Room.databaseBuilder(
                    context.applicationContext,
                    FieldLinkDatabase::class.java,
                    "fieldlink_offline_sos.db"
                ).build().also { INSTANCE = it }
            }
        }
    }
}
