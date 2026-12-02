import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  CheckCircle2,
  Crosshair,
  ExternalLink,
  Loader2,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Send,
  Square,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import {
  VoiceRecorderSession,
  detectSupportedAudioFormat,
  isVoiceRecordingSupported,
  type RecordedVoiceData,
  type RecorderPhase,
} from '../services/voiceRecorder';
import type { EmergencyType, GeoFix, SosAlertRecord } from '../types/sos';
import {
  buildGoogleMapsUrl,
  formatBytes,
  formatDurationSec,
  formatTimestamp,
} from '../utils/geo';

interface SosModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentFix: GeoFix | null;
  gpsError: string | null;
  isAcquiringGps: boolean;
  onRefreshGps: () => void;
  defaultSenderName: string;
  isOnline: boolean;
  onSubmitSos: (params: {
    message: string;
    emergencyType: EmergencyType;
    peopleCount: number;
    senderName: string;
    fix: GeoFix;
    escalationTiersKm?: number[];
    responseTimeoutSec?: number;
    voiceRecording?: {
      blob: Blob;
      mimeType: string;
      durationSec: number;
    } | null;
  }) => Promise<SosAlertRecord>;
}

const EMERGENCY_TYPES: EmergencyType[] = [
  'Medical Emergency',
  'Accident',
  'Fire',
  'Personal Safety',
  'Other',
];

const ESCALATION_PRESETS: Array<{ label: string; tiers: number[] }> = [
  { label: '1 km → 3 km → 5 km (Default)', tiers: [1, 3, 5] },
  { label: '1 km → 3 km → 5 km → 10 km', tiers: [1, 3, 5, 10] },
  { label: '2 km → 5 km → 15 km', tiers: [2, 5, 15] },
];

const TIMEOUT_OPTIONS = [15, 30, 45, 60];

export const SosModal: React.FC<SosModalProps> = ({
  isOpen,
  onClose,
  currentFix,
  gpsError,
  isAcquiringGps,
  onRefreshGps,
  defaultSenderName,
  isOnline,
  onSubmitSos,
}) => {
  const [emergencyType, setEmergencyType] =
    useState<EmergencyType>('Medical Emergency');
  const [message, setMessage] = useState('');
  const [peopleCount, setPeopleCount] = useState<number>(1);
  const [senderName, setSenderName] = useState(defaultSenderName);
  const [latInput, setLatInput] = useState('');
  const [lngInput, setLngInput] = useState('');
  const [manualCoordEdited, setManualCoordEdited] = useState(false);
  const [escalationPresetIdx, setEscalationPresetIdx] = useState(0);
  const [responseTimeoutSec, setResponseTimeoutSec] = useState(30);

  const [submitting, setSubmitting] = useState(false);
  const [confirmingDispatch, setConfirmingDispatch] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [sentResult, setSentResult] = useState<SosAlertRecord | null>(null);

  // Voice recording state
  const recorderRef = useRef<VoiceRecorderSession | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const [recorderPhase, setRecorderPhase] = useState<RecorderPhase>('IDLE');
  const [recordingSec, setRecordingSec] = useState(0);
  const [recorderError, setRecorderError] = useState<string | null>(null);
  const [recordedVoice, setRecordedVoice] = useState<RecordedVoiceData | null>(null);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(false);

  const micSupported = isVoiceRecordingSupported();
  const formatHint = detectSupportedAudioFormat();

  const clearRecordedVoice = () => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
    }
    setIsPreviewPlaying(false);
    if (recordedVoice?.previewUrl) {
      URL.revokeObjectURL(recordedVoice.previewUrl);
    }
    setRecordedVoice(null);
    setRecordingSec(0);
    setRecorderPhase('IDLE');
    setRecorderError(null);
  };

  useEffect(() => {
    if (isOpen) {
      setSenderName(defaultSenderName);
      setSubmitError(null);
      setSentResult(null);
      setConfirmingDispatch(false);
      setManualCoordEdited(false);
      onRefreshGps();
    } else {
      recorderRef.current?.cancel();
      clearRecordedVoice();
      setConfirmingDispatch(false);
    }
  }, [isOpen, defaultSenderName]);

  // Auto-fill Latitude & Longitude fields whenever device GPS fix updates (unless manually overridden)
  useEffect(() => {
    if (currentFix && !manualCoordEdited) {
      setLatInput(currentFix.latitude.toFixed(6));
      setLngInput(currentFix.longitude.toFixed(6));
    }
  }, [currentFix, manualCoordEdited]);

  useEffect(() => {
    return () => {
      recorderRef.current?.cancel();
      if (recordedVoice?.previewUrl) {
        URL.revokeObjectURL(recordedVoice.previewUrl);
      }
    };
  }, []);

  const parsedCoordinates = useMemo<{
    valid: boolean;
    lat: number;
    lng: number;
  }>(() => {
    const lat = Number(latInput.trim());
    const lng = Number(lngInput.trim());
    const valid =
      latInput.trim() !== '' &&
      lngInput.trim() !== '' &&
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      lat >= -90 &&
      lat <= 90 &&
      lng >= -180 &&
      lng <= 180;
    return { valid, lat, lng };
  }, [latInput, lngInput]);

  if (!isOpen) return null;

  const handleUseGps = () => {
    setManualCoordEdited(false);
    onRefreshGps();
    if (currentFix) {
      setLatInput(currentFix.latitude.toFixed(6));
      setLngInput(currentFix.longitude.toFixed(6));
    }
  };

  const startRecording = async () => {
    setRecorderError(null);
    clearRecordedVoice();

    const session = new VoiceRecorderSession();
    recorderRef.current = session;
    session.onTick = (sec) => setRecordingSec(sec);
    session.onStateChange = (phase) => setRecorderPhase(phase);
    session.onError = (err) => setRecorderError(err);
    session.onComplete = (data) => {
      setRecordedVoice(data);
      setRecordingSec(data.durationSec);
    };

    await session.start();
  };

  const handleTogglePreviewPlay = async () => {
    const el = previewAudioRef.current;
    if (!el || !recordedVoice) return;
    if (isPreviewPlaying) {
      el.pause();
      setIsPreviewPlaying(false);
    } else {
      try {
        await el.play();
        setIsPreviewPlaying(true);
      } catch {
        setRecorderError('Unable to play voice preview.');
      }
    }
  };

  const handleReplayPreview = async () => {
    const el = previewAudioRef.current;
    if (!el || !recordedVoice) return;
    el.currentTime = 0;
    try {
      await el.play();
      setIsPreviewPlaying(true);
    } catch {
      setRecorderError('Unable to replay voice preview.');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);

    if (!parsedCoordinates.valid) {
      setSubmitError(
        'Valid Latitude (-90 to 90) and Longitude (-180 to 180) coordinates are required. Click USE GPS or enter coordinates.'
      );
      return;
    }
    if (recorderPhase === 'RECORDING' || recorderPhase === 'PAUSED') {
      setSubmitError('Please stop your active voice recording before sending SOS.');
      return;
    }
    if (!message.trim() && !recordedVoice) {
      setSubmitError('Please describe what happened or record a voice note.');
      return;
    }

    if (!confirmingDispatch) {
      setConfirmingDispatch(true);
      return;
    }

    const fixToSubmit: GeoFix = {
      latitude: parsedCoordinates.lat,
      longitude: parsedCoordinates.lng,
      accuracyMeters: !manualCoordEdited && currentFix ? currentFix.accuracyMeters : 25,
      capturedAtMs: Date.now(),
    };

    const safePeopleCount = Math.max(
      1,
      Math.min(500, Math.trunc(Number(peopleCount) || 1))
    );

    setSubmitting(true);
    try {
      const record = await onSubmitSos({
        emergencyType,
        message:
          message.trim() ||
          `${emergencyType} — Voice SOS (${formatDurationSec(
            recordedVoice?.durationSec
          )})`,
        peopleCount: safePeopleCount,
        senderName: senderName.trim() || defaultSenderName,
        fix: fixToSubmit,
        escalationTiersKm: ESCALATION_PRESETS[escalationPresetIdx]?.tiers || [1, 3, 5],
        responseTimeoutSec,
        voiceRecording: recordedVoice
          ? {
              blob: recordedVoice.blob,
              mimeType: recordedVoice.mimeType,
              durationSec: recordedVoice.durationSec,
            }
          : null,
      });
      setConfirmingDispatch(false);
      setSentResult(record);
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : 'Failed to dispatch SOS alert.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sos-modal-title"
    >
      <div className="bg-white border border-slate-200 rounded-xl max-w-xl w-full max-h-[90vh] flex flex-col overflow-hidden shadow-xl">
        {/* Modal Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-[#0F172A] text-white shrink-0">
          <div className="flex items-center gap-2.5">
            <AlertOctagon className="w-5 h-5 text-red-500 shrink-0" />
            <h2 id="sos-modal-title" className="text-base font-bold">
              New Emergency SOS
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition-colors"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="overflow-y-auto flex-1">
          {sentResult ? (
            <div className="p-6 space-y-5">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="w-6 h-6 text-emerald-600 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h3 className="text-base font-semibold text-slate-900">
                    {sentResult.deliveryState === 'DELIVERED_ONLINE'
                      ? 'Emergency SOS Dispatched Online'
                      : sentResult.deliveryState === 'RELAYED_MESH'
                      ? 'Emergency SOS Relayed via Local Mesh'
                      : 'Emergency SOS Queued Locally (Offline)'}
                  </h3>
                  <p className="text-sm text-slate-600">
                    {sentResult.deliveryState === 'DELIVERED_ONLINE'
                      ? 'Your SOS alert, coordinates, and voice note are live for nearby responders.'
                      : 'Internet is unavailable. Your SOS and voice note are stored safely on this device, relayed over local mesh, and queued to sync with Firebase.'}
                  </p>
                </div>
              </div>

              <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-2 text-xs">
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">SOS ID</span>
                  <span className="font-mono font-medium text-slate-900">
                    {sentResult.sosId}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Emergency Type</span>
                  <span className="font-semibold text-slate-900">
                    {sentResult.emergencyType || emergencyType} ·{' '}
                    {sentResult.peopleCount ?? peopleCount}{' '}
                    {(sentResult.peopleCount ?? peopleCount) === 1 ? 'person' : 'people'}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Delivery Status</span>
                  <span className="font-semibold text-slate-900">
                    {sentResult.deliveryState}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Confirmed Receipts</span>
                  <span className="font-mono font-semibold text-slate-900">
                    {sentResult.deliveryConfirmedCount ?? 0} ACK(s)
                  </span>
                </div>
                {sentResult.geohash && (
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">Location Geohash</span>
                    <span className="font-mono text-slate-900">
                      {sentResult.geohash}
                    </span>
                  </div>
                )}
                {sentResult.voiceAudioId && (
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">Voice Note</span>
                    <span className="font-semibold text-slate-900">
                      {formatDurationSec(sentResult.voiceDurationSec)} ·{' '}
                      {sentResult.voiceUploadState || 'LOCAL_ONLY'}
                    </span>
                  </div>
                )}
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Coordinates</span>
                  <span className="font-mono tabular-nums text-slate-900">
                    {sentResult.latitude.toFixed(6)}, {sentResult.longitude.toFixed(6)}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Timestamp</span>
                  <span className="font-mono tabular-nums text-slate-900">
                    {formatTimestamp(sentResult.createdAtClientMs)}
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-between gap-3">
                <a
                  href={buildGoogleMapsUrl(sentResult.latitude, sentResult.longitude)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 hover:text-slate-900 underline"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  View on Google Maps
                </a>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 text-sm font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors"
                >
                  Done
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              {!isOnline && (
                <div className="flex items-start gap-2.5 bg-amber-50 border border-amber-200 rounded-lg p-3 text-xs text-amber-900">
                  <WifiOff className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
                  <span>
                    Offline Mode: SOS metadata and voice recording will save locally,
                    transfer over nearby mesh peers, and auto-sync when internet returns.
                  </span>
                </div>
              )}

              {/* Row 1: Emergency Type & People Needing Help */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="sos-emergency-type"
                    className="block text-xs font-semibold text-slate-700 mb-1.5"
                  >
                    Emergency Type
                  </label>
                  <select
                    id="sos-emergency-type"
                    value={emergencyType}
                    onChange={(e) =>
                      setEmergencyType(e.target.value as EmergencyType)
                    }
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-red-600"
                  >
                    {EMERGENCY_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="sos-people-count"
                    className="block text-xs font-semibold text-slate-700 mb-1.5"
                  >
                    People needing help
                  </label>
                  <input
                    id="sos-people-count"
                    type="number"
                    min={1}
                    max={500}
                    value={peopleCount}
                    onChange={(e) =>
                      setPeopleCount(Math.max(1, Number(e.target.value) || 1))
                    }
                    className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-red-600"
                  />
                </div>
              </div>

              {/* Sender Name */}
              <div>
                <label
                  htmlFor="sos-sender-name"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  Reporter / Sender Name
                </label>
                <input
                  id="sos-sender-name"
                  type="text"
                  maxLength={100}
                  value={senderName}
                  onChange={(e) => setSenderName(e.target.value)}
                  required
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-red-600"
                />
              </div>

              {/* What happened? */}
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                  <label
                    htmlFor="sos-message"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    What happened?
                  </label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setMessage('EMERGENCY! I NEED HELP. PLEASE RESPOND.');
                        setConfirmingDispatch(false);
                      }}
                      className="text-[11px] font-semibold text-red-700 hover:text-red-800 underline"
                    >
                      Use Default Emergency Message
                    </button>
                    <span className="text-[11px] font-mono tabular-nums text-slate-500">
                      {message.length}/500
                    </span>
                  </div>
                </div>
                <textarea
                  id="sos-message"
                  rows={3}
                  maxLength={500}
                  value={message}
                  onChange={(e) => {
                    setMessage(e.target.value);
                    setConfirmingDispatch(false);
                  }}
                  placeholder="EMERGENCY! I NEED HELP. PLEASE RESPOND. (or describe injuries, hazards, landmark details...)"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-red-600"
                />
              </div>

              {/* Your Location Section */}
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-800">
                    <Crosshair className="w-4 h-4 text-red-600" />
                    <span>Your Location</span>
                  </div>
                  <div className="flex items-center gap-3">
                    {parsedCoordinates.valid && (
                      <a
                        href={buildGoogleMapsUrl(
                          parsedCoordinates.lat,
                          parsedCoordinates.lng
                        )}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 hover:text-slate-900 underline"
                      >
                        <ExternalLink className="w-3 h-3" />
                        View on Google Maps
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={handleUseGps}
                      disabled={isAcquiringGps}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 transition-colors"
                    >
                      {isAcquiringGps ? (
                        <>
                          <Loader2 className="w-3 h-3 animate-spin" />
                          LOCATING...
                        </>
                      ) : (
                        'USE GPS'
                      )}
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="sos-lat"
                      className="block text-[11px] font-medium text-slate-600 mb-1"
                    >
                      Latitude
                    </label>
                    <input
                      id="sos-lat"
                      type="text"
                      inputMode="decimal"
                      value={latInput}
                      onChange={(e) => {
                        setManualCoordEdited(true);
                        setLatInput(e.target.value);
                      }}
                      placeholder="e.g. 37.774900"
                      className="w-full px-3 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="sos-lng"
                      className="block text-[11px] font-medium text-slate-600 mb-1"
                    >
                      Longitude
                    </label>
                    <input
                      id="sos-lng"
                      type="text"
                      inputMode="decimal"
                      value={lngInput}
                      onChange={(e) => {
                        setManualCoordEdited(true);
                        setLngInput(e.target.value);
                      }}
                      placeholder="e.g. -122.419400"
                      className="w-full px-3 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
                    />
                  </div>
                </div>

                {currentFix && !manualCoordEdited && (
                  <div className="text-[11px] font-mono tabular-nums text-slate-500">
                    GPS Accuracy: ±{Math.round(currentFix.accuracyMeters)} m · Captured{' '}
                    {new Date(currentFix.capturedAtMs).toLocaleTimeString()}
                  </div>
                )}

                {gpsError && (
                  <p className="text-xs text-red-700">{gpsError}</p>
                )}
              </div>

              {/* Voice Note Recording Section */}
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-800">
                    <Mic className="w-4 h-4 text-red-600" />
                    <span>Voice Note</span>
                  </div>
                  <span className="text-xs font-mono tabular-nums text-slate-700">
                    {formatDurationSec(recordingSec)} ·{' '}
                    {formatHint.extension.toUpperCase()}
                  </span>
                </div>

                {!micSupported ? (
                  <p className="text-xs text-red-700">
                    Microphone recording requires a browser supporting MediaRecorder over HTTPS.
                  </p>
                ) : recorderPhase === 'RECORDING' || recorderPhase === 'PAUSED' ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-medium text-slate-700">
                      <span
                        className={`w-2.5 h-2.5 rounded-full ${
                          recorderPhase === 'RECORDING'
                            ? 'bg-red-600 animate-pulse'
                            : 'bg-amber-500'
                        }`}
                      />
                      <span>
                        {recorderPhase === 'RECORDING'
                          ? 'Recording microphone...'
                          : 'Recording paused'}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      {recorderPhase === 'RECORDING' ? (
                        <button
                          type="button"
                          onClick={() => recorderRef.current?.pause()}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold bg-white border border-slate-300 rounded-lg text-slate-800 hover:bg-slate-100"
                        >
                          <Pause className="w-3.5 h-3.5" />
                          Pause
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => recorderRef.current?.resume()}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold bg-white border border-slate-300 rounded-lg text-slate-800 hover:bg-slate-100"
                        >
                          <Play className="w-3.5 h-3.5" />
                          Resume
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => recorderRef.current?.stop()}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700"
                      >
                        <Square className="w-3.5 h-3.5" />
                        Stop
                      </button>
                    </div>
                  </div>
                ) : recordedVoice ? (
                  <div className="space-y-2.5">
                    <audio
                      ref={previewAudioRef}
                      src={recordedVoice.previewUrl}
                      controls
                      onEnded={() => setIsPreviewPlaying(false)}
                      onPause={() => setIsPreviewPlaying(false)}
                      onPlay={() => setIsPreviewPlaying(true)}
                      className="w-full h-9"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleTogglePreviewPlay()}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-slate-900 text-white rounded-lg hover:bg-slate-800"
                        >
                          {isPreviewPlaying ? (
                            <>
                              <Pause className="w-3.5 h-3.5" />
                              Pause
                            </>
                          ) : (
                            <>
                              <Play className="w-3.5 h-3.5" />
                              Play
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleReplayPreview()}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium bg-white border border-slate-300 rounded-lg text-slate-700 hover:bg-slate-100"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          Replay
                        </button>
                        <span className="text-xs font-mono text-slate-500">
                          {formatBytes(recordedVoice.sizeBytes)}
                        </span>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void startRecording()}
                          className="text-xs font-semibold text-slate-700 hover:text-slate-900 underline"
                        >
                          Re-record
                        </button>
                        <button
                          type="button"
                          onClick={clearRecordedVoice}
                          aria-label="Delete recorded voice"
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 rounded-md"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          Delete
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs text-slate-600">
                      Attach an optional spoken emergency description.
                    </span>
                    <button
                      type="button"
                      onClick={() => void startRecording()}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700 whitespace-nowrap shrink-0"
                    >
                      <Mic className="w-3.5 h-3.5" />
                      RECORD
                    </button>
                  </div>
                )}

                {recorderError && (
                  <p className="text-xs text-red-700">{recorderError}</p>
                )}
              </div>

              {/* Progressive Distribution & Escalation Settings */}
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="sos-escalation-tiers"
                    className="block text-[11px] font-semibold text-slate-700 mb-1"
                  >
                    Nearby Distribution Radius
                  </label>
                  <select
                    id="sos-escalation-tiers"
                    value={escalationPresetIdx}
                    onChange={(e) => setEscalationPresetIdx(Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
                  >
                    {ESCALATION_PRESETS.map((p, idx) => (
                      <option key={p.label} value={idx}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="sos-response-timeout"
                    className="block text-[11px] font-semibold text-slate-700 mb-1"
                  >
                    No-Response Escalation Window
                  </label>
                  <select
                    id="sos-response-timeout"
                    value={responseTimeoutSec}
                    onChange={(e) => setResponseTimeoutSec(Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
                  >
                    {TIMEOUT_OPTIONS.map((sec) => (
                      <option key={sec} value={sec}>
                        {sec}s{sec === 30 ? ' (Default)' : ''}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {submitError && (
                <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">
                  {submitError}
                </div>
              )}

              {confirmingDispatch && (
                <div
                  role="alert"
                  className="bg-red-50 border border-red-200 rounded-lg p-3.5 space-y-2 text-xs text-red-950"
                >
                  <div className="font-bold text-red-900">
                    Confirm Emergency SOS Broadcast
                  </div>
                  <p className="text-red-900">
                    Dispatching <span className="font-semibold">{emergencyType}</span> for{' '}
                    <span className="font-mono font-semibold">{peopleCount}</span>{' '}
                    {peopleCount === 1 ? 'person' : 'people'} at{' '}
                    <span className="font-mono">
                      {parsedCoordinates.lat.toFixed(5)}, {parsedCoordinates.lng.toFixed(5)}
                    </span>
                    {recordedVoice ? ' with voice recording attached' : ''}. Online responders within{' '}
                    <span className="font-mono font-semibold">
                      {(ESCALATION_PRESETS[escalationPresetIdx]?.tiers || [1, 3, 5]).slice(-1)[0]} km
                    </span>{' '}
                    and nearby offline mesh peers will be alerted immediately.
                  </p>
                </div>
              )}

              {/* Footer Buttons */}
              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => {
                    if (confirmingDispatch) {
                      setConfirmingDispatch(false);
                    } else {
                      onClose();
                    }
                  }}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors"
                >
                  {confirmingDispatch ? 'Edit Details' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={
                    submitting ||
                    !parsedCoordinates.valid ||
                    recorderPhase === 'RECORDING' ||
                    recorderPhase === 'PAUSED'
                  }
                  className="inline-flex items-center gap-2 px-5 py-2 text-sm font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  {submitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      SENDING...
                    </>
                  ) : confirmingDispatch ? (
                    <>
                      <Send className="w-4 h-4" />
                      CONFIRM &amp; DISPATCH SOS
                    </>
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      SEND EMERGENCY SOS
                    </>
                  )}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
