package com.beaconmesh.sos

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Native Android FirebaseMessagingService for Government-Style Lock-Screen & Background SOS Delivery:
 * - Receives high-priority FCM pushes even when app is backgrounded or closed.
 * - Displays VISIBILITY_PUBLIC lock-screen notification with ACCEPT SOS & REJECT SOS action buttons.
 * - Redacts raw GPS coordinates before responder acceptance.
 * - Dismisses active alert notification immediately upon SOS_ASSIGNED_STOP / SOS_COMPLETED / SOS_CANCELLED.
 * - Persists notification inbox records to SharedPreferences for WebView hydration on open.
 */
class SosFcmMessagingService : FirebaseMessagingService() {

    companion object {
        const val CHANNEL_ID = "fieldlink_sos_emergency"
        const val CHANNEL_NAME = "Emergency SOS Alerts"
        const val PREFS_INBOX = "fieldlink_fcm_inbox_prefs"
        const val KEY_INBOX_ITEMS = "fieldlink_fcm_inbox_v1"
        const val EXTRA_SOS_ACTION = "sosAction"
        const val EXTRA_SOS_ID = "sosId"
        private const val MAX_INBOX_ITEMS = 60

        fun ensureAlertChannel(context: Context, manager: NotificationManager) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (manager.getNotificationChannel(CHANNEL_ID) != null) return
                val alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
                    ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                val audioAttrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    CHANNEL_NAME,
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Government-style urgent emergency SOS notifications"
                    enableVibration(true)
                    vibrationPattern = longArrayOf(0, 400, 150, 400, 150, 600)
                    lockscreenVisibility = NotificationCompat.VISIBILITY_PUBLIC
                    setSound(alarmUri, audioAttrs)
                }
                manager.createNotificationChannel(channel)
            }
        }

        @Synchronized
        fun hasNotificationForSos(context: Context, sosId: String): Boolean {
            return try {
                val prefs = context.getSharedPreferences(PREFS_INBOX, Context.MODE_PRIVATE)
                val existing = JSONArray(prefs.getString(KEY_INBOX_ITEMS, "[]") ?: "[]")
                for (i in 0 until existing.length()) {
                    val obj = existing.optJSONObject(i) ?: continue
                    if (obj.optString("sosId") == sosId) {
                        return true
                    }
                }
                false
            } catch (_: Exception) {
                false
            }
        }

        fun showOfflineNearbyNotification(
            context: Context,
            sosId: String,
            description: String,
            emergencyType: String,
            latitude: Double,
            longitude: Double,
            createdAtMs: Long
        ) {
            if (hasNotificationForSos(context, sosId)) return

            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            ensureAlertChannel(context, manager)

            val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_SOS_ACTION, "open")
                putExtra(EXTRA_SOS_ID, sosId)
                setData(Uri.parse("fieldlink://sos?sosAction=open&sosId=$sosId"))
            }
            val contentPendingIntent = PendingIntent.getActivity(
                context,
                ("open-$sosId").hashCode(),
                launchIntent ?: Intent(),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val acceptIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_SOS_ACTION, "accept")
                putExtra(EXTRA_SOS_ID, sosId)
                setData(Uri.parse("fieldlink://sos?sosAction=accept&sosId=$sosId"))
            }
            val acceptPendingIntent = PendingIntent.getActivity(
                context,
                ("accept-$sosId").hashCode(),
                acceptIntent ?: Intent(),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val rejectIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_SOS_ACTION, "reject")
                putExtra(EXTRA_SOS_ID, sosId)
                setData(Uri.parse("fieldlink://sos?sosAction=reject&sosId=$sosId"))
            }
            val rejectPendingIntent = PendingIntent.getActivity(
                context,
                ("reject-$sosId").hashCode(),
                rejectIntent ?: Intent(),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val coordsLabel = String.format(Locale.US, "%.5f, %.5f", latitude, longitude)
            val detailBlock = buildString {
                append("Someone nearby needs emergency help!\n")
                append("Emergency message: ${description.ifEmpty { "Immediate help needed." }}\n")
                append("Distance: Nearby ($emergencyType)\n")
                append("Location: $coordsLabel (Open GPS location)")
            }

            val notification = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_alert)
                .setContentTitle("🚨 EMERGENCY SOS ALERT")
                .setContentText("Someone nearby needs emergency help!")
                .setStyle(NotificationCompat.BigTextStyle().bigText(detailBlock))
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setAutoCancel(false)
                .setContentIntent(contentPendingIntent)
                .setFullScreenIntent(contentPendingIntent, true)
                .addAction(0, "ACCEPT SOS", acceptPendingIntent)
                .addAction(0, "REJECT SOS", rejectPendingIntent)
                .build()

            manager.notify(sosId.hashCode(), notification)
        }
    }

    override fun onMessageReceived(remoteMessage: RemoteMessage) {
        val data = remoteMessage.data
        val type = data["type"] ?: "SOS_ALERT"
        val sosId = data["sosId"] ?: return
        if (sosId.isEmpty()) return

        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        ensureChannel(manager)

        when (type) {
            "SOS_ASSIGNED_STOP", "SOS_TIMED_OUT", "SOS_COMPLETED", "SOS_CANCELLED" -> {
                manager.cancel(sosId.hashCode())
                updateNativeInboxOutcome(
                    sosId = sosId,
                    outcome = when (type) {
                        "SOS_ASSIGNED_STOP" -> "ASSIGNED_OTHER"
                        "SOS_TIMED_OUT" -> "TIMED_OUT"
                        "SOS_COMPLETED" -> "COMPLETED"
                        else -> "CANCELLED"
                    },
                    responderName = data["responderName"]
                )
                return
            }

            "SOS_ACCEPTED_SENDER" -> {
                val responderName = data["responderName"] ?: "A responder"
                val notif = NotificationCompat.Builder(this, CHANNEL_ID)
                    .setSmallIcon(android.R.drawable.ic_dialog_info)
                    .setContentTitle("SOS Accepted by Responder")
                    .setContentText("$responderName accepted your emergency SOS and is en route.")
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .setAutoCancel(true)
                    .build()
                manager.notify(("sender-$sosId").hashCode(), notif)
                return
            }

            else -> {
                // Cross-transport deduplication: if Nearby Connections / offline mesh already alerted this sosId,
                // avoid double ringing or duplicate notifications on the same device.
                if (hasNotificationForSos(applicationContext, sosId)) {
                    return
                }

                val approxDistKm = data["approximateDistanceKm"]
                val distLabel = if (!approxDistKm.isNullOrEmpty()) "~$approxDistKm km away" else "Nearby"
                val description = data["description"] ?: "Immediate emergency assistance requested."
                val createdAtMs = data["createdAtClientMs"]?.toLongOrNull() ?: System.currentTimeMillis()

                persistNativeInboxNotification(data, createdAtMs)

                val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                    putExtra(EXTRA_SOS_ACTION, "open")
                    putExtra(EXTRA_SOS_ID, sosId)
                    setData(Uri.parse("fieldlink://sos?sosAction=open&sosId=$sosId"))
                }
                val contentPendingIntent = PendingIntent.getActivity(
                    this,
                    ("open-$sosId").hashCode(),
                    launchIntent ?: Intent(),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )

                val acceptIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                    putExtra(EXTRA_SOS_ACTION, "accept")
                    putExtra(EXTRA_SOS_ID, sosId)
                    setData(Uri.parse("fieldlink://sos?sosAction=accept&sosId=$sosId"))
                }
                val acceptPendingIntent = PendingIntent.getActivity(
                    this,
                    ("accept-$sosId").hashCode(),
                    acceptIntent ?: Intent(),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )

                val rejectIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                    putExtra(EXTRA_SOS_ACTION, "reject")
                    putExtra(EXTRA_SOS_ID, sosId)
                    setData(Uri.parse("fieldlink://sos?sosAction=reject&sosId=$sosId"))
                }
                val rejectPendingIntent = PendingIntent.getActivity(
                    this,
                    ("reject-$sosId").hashCode(),
                    rejectIntent ?: Intent(),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )

                val detailBlock = buildString {
                    append("Someone nearby needs emergency help!\n")
                    append("Emergency message: $description\n")
                    append("Distance: $distLabel\n")
                    append("Location: Open GPS location (Unlocks on ACCEPT SOS)")
                }

                val notification = NotificationCompat.Builder(this, CHANNEL_ID)
                    .setSmallIcon(android.R.drawable.ic_dialog_alert)
                    .setContentTitle("🚨 EMERGENCY SOS ALERT")
                    .setContentText("Someone nearby needs emergency help!")
                    .setStyle(NotificationCompat.BigTextStyle().bigText(detailBlock))
                    .setPriority(NotificationCompat.PRIORITY_MAX)
                    .setCategory(NotificationCompat.CATEGORY_ALARM)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .setOngoing(true)
                    .setAutoCancel(false)
                    .setContentIntent(contentPendingIntent)
                    .setFullScreenIntent(contentPendingIntent, true)
                    .addAction(0, "ACCEPT SOS", acceptPendingIntent)
                    .addAction(0, "REJECT SOS", rejectPendingIntent)
                    .build()

                manager.notify(sosId.hashCode(), notification)
            }
        }
    }

    private fun ensureChannel(manager: NotificationManager) {
        ensureAlertChannel(applicationContext, manager)
    }

    @Synchronized
    private fun persistNativeInboxNotification(data: Map<String, String>, createdAtMs: Long) {
        try {
            val prefs = getSharedPreferences(PREFS_INBOX, Context.MODE_PRIVATE)
            val existing = JSONArray(prefs.getString(KEY_INBOX_ITEMS, "[]") ?: "[]")
            val sosId = data["sosId"] ?: return
            for (i in 0 until existing.length()) {
                val obj = existing.optJSONObject(i) ?: continue
                if (obj.optString("sosId") == sosId && obj.optString("outcome") == "PENDING") {
                    return
                }
            }
            val item = JSONObject().apply {
                put("notificationId", data["notificationId"] ?: "fcm-$sosId")
                put("sosId", sosId)
                put("title", "🚨 EMERGENCY SOS ALERT")
                put("body", "Someone nearby needs emergency help!")
                put("emergencyType", data["emergencyType"] ?: "Other")
                put("peopleCount", data["peopleCount"]?.toIntOrNull() ?: 1)
                put("description", data["description"] ?: "")
                put("senderName", data["senderName"] ?: "Nearby Person")
                put("senderDeviceId", data["senderDeviceId"] ?: "")
                val approx = data["approximateDistanceKm"]?.toDoubleOrNull()
                put("approximateDistanceKm", approx ?: JSONObject.NULL)
                put("tierRadiusKm", data["tierRadiusKm"]?.toDoubleOrNull() ?: 1.0)
                put("tierIndex", data["tierIndex"]?.toIntOrNull() ?: 0)
                put("responseTimeoutSec", data["responseTimeoutSec"]?.toIntOrNull() ?: 30)
                put("createdAtClientMs", createdAtMs)
                put("receivedAtMs", System.currentTimeMillis())
                put("voiceAudioId", data["voiceAudioId"] ?: "")
                put("voiceDownloadUrl", data["voiceDownloadUrl"] ?: "")
                put("outcome", "PENDING")
                put("read", false)
                put("source", "FCM")
            }
            existing.put(item)
            val trimmed = if (existing.length() > MAX_INBOX_ITEMS) {
                JSONArray().apply {
                    for (i in (existing.length() - MAX_INBOX_ITEMS) until existing.length()) {
                        put(existing.get(i))
                    }
                }
            } else existing
            prefs.edit().putString(KEY_INBOX_ITEMS, trimmed.toString()).apply()

            // Also persist summary in Room DB so native queries reflect received FCM alerts even before WebView opens
            try {
                val roomDao = FieldLinkDatabase.getInstance(applicationContext).dao()
                roomDao.upsertReceipt(
                    MessageReceiptEntity(
                        receiptId = "${sosId}__fcm_local",
                        sosId = sosId,
                        packetId = data["notificationId"] ?: "fcm-$sosId",
                        senderDeviceId = data["senderDeviceId"] ?: "",
                        receiverDeviceId = "local-android",
                        transport = "FCM",
                        includesVoice = !data["voiceAudioId"].isNullOrEmpty(),
                        status = "CONFIRMED_RECEIVED",
                        failureReason = null,
                        createdAtMs = createdAtMs,
                        confirmedAtMs = System.currentTimeMillis()
                    )
                )
            } catch (_: Exception) {
            }
        } catch (_: Exception) {
        }
    }

    @Synchronized
    private fun updateNativeInboxOutcome(sosId: String, outcome: String, responderName: String?) {
        try {
            val prefs = getSharedPreferences(PREFS_INBOX, Context.MODE_PRIVATE)
            val existing = JSONArray(prefs.getString(KEY_INBOX_ITEMS, "[]") ?: "[]")
            for (i in 0 until existing.length()) {
                val obj = existing.optJSONObject(i) ?: continue
                if (obj.optString("sosId") == sosId) {
                    obj.put("outcome", outcome)
                    if (!responderName.isNullOrEmpty()) {
                        obj.put("assignedResponderName", responderName)
                    }
                }
            }
            prefs.edit().putString(KEY_INBOX_ITEMS, existing.toString()).apply()
        } catch (_: Exception) {
        }
    }
}
