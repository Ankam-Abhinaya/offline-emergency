package com.beaconmesh.sos

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.os.ParcelUuid
import org.json.JSONObject
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * Full Dual-Role Android BLE Mesh Manager (Peripheral + Central):
 * - Peripheral: Advertises BeaconMesh SERVICE_UUID and hosts GATT Server (RX write / TX notify)
 * - Central: Scans for nearby Android phones advertising SERVICE_UUID, connects GATT client,
 *   subscribes to TX notifications, writes chunked JSON MeshPackets to RX, and relays packets
 *   with packetId deduplication, TTL expiry checks, hop limits, and stop-on-accept enforcement.
 */
class SosBleMeshManager(
    private val context: Context,
    private val onPacketReceived: (packetJson: String, transport: String) -> Unit
) {
    companion object {
        val SERVICE_UUID: UUID = UUID.fromString("6e400001-b5a3-f393-e0a9-e50e24dcca9e")
        val RX_CHAR_UUID: UUID = UUID.fromString("6e400002-b5a3-f393-e0a9-e50e24dcca9e")
        val TX_CHAR_UUID: UUID = UUID.fromString("6e400003-b5a3-f393-e0a9-e50e24dcca9e")
        val CCCD_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
        private const val CHUNK_SIZE = 20
        private const val MAX_RX_BUFFER_BYTES = 65536
    }

    private val bluetoothManager =
        context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
    private val adapter: BluetoothAdapter?
        get() = bluetoothManager?.adapter

    private val ioExecutor = Executors.newSingleThreadExecutor()
    private var gattServer: BluetoothGattServer? = null
    private var advertiser: BluetoothLeAdvertiser? = null
    private var scanner: BluetoothLeScanner? = null
    private var txCharacteristic: BluetoothGattCharacteristic? = null

    private val subscribedCentrals = ConcurrentHashMap<String, BluetoothDevice>()
    private val connectedPeripherals = ConcurrentHashMap<String, ConnectedPeer>()
    private val connectingAddresses = ConcurrentHashMap.newKeySet<String>()
    private val rxLineBuffers = ConcurrentHashMap<String, StringBuilder>()
    private val seenPacketIds = ConcurrentHashMap.newKeySet<String>()
    private val haltedSosIds = ConcurrentHashMap.newKeySet<String>()

    @Volatile
    private var isStarted = false

    private data class ConnectedPeer(
        val gatt: BluetoothGatt,
        val rxChar: BluetoothGattCharacteristic?,
        val txChar: BluetoothGattCharacteristic?
    )

    @SuppressLint("MissingPermission")
    fun start() {
        val btAdapter = adapter ?: return
        if (!btAdapter.isEnabled || isStarted) return
        isStarted = true

        startGattServer()
        startAdvertising(btAdapter)
        startScanning(btAdapter)
    }

    @SuppressLint("MissingPermission")
    fun stop() {
        isStarted = false
        try {
            scanner?.stopScan(scanCallback)
        } catch (_: Exception) {
        }
        try {
            advertiser?.stopAdvertising(advertiseCallback)
        } catch (_: Exception) {
        }
        for (peer in connectedPeripherals.values) {
            try {
                peer.gatt.close()
            } catch (_: Exception) {
            }
        }
        connectedPeripherals.clear()
        connectingAddresses.clear()
        subscribedCentrals.clear()
        try {
            gattServer?.close()
        } catch (_: Exception) {
        }
        gattServer = null
    }

    fun getConnectedPeerCount(): Int =
        subscribedCentrals.size + connectedPeripherals.size

    @SuppressLint("MissingPermission")
    fun broadcastPacket(packetJson: String): Boolean {
        var sentCount = 0
        val bytes = "$packetJson\n".toByteArray(StandardCharsets.UTF_8)

        // 1. Notify all Central devices subscribed to our GATT Server TX characteristic
        val server = gattServer
        val txChar = txCharacteristic
        if (server != null && txChar != null && subscribedCentrals.isNotEmpty()) {
            for (device in subscribedCentrals.values) {
                try {
                    sendChunkedNotification(server, device, txChar, bytes)
                    sentCount++
                } catch (_: Exception) {
                }
            }
        }

        // 2. Write packet to all Peripheral devices we connected to as a Central
        for (peer in connectedPeripherals.values) {
            val rx = peer.rxChar ?: continue
            try {
                sendChunkedWrite(peer.gatt, rx, bytes)
                sentCount++
            } catch (_: Exception) {
            }
        }

        return sentCount > 0
    }

    @SuppressLint("MissingPermission")
    private fun startGattServer() {
        val manager = bluetoothManager ?: return
        gattServer = manager.openGattServer(context, object : BluetoothGattServerCallback() {
            override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
                if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    subscribedCentrals.remove(device.address)
                    rxLineBuffers.remove("srv:${device.address}")
                }
            }

            override fun onCharacteristicWriteRequest(
                device: BluetoothDevice,
                requestId: Int,
                characteristic: BluetoothGattCharacteristic,
                preparedWrite: Boolean,
                responseNeeded: Boolean,
                offset: Int,
                value: ByteArray
            ) {
                if (characteristic.uuid == RX_CHAR_UUID) {
                    appendIncomingBytes("srv:${device.address}", value)
                }
                if (responseNeeded) {
                    gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, null)
                }
            }

            override fun onDescriptorWriteRequest(
                device: BluetoothDevice,
                requestId: Int,
                descriptor: BluetoothGattDescriptor,
                preparedWrite: Boolean,
                responseNeeded: Boolean,
                offset: Int,
                value: ByteArray
            ) {
                if (descriptor.uuid == CCCD_UUID) {
                    subscribedCentrals[device.address] = device
                }
                if (responseNeeded) {
                    gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, null)
                }
            }
        })

        val service = BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY)
        val rxChar = BluetoothGattCharacteristic(
            RX_CHAR_UUID,
            BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE,
            BluetoothGattCharacteristic.PERMISSION_WRITE
        )
        val txChar = BluetoothGattCharacteristic(
            TX_CHAR_UUID,
            BluetoothGattCharacteristic.PROPERTY_NOTIFY or BluetoothGattCharacteristic.PROPERTY_READ,
            BluetoothGattCharacteristic.PERMISSION_READ
        )
        val cccd = BluetoothGattDescriptor(
            CCCD_UUID,
            BluetoothGattDescriptor.PERMISSION_READ or BluetoothGattDescriptor.PERMISSION_WRITE
        )
        txChar.addDescriptor(cccd)
        txCharacteristic = txChar

        service.addCharacteristic(rxChar)
        service.addCharacteristic(txChar)
        gattServer?.addService(service)
    }

    @SuppressLint("MissingPermission")
    private fun startAdvertising(btAdapter: BluetoothAdapter) {
        advertiser = btAdapter.bluetoothLeAdvertiser ?: return
        val settings = AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
            .setConnectable(true)
            .build()
        val data = AdvertiseData.Builder()
            .setIncludeDeviceName(false)
            .addServiceUuid(ParcelUuid(SERVICE_UUID))
            .build()
        advertiser?.startAdvertising(settings, data, advertiseCallback)
    }

    @SuppressLint("MissingPermission")
    private fun startScanning(btAdapter: BluetoothAdapter) {
        scanner = btAdapter.bluetoothLeScanner ?: return
        val filter = ScanFilter.Builder()
            .setServiceUuid(ParcelUuid(SERVICE_UUID))
            .build()
        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build()
        scanner?.startScan(listOf(filter), settings, scanCallback)
    }

    private val advertiseCallback = object : AdvertiseCallback() {}

    private val scanCallback = object : ScanCallback() {
        @SuppressLint("MissingPermission")
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            val device = result.device ?: return
            val addr = device.address ?: return
            if (connectedPeripherals.containsKey(addr) || !connectingAddresses.add(addr)) {
                return
            }
            device.connectGatt(context, false, gattClientCallback, BluetoothDevice.TRANSPORT_LE)
        }
    }

    private val gattClientCallback = object : BluetoothGattCallback() {
        @SuppressLint("MissingPermission")
        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
            val addr = gatt.device.address
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                connectingAddresses.remove(addr)
                gatt.requestMtu(247)
                gatt.discoverServices()
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                connectingAddresses.remove(addr)
                connectedPeripherals.remove(addr)
                rxLineBuffers.remove("cli:$addr")
                gatt.close()
            }
        }

        @SuppressLint("MissingPermission")
        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
            if (status != BluetoothGatt.GATT_SUCCESS) return
            val service = gatt.getService(SERVICE_UUID) ?: return
            val rxChar = service.getCharacteristic(RX_CHAR_UUID)
            val txChar = service.getCharacteristic(TX_CHAR_UUID)
            connectedPeripherals[gatt.device.address] = ConnectedPeer(gatt, rxChar, txChar)

            if (txChar != null) {
                gatt.setCharacteristicNotification(txChar, true)
                val cccd = txChar.getDescriptor(CCCD_UUID)
                if (cccd != null) {
                    cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                    gatt.writeDescriptor(cccd)
                }
            }
        }

        @Deprecated("Deprecated in API 33")
        override fun onCharacteristicChanged(
            gatt: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic
        ) {
            if (characteristic.uuid == TX_CHAR_UUID) {
                val bytes = characteristic.value ?: return
                appendIncomingBytes("cli:${gatt.device.address}", bytes)
            }
        }
    }

    private fun appendIncomingBytes(channelKey: String, bytes: ByteArray) {
        val chunk = String(bytes, StandardCharsets.UTF_8)
        val buffer = rxLineBuffers.computeIfAbsent(channelKey) { StringBuilder() }
        synchronized(buffer) {
            buffer.append(chunk)
            if (buffer.length > MAX_RX_BUFFER_BYTES) {
                buffer.delete(0, buffer.length - MAX_RX_BUFFER_BYTES)
            }
            while (true) {
                val newlineIdx = buffer.indexOf("\n")
                if (newlineIdx == -1) break
                val line = buffer.substring(0, newlineIdx).trim()
                buffer.delete(0, newlineIdx + 1)
                if (line.isNotEmpty()) {
                    handleCompletePacketJson(line)
                }
            }
        }
    }

    private fun handleCompletePacketJson(packetJson: String) {
        try {
            val json = JSONObject(packetJson)
            val packetId = json.optString("packetId")
            val sosId = json.optString("sosId")
            val type = json.optString("type", "SOS_ALERT")
            if (packetId.isEmpty() || sosId.isEmpty()) return

            // Deduplicate packetId
            if (!seenPacketIds.add(packetId)) return

            if (type == "SOS_ACCEPT" || type == "SOS_COMPLETE" || type == "SOS_CANCEL") {
                haltedSosIds.add(sosId)
            }

            // Deliver packet to WebView + local Android cache
            onPacketReceived(packetJson, "BLE_GATT")

            // Native background multi-hop relay if still active & within hop/TTL bounds
            val expiresAtMs = json.optLong("expiresAtMs", 0L)
            val hopCount = json.optInt("hopCount", 0)
            val maxHops = json.optInt("maxHops", 5)

            val shouldRelay = if (type == "SOS_ALERT" || type == "SOS_AUDIO_CHUNK") {
                !haltedSosIds.contains(sosId) &&
                    hopCount < maxHops &&
                    (expiresAtMs == 0L || expiresAtMs > System.currentTimeMillis())
            } else {
                hopCount < maxHops
            }

            if (shouldRelay) {
                json.put("hopCount", hopCount + 1)
                val relayedJson = json.toString()
                ioExecutor.execute { broadcastPacket(relayedJson) }
            }
        } catch (_: Exception) {
        }
    }

    @SuppressLint("MissingPermission")
    private fun sendChunkedNotification(
        server: BluetoothGattServer,
        device: BluetoothDevice,
        char: BluetoothGattCharacteristic,
        bytes: ByteArray
    ) {
        ioExecutor.execute {
            var offset = 0
            while (offset < bytes.size) {
                val end = minOf(offset + CHUNK_SIZE, bytes.size)
                char.value = bytes.copyOfRange(offset, end)
                server.notifyCharacteristicChanged(device, char, false)
                offset = end
                Thread.sleep(15)
            }
        }
    }

    @SuppressLint("MissingPermission")
    private fun sendChunkedWrite(
        gatt: BluetoothGatt,
        rxChar: BluetoothGattCharacteristic,
        bytes: ByteArray
    ) {
        ioExecutor.execute {
            var offset = 0
            while (offset < bytes.size) {
                val end = minOf(offset + CHUNK_SIZE, bytes.size)
                rxChar.value = bytes.copyOfRange(offset, end)
                rxChar.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                gatt.writeCharacteristic(rxChar)
                offset = end
                Thread.sleep(20)
            }
        }
    }
}
