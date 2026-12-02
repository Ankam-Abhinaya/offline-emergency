import React, { useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  Inbox,
  MapPin,
  Volume2,
  XCircle,
} from 'lucide-react';
import { sosEngine } from '../services/sosEngine';
import type {
  MessageReceiptRecord,
  NotificationInboxItem,
  SosAlertRecord,
} from '../types/sos';
import { buildGoogleMapsUrl, formatDurationSec, formatTimestamp } from '../utils/geo';

interface ReceivedAlertsViewProps {
  notifications: NotificationInboxItem[];
  alerts: SosAlertRecord[];
  receipts: MessageReceiptRecord[];
  acceptingSosId: string | null;
  onAccept: (sosId: string) => void;
  onReject: (sosId: string, tierRadiusKm?: number) => void;
  onOpenCase: (sosId: string) => void;
}

export const ReceivedAlertsView: React.FC<ReceivedAlertsViewProps> = ({
  notifications,
  alerts,
  receipts,
  acceptingSosId,
  onAccept,
  onReject,
  onOpenCase,
}) => {
  const [playingSosId, setPlayingSosId] = useState<string | null>(null);
  const [audioErrorBySosId, setAudioErrorBySosId] = useState<Record<string, string>>({});

  const alertBySosId = new Map<string, SosAlertRecord>();
  for (const alert of alerts) {
    alertBySosId.set(alert.sosId, alert);
  }

  const handlePlayVoice = async (alert: SosAlertRecord) => {
    setAudioErrorBySosId((prev) => {
      const next = { ...prev };
      delete next[alert.sosId];
      return next;
    });
    setPlayingSosId(alert.sosId);
    try {
      const blob = await sosEngine.ensureVoiceAudioBlob(alert);
      if (!blob) {
        setAudioErrorBySosId((prev) => ({
          ...prev,
          [alert.sosId]: 'Voice recording not available locally or remotely yet.',
        }));
        setPlayingSosId(null);
        return;
      }
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => {
        URL.revokeObjectURL(url);
        setPlayingSosId(null);
      };
      audio.onerror = () => {
        URL.revokeObjectURL(url);
        setPlayingSosId(null);
      };
      await audio.play();
    } catch (err) {
      setAudioErrorBySosId((prev) => ({
        ...prev,
        [alert.sosId]:
          err instanceof Error ? err.message : 'Unable to play voice note.',
      }));
      setPlayingSosId(null);
    }
  };

  return (
    <div className="space-y-4">
      <section className="bg-white border border-slate-200 rounded-xl p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              Received Emergency SOS Alerts ({notifications.length})
            </h2>
            <p className="text-xs text-slate-500">
              Government-style FCM, WebSocket, and offline mesh alerts received by this device. Exact GPS coordinates unlock once accepted.
            </p>
          </div>
        </div>
      </section>

      {notifications.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-2">
          <Inbox className="w-8 h-8 text-slate-300 mx-auto" />
          <p className="text-sm font-semibold text-slate-900">
            No incoming emergency alerts received yet
          </p>
          <p className="text-xs text-slate-500">
            Alerts delivered via FCM push, WebSocket, or Nearby/BLE mesh appear here with Accept, Reject, voice playback, and navigation controls.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {notifications.map((notif) => {
            const linkedAlert = alertBySosId.get(notif.sosId);
            const confirmedAcks = receipts.filter(
              (r) => r.sosId === notif.sosId && r.status === 'CONFIRMED_RECEIVED'
            ).length;
            const isAccepted =
              notif.outcome === 'ACCEPTED_SELF' ||
              linkedAlert?.status === 'ACCEPTED';
            const canPlayVoice = Boolean(
              (notif.voiceAudioId || linkedAlert?.voiceAudioId) && linkedAlert
            );

            return (
              <article
                key={notif.notificationId}
                className="bg-white border border-slate-200 rounded-xl p-5 space-y-3"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-bold text-red-700">
                        {notif.title || '🚨 EMERGENCY SOS ALERT'}
                      </span>
                      <span className="text-slate-400">·</span>
                      <span className="font-semibold text-slate-800">
                        {notif.emergencyType || 'Emergency'}
                      </span>
                      <span className="text-slate-400">·</span>
                      <span className="font-mono text-slate-600">
                        {notif.approximateDistanceKm !== null
                          ? `~${notif.approximateDistanceKm.toFixed(1)} km away`
                          : 'Nearby'}
                      </span>
                      <span className="text-slate-400">·</span>
                      <span className="font-mono text-slate-500">{notif.source}</span>
                    </div>

                    <p className="text-sm font-medium text-slate-900">
                      {notif.description || notif.body}
                    </p>

                    <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 font-mono tabular-nums">
                      <span>Sender: {notif.senderName}</span>
                      <span>Received: {formatTimestamp(notif.receivedAtMs)}</span>
                      <span>SOS ID: {notif.sosId}</span>
                      {confirmedAcks > 0 && (
                        <span className="text-emerald-700">
                          {confirmedAcks} ACK confirmed
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="text-xs font-mono font-semibold shrink-0">
                    <span
                      className={
                        notif.outcome === 'PENDING'
                          ? 'text-red-700'
                          : notif.outcome === 'ACCEPTED_SELF'
                          ? 'text-emerald-700'
                          : 'text-slate-600'
                      }
                    >
                      {notif.outcome}
                    </span>
                  </div>
                </div>

                {isAccepted &&
                  linkedAlert &&
                  Number.isFinite(linkedAlert.latitude) &&
                  Number.isFinite(linkedAlert.longitude) && (
                    <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 font-mono tabular-nums text-emerald-950">
                        <MapPin className="w-4 h-4 text-emerald-700 shrink-0" />
                        <span>
                          Exact GPS: {linkedAlert.latitude.toFixed(6)},{' '}
                          {linkedAlert.longitude.toFixed(6)}
                        </span>
                      </div>
                      <a
                        href={buildGoogleMapsUrl(
                          linkedAlert.latitude,
                          linkedAlert.longitude
                        )}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-emerald-900 underline"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Open Google Maps Navigation
                      </a>
                    </div>
                  )}

                {audioErrorBySosId[notif.sosId] && (
                  <p className="text-xs text-red-700">
                    {audioErrorBySosId[notif.sosId]}
                  </p>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
                  <div className="flex flex-wrap items-center gap-2">
                    {notif.outcome === 'PENDING' && (
                      <>
                        <button
                          type="button"
                          disabled={acceptingSosId === notif.sosId}
                          onClick={() => onAccept(notif.sosId)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          {acceptingSosId === notif.sosId
                            ? 'Accepting...'
                            : 'ACCEPT SOS'}
                        </button>
                        <button
                          type="button"
                          onClick={() => onReject(notif.sosId, notif.tierRadiusKm)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          REJECT SOS
                        </button>
                      </>
                    )}

                    {canPlayVoice && linkedAlert && (
                      <button
                        type="button"
                        disabled={playingSosId === notif.sosId}
                        onClick={() => void handlePlayVoice(linkedAlert)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 disabled:opacity-50"
                      >
                        <Volume2 className="w-3.5 h-3.5" />
                        {playingSosId === notif.sosId
                          ? 'Playing Voice...'
                          : `Play Voice (${formatDurationSec(notif.voiceDurationSec)})`}
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => onOpenCase(notif.sosId)}
                    className="px-3 py-1.5 text-xs font-semibold text-slate-700 hover:text-slate-900 underline"
                  >
                    Open Case Details
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
