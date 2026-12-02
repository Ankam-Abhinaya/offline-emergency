import React from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Clock,
  Lock,
  Mic,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import type { NotificationInboxItem, NotificationOutcome } from '../types/sos';
import { formatTimestamp } from '../utils/geo';

interface NotificationInboxDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  notifications: NotificationInboxItem[];
  acceptingSosId: string | null;
  onAccept: (sosId: string) => void;
  onReject: (sosId: string, tierRadiusKm?: number) => void;
  onOpenCase: (sosId: string) => void;
}

function outcomeLabel(outcome: NotificationOutcome, responderName?: string): {
  label: string;
  className: string;
} {
  switch (outcome) {
    case 'PENDING':
      return { label: 'Awaiting Response', className: 'text-red-700 font-semibold' };
    case 'ACCEPTED_SELF':
      return { label: 'Accepted by You', className: 'text-emerald-700 font-semibold' };
    case 'REJECTED_SELF':
      return { label: 'Rejected · Escalated', className: 'text-slate-600 font-medium' };
    case 'TIMED_OUT':
      return { label: 'Timed Out · Escalated', className: 'text-amber-700 font-medium' };
    case 'ASSIGNED_OTHER':
      return {
        label: responderName
          ? `Assigned to ${responderName}`
          : 'Assigned to Another Responder',
        className: 'text-slate-700 font-medium',
      };
    case 'COMPLETED':
      return { label: 'Case Completed', className: 'text-emerald-700 font-medium' };
    case 'CANCELLED':
      return { label: 'Cancelled by Sender', className: 'text-slate-500 font-medium' };
  }
}

export const NotificationInboxDrawer: React.FC<NotificationInboxDrawerProps> = ({
  isOpen,
  onClose,
  notifications,
  acceptingSosId,
  onAccept,
  onReject,
  onOpenCase,
}) => {
  if (!isOpen) return null;

  const activePending = notifications.filter((n) => n.outcome === 'PENDING');
  const historyItems = notifications.filter((n) => n.outcome !== 'PENDING');

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/60"
      role="dialog"
      aria-modal="true"
      aria-labelledby="notif-inbox-title"
    >
      <div className="fixed inset-0" onClick={onClose} aria-hidden="true" />

      <aside className="relative z-10 w-full max-w-md bg-white h-full border-l border-slate-200 flex flex-col shadow-2xl">
        {/* Header */}
        <div className="px-5 py-4 bg-[#0F172A] text-white flex items-center justify-between gap-3 border-b border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <Bell className="w-5 h-5 text-red-400 shrink-0" />
            <div className="min-w-0">
              <h2 id="notif-inbox-title" className="text-base font-bold truncate">
                Emergency Alert Inbox
              </h2>
              <p className="text-[11px] text-slate-400">
                {activePending.length} pending · {notifications.length} total saved
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close Alert Inbox"
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-4 space-y-5 bg-[#F8FAFC]">
          {/* Active Pending Section */}
          <section className="space-y-2.5">
            <h3 className="text-xs font-bold uppercase tracking-wider text-red-700 flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5" />
              Active Emergency Alerts ({activePending.length})
            </h3>

            {activePending.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs text-slate-500">
                No active pending SOS alerts awaiting your response.
              </div>
            ) : (
              activePending.map((item) => {
                const distText =
                  item.approximateDistanceKm !== null &&
                  Number.isFinite(item.approximateDistanceKm)
                    ? `~${item.approximateDistanceKm.toFixed(1)} km away`
                    : 'Nearby';
                return (
                  <div
                    key={item.notificationId}
                    className="bg-white border-2 border-red-500 rounded-xl p-4 space-y-3 shadow-sm"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-xs font-extrabold text-red-700">
                          {item.title || '🚨 EMERGENCY SOS ALERT'}
                        </div>
                        <div className="text-xs font-medium text-slate-700">
                          {item.body || 'Someone nearby needs emergency help!'}
                        </div>
                      </div>
                      <span className="text-[11px] font-mono tabular-nums text-red-700 font-semibold shrink-0">
                        {distText}
                      </span>
                    </div>

                    <div className="text-xs text-slate-600 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="font-semibold text-slate-900">
                        {item.emergencyType || 'Other'}
                      </span>
                      <span>·</span>
                      <span className="font-mono tabular-nums">
                        {formatTimestamp(item.createdAtClientMs)}
                      </span>
                      {item.voiceAudioId && (
                        <>
                          <span>·</span>
                          <span className="inline-flex items-center gap-1 text-slate-700">
                            <Mic className="w-3 h-3 text-red-600" />
                            Voice
                          </span>
                        </>
                      )}
                    </div>

                    <p className="text-xs text-slate-800 bg-slate-50 border border-slate-200 rounded-lg p-2.5">
                      {item.description}
                    </p>

                    <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                      <Lock className="w-3 h-3 shrink-0" />
                      <span>Exact GPS hidden until accepted</span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 pt-1">
                      <button
                        type="button"
                        disabled={acceptingSosId === item.sosId}
                        onClick={() => onReject(item.sosId, item.tierRadiusKm)}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200 disabled:opacity-50"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        REJECT SOS
                      </button>
                      <button
                        type="button"
                        disabled={acceptingSosId === item.sosId}
                        onClick={() => onAccept(item.sosId)}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {acceptingSosId === item.sosId
                          ? 'ACCEPTING...'
                          : 'ACCEPT SOS'}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </section>

          {/* Notification History Section */}
          <section className="space-y-2.5">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5" />
              Notification History ({historyItems.length})
            </h3>

            {historyItems.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs text-slate-500">
                Previous emergency alert notifications and outcomes will be saved here for review.
              </div>
            ) : (
              <div className="space-y-2.5">
                {historyItems.map((item) => {
                  const status = outcomeLabel(
                    item.outcome,
                    item.assignedResponderName
                  );
                  return (
                    <div
                      key={item.notificationId}
                      className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-slate-900 truncate">
                            {item.emergencyType || 'Emergency SOS'} ·{' '}
                            {item.approximateDistanceKm !== null &&
                            Number.isFinite(item.approximateDistanceKm)
                              ? `~${item.approximateDistanceKm.toFixed(1)} km`
                              : 'Nearby'}
                          </div>
                          <div className="text-[11px] font-mono tabular-nums text-slate-500">
                            {formatTimestamp(item.createdAtClientMs)} · {item.source}
                          </div>
                        </div>
                        <span className={`text-[11px] shrink-0 ${status.className}`}>
                          {status.label}
                        </span>
                      </div>

                      <p className="text-xs text-slate-700 line-clamp-2">
                        {item.description}
                      </p>

                      {item.outcome === 'ACCEPTED_SELF' && (
                        <button
                          type="button"
                          onClick={() => {
                            onOpenCase(item.sosId);
                            onClose();
                          }}
                          className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 hover:text-emerald-900 underline"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          Open Assigned Case &amp; Navigation
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </aside>
    </div>
  );
};
