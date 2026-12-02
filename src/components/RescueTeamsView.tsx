import React from 'react';
import {
  AlertTriangle,
  Battery,
  BatteryCharging,
  BatteryLow,
  BatteryWarning,
  Radio,
  RefreshCw,
  ShieldCheck,
  Users,
} from 'lucide-react';
import type { MeshCapabilityStatus } from '../services/meshTransport';
import type { BackendDeliveryDiagnostics } from '../services/sosEngine';
import type {
  ActiveResponderDevice,
  RelayLogEntry,
  SosAlertRecord,
} from '../types/sos';
import {
  assessResponderBattery,
  CRITICAL_BATTERY_THRESHOLD,
  sortRespondersByPowerReadiness,
} from '../utils/battery';
import { formatTimestamp } from '../utils/geo';
import { MeshNetworkPanel } from './MeshNetworkPanel';

function renderPeerBattery(peer: ActiveResponderDevice) {
  const assessment = assessResponderBattery(peer.batteryLevel, peer.isCharging);

  if (assessment.state === 'UNKNOWN' || assessment.level === null) {
    return (
      <span
        title="Battery telemetry unavailable on this device"
        className="inline-flex items-center gap-1 text-[11px] font-mono text-slate-400"
      >
        <Battery className="w-3.5 h-3.5" />
        Battery N/A
      </span>
    );
  }

  const { level, isCharging, state } = assessment;

  const toneClass =
    state === 'CHARGING'
      ? 'text-emerald-700'
      : state === 'CRITICAL'
        ? 'text-red-700 font-semibold'
        : state === 'LOW'
          ? 'text-amber-600 font-medium'
          : 'text-emerald-700';

  const Icon =
    state === 'CHARGING'
      ? BatteryCharging
      : state === 'CRITICAL'
        ? BatteryWarning
        : state === 'LOW'
          ? BatteryLow
          : Battery;

  const label = isCharging
    ? `${level}% Charging`
    : state === 'CRITICAL'
      ? `${level}% Critical`
      : state === 'LOW'
        ? `${level}% Low`
        : `${level}%`;

  return (
    <span
      title={`Device battery: ${level}%${
        isCharging
          ? ' (Charging)'
          : state === 'CRITICAL'
            ? ` (Critically low: below ${CRITICAL_BATTERY_THRESHOLD}%)`
            : ''
      }`}
      aria-label={`Battery level ${level} percent${
        isCharging
          ? ', charging'
          : state === 'CRITICAL'
            ? ', critically low power'
            : ''
      }`}
      className={`inline-flex items-center gap-1 text-[11px] font-mono tabular-nums ${toneClass}`}
    >
      <Icon className="w-3.5 h-3.5 shrink-0" />
      <span>{label}</span>
    </span>
  );
}

interface RescueTeamsViewProps {
  alerts: SosAlertRecord[];
  currentDeviceId: string;
  isOnline: boolean;
  meshStatus: MeshCapabilityStatus;
  pendingSyncCount: number;
  lastSyncResult: string | null;
  backendDiagnostics: BackendDeliveryDiagnostics;
  relayLogs: RelayLogEntry[];
  isSyncing: boolean;
  onRefreshPeers: () => Promise<void>;
  onPairBle: () => Promise<void>;
  onDisconnectBle: (deviceId: string) => void;
  onSyncNow: () => Promise<void>;
  onStartNativeDiscovery: () => void;
  onSelectCase: (sosId: string) => void;
}

export const RescueTeamsView: React.FC<RescueTeamsViewProps> = ({
  alerts,
  currentDeviceId,
  isOnline,
  meshStatus,
  pendingSyncCount,
  lastSyncResult,
  backendDiagnostics,
  relayLogs,
  isSyncing,
  onRefreshPeers,
  onPairBle,
  onDisconnectBle,
  onSyncNow,
  onStartNativeDiscovery,
  onSelectCase,
}) => {
  const activeAssignments = alerts.filter((a) => a.status === 'ACCEPTED');
  const sortedPeers = sortRespondersByPowerReadiness(
    backendDiagnostics.activePeers
  );
  const criticalCount = sortedPeers.filter(
    (peer) => assessResponderBattery(peer.batteryLevel, peer.isCharging).isCriticallyLow
  ).length;

  return (
    <div className="space-y-6">
      {/* Registered Online Devices & Active Responder Assignments */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-slate-900">
                Registered Responder Devices ({sortedPeers.length})
              </h2>
              <p className="text-xs text-slate-500">
                Ordered by power readiness so teams with sufficient battery are prioritized for dispatch.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void onRefreshPeers()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Refresh
            </button>
          </div>

          {criticalCount > 0 && (
            <div
              role="alert"
              className="flex items-start gap-2.5 bg-red-50 border border-red-200 rounded-lg px-3.5 py-2.5 text-xs text-red-800"
            >
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <div>
                <span className="font-semibold">
                  {criticalCount}{' '}
                  {criticalCount === 1 ? 'responder device has' : 'responder devices have'} critically low battery (&lt; {CRITICAL_BATTERY_THRESHOLD}%).
                </span>{' '}
                Prioritize dispatching teams with higher power reserves.
              </div>
            </div>
          )}

          {sortedPeers.length === 0 ? (
            <div className="border border-slate-200 rounded-lg p-6 text-center space-y-1.5">
              <Users className="w-7 h-7 text-slate-300 mx-auto" />
              <p className="text-sm font-medium text-slate-800">
                No backend-registered responder devices visible
              </p>
              <p className="text-xs text-slate-500">
                Sign in while online to register this device and inspect active nearby responders.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
              {sortedPeers.map((peer) => {
                const battery = assessResponderBattery(
                  peer.batteryLevel,
                  peer.isCharging
                );
                return (
                  <div
                    key={peer.deviceId}
                    className={`px-4 py-3 flex items-center justify-between gap-3 text-xs ${
                      battery.isCriticallyLow
                        ? 'bg-red-50/75 border-l-4 border-l-red-600'
                        : ''
                    }`}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-semibold text-slate-900 truncate">
                          {peer.displayName}
                          {peer.deviceId === currentDeviceId ? ' (This Device)' : ''}
                        </span>
                        {battery.isCriticallyLow && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-red-700 shrink-0">
                            <AlertTriangle className="w-3 h-3" />
                            Low Power Warning
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-slate-500 truncate">
                        {peer.deviceId} · Radius {peer.alertRadiusKm >= 500 ? 'All' : `${peer.alertRadiusKm} km`}
                        {peer.hasLocation ? ' · GPS Ready' : ''}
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
                        {peer.fcmRegistered ? ' · FCM Ready' : ''}
                      </div>
                      <div className="flex items-center justify-end gap-2">
                        {renderPeerBattery(peer)}
                        <span className="text-slate-300" aria-hidden="true">
                          ·
                        </span>
                        <span className="font-mono tabular-nums text-[11px] text-slate-500">
                          {formatTimestamp(peer.updatedAtMs)}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              Active Case Deployments ({activeAssignments.length})
            </h2>
            <p className="text-xs text-slate-500">
              Responders currently assigned to in-progress SOS alerts.
            </p>
          </div>

          {activeAssignments.length === 0 ? (
            <div className="border border-slate-200 rounded-lg p-6 text-center space-y-1.5">
              <ShieldCheck className="w-7 h-7 text-slate-300 mx-auto" />
              <p className="text-sm font-medium text-slate-800">
                No active deployments right now
              </p>
              <p className="text-xs text-slate-500">
                When a responder clicks Accept SOS on an incoming alert, the assignment appears here.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
              {activeAssignments.map((item) => (
                <div
                  key={item.sosId}
                  className="px-4 py-3 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold text-slate-900 truncate">
                      {item.responderName || item.responderId || 'Assigned Responder'}
                    </div>
                    <div className="text-slate-600 truncate">
                      Handling {item.emergencyType || 'Emergency'} for {item.senderName}
                    </div>
                    <div className="font-mono tabular-nums text-slate-500">
                      {item.sosId} · Accepted {formatTimestamp(item.acceptedAtClientMs)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onSelectCase(item.sosId)}
                    className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
                  >
                    Inspect Case
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Hardware Mesh, BLE Peers, & Cloud Sync Panel */}
      <MeshNetworkPanel
        isOnline={isOnline}
        meshStatus={meshStatus}
        pendingSyncCount={pendingSyncCount}
        lastSyncResult={lastSyncResult}
        backendDiagnostics={backendDiagnostics}
        relayLogs={relayLogs}
        isSyncing={isSyncing}
        onPairBle={onPairBle}
        onDisconnectBle={onDisconnectBle}
        onSyncNow={onSyncNow}
        onStartNativeDiscovery={onStartNativeDiscovery}
      />
    </div>
  );
};
