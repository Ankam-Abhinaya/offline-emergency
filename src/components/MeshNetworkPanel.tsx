import React, { useState } from 'react';
import {
  Bluetooth,
  BluetoothConnected,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  Smartphone,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { MeshCapabilityStatus } from '../services/meshTransport';
import type { BackendDeliveryDiagnostics } from '../services/sosEngine';
import type { RelayLogEntry } from '../types/sos';
import { formatTimestamp } from '../utils/geo';

interface MeshNetworkPanelProps {
  isOnline: boolean;
  meshStatus: MeshCapabilityStatus;
  pendingSyncCount: number;
  lastSyncResult: string | null;
  backendDiagnostics: BackendDeliveryDiagnostics;
  relayLogs: RelayLogEntry[];
  isSyncing: boolean;
  onPairBle: () => Promise<void>;
  onDisconnectBle: (deviceId: string) => void;
  onSyncNow: () => Promise<void>;
  onStartNativeDiscovery: () => void;
}

export const MeshNetworkPanel: React.FC<MeshNetworkPanelProps> = ({
  isOnline,
  meshStatus,
  pendingSyncCount,
  lastSyncResult,
  backendDiagnostics,
  relayLogs,
  isSyncing,
  onPairBle,
  onDisconnectBle,
  onSyncNow,
  onStartNativeDiscovery,
}) => {
  const [showNativeSpecs, setShowNativeSpecs] = useState(false);

  return (
    <section
      id="mesh"
      className="bg-white border border-slate-200 rounded-xl p-6 space-y-6"
    >
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 border-b border-slate-200 pb-4">
        <div className="space-y-1">
          <h2 className="text-lg font-bold text-slate-900">
            Offline Mesh & Hardware Transport
          </h2>
          <p className="text-sm text-slate-600">
            Real Web Bluetooth (BLE GATT), cross-tab BroadcastChannel relay,
            IndexedDB persistence, and native Android bridge synchronization.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onPairBle}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
          >
            <Bluetooth className="w-4 h-4" />
            Pair BLE Mesh Node
          </button>

          <button
            type="button"
            disabled={isSyncing || !isOnline || pendingSyncCount === 0}
            onClick={onSyncNow}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-800 bg-slate-100 rounded-lg hover:bg-slate-200 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-4 h-4 ${isSyncing ? 'animate-spin' : ''}`} />
            Sync Offline Queue ({pendingSyncCount})
          </button>
        </div>
      </div>

      {/* Transport Capability Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="border border-slate-200 rounded-lg p-4 space-y-1.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
            {isOnline ? (
              <Wifi className="w-4 h-4 text-emerald-600" />
            ) : (
              <WifiOff className="w-4 h-4 text-amber-600" />
            )}
            <span>Cloud & Firestore Sync</span>
          </div>
          <p className="text-xs text-slate-600">
            {isOnline
              ? `Connected to Firestore + ${
                  backendDiagnostics.wsConnected
                    ? 'Authenticated WebSocket Push'
                    : 'Polling/Listeners'
                } (${backendDiagnostics.registeredDevicesCount} registered device${
                  backendDiagnostics.registeredDevicesCount === 1 ? '' : 's'
                }).`
              : 'Offline mode active. Alerts and accepts saved to IndexedDB queue.'}
          </p>
          {backendDiagnostics.lastNotifySummary && (
            <p className="text-xs text-slate-700 pt-1">
              {backendDiagnostics.lastNotifySummary}
            </p>
          )}
          {backendDiagnostics.lastError && (
            <p className="text-xs text-red-700 pt-1">
              {backendDiagnostics.lastError}
            </p>
          )}
          {lastSyncResult && (
            <p className="text-xs font-medium text-emerald-700 pt-1">
              {lastSyncResult}
            </p>
          )}
        </div>

        <div className="border border-slate-200 rounded-lg p-4 space-y-1.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
            <BluetoothConnected className="w-4 h-4 text-blue-600" />
            <span>Web Bluetooth (BLE GATT)</span>
          </div>
          <p className="text-xs text-slate-600">
            {meshStatus.webBluetoothSupported
              ? `Supported (${meshStatus.connectedBlePeers.length} connected peer${
                  meshStatus.connectedBlePeers.length === 1 ? '' : 's'
                }).`
              : 'Browser lacks Web Bluetooth API (requires Chrome/Edge HTTPS or Android bridge).'}
          </p>
          {meshStatus.lastBleError && (
            <p className="text-xs text-red-700">{meshStatus.lastBleError}</p>
          )}
          {meshStatus.connectedBlePeers.length > 0 && (
            <ul className="pt-1 space-y-1">
              {meshStatus.connectedBlePeers.map((peer) => (
                <li
                  key={peer.deviceId}
                  className="flex items-center justify-between text-xs text-slate-800"
                >
                  <span className="truncate font-mono">{peer.name}</span>
                  <button
                    type="button"
                    onClick={() => onDisconnectBle(peer.deviceId)}
                    className="text-red-700 hover:underline ml-2"
                  >
                    Disconnect
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="border border-slate-200 rounded-lg p-4 space-y-1.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
            <Smartphone className="w-4 h-4 text-slate-700" />
            <span>Native Android Bridge</span>
          </div>
          <p className="text-xs text-slate-600">
            {meshStatus.androidBridgeAvailable
              ? 'AndroidMeshBridge active for BLE Advertising & Wi-Fi Direct.'
              : 'Running in standard web browser. Cross-tab BroadcastChannel active; native BLE advertising & Wi-Fi Direct require Android wrapper.'}
          </p>
          {meshStatus.androidBridgeAvailable && (
            <button
              type="button"
              onClick={onStartNativeDiscovery}
              className="text-xs font-semibold text-slate-900 underline pt-1"
            >
              Start Native BLE + Wi-Fi Direct Scan
            </button>
          )}
        </div>
      </div>

      {/* Expandable Browser vs Native Android Capability Boundary */}
      <div className="border border-slate-200 rounded-lg">
        <button
          type="button"
          onClick={() => setShowNativeSpecs((prev) => !prev)}
          className="w-full flex items-center justify-between px-4 py-3 text-xs font-semibold text-slate-800 hover:bg-slate-50 transition-colors"
        >
          <span>
            Web vs. Native Android Capabilities (BLE Peripheral, Bluetooth Classic, Wi-Fi Direct)
          </span>
          {showNativeSpecs ? (
            <ChevronUp className="w-4 h-4" />
          ) : (
            <ChevronDown className="w-4 h-4" />
          )}
        </button>

        {showNativeSpecs && (
          <div className="px-4 pb-4 pt-1 border-t border-slate-200 text-xs text-slate-600 space-y-2 leading-relaxed">
            <p>
              <strong>Supported directly in Web/PWA:</strong> High-accuracy GPS
              capture (<code>navigator.geolocation</code>), microphone voice
              recording (<code>MediaRecorder</code> WebM/AAC), persistent local
              storage of SOS alerts & audio blobs across restarts (IndexedDB),
              Web Bluetooth GATT Central client chunked transfer to nearby BLE
              peripherals, cross-window peer relay (<code>BroadcastChannel</code>),
              Browser Push Notifications, and Firebase Firestore/Storage sync.
            </p>
            <p>
              <strong>Requires Native Android App / WebView Bridge:</strong>{' '}
              Advertising as a BLE GATT Peripheral, Bluetooth Classic RFCOMM
              sockets, Wi-Fi Direct (<code>WifiP2pManager</code>) P2P TCP chunked
              audio/SOS transfers, and background mesh relaying when the screen is
              off. Companion Kotlin modules and required{' '}
              <code>AndroidManifest.xml</code> permissions are provided in{' '}
              <code>/android-native-bridge/</code> and wired to{' '}
              <code>window.AndroidMeshBridge</code>.
            </p>
          </div>
        )}
      </div>

      {/* Relay & Sync Activity Log */}
      <div className="space-y-2">
        <h3 className="text-xs font-semibold text-slate-700">
          Recent Mesh Relay & Synchronization Log
        </h3>
        {relayLogs.length === 0 ? (
          <div className="text-xs text-slate-500 border border-slate-200 rounded-lg p-4">
            No mesh relays or offline sync events recorded yet.
          </div>
        ) : (
          <div className="border border-slate-200 rounded-lg overflow-hidden divide-y divide-slate-100 max-h-56 overflow-y-auto">
            {relayLogs.map((log, idx) => (
              <div
                key={`${log.packetId}-${idx}`}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 px-4 py-2.5 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-mono font-semibold text-slate-800 mr-2">
                    [{log.transport}]
                  </span>
                  <span className="text-slate-700">{log.summary}</span>
                </div>
                <div className="font-mono tabular-nums text-slate-500 whitespace-nowrap shrink-0">
                  {log.sosId.slice(0, 14)} · {formatTimestamp(log.timestampMs)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};
