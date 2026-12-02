import React, { useState } from 'react';
import {
  Bluetooth,
  Crosshair,
  ListChecks,
  Radio,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Trash2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  PUBLISHED_HTTPS_APP_URL,
  type MeshCapabilityStatus,
} from '../services/meshTransport';
import type {
  GeoFix,
  LiveSosTestingMetrics,
  MessageReceiptRecord,
  SosAlertRecord,
  SyncQueueItem,
} from '../types/sos';
import { formatTimestamp } from '../utils/geo';

interface LiveSosTestingViewProps {
  metrics: LiveSosTestingMetrics;
  deviceId: string;
  meshStatus: MeshCapabilityStatus;
  receipts: MessageReceiptRecord[];
  pendingQueue: SyncQueueItem[];
  alerts: SosAlertRecord[];
  fcmErrorReason: string | null;
  gpsError?: string | null;
  lastSyncResult: string | null;
  isAcquiringGps: boolean;
  isSyncing: boolean;
  currentFix: GeoFix | null;
  onRefreshGps: () => void;
  onRefreshFcmToken: () => Promise<void>;
  onSendTestSos: () => Promise<void>;
  onCheckNearbyDevices: () => Promise<void>;
  onBroadcastOfflineMesh: () => Promise<void>;
  onSyncOfflineQueue: () => Promise<void>;
  onResetTestMetrics: () => Promise<void>;
  onClearDeliveredLogs: () => Promise<void>;
  onSelectCase: (sosId: string) => void;
}

export const LiveSosTestingView: React.FC<LiveSosTestingViewProps> = ({
  metrics,
  deviceId,
  meshStatus,
  receipts,
  pendingQueue,
  fcmErrorReason,
  gpsError = null,
  lastSyncResult,
  isAcquiringGps,
  isSyncing,
  currentFix,
  onRefreshGps,
  onRefreshFcmToken,
  onSendTestSos,
  onCheckNearbyDevices,
  onBroadcastOfflineMesh,
  onSyncOfflineQueue,
  onResetTestMetrics,
  onClearDeliveredLogs,
  onSelectCase,
}) => {
  const [showPendingQueue, setShowPendingQueue] = useState(false);
  const [confirmTestSos, setConfirmTestSos] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Honest Requirement & Runtime Capability Banner */}
      <div className="bg-white border border-slate-200 rounded-xl px-5 py-4 text-xs text-slate-700 space-y-2">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="font-semibold text-slate-900">
            Active Automatic Delivery Route:{' '}
            <span className="font-mono text-slate-800">
              {metrics.deliveryModeSummary === 'ONLINE_AND_NEARBY'
                ? 'BOTH (FCM Online + Nearby Mesh, Deduplicated)'
                : metrics.deliveryModeSummary === 'ONLINE_FCM'
                ? 'ONLINE (Firebase Cloud Messaging + 5 km Radius)'
                : metrics.deliveryModeSummary === 'OFFLINE_NEARBY'
                ? 'OFFLINE (Nearby Connections + BLE Mesh)'
                : 'IDLE (Check network or scan nearby peers)'}
            </span>
          </div>
          <span className="font-mono text-[11px] text-slate-500 shrink-0">
            Device: {deviceId}
          </span>
        </div>
        <p className="text-slate-600">
          Nearby phones must have this application installed, nearby discovery enabled, and required Location, Bluetooth, Nearby Wi-Fi, and Notification permissions granted.{' '}
          {meshStatus.androidBridgeAvailable
            ? 'Native Android WebView Bridge is active (Nearby Connections + BLE + Wi-Fi Direct + Room DB).'
            : 'In browser PWA mode, FCM Web Push, Firestore, WebSocket, BroadcastChannel, and Web Bluetooth GATT are active; install the companion Android Kotlin APK (/android-native-bridge/) for offline phone-to-phone Google Nearby Connections.'}
        </p>
      </div>

      {/* Explicit 5 Live Testing Status Indicators (Never Fabricates Delivery Success) */}
      <section
        aria-label="Live Delivery Status Indicators"
        className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4"
      >
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="text-xs font-medium text-slate-500">SOS sent</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900">
            {metrics.totalSosSent}
          </div>
          <div className="text-[11px] text-slate-500">Dispatched from Phone A</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="text-xs font-medium text-slate-500">SOS received</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900">
            {metrics.totalSosReceived}
          </div>
          <div className="text-[11px] text-slate-500">Deduplicated on Phone B</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="text-xs font-medium text-slate-500">
            Notification delivered
          </div>
          <div
            className={`text-2xl font-bold font-mono tabular-nums ${
              metrics.notificationDeliveredCount > 0
                ? 'text-emerald-700'
                : 'text-slate-500'
            }`}
          >
            {metrics.notificationDeliveredCount}
          </div>
          <div className="text-[11px] text-slate-500">
            Verified FCM / receiver ACKs only
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="text-xs font-medium text-slate-500">
            Connection failed
          </div>
          <div
            className={`text-2xl font-bold font-mono tabular-nums ${
              metrics.connectionFailedCount > 0 ? 'text-red-700' : 'text-slate-500'
            }`}
          >
            {metrics.connectionFailedCount}
          </div>
          <div className="text-[11px] text-slate-500 truncate" title={metrics.lastConnectionError || 'No connection errors'}>
            {metrics.lastConnectionError || 'No failures recorded'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1 col-span-2 sm:col-span-1">
          <div className="text-xs font-medium text-slate-500">
            Nearby connection state
          </div>
          <div
            className={`text-sm font-bold ${
              metrics.waitingForNearbyDevice ? 'text-amber-700' : 'text-emerald-700'
            }`}
          >
            {metrics.waitingForNearbyDevice
              ? 'Waiting for nearby device'
              : `Connected (${metrics.nearbyDiscoveredCount} nearby)`}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500">
            Pending sync queue: {metrics.pendingOfflineCount}
          </div>
        </div>
      </section>

      {metrics.lastConnectionError && (
        <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-xs text-red-900 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <span className="font-bold">Connection / Delivery Diagnostic: </span>
            {metrics.lastConnectionError}
          </div>
          {meshStatus.bluetoothPolicyBlocked && !meshStatus.androidBridgeAvailable && (
            <a
              href={PUBLISHED_HTTPS_APP_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="px-3 py-1 font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 whitespace-nowrap shrink-0 text-center"
            >
              Open Published HTTPS App
            </a>
          )}
        </div>
      )}

      {/* Detailed Hardware & Network Diagnostics */}
      <section
        aria-label="Live Device and Delivery Diagnostics"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4"
      >
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>User &amp; Auth</span>
            <ShieldCheck
              className={`w-4 h-4 ${
                metrics.authenticated ? 'text-emerald-600' : 'text-amber-600'
              }`}
            />
          </div>
          <div className="text-sm font-bold text-slate-900 truncate">
            {metrics.userDisplayName}
          </div>
          <div className="text-[11px] font-mono text-slate-500 truncate">
            {metrics.authenticated
              ? `UID: ${metrics.userId}`
              : 'Unauthenticated (Offline Mesh Ready)'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>FCM Push Token</span>
            <Radio
              className={`w-4 h-4 ${
                metrics.fcmTokenStatus === 'REGISTERED'
                  ? 'text-emerald-600'
                  : 'text-amber-600'
              }`}
            />
          </div>
          <div className="text-sm font-bold font-mono text-slate-900">
            {metrics.fcmTokenStatus}
          </div>
          <div className="text-[11px] font-mono text-slate-500 truncate">
            {metrics.fcmTokenPreview
              ? `Token: ${metrics.fcmTokenPreview}`
              : fcmErrorReason || 'Tap Refresh FCM Token to register'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>GPS Latitude &amp; Longitude</span>
            <Crosshair
              className={`w-4 h-4 ${
                metrics.gpsFix ? 'text-emerald-600' : 'text-red-600'
              }`}
            />
          </div>
          <div className="text-sm font-bold font-mono tabular-nums text-slate-900 truncate">
            {metrics.gpsFix
              ? `${metrics.gpsFix.latitude.toFixed(5)}, ${metrics.gpsFix.longitude.toFixed(5)}`
              : 'GPS Unavailable'}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500 truncate" title={gpsError || undefined}>
            {metrics.gpsFix
              ? `Accuracy: ±${Math.round(metrics.gpsFix.accuracyMeters)} m`
              : gpsError || 'Click Refresh Device GPS'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Network &amp; Nearby Radio</span>
            {metrics.internetOnline ? (
              <Wifi className="w-4 h-4 text-emerald-600" />
            ) : (
              <WifiOff className="w-4 h-4 text-amber-600" />
            )}
          </div>
          <div className="text-sm font-bold text-slate-900 truncate">
            {metrics.internetOnline
              ? metrics.firestoreReachable
                ? 'Online · Firestore Connected'
                : 'Online · Firestore Degraded'
              : 'Offline · Mesh Mode'}
          </div>
          <div className="text-[11px] font-mono text-slate-500 truncate">
            {metrics.bluetoothStatus}
          </div>
        </div>
      </section>

      {/* Two-Phone Separate Online & Offline Verification Steps */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
        <div className="space-y-1.5 bg-slate-50 border border-slate-200 rounded-lg p-3.5">
          <div className="font-bold text-slate-900">
            Test 1 — Online Nearby SOS (FCM, 5 km)
          </div>
          <p className="text-slate-600 leading-relaxed">
            Keep Wi-Fi/Cellular on for both Phone A and Phone B, verify FCM Registration shows <span className="font-mono">REGISTERED</span>, lock or background Phone B, then press <span className="font-semibold">Send Test SOS</span> on Phone A. Phone B displays <span className="font-semibold">🚨 EMERGENCY SOS ALERT</span>; tapping <span className="font-semibold">ACCEPT SOS</span> reveals Phone A&apos;s exact GPS and Google Maps link.
          </p>
        </div>
        <div className="space-y-1.5 bg-slate-50 border border-slate-200 rounded-lg p-3.5">
          <div className="font-bold text-slate-900">
            Test 2 — Offline Nearby SOS (Nearby Connections APK)
          </div>
          <p className="text-slate-600 leading-relaxed">
            Turn off Wi-Fi and Mobile Data on both phones with Bluetooth &amp; Location enabled, tap <span className="font-semibold">Check Nearby Devices</span> until status leaves <span className="font-semibold">Waiting for nearby device</span>, then send SOS from Phone A. Phone B receives the offline SOS directly without internet and returns <span className="font-mono">SOS_DELIVERY_ACK</span>.
          </p>
        </div>
      </section>

      {/* Live Testing Actions Panel (All 9 Required Interactive Buttons) */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              Multi-Phone Live Testing Controls
            </h2>
            <p className="text-xs text-slate-500">
              Verify real GPS lock, FCM registration, Nearby/BLE scanning, offline queue sync, and receiver-confirmed ACKs.
            </p>
          </div>
          {lastSyncResult && (
            <span className="text-xs font-medium text-slate-600">
              {lastSyncResult}
            </span>
          )}
        </div>

        {confirmTestSos && (
          <div
            role="alert"
            className="bg-red-50 border border-red-200 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
          >
            <div className="space-y-0.5 text-red-950">
              <div className="font-bold text-red-900">
                Confirm Real Test SOS Broadcast?
              </div>
              <p>
                This sends a real SOS alert (&quot;TEST SOS - EMERGENCY! I NEED HELP. PLEASE RESPOND.&quot;) with your current GPS{' '}
                {currentFix
                  ? `(${currentFix.latitude.toFixed(5)}, ${currentFix.longitude.toFixed(5)})`
                  : '(Unavailable — please Refresh GPS first)'}{' '}
                to responders within 5 km and nearby mesh peers.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setConfirmTestSos(false)}
                className="px-3 py-1.5 font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!currentFix || busyAction === 'test_sos'}
                onClick={() =>
                  void runAction('test_sos', async () => {
                    await onSendTestSos();
                    setConfirmTestSos(false);
                  })
                }
                className="px-3.5 py-1.5 font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-50"
              >
                {busyAction === 'test_sos' ? 'Sending...' : 'Confirm Send Test SOS'}
              </button>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          <button
            type="button"
            disabled={isAcquiringGps}
            onClick={onRefreshGps}
            className="flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 disabled:opacity-50"
          >
            <Crosshair className={`w-4 h-4 ${isAcquiringGps ? 'animate-spin' : ''}`} />
            {isAcquiringGps ? 'Acquiring GPS...' : 'Refresh Device GPS'}
          </button>

          <button
            type="button"
            disabled={busyAction === 'fcm'}
            onClick={() => void runAction('fcm', onRefreshFcmToken)}
            className="flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 disabled:opacity-50"
          >
            <Radio className="w-4 h-4" />
            {busyAction === 'fcm' ? 'Registering FCM...' : 'Refresh FCM Token'}
          </button>

          <button
            type="button"
            onClick={() => setConfirmTestSos(true)}
            className="flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-bold text-white bg-red-600 rounded-lg hover:bg-red-700"
          >
            <Send className="w-4 h-4" />
            Send Test SOS
          </button>

          <button
            type="button"
            disabled={busyAction === 'scan'}
            onClick={() => void runAction('scan', onCheckNearbyDevices)}
            className="flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 disabled:opacity-50"
          >
            <Bluetooth className="w-4 h-4" />
            {busyAction === 'scan' ? 'Scanning...' : 'Check Nearby Devices'}
          </button>

          <button
            type="button"
            disabled={busyAction === 'mesh'}
            onClick={() => void runAction('mesh', onBroadcastOfflineMesh)}
            className="flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 disabled:opacity-50"
          >
            <WifiOff className="w-4 h-4" />
            {busyAction === 'mesh' ? 'Broadcasting...' : 'Broadcast Offline SOS'}
          </button>

          <button
            type="button"
            disabled={isSyncing}
            onClick={() => void onSyncOfflineQueue()}
            className="flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${isSyncing ? 'animate-spin' : ''}`} />
            {isSyncing ? 'Syncing Queue...' : 'Sync Offline Queue'}
          </button>

          <button
            type="button"
            onClick={() => setShowPendingQueue((prev) => !prev)}
            className="flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200"
          >
            <ListChecks className="w-4 h-4" />
            {showPendingQueue
              ? 'Hide Pending Offline Queue'
              : `View Pending Offline Queue (${pendingQueue.length})`}
          </button>

          <button
            type="button"
            disabled={busyAction === 'reset_metrics'}
            onClick={() => void runAction('reset_metrics', onResetTestMetrics)}
            className="flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 disabled:opacity-50"
          >
            <RotateCcw className="w-4 h-4" />
            Reset Test Metrics
          </button>

          <button
            type="button"
            disabled={busyAction === 'clear_logs'}
            onClick={() => void runAction('clear_logs', onClearDeliveredLogs)}
            className="flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 disabled:opacity-50"
          >
            <Trash2 className="w-4 h-4" />
            Clear Delivered Local Logs
          </button>
        </div>
      </section>

      {/* Pending Offline Queue Inspector */}
      {showPendingQueue && (
        <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900">
              Pending Offline Sync Queue ({pendingQueue.length})
            </h3>
            <span className="text-[11px] text-slate-500">
              Active &amp; completed cases are never deleted by metric resets or log cleanup
            </span>
          </div>

          {pendingQueue.length === 0 ? (
            <div className="text-xs text-slate-500 border border-slate-200 rounded-lg p-4 text-center">
              Offline sync queue is empty. Any SOS created or accepted without connectivity will appear here until synchronized.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
              {pendingQueue.map((item) => (
                <div
                  key={`${item.sosId}-${item.action}`}
                  className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-mono font-semibold text-slate-900 truncate">
                      {item.sosId} · {item.action}
                    </div>
                    <div className="text-slate-600 truncate">
                      {item.record.message}
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums text-[11px] text-slate-500 shrink-0">
                    <div>
                      Hop {item.record.hopCount}/{item.record.maxHops}
                    </div>
                    <div>{formatTimestamp(item.queuedAtMs)}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 11. Message Delivery Receipts Table */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-bold text-slate-900">
              Message Delivery Receipts ({receipts.length})
            </h3>
            <p className="text-xs text-slate-500">
              Delivery is only marked Confirmed after an explicit receiver ACK (SOS_DELIVERY_ACK) or Firestore write confirmation.
            </p>
          </div>
        </div>

        {receipts.length === 0 ? (
          <div className="border border-slate-200 rounded-lg p-6 text-center text-xs text-slate-500">
            No delivery receipts recorded yet. Send an SOS or Test SOS between devices to inspect real ACK receipts.
          </div>
        ) : (
          <div className="overflow-x-auto border border-slate-200 rounded-lg">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-3.5 py-2.5 font-semibold">SOS ID</th>
                  <th className="px-3.5 py-2.5 font-semibold">Receiver</th>
                  <th className="px-3.5 py-2.5 font-semibold">Transport</th>
                  <th className="px-3.5 py-2.5 font-semibold">Voice</th>
                  <th className="px-3.5 py-2.5 font-semibold">Status</th>
                  <th className="px-3.5 py-2.5 font-semibold">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {receipts.slice(0, 50).map((r) => (
                  <tr key={r.receiptId} className="hover:bg-slate-50">
                    <td className="px-3.5 py-2.5 font-mono">
                      <button
                        type="button"
                        onClick={() => onSelectCase(r.sosId)}
                        className="text-slate-900 font-semibold hover:underline"
                      >
                        {r.sosId}
                      </button>
                    </td>
                    <td className="px-3.5 py-2.5 font-mono text-slate-700">
                      {r.receiverName || r.receiverDeviceId}
                    </td>
                    <td className="px-3.5 py-2.5 font-mono text-slate-600">
                      {r.transport}
                    </td>
                    <td className="px-3.5 py-2.5 font-mono text-slate-600">
                      {r.includesVoice ? 'Yes' : 'Text Only'}
                    </td>
                    <td className="px-3.5 py-2.5">
                      <span
                        className={`font-mono font-semibold ${
                          r.status === 'CONFIRMED_RECEIVED'
                            ? 'text-emerald-700'
                            : r.status === 'FAILED'
                            ? 'text-red-700'
                            : 'text-amber-700'
                        }`}
                      >
                        {r.status}
                      </span>
                      {r.failureReason && (
                        <div className="text-[11px] text-red-600">
                          {r.failureReason}
                        </div>
                      )}
                    </td>
                    <td className="px-3.5 py-2.5 font-mono tabular-nums text-slate-500">
                      {formatTimestamp(r.confirmedAtMs || r.createdAtMs)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
