import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Loader2,
  Mic,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { sosEngine } from '../services/sosEngine';
import type { SosAlertRecord } from '../types/sos';
import { formatBytes, formatDurationSec } from '../utils/geo';

interface VoiceAudioPlayerProps {
  alert: SosAlertRecord;
  isRetryingUpload?: boolean;
  onRetryUpload?: (sosId: string) => void;
}

export const VoiceAudioPlayer: React.FC<VoiceAudioPlayerProps> = ({
  alert,
  isRetryingUpload = false,
  onRetryUpload,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);

  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [durationSec, setDurationSec] = useState<number>(
    alert.voiceDurationSec ?? 0
  );
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    setDurationSec((prev) =>
      prev > 0 ? prev : alert.voiceDurationSec ?? 0
    );
  }, [alert.voiceDurationSec]);

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, []);

  if (!alert.voiceAudioId) return null;

  const isChunkTransferring =
    Boolean(alert.voiceChunksTotal && alert.voiceChunksTotal > 0) &&
    !alert.voiceLocalReady &&
    (alert.voiceChunksReceived ?? 0) < (alert.voiceChunksTotal ?? 0);

  const ensureLoadedUrl = async (): Promise<string | null> => {
    if (audioUrl) return audioUrl;
    setIsLoading(true);
    setLoadError(null);
    try {
      const blob = await sosEngine.ensureVoiceAudioBlob(alert);
      if (!blob) {
        setLoadError(
          isChunkTransferring
            ? 'Receiving remaining audio chunks over mesh...'
            : 'Voice audio file is not yet available.'
        );
        return null;
      }
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
      const nextUrl = URL.createObjectURL(blob);
      objectUrlRef.current = nextUrl;
      setAudioUrl(nextUrl);
      return nextUrl;
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Unable to load voice audio.'
      );
      return null;
    } finally {
      setIsLoading(false);
    }
  };

  const handleTogglePlay = async () => {
    const el = audioRef.current;
    if (!el) return;

    if (isPlaying) {
      el.pause();
      setIsPlaying(false);
      return;
    }

    const url = await ensureLoadedUrl();
    if (!url) return;

    if (el.src !== url) {
      el.src = url;
    }
    try {
      await el.play();
      setIsPlaying(true);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Audio playback failed.'
      );
      setIsPlaying(false);
    }
  };

  const handleReplay = async () => {
    const el = audioRef.current;
    if (!el) return;
    const url = await ensureLoadedUrl();
    if (!url) return;
    if (el.src !== url) {
      el.src = url;
    }
    el.currentTime = 0;
    setCurrentTimeSec(0);
    try {
      await el.play();
      setIsPlaying(true);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Audio playback failed.'
      );
    }
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextSec = Number(e.target.value);
    setCurrentTimeSec(nextSec);
    if (audioRef.current && Number.isFinite(nextSec)) {
      audioRef.current.currentTime = nextSec;
    }
  };

  const statusLabel = isChunkTransferring
    ? `Mesh transfer ${alert.voiceChunksReceived ?? 0}/${alert.voiceChunksTotal} chunks`
    : alert.voiceUploadState === 'UPLOADING'
    ? 'Uploading voice audio...'
    : alert.voiceUploadState === 'UPLOADED'
    ? alert.voiceUploadProvider === 'FIREBASE_STORAGE'
      ? 'Firebase Storage Audio'
      : 'Cloud Relay Audio'
    : alert.voiceUploadState === 'FAILED'
    ? 'Upload failed (saved locally)'
    : alert.voiceLocalReady
    ? 'Saved locally (offline)'
    : 'Voice attachment';

  const effectiveDuration =
    durationSec > 0 ? durationSec : alert.voiceDurationSec ?? 0;

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2"
    >
      <audio
        ref={audioRef}
        preload="none"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) {
            setDurationSec(d);
          }
        }}
        onTimeUpdate={(e) => {
          setCurrentTimeSec(e.currentTarget.currentTime);
        }}
        onEnded={() => {
          setIsPlaying(false);
        }}
        onPause={() => {
          setIsPlaying(false);
        }}
        onPlay={() => {
          setIsPlaying(true);
        }}
        className="hidden"
      />

      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-1.5 font-semibold text-slate-800">
          <Mic className="w-3.5 h-3.5 text-red-600 shrink-0" />
          <span>Voice SOS Message</span>
          {alert.voiceSizeBytes ? (
            <span className="font-mono font-normal text-slate-500">
              ({formatBytes(alert.voiceSizeBytes)})
            </span>
          ) : null}
        </div>
        <span className="text-[11px] font-medium text-slate-600">
          {statusLabel}
        </span>
      </div>

      <div className="flex items-center gap-2.5">
        <button
          type="button"
          disabled={isLoading || isChunkTransferring}
          onClick={() => void handleTogglePlay()}
          aria-label={isPlaying ? 'Pause voice message' : 'Play voice message'}
          className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-50 transition-colors shrink-0"
        >
          {isLoading ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : isPlaying ? (
            <Pause className="w-4 h-4" />
          ) : (
            <Play className="w-4 h-4 ml-0.5" />
          )}
        </button>

        <button
          type="button"
          disabled={isLoading || isChunkTransferring}
          onClick={() => void handleReplay()}
          aria-label="Replay voice message"
          title="Replay from start"
          className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 disabled:opacity-50 transition-colors shrink-0"
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>

        <input
          type="range"
          min={0}
          max={Math.max(effectiveDuration, 0.5)}
          step={0.1}
          value={Math.min(currentTimeSec, Math.max(effectiveDuration, 0.5))}
          onChange={handleSeek}
          disabled={!audioUrl}
          aria-label="Voice message playback position"
          className="flex-1 h-1.5 accent-red-600 cursor-pointer disabled:opacity-60"
        />

        <span className="text-[11px] font-mono tabular-nums text-slate-600 shrink-0">
          {formatDurationSec(currentTimeSec)} / {formatDurationSec(effectiveDuration)}
        </span>
      </div>

      {(loadError || alert.voiceUploadState === 'FAILED') && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-amber-800">
          <span className="inline-flex items-center gap-1">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            {loadError ||
              alert.voiceUploadError ||
              'Voice upload failed — stored locally.'}
          </span>
          {alert.voiceUploadState === 'FAILED' &&
            alert.voiceLocalReady &&
            onRetryUpload && (
              <button
                type="button"
                disabled={isRetryingUpload}
                onClick={() => onRetryUpload(alert.sosId)}
                className="inline-flex items-center gap-1 px-2.5 py-1 font-semibold bg-amber-100 hover:bg-amber-200 text-amber-950 rounded-md disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3 h-3 ${isRetryingUpload ? 'animate-spin' : ''}`}
                />
                {isRetryingUpload ? 'Retrying...' : 'Retry Upload'}
              </button>
            )}
        </div>
      )}
    </div>
  );
};
