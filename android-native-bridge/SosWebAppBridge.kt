package com.beaconmesh.sos

import android.app.Activity
import android.content.Context
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Companion Android WebView JavaScript Bridge exposed as window.AndroidMeshBridge.
 * Coordinates:
 * - NearbyConnectionsMeshManager (Google Nearby Connections Strategy.P2P_CLUSTER)
 * - SosBleMeshManager (BLE Peripheral + Central GATT mesh)
 * - WifiDirectMeshManager (WifiP2pManager + TCP P2P sockets)
 * - OfflineSosRoomDb (Room SQLite persistence for SOS cases, voice files, receipts, peers)
 * - AndroidPermissionsManager (Android 6–14 runtime hardware permissions)
 */
class SosWebAppBridge(
    private val context: Context,
    private val webView: WebView,
    private val activity: Activity? = null
) {
    private val roomDb = FieldLinkDatabase.getInstance(context)
    private val permissionsManager = AndroidPermissionsManager(context)
    private val ioExecutor = Executors.newSingleThreadExecutor()

    private val nearbyManager = NearbyConnectionsMeshManager(
        context = context,
        onPacketReceived = { packetJson, _ ->
            dispatchToWeb("android-mesh-packet", packetJson)
        },
        onPeersChanged = { peersJson ->
            dispatchToWeb("android-nearby-peers", peersJson)
        }
    )

    private val bleManager = SosBleMeshManager(context) { packetJson, _ ->
        persistPacketToRoom(packetJson)
        dispatchToWeb("android-mesh-packet", packetJson)
    }

    private val wifiDirectManager = WifiDirectMeshManager(context) { packetJson, _ ->
        persistPacketToRoom(packetJson)
        dispatchToWeb("android-mesh-packet", packetJson)
    }

    @JavascriptInterface
    fun isAvailable(): Boolean = true

    @JavascriptInterface
    fun getCapabilitySummary(): String =
        "Native Android Nearby Connections + BLE GATT + Wi-Fi Direct + Room DB Bridge"

    @JavascriptInterface
    fun startNearbyConnections() {
        nearbyManager.start()
    }

    @JavascriptInterface
    fun stopNearbyConnections() {
        nearbyManager.stop()
    }

    @JavascriptInterface
    fun startBleMesh() {
        bleManager.start()
    }

    @JavascriptInterface
    fun startWifiDirectDiscovery() {
        wifiDirectManager.startDiscovery()
    }

    @JavascriptInterface
    fun connectNearbyEndpoint(endpointId: String): Boolean {
        return nearbyManager.connectEndpoint(endpointId)
    }

    @JavascriptInterface
    fun disconnectNearbyEndpoint(endpointId: String) {
        nearbyManager.disconnectEndpoint(endpointId)
    }

    @JavascriptInterface
    fun getDiscoveredNearbyPeersJson(): String {
        return nearbyManager.getPeersJson()
    }

    @JavascriptInterface
    fun getRoomQueueCount(): Int {
        return try {
            roomDb.dao().getPendingSyncCount()
        } catch (_: Exception) {
            0
        }
    }

    @JavascriptInterface
    fun getBluetoothEnabled(): Boolean = permissionsManager.isBluetoothEnabled()

    @JavascriptInterface
    fun getPermissionsStatusJson(): String = permissionsManager.getStatusJson()

    @JavascriptInterface
    fun requestAndroidPermissions() {
        val host = activity ?: (context as? Activity) ?: return
        host.runOnUiThread {
            permissionsManager.requestMissingPermissions(host)
        }
    }

    @JavascriptInterface
    fun broadcastMeshPacket(packetJson: String): Boolean {
        persistPacketToRoom(packetJson)
        val nearbySent = nearbyManager.broadcastPacketJson(packetJson)
        val bleSent = bleManager.broadcastPacket(packetJson)
        val wifiSent = wifiDirectManager.sendPacket(packetJson)
        return nearbySent || bleSent || wifiSent
    }

    @JavascriptInterface
    fun getCachedSosPackets(): String {
        val combined = JSONArray()
        try {
            val cases = roomDb.dao().getAllSosCases()
            for (entity in cases) {
                if (entity.packetJson.isNotEmpty()) {
                    combined.put(JSONObject(entity.packetJson))
                }
            }
        } catch (_: Exception) {
        }
        return combined.toString()
    }

    @JavascriptInterface
    fun getPendingNativeNotificationsJson(): String {
        val inboxPrefs = context.getSharedPreferences(
            SosFcmMessagingService.PREFS_INBOX,
            Context.MODE_PRIVATE
        )
        return inboxPrefs.getString(SosFcmMessagingService.KEY_INBOX_ITEMS, "[]") ?: "[]"
    }

    @JavascriptInterface
    fun clearNativeNotification(sosId: String) {
        try {
            val manager =
                context.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
            manager.cancel(sosId.hashCode())
        } catch (_: Exception) {
        }
    }

    @JavascriptInterface
    fun getMeshDiagnosticsJson(): String {
        return JSONObject().apply {
            put("nearbyPeersJson", nearbyManager.getPeersJson())
            put("bleConnectedPeers", bleManager.getConnectedPeerCount())
            put("wifiDirectPeers", wifiDirectManager.getDiscoveredPeerCount())
            put("wifiDirectConnected", wifiDirectManager.isP2pConnected())
            put("roomPendingSyncCount", getRoomQueueCount())
            put("bluetoothEnabled", getBluetoothEnabled())
            put("lastNearbyError", nearbyManager.lastNearbyError ?: "")
        }.toString()
    }

    @JavascriptInterface
    fun shutdown() {
        nearbyManager.stop()
        bleManager.stop()
        wifiDirectManager.stop()
    }

    private fun persistPacketToRoom(packetJson: String) {
        ioExecutor.execute {
            try {
                val packet = JSONObject(packetJson)
                val sosId = packet.optString("sosId")
                val type = packet.optString("type", "SOS_ALERT")
                if (sosId.isEmpty() || type == "SOS_DELIVERY_ACK" || type == "SOS_AUDIO_CHUNK") {
                    return@execute
                }
                val payload = packet.optJSONObject("payload") ?: return@execute
                roomDb.dao().upsertSosCase(
                    SosCaseEntity(
                        sosId = sosId,
                        senderId = payload.optString("senderId", "offline"),
                        senderName = payload.optString("senderName", "Local Device"),
                        deviceId = payload.optString("deviceId", "unknown"),
                        emergencyType = payload.optString("emergencyType", "Other"),
                        message = payload.optString("message", ""),
                        latitude = payload.optDouble("latitude", 0.0),
                        longitude = payload.optDouble("longitude", 0.0),
                        accuracyMeters = payload.optDouble("accuracyMeters", 50.0),
                        geohash = payload.optString("geohash", ""),
                        status = payload.optString("status", "PENDING"),
                        hopCount = packet.optInt("hopCount", 0),
                        maxHops = packet.optInt("maxHops", 5),
                        hopCountRemaining = packet.optInt("hopCountRemaining", 5),
                        createdAtClientMs = payload.optLong("createdAtClientMs", System.currentTimeMillis()),
                        expiresAtMs = packet.optLong("expiresAtMs", System.currentTimeMillis() + 14400000L),
                        pendingSync = payload.optBoolean("pendingCreateSync", true),
                        voiceLocalPath = null,
                        packetJson = packetJson
                    )
                )
            } catch (_: Exception) {
            }
        }
    }

    private fun dispatchToWeb(eventName: String, detailJson: String) {
        val escaped = JSONObject.quote(detailJson)
        webView.post {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('$eventName', { detail: $escaped }));",
                null
            )
        }
    }
}
