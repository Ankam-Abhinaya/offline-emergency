import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  Lock,
  MapPin,
  Mic,
  Radio,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import type { NotificationInboxItem, SosAlertRecord } from '../types/sos';
import {
  buildGoogleMapsUrl,
  formatDurationSec,
  formatTimestamp,
} from '../utils/geo';

interface EmergencyAlertOverlayProps {
  activeNotification: NotificationInboxItem | null;
  linkedAlert?: SosAlertRecord;
  isAccepting: boolean;
  onAccept: (sosId: string) => void;
  onReject: (sosId: string, tierRadiusKm?: number) => void;
  onDismissToInbox: () => void;
}

export const EmergencyAlertOverlay: React.FC<EmergencyAlertOverlayProps> = ({
  activeNotification,
  linkedAlert,
  isAccepting,
  onAccept,
  onReject,
  onDismissToInbox,
}) => {
  const [secondsLeft, setSecondsLeft] = useState<number>(30);

  useEffect(() => {
    if (!activeNotification) return;
    const computeRemaining = () => {
      const targetMs =
        activeNotification.expiresAtResponseMs ||
        activeNotification.receivedAtMs +
          (activeNotification.responseTimeoutSec || 30) * 1000;
      const diff = Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
      setSecondsLeft(diff);
    };
    computeRemaining();
    const timer = setInterval(computeRemaining, 500);
    return () => clearInterval(timer);
  }, [activeNotification]);

  if (!activeNotification || activeNotification.outcome !== 'PENDING') {
    return null;
  }

  const distLabel =
    activeNotification.approximateDistanceKm !== null &&
    Number.isFinite(activeNotification.approximateDistanceKm)
      ? `~${activeNotification.approximateDistanceKm.toFixed(1)} km away`
      : 'Nearby distance';

  const hasExactCoords = Boolean(
    linkedAlert &&
      Number.isFinite(linkedAlert.latitude) &&
      Number.isFinite(linkedAlert.longitude) &&
      (linkedAlert.sourceChannel !== 'ONLINE_FIRESTORE' ||
        linkedAlert.status === 'ACCEPTED')
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/90 p-0 sm:p-6"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="gov-sos-alert-title"
      aria-describedby="gov-sos-alert-message"
    >
      <div className="w-full h-full sm:h-auto sm:max-h-[92vh] sm:max-w-2xl bg-white sm:border-2 sm:border-red-600 sm:rounded-2xl overflow-hidden shadow-2xl flex flex-col">
        {/* Full-Width Red Emergency Header */}
        <div className="bg-red-700 text-white px-5 py-5 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-11 h-11 rounded-xl bg-red-900/75 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-6 h-6 text-white" />
            </div>
            <div className="min-w-0">
              <div className="text-[11px] font-mono uppercase tracking-wider text-red-100">
                Emergency Broadcast ·{' '}
                {activeNotification.receivedFromSources?.join(' + ') ||
                  activeNotification.source}{' '}
                · Radius {activeNotification.tierRadiusKm ?? 5} km
              </div>
              <h2
                id="gov-sos-alert-title"
                className="text-xl font-extrabold tracking-tight text-white truncate"
              >
                {activeNotification.title || '🚨 EMERGENCY SOS ALERT'}
              </h2>
            </div>
          </div>

          <button
            type="button"
            onClick={onDismissToInbox}
            aria-label="Minimize alert to inbox"
            title="Keep in Alert Inbox"
            className="p-2 rounded-lg text-red-100 hover:text-white hover:bg-red-800 transition-colors shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Alert Details Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-5">
          <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3.5 flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p
                id="gov-sos-alert-message"
                className="text-sm font-bold text-red-950"
              >
                {activeNotification.body ||
                  'Someone nearby needs emergency help!'}
              </p>
              <p className="text-xs text-red-900">
                From: {activeNotification.senderName} ·{' '}
                {activeNotification.emergencyType || 'Emergency SOS'}
              </p>
            </div>
          </div>

          {/* Sender's Emergency Message */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-slate-600 font-semibold">
              <span>Sender&apos;s Emergency Message</span>
              {activeNotification.voiceAudioId && (
                <span className="inline-flex items-center gap-1 text-slate-800 font-mono">
                  <Mic className="w-3.5 h-3.5 text-red-600" />
                  Voice Note{' '}
                  {activeNotification.voiceDurationSec
                    ? `(${formatDurationSec(activeNotification.voiceDurationSec)})`
                    : ''}
                </span>
              )}
            </div>
            <p className="text-base font-medium text-slate-950 bg-slate-50 border border-slate-200 rounded-xl p-4 leading-relaxed">
              {activeNotification.description ||
                'Urgent emergency assistance requested.'}
            </p>
          </div>

          {/* Distance, Time Received, & Escalation Window */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs bg-slate-50 border border-slate-200 rounded-xl p-4">
            <div>
              <span className="block text-[11px] text-slate-500">
                Distance
              </span>
              <span className="text-sm font-bold font-mono tabular-nums text-red-700">
                {distLabel}
              </span>
            </div>
            <div>
              <span className="block text-[11px] text-slate-500">
                Time Received
              </span>
              <span className="text-sm font-semibold font-mono tabular-nums text-slate-900">
                {formatTimestamp(activeNotification.receivedAtMs)}
              </span>
            </div>
            <div>
              <span className="block text-[11px] text-slate-500">
                Response Window
              </span>
              <span className="text-sm font-mono tabular-nums font-semibold text-amber-800 inline-flex items-center gap-1">
                <Clock className="w-3.5 h-3.5" />
                {secondsLeft > 0
                  ? `${secondsLeft}s remaining`
                  : 'Escalating...'}
              </span>
            </div>
          </div>

          {/* Sender GPS Location (Exact for local Nearby mesh / accepted, protected pre-accept for FCM) */}
          {hasExactCoords && linkedAlert ? (
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="text-xs font-semibold text-emerald-900 flex items-center gap-1.5">
                  <MapPin className="w-4 h-4 text-emerald-700 shrink-0" />
                  Sender&apos;s GPS Location
                </div>
                <div className="text-sm font-mono tabular-nums font-bold text-emerald-950">
                  {linkedAlert.latitude.toFixed(6)},{' '}
                  {linkedAlert.longitude.toFixed(6)}
                </div>
              </div>
              <a
                href={buildGoogleMapsUrl(
                  linkedAlert.latitude,
                  linkedAlert.longitude
                )}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-bold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Open GPS Location
              </a>
            </div>
          ) : (
            <div className="flex items-start gap-2.5 text-xs text-slate-700 bg-slate-100 border border-slate-200 rounded-xl px-4 py-3">
              <Lock className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <div className="font-semibold text-slate-900">
                  Sender&apos;s GPS Location ({distLabel})
                </div>
                <p>
                  Exact latitude/longitude &amp; Google Maps link unlock immediately when you press ACCEPT SOS.
                </p>
              </div>
            </div>
          )}

          {/* Metadata Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-500">
            <span className="inline-flex items-center gap-1">
              <Radio className="w-3 h-3" />
              Sent: {formatTimestamp(activeNotification.createdAtClientMs)}
            </span>
            <span>SOS ID: {activeNotification.sosId}</span>
          </div>
        </div>

        {/* Full-Width Accept / Reject Buttons */}
        <div className="px-5 py-4 bg-slate-50 border-t border-slate-200 grid grid-cols-2 gap-3 shrink-0">
          <button
            type="button"
            disabled={isAccepting}
            onClick={() =>
              onReject(
                activeNotification.sosId,
                activeNotification.tierRadiusKm
              )
            }
            className="inline-flex items-center justify-center gap-2 px-4 py-3.5 text-sm font-bold text-slate-800 bg-white border border-slate-300 rounded-xl hover:bg-slate-100 disabled:opacity-50 transition-colors"
          >
            <XCircle className="w-4 h-4 text-slate-600" />
            REJECT SOS
          </button>

          <button
            type="button"
            disabled={isAccepting}
            onClick={() => onAccept(activeNotification.sosId)}
            className="inline-flex items-center justify-center gap-2 px-4 py-3.5 text-sm font-bold text-white bg-emerald-700 rounded-xl hover:bg-emerald-800 disabled:opacity-50 transition-colors"
          >
            <CheckCircle2 className="w-4 h-4" />
            {isAccepting ? 'ACCEPTING...' : 'ACCEPT SOS'}
          </button>
        </div>
      </div>
    </div>
  );
};
