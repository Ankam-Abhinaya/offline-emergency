import React, { useState } from 'react';
import {
  Bluetooth,
  ExternalLink,
  Link2,
  Radio,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Unlink,
  Users,
} from 'lucide-react';
import {
  PUBLISHED_HTTPS_APP_URL,
  type MeshCapabilityStatus,
} from '../services/meshTransport';
import type { BackendDeliveryDiagnostics } from '../services/sosEngine';
import type { NearbyPeerRecord } from '../types/sos';
import { formatTimestamp } from '../utils/geo';

interface NearbyDevicesViewProps {
  currentDeviceId: string;
  meshStatus: MeshCapabilityStatus;
  nearbyPeers: NearbyPeerRecord[];
  backendDiagnostics: BackendDeliveryDiagnostics;
  onScanNearby: () => Promise<void>;
  onPairBle: () => Promise<void>;
  onDisconnectBle: (deviceId: string) => void;
  onConnectNearbyEndpoint: (endpointId: string) => boolean;
  onDisconnectNearbyEndpoint: (endpointId: string) => void;
  onRequestAndroidPermissions: () => void;
  onRefreshOnlinePeers: () => Promise<void>;
}

export const NearbyDevicesView: React.FC<NearbyDevicesViewProps> = ({
  currentDeviceId,
  meshStatus,
  nearbyPeers,
  backendDiagnostics,
  onScanNearby,
  onPairBle,
  onDisconnectBle,
  onConnectNearbyEndpoint,
  onDisconnectNearbyEndpoint,
  onRequestAndroidPermissions,
  onRefreshOnlinePeers,
}) => {
  const [scanning, setScanning] = useState(false);

  const mergedNearbyMap = new Map<string, NearbyPeerRecord>();
  for (const p of nearbyPeers) {
    mergedNearbyMap.set(p.peerId, p);
  }
  for (const p of meshStatus.nearbyPeers) {
    mergedNearbyMap.set(p.peerId, p);
  }
  const discoveredPeers = Array.from(mergedNearbyMap.values()).sort(
    (a, b) => b.lastSeenMs - a.lastSeenMs
  );

  const onlineResponders = backendDiagnostics.activePeers.filter(
    (p) => p.deviceId !== currentDeviceId
  );

  const handleScan = async () => {
    setScanning(true);
    try {
      await onScanNearby();
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Transport Summary & Action Controls */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-base font-bold text-slate-900">
              Nearby Devices &amp; Offline Mesh Discovery
            </h2>
            <p className="text-xs text-slate-600">
              {meshStatus.androidBridgeAvailable
                ? 'Native Android Nearby Connections (BLE + Bluetooth + Wi-Fi Direct) bridge active.'
                : 'Browser PWA supports Web Bluetooth GATT pairing and WebSocket/FCM nearby discovery. Full Android Nearby Connections P2P cluster mesh runs when wrapped in the companion Kotlin APK (/android-native-bridge/).'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              disabled={scanning}
              onClick={() => void handleScan()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
              {scanning ? 'Scanning...' : 'Scan Nearby Devices'}
            </button>

            <button
              type="button"
              onClick={() => void onPairBle()}
              disabled={!meshStatus.webBluetoothSupported}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 disabled:opacity-50"
            >
              <Bluetooth className="w-3.5 h-3.5" />
              Pair Web BLE Peer
            </button>

            {meshStatus.androidBridgeAvailable && (
              <button
                type="button"
                onClick={onRequestAndroidPermissions}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-amber-900 bg-amber-50 border border-amber-200 rounded-lg hover:bg-amber-100"
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                Request Android Permissions
              </button>
            )}
          </div>
        </div>

        {meshStatus.bluetoothPolicyBlocked && !meshStatus.androidBridgeAvailable && (
          <div className="text-xs text-amber-950 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="font-bold">
                Web Bluetooth Blocked by Embedded Preview Permissions Policy
              </div>
              <p>
                Browser Bluetooth pairing cannot run inside this embedded preview iframe. Test Web Bluetooth using the published HTTPS application in a full browser tab, or install the companion native Android Kotlin APK (<span className="font-mono">/android-native-bridge/</span>) for full offline Google Nearby Connections + BLE mesh.
              </p>
            </div>
            <a
              href={PUBLISHED_HTTPS_APP_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Open Published HTTPS App
            </a>
          </div>
        )}

        {meshStatus.lastBleError && (
          <div className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <span>Bluetooth status: {meshStatus.lastBleError}</span>
            {!meshStatus.bluetoothPolicyBlocked && meshStatus.webBluetoothSupported && (
              <button
                type="button"
                onClick={() => void onPairBle()}
                className="px-3 py-1 font-semibold text-white bg-red-700 rounded-md hover:bg-red-800 whitespace-nowrap shrink-0"
              >
                Retry BLE Pairing
              </button>
            )}
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        {/* Android Nearby & Offline P2P Peers */}
        <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Offline Nearby Endpoints ({discoveredPeers.length + meshStatus.connectedBlePeers.length})
              </h3>
              <p className="text-xs text-slate-500">
                Google Nearby Connections endpoints &amp; paired Web Bluetooth GATT devices.
              </p>
            </div>
          </div>

          {discoveredPeers.length === 0 && meshStatus.connectedBlePeers.length === 0 ? (
            <div className="border border-slate-200 rounded-lg p-6 text-center space-y-1.5">
              <Smartphone className="w-7 h-7 text-slate-300 mx-auto" />
              <p className="text-sm font-medium text-slate-800">
                No offline P2P endpoints connected
              </p>
              <p className="text-xs text-slate-500">
                Tap Scan Nearby Devices on Android APK or Pair Web BLE Peer in Chrome/Edge.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
              {meshStatus.connectedBlePeers.map((ble) => (
                <div
                  key={`ble-${ble.deviceId}`}
                  className="px-4 py-3 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold text-slate-900 truncate">
                      {ble.name}
                    </div>
                    <div className="font-mono text-slate-500 truncate">
                      {ble.deviceId} · Web BLE GATT · Connected {formatTimestamp(ble.connectedAtMs)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onDisconnectBle(ble.deviceId)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-red-700 bg-red-50 rounded-md hover:bg-red-100 shrink-0"
                  >
                    <Unlink className="w-3 h-3" />
                    Disconnect
                  </button>
                </div>
              ))}

              {discoveredPeers.map((peer) => (
                <div
                  key={peer.peerId}
                  className="px-4 py-3 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold text-slate-900 truncate">
                      {peer.displayName}
                    </div>
                    <div className="font-mono text-slate-500 truncate">
                      {peer.peerId} · {peer.transport} · {peer.status}
                    </div>
                    <div className="font-mono text-[11px] text-slate-400">
                      Seen {formatTimestamp(peer.lastSeenMs)}
                      {peer.geohash ? ` · Geohash ${peer.geohash}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {peer.status === 'CONNECTED' ? (
                      <button
                        type="button"
                        onClick={() => onDisconnectNearbyEndpoint(peer.peerId)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-red-700 bg-red-50 rounded-md hover:bg-red-100"
                      >
                        <Unlink className="w-3 h-3" />
                        Disconnect
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onConnectNearbyEndpoint(peer.peerId)}
                        disabled={!meshStatus.androidBridgeAvailable}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-slate-900 bg-slate-100 rounded-md hover:bg-slate-200 disabled:opacity-50"
                      >
                        <Link2 className="w-3 h-3" />
                        Connect
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Online Registered Nearby Responders */}
        <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Nearby Online Devices ({onlineResponders.length})
              </h3>
              <p className="text-xs text-slate-500">
                Active devices registered with geolocation, geohash, WebSocket, and FCM push readiness.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void onRefreshOnlinePeers()}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200"
            >
              Refresh
            </button>
          </div>

          {onlineResponders.length === 0 ? (
            <div className="border border-slate-200 rounded-lg p-6 text-center space-y-1.5">
              <Users className="w-7 h-7 text-slate-300 mx-auto" />
              <p className="text-sm font-medium text-slate-800">
                No other online devices registered yet
              </p>
              <p className="text-xs text-slate-500">
                Open this app on another phone and sign in to verify live multi-phone discovery.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
              {onlineResponders.map((peer) => (
                <div
                  key={peer.deviceId}
                  className="px-4 py-3 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold text-slate-900 truncate">
                      {peer.displayName}
                    </div>
                    <div className="font-mono text-slate-500 truncate">
                      {peer.deviceId} · Radius {peer.alertRadiusKm} km
                      {peer.geohash ? ` · ${peer.geohash}` : ''}
                    </div>
                  </div>
                  <div className="text-right shrink-0 space-y-0.5">
                    <div
                      className={`inline-flex items-center gap-1 font-semibold ${
                        peer.wsConnected ? 'text-emerald-700' : 'text-slate-600'
                      }`}
                    >
                      <Radio className="w-3 h-3" />
                      {peer.wsConnected ? 'Live Socket' : 'Registered'}
                      {peer.fcmRegistered ? ' · FCM' : ''}
                    </div>
                    <div className="font-mono tabular-nums text-[11px] text-slate-500">
                      {formatTimestamp(peer.updatedAtMs)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
