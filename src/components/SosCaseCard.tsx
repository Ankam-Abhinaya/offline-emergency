import React from 'react';
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  Clock,
  ExternalLink,
  Lock,
  MapPin,
  Navigation,
  ShieldCheck,
  UserCheck,
  XCircle,
} from 'lucide-react';
import type { EscalationProgressStatus } from '../services/sosEngine';
import type { GeoFix, SosAlertRecord } from '../types/sos';
import {
  buildGoogleMapsNavigateUrl,
  buildGoogleMapsUrl,
  calculateHaversineKm,
  canViewExactLocation,
  formatDistanceKm,
  formatTimestamp,
} from '../utils/geo';
import { VoiceAudioPlayer } from './VoiceAudioPlayer';

interface SosCaseCardProps {
  alert: SosAlertRecord;
  userFix: GeoFix | null;
  currentUid?: string;
  deviceId: string;
  escalationStatus?: EscalationProgressStatus;
  isSelected: boolean;
  isAccepting: boolean;
  isCompleting: boolean;
  isRetryingVoice?: boolean;
  onSelect: () => void;
  onAccept: () => void;
  onReject?: () => void;
  onCancel?: () => void;
  onComplete: () => void;
  onRetryVoiceUpload?: (sosId: string) => void;
}

export const SosCaseCard: React.FC<SosCaseCardProps> = ({
  alert,
  userFix,
  currentUid,
  deviceId,
  escalationStatus,
  isSelected,
  isAccepting,
  isCompleting,
  isRetryingVoice = false,
  onSelect,
  onAccept,
  onReject,
  onCancel,
  onComplete,
  onRetryVoiceUpload,
}) => {
  const exactAllowed = canViewExactLocation(alert, currentUid, deviceId);

  const computedDistanceKm =
    userFix &&
    Number.isFinite(alert.latitude) &&
    Number.isFinite(alert.longitude)
      ? calculateHaversineKm(
          userFix.latitude,
          userFix.longitude,
          alert.latitude,
          alert.longitude
        )
      : alert.approximateDistanceKm ?? null;

  const isExpired = Date.now() > alert.expiresAtMs && alert.status === 'PENDING';
  const isSender =
    alert.deviceId === deviceId ||
    Boolean(currentUid && alert.senderId === currentUid);
  const isAssignedResponder = Boolean(
    (currentUid && alert.responderId === currentUid) ||
      alert.responderId === `offline-${deviceId}`
  );
  const canComplete =
    alert.status === 'ACCEPTED' &&
    (!currentUid || isAssignedResponder || isSender);

  const statusMeta =
    alert.status === 'PENDING'
      ? {
          label: isExpired ? 'Pending (Expired TTL)' : 'Pending Dispatch',
          textClass: 'text-red-700',
          icon: <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />,
        }
      : alert.status === 'ACCEPTED'
      ? {
          label: 'Accepted by Responder',
          textClass: 'text-amber-700',
          icon: <UserCheck className="w-4 h-4 text-amber-600 shrink-0" />,
        }
      : alert.status === 'CANCELLED'
      ? {
          label: 'Cancelled',
          textClass: 'text-slate-500',
          icon: <Ban className="w-4 h-4 text-slate-400 shrink-0" />,
        }
      : {
          label: 'Completed',
          textClass: 'text-emerald-700',
          icon: <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />,
        };

  return (
    <article
      onClick={onSelect}
      className={`bg-white rounded-xl border p-5 space-y-3.5 transition-colors cursor-pointer ${
        isSelected
          ? 'border-slate-900 ring-1 ring-slate-900'
          : 'border-slate-200 hover:border-slate-300'
      }`}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
            <span className="font-semibold text-slate-700">
              {alert.emergencyType || 'Emergency SOS'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">
              {alert.peopleCount ?? 1}{' '}
              {(alert.peopleCount ?? 1) === 1 ? 'person' : 'people'}
            </span>
            {isSender && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-medium text-slate-600">Your SOS</span>
              </>
            )}
          </div>
          <h3 className="text-base font-semibold text-slate-900 truncate">
            {alert.senderName}
          </h3>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 font-mono tabular-nums">
            <span>{alert.sosId}</span>
            <span aria-hidden="true">·</span>
            <span>{formatTimestamp(alert.createdAtClientMs)}</span>
          </div>
        </div>

        <div
          className={`flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap shrink-0 ${statusMeta.textClass}`}
        >
          {statusMeta.icon}
          <span>{statusMeta.label}</span>
        </div>
      </div>

      {/* Emergency Description */}
      <p className="text-sm text-slate-800 leading-relaxed">{alert.message}</p>

      {/* Voice SOS Player */}
      {alert.voiceAudioId && (
        <VoiceAudioPlayer
          alert={alert}
          isRetryingUpload={isRetryingVoice}
          onRetryUpload={onRetryVoiceUpload}
        />
      )}

      {/* Privacy-Aware GPS Metadata */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 font-mono tabular-nums pt-1 border-t border-slate-100">
        {exactAllowed ? (
          <>
            <span className="inline-flex items-center gap-1 text-slate-800">
              <MapPin className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              {alert.latitude.toFixed(6)}, {alert.longitude.toFixed(6)}
            </span>
            <span aria-hidden="true">·</span>
            <span>±{Math.round(alert.accuracyMeters)} m accuracy</span>
          </>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-slate-700 font-sans">
            <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            <span>Exact GPS protected until accepted</span>
          </span>
        )}
        {computedDistanceKm !== null && (
          <>
            <span aria-hidden="true">·</span>
            <span>
              {exactAllowed
                ? formatDistanceKm(computedDistanceKm)
                : `~${Math.max(0.1, Math.round(computedDistanceKm * 10) / 10).toFixed(1)} km away`}
            </span>
          </>
        )}
        <span aria-hidden="true">·</span>
        <span>
          {alert.sourceChannel === 'ONLINE_FIRESTORE'
            ? 'Online Firestore'
            : alert.sourceChannel === 'OFFLINE_BRIDGE_MESH'
            ? `Android Mesh (hop ${alert.hopCount}/${alert.maxHops})`
            : `BLE/Peer Mesh (hop ${alert.hopCount}/${alert.maxHops})`}
        </span>
      </div>

      {/* Live Escalation Tier Status (for sender while PENDING) */}
      {isSender && alert.status === 'PENDING' && escalationStatus && (
        <div className="text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 flex items-center justify-between gap-2">
          <span>
            {escalationStatus.exhausted
              ? `Escalated across all tiers (${escalationStatus.tiersKm.join(' → ')} km)`
              : `Escalation active: Tier ${escalationStatus.tierRadiusKm ?? 1} km (${escalationStatus.notifiedCount} notified)`}
          </span>
          <span className="font-mono text-[11px] text-slate-500">
            {alert.responseTimeoutSec ?? 30}s window
          </span>
        </div>
      )}

      {/* Delivery / Sync Status */}
      {(alert.pendingCreateSync ||
        alert.pendingAcceptSync ||
        alert.pendingCompleteSync ||
        alert.pendingCancelSync ||
        alert.deliveryState === 'QUEUED_OFFLINE' ||
        alert.deliveryState === 'RELAYED_MESH') && (
        <div className="flex items-center gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          <Clock className="w-3.5 h-3.5 shrink-0" />
          <span>
            {alert.deliveryState === 'RELAYED_MESH'
              ? 'Relayed via local mesh · Pending cloud synchronization'
              : 'Stored locally offline · Waiting for internet reconnection to sync'}
          </span>
        </div>
      )}

      {/* Responder Assignment Details */}
      {(alert.status === 'ACCEPTED' || alert.status === 'COMPLETED') &&
        alert.responderId && (
          <div className="bg-slate-50 border border-slate-200 rounded-lg px-3.5 py-2.5 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-900 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-amber-600 shrink-0" />
                Assigned Responder: {alert.responderName || alert.responderId}
              </span>
              <span className="font-mono tabular-nums text-slate-500">
                {formatTimestamp(alert.acceptedAtClientMs)}
              </span>
            </div>
            <div className="text-slate-600 font-mono">
              Responder ID: {alert.responderId}
              {alert.completedAtClientMs
                ? ` · Completed ${formatTimestamp(alert.completedAtClientMs)}`
                : ''}
            </div>
          </div>
        )}

      {/* Conflict Reconciliation Banner */}
      {alert.conflictResolutionNote && (
        <div className="text-xs text-slate-800 bg-slate-100 border border-slate-300 rounded-lg px-3 py-2">
          {alert.conflictResolutionNote}
        </div>
      )}

      {/* Actions */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2">
          {exactAllowed ? (
            <>
              <a
                href={buildGoogleMapsNavigateUrl(alert.latitude, alert.longitude)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
              >
                <Navigation className="w-3.5 h-3.5" />
                Navigate
              </a>
              <a
                href={buildGoogleMapsUrl(alert.latitude, alert.longitude)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Map Pin
              </a>
            </>
          ) : (
            <span className="text-[11px] text-slate-500 inline-flex items-center gap-1">
              <Lock className="w-3 h-3" />
              Accept SOS to unlock navigation
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {alert.status === 'PENDING' && !isSender && (
            <>
              {onReject && (
                <button
                  type="button"
                  disabled={isAccepting}
                  onClick={onReject}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <XCircle className="w-3.5 h-3.5" />
                  Reject SOS
                </button>
              )}
              <button
                type="button"
                disabled={isAccepting}
                onClick={onAccept}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
              >
                <UserCheck className="w-3.5 h-3.5" />
                {isAccepting ? 'Accepting...' : 'Accept SOS'}
              </button>
            </>
          )}

          {alert.status === 'PENDING' && isSender && onCancel && (
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
            >
              <Ban className="w-3.5 h-3.5" />
              Cancel SOS
            </button>
          )}

          {canComplete && (
            <button
              type="button"
              disabled={isCompleting}
              onClick={onComplete}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              {isCompleting ? 'Completing...' : 'Mark Completed'}
            </button>
          )}
        </div>
      </div>
    </article>
  );
};
