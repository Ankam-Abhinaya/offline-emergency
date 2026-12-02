import React, { useState } from 'react';
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileText,
  Lock,
  Map as MapIcon,
  MapPin,
  Navigation,
  Send,
  ShieldCheck,
  UserCheck,
  Users,
  XCircle,
} from 'lucide-react';
import type { EscalationProgressStatus } from '../services/sosEngine';
import type { CaseNoteRecord, GeoFix, SosAlertRecord } from '../types/sos';
import {
  buildGoogleMapsNavigateUrl,
  buildGoogleMapsUrl,
  calculateHaversineKm,
  canViewExactLocation,
  formatDistanceKm,
  formatTimestamp,
} from '../utils/geo';
import { VoiceAudioPlayer } from './VoiceAudioPlayer';

interface CaseDetailsPanelProps {
  alert: SosAlertRecord | null;
  userFix: GeoFix | null;
  currentUid?: string;
  deviceId: string;
  escalationStatus?: EscalationProgressStatus;
  notes: CaseNoteRecord[];
  isAccepting: boolean;
  isCompleting: boolean;
  isRetryingVoice: boolean;
  onAccept: (sosId: string) => void;
  onReject?: (sosId: string) => void;
  onCancel?: (sosId: string) => void;
  onComplete: (sosId: string) => void;
  onRetryVoiceUpload: (sosId: string) => void;
  onAddNote: (sosId: string, content: string) => Promise<void>;
  onOpenOnMap?: (sosId: string) => void;
}

export const CaseDetailsPanel: React.FC<CaseDetailsPanelProps> = ({
  alert,
  userFix,
  currentUid,
  deviceId,
  escalationStatus,
  notes,
  isAccepting,
  isCompleting,
  isRetryingVoice,
  onAccept,
  onReject,
  onCancel,
  onComplete,
  onRetryVoiceUpload,
  onAddNote,
  onOpenOnMap,
}) => {
  const [noteInput, setNoteInput] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);

  if (!alert) {
    return (
      <section
        aria-label="Case Details"
        className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-2 h-full flex flex-col items-center justify-center min-h-[380px]"
      >
        <FileText className="w-8 h-8 text-slate-300 mx-auto" />
        <h3 className="text-sm font-semibold text-slate-900">
          Select an Emergency Case
        </h3>
        <p className="text-xs text-slate-500 max-w-xs">
          Choose any incoming SOS alert from the queue to inspect status,
          approximate distance, voice recordings, responder locks, and case notes.
        </p>
      </section>
    );
  }

  const exactAllowed = canViewExactLocation(alert, currentUid, deviceId);

  const distanceKm =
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

  const statusInfo =
    alert.status === 'PENDING'
      ? {
          label: 'New SOS Alert · Pending',
          textClass: 'text-red-700',
          icon: <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />,
        }
      : alert.status === 'ACCEPTED'
      ? {
          label: 'In Progress · Accepted',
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

  const handleNoteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteInput.trim()) return;
    setSavingNote(true);
    setNoteError(null);
    try {
      await onAddNote(alert.sosId, noteInput.trim());
      setNoteInput('');
    } catch (err) {
      setNoteError(
        err instanceof Error ? err.message : 'Unable to save case note.'
      );
    } finally {
      setSavingNote(false);
    }
  };

  return (
    <section
      aria-label="Case Details"
      className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200 overflow-hidden"
    >
      {/* Header */}
      <div className="p-5 space-y-2.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <span>{alert.emergencyType || 'Emergency SOS'}</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 tabular-nums">
                <Users className="w-3.5 h-3.5 text-slate-400" />
                {alert.peopleCount ?? 1}{' '}
                {(alert.peopleCount ?? 1) === 1 ? 'person' : 'people'}
              </span>
            </div>
            <h3 className="text-lg font-bold text-slate-900 truncate">
              {alert.senderName}
            </h3>
          </div>

          <div
            className={`flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap shrink-0 ${statusInfo.textClass}`}
          >
            {statusInfo.icon}
            <span>{statusInfo.label}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs font-mono tabular-nums text-slate-500">
          <span>{alert.sosId}</span>
          <span aria-hidden="true">·</span>
          <span>Device {alert.deviceId}</span>
          <span aria-hidden="true">·</span>
          <span>{formatTimestamp(alert.createdAtClientMs)}</span>
        </div>
      </div>

      {/* Emergency Message + Voice Attachment */}
      <div className="p-5 space-y-4">
        <div className="space-y-1">
          <div className="text-xs font-semibold text-slate-500">
            Situation Summary
          </div>
          <p className="text-sm text-slate-900 leading-relaxed">{alert.message}</p>
        </div>

        {alert.voiceAudioId && (
          <VoiceAudioPlayer
            alert={alert}
            isRetryingUpload={isRetryingVoice}
            onRetryUpload={onRetryVoiceUpload}
          />
        )}

        {isSender && alert.status === 'PENDING' && escalationStatus && (
          <div className="text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 flex items-center justify-between gap-2">
            <span>
              {escalationStatus.exhausted
                ? `Escalated through all tiers (${escalationStatus.tiersKm.join(' → ')} km)`
                : `Distribution active: ${escalationStatus.tierRadiusKm ?? 1} km tier (${escalationStatus.notifiedCount} notified)`}
            </span>
            <span className="font-mono text-[11px] text-slate-500">
              {alert.responseTimeoutSec ?? 30}s window
            </span>
          </div>
        )}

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
                ? 'Received via local mesh relay · Waiting for cloud sync'
                : 'Saved locally offline · Queued to sync with Firestore'}
            </span>
          </div>
        )}

        {alert.conflictResolutionNote && (
          <div className="text-xs text-slate-800 bg-slate-100 border border-slate-300 rounded-lg px-3 py-2">
            {alert.conflictResolutionNote}
          </div>
        )}
      </div>

      {/* Location Coordinates & Map Actions (Strictly Gated) */}
      <div className="p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold text-slate-500">
            Emergency Location &amp; Channel
          </div>
          <span className="text-xs text-slate-600">
            {alert.sourceChannel === 'ONLINE_FIRESTORE'
              ? 'Online Firestore'
              : alert.sourceChannel === 'OFFLINE_BRIDGE_MESH'
              ? `Android Mesh (hop ${alert.hopCount}/${alert.maxHops})`
              : `BLE Mesh (hop ${alert.hopCount}/${alert.maxHops})`}
          </span>
        </div>

        {exactAllowed ? (
          <>
            <div className="grid grid-cols-2 gap-3 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-lg p-3">
              <div>
                <span className="block text-[11px] font-sans text-slate-500">
                  Original Latitude
                </span>
                <span className="font-semibold text-slate-900">
                  {alert.latitude.toFixed(6)}
                </span>
              </div>
              <div>
                <span className="block text-[11px] font-sans text-slate-500">
                  Original Longitude
                </span>
                <span className="font-semibold text-slate-900">
                  {alert.longitude.toFixed(6)}
                </span>
              </div>
              <div>
                <span className="block text-[11px] font-sans text-slate-500">
                  Accuracy
                </span>
                <span className="text-slate-800">
                  ±{Math.round(alert.accuracyMeters)} m
                </span>
              </div>
              <div>
                <span className="block text-[11px] font-sans text-slate-500">
                  Distance
                </span>
                <span className="text-slate-800">{formatDistanceKm(distanceKm)}</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <a
                href={buildGoogleMapsNavigateUrl(alert.latitude, alert.longitude)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
              >
                <Navigation className="w-3.5 h-3.5" />
                Navigate
              </a>

              <a
                href={buildGoogleMapsUrl(alert.latitude, alert.longitude)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                View on Google Maps
              </a>

              {onOpenOnMap && (
                <button
                  type="button"
                  onClick={() => onOpenOnMap(alert.sosId)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
                >
                  <MapIcon className="w-3.5 h-3.5" />
                  Locate on Incident Map
                </button>
              )}
            </div>
          </>
        ) : (
          <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 space-y-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-800">
              <Lock className="w-4 h-4 text-slate-500 shrink-0" />
              <span>Exact GPS Coordinates Protected</span>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              {alert.status === 'PENDING'
                ? 'Sensitive GPS coordinates are hidden prior to responder assignment. Accept this SOS to unlock exact coordinates and Google Maps navigation.'
                : 'Exact GPS coordinates are restricted to the original sender and the assigned responder.'}
            </p>
            <div className="text-xs font-mono tabular-nums text-slate-700 pt-1">
              Approximate Distance:{' '}
              {distanceKm !== null
                ? `~${Math.max(0.1, Math.round(distanceKm * 10) / 10).toFixed(1)} km away`
                : 'Nearby'}
            </div>
          </div>
        )}
      </div>

      {/* Responder Assignment & Primary Actions */}
      <div className="p-5 space-y-3">
        {(alert.status === 'ACCEPTED' || alert.status === 'COMPLETED') &&
          alert.responderId && (
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900 flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-amber-600 shrink-0" />
                  {alert.responderName || alert.responderId}
                </span>
                <span className="font-mono tabular-nums text-slate-500">
                  {formatTimestamp(alert.acceptedAtClientMs)}
                </span>
              </div>
              <div className="font-mono text-slate-600">
                Responder ID: {alert.responderId}
                {alert.completedAtClientMs
                  ? ` · Completed ${formatTimestamp(alert.completedAtClientMs)}`
                  : ''}
              </div>
            </div>
          )}

        {(alert.status === 'PENDING' || canComplete) && (
          <div className="flex flex-wrap items-center gap-2.5">
            {alert.status === 'PENDING' && !isSender && (
              <>
                <button
                  type="button"
                  disabled={isAccepting}
                  onClick={() => onAccept(alert.sosId)}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <UserCheck className="w-4 h-4" />
                  {isAccepting ? 'Accepting...' : 'ACCEPT SOS'}
                </button>
                {onReject && (
                  <button
                    type="button"
                    disabled={isAccepting}
                    onClick={() => onReject(alert.sosId)}
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-800 bg-slate-100 rounded-lg hover:bg-slate-200 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                  >
                    <XCircle className="w-4 h-4 text-slate-600" />
                    REJECT SOS
                  </button>
                )}
              </>
            )}

            {alert.status === 'PENDING' && isSender && onCancel && (
              <button
                type="button"
                onClick={() => onCancel(alert.sosId)}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-800 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
              >
                <Ban className="w-4 h-4" />
                Cancel SOS
              </button>
            )}

            {canComplete && (
              <button
                type="button"
                disabled={isCompleting}
                onClick={() => onComplete(alert.sosId)}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
              >
                <CheckCircle2 className="w-4 h-4" />
                {isCompleting ? 'Completing...' : 'Mark Completed'}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Case Notes Section */}
      <div className="p-5 space-y-3 bg-slate-50/60">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-semibold text-slate-700">
            Case Notes ({notes.length})
          </h4>
          <span className="text-[11px] text-slate-500 inline-flex items-center gap-1">
            <MapPin className="w-3 h-3" />
            Saved locally on device
          </span>
        </div>

        <form onSubmit={handleNoteSubmit} className="flex items-center gap-2">
          <input
            type="text"
            value={noteInput}
            onChange={(e) => setNoteInput(e.target.value)}
            maxLength={500}
            placeholder="Add responder update or dispatch note..."
            className="flex-1 px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900"
          />
          <button
            type="submit"
            disabled={savingNote || !noteInput.trim()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Send className="w-3.5 h-3.5" />
            Add Note
          </button>
        </form>

        {noteError && <p className="text-xs text-red-700">{noteError}</p>}

        {notes.length === 0 ? (
          <p className="text-xs text-slate-500">
            No field notes logged for this case yet.
          </p>
        ) : (
          <ul className="space-y-2 max-h-44 overflow-y-auto">
            {notes.map((note) => (
              <li
                key={note.noteId}
                className="bg-white border border-slate-200 rounded-lg px-3 py-2 text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2 text-slate-500">
                  <span className="font-semibold text-slate-800">
                    {note.authorName}
                  </span>
                  <span className="font-mono tabular-nums">
                    {formatTimestamp(note.createdAtMs)}
                  </span>
                </div>
                <p className="text-slate-700 leading-relaxed">{note.content}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
};
