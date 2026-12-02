package com.beaconmesh.sos

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.NetworkInfo
import android.net.wifi.p2p.WifiP2pConfig
import android.net.wifi.p2p.WifiP2pDevice
import android.net.wifi.p2p.WifiP2pInfo
import android.net.wifi.p2p.WifiP2pManager
import org.json.JSONObject
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * Real Android Wi-Fi Direct (WifiP2pManager) P2P Mesh Transport:
 * - Discovers nearby Wi-Fi Direct peers and establishes P2P groups.
 * - Group Owner listens on TCP port 8988 for incoming SOS MeshPacket JSON lines.
 * - Non-GO clients connect to Group Owner's InetAddress on TCP port 8988 to send packets.
 */
class WifiDirectMeshManager(
    private val context: Context,
    private val onPacketReceived: (packetJson: String, transport: String) -> Unit
) {
    companion object {
        private const val P2P_PORT = 8988
        private const val SOCKET_TIMEOUT_MS = 8000
    }

    private val wifiP2pManager =
        context.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager
    private var channel: WifiP2pManager.Channel? = null

    private val ioExecutor = Executors.newCachedThreadPool()
    private val discoveredPeers = ConcurrentHashMap<String, WifiP2pDevice>()
    private val seenPacketIds = ConcurrentHashMap.newKeySet<String>()
    private val haltedSosIds = ConcurrentHashMap.newKeySet<String>()

    @Volatile
    private var serverSocket: ServerSocket? = null
    @Volatile
    private var groupOwnerAddress: String? = null
    @Volatile
    private var isGroupOwner: Boolean = false
    @Volatile
    private var isConnected: Boolean = false
    @Volatile
    private var receiverRegistered = false

    private val p2pReceiver = object : BroadcastReceiver() {
        @SuppressLint("MissingPermission")
        override fun onReceive(ctx: Context, intent: Intent) {
            val mgr = wifiP2pManager ?: return
            val ch = channel ?: return

            when (intent.action) {
                WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION -> {
                    mgr.requestPeers(ch) { peerList ->
                        discoveredPeers.clear()
                        for (device in peerList.deviceList) {
                            discoveredPeers[device.deviceAddress] = device
                        }
                        if (!isConnected && peerList.deviceList.isNotEmpty()) {
                            val firstPeer = peerList.deviceList.first()
                            val config = WifiP2pConfig().apply {
                                deviceAddress = firstPeer.deviceAddress
                            }
                            mgr.connect(ch, config, object : WifiP2pManager.ActionListener {
                                override fun onSuccess() {}
                                override fun onFailure(reason: Int) {}
                            })
                        }
                    }
                }

                WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION -> {
                    @Suppress("DEPRECATION")
                    val networkInfo =
                        intent.getParcelableExtra<NetworkInfo>(WifiP2pManager.EXTRA_NETWORK_INFO)
                    if (networkInfo?.isConnected == true) {
                        isConnected = true
                        mgr.requestConnectionInfo(ch) { info: WifiP2pInfo? ->
                            if (info != null && info.groupFormed) {
                                isGroupOwner = info.isGroupOwner
                                groupOwnerAddress = info.groupOwnerAddress?.hostAddress
                                if (info.isGroupOwner) {
                                    startTcpServer()
                                }
                            }
                        }
                    } else {
                        isConnected = false
                        isGroupOwner = false
                        groupOwnerAddress = null
                    }
                }
            }
        }
    }

    @SuppressLint("MissingPermission")
    fun startDiscovery() {
        val mgr = wifiP2pManager ?: return
        if (channel == null) {
            channel = mgr.initialize(context, context.mainLooper, null)
        }
        if (!receiverRegistered) {
            val filter = IntentFilter().apply {
                addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION)
                addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION)
                addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION)
            }
            context.registerReceiver(p2pReceiver, filter)
            receiverRegistered = true
        }
        channel?.let { ch ->
            mgr.discoverPeers(ch, object : WifiP2pManager.ActionListener {
                override fun onSuccess() {}
                override fun onFailure(reason: Int) {}
            })
        }
    }

    fun stop() {
        if (receiverRegistered) {
            try {
                context.unregisterReceiver(p2pReceiver)
            } catch (_: Exception) {
            }
            receiverRegistered = false
        }
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
        isConnected = false
    }

    fun getDiscoveredPeerCount(): Int = discoveredPeers.size

    fun isP2pConnected(): Boolean = isConnected

    fun sendPacket(packetJson: String): Boolean {
        try {
            val json = JSONObject(packetJson)
            val sosId = json.optString("sosId")
            val type = json.optString("type", "SOS_ALERT")
            if (type == "SOS_ACCEPT" || type == "SOS_COMPLETE" || type == "SOS_CANCEL") {
                if (sosId.isNotEmpty()) haltedSosIds.add(sosId)
            } else if ((type == "SOS_ALERT" || type == "SOS_AUDIO_CHUNK") && haltedSosIds.contains(sosId)) {
                return false
            }
        } catch (_: Exception) {
        }

        val targetHost = groupOwnerAddress
        if (!isConnected || targetHost.isNullOrEmpty() || isGroupOwner) {
            return false
        }
        ioExecutor.execute {
            try {
                Socket().use { socket ->
                    socket.connect(InetSocketAddress(targetHost, P2P_PORT), SOCKET_TIMEOUT_MS)
                    BufferedWriter(
                        OutputStreamWriter(socket.getOutputStream(), StandardCharsets.UTF_8)
                    ).use { writer ->
                        writer.write(packetJson)
                        writer.newLine()
                        writer.flush()
                    }
                }
            } catch (_: Exception) {
            }
        }
        return true
    }

    private fun startTcpServer() {
        if (serverSocket != null && serverSocket?.isClosed == false) return
        ioExecutor.execute {
            try {
                val server = ServerSocket(P2P_PORT)
                serverSocket = server
                while (!server.isClosed) {
                    val client = server.accept()
                    handleTcpClient(client)
                }
            } catch (_: Exception) {
            }
        }
    }

    private fun handleTcpClient(client: Socket) {
        ioExecutor.execute {
            try {
                client.use { sock ->
                    BufferedReader(
                        InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8)
                    ).use { reader ->
                        var line: String?
                        while (reader.readLine().also { line = it } != null) {
                            val trimmed = line?.trim().orEmpty()
                            if (trimmed.isEmpty()) continue
                            try {
                                val json = JSONObject(trimmed)
                                val packetId = json.optString("packetId")
                                val sosId = json.optString("sosId")
                                val type = json.optString("type", "SOS_ALERT")
                                if (type == "SOS_ACCEPT" || type == "SOS_COMPLETE" || type == "SOS_CANCEL") {
                                    if (sosId.isNotEmpty()) haltedSosIds.add(sosId)
                                }
                                if (packetId.isNotEmpty() && seenPacketIds.add(packetId)) {
                                    onPacketReceived(trimmed, "WIFI_DIRECT")
                                }
                            } catch (_: Exception) {
                            }
                        }
                    }
                }
            } catch (_: Exception) {
            }
        }
    }
}
