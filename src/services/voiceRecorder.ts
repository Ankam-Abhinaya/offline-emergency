export type RecorderPhase = 'IDLE' | 'RECORDING' | 'PAUSED' | 'READY' | 'ERROR';

export interface RecordedVoiceData {
  blob: Blob;
  mimeType: string;
  durationSec: number;
  sizeBytes: number;
  previewUrl: string;
}

const MIME_CANDIDATES: Array<{ mime: string; ext: string }> = [
  { mime: 'audio/webm;codecs=opus', ext: 'webm' },
  { mime: 'audio/webm', ext: 'webm' },
  { mime: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a' },
  { mime: 'audio/mp4', ext: 'm4a' },
  { mime: 'audio/aac', ext: 'aac' },
  { mime: 'audio/ogg;codecs=opus', ext: 'ogg' },
  { mime: 'audio/ogg', ext: 'ogg' },
];

export function detectSupportedAudioFormat(): { mimeType: string; extension: string } {
  if (typeof window === 'undefined' || typeof MediaRecorder === 'undefined') {
    return { mimeType: 'audio/webm', extension: 'webm' };
  }
  if (typeof MediaRecorder.isTypeSupported !== 'function') {
    return { mimeType: 'audio/webm', extension: 'webm' };
  }
  for (const candidate of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(candidate.mime)) {
        return { mimeType: candidate.mime, extension: candidate.ext };
      }
    } catch {
      // Continue trying fallback MIME types
    }
  }
  return { mimeType: 'audio/webm', extension: 'webm' };
}

export function extensionForAudioMime(mimeType?: string): string {
  const normalized = (mimeType || '').toLowerCase();
  if (normalized.includes('mp4') || normalized.includes('m4a')) return 'm4a';
  if (normalized.includes('aac')) return 'aac';
  if (normalized.includes('ogg')) return 'ogg';
  if (normalized.includes('wav')) return 'wav';
  return 'webm';
}

export function isVoiceRecordingSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined'
  );
}

export class VoiceRecorderSession {
  private mediaRecorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private chunks: BlobPart[] = [];
  private activeSegmentStartMs = 0;
  private accumulatedMs = 0;
  private timerInterval: ReturnType<typeof setInterval> | null = null;
  private resolvedMimeType = 'audio/webm';
  private maxDurationSec = 180;

  onTick?: (durationSec: number) => void;
  onStateChange?: (phase: RecorderPhase) => void;
  onComplete?: (data: RecordedVoiceData) => void;
  onError?: (message: string) => void;

  getElapsedSec(): number {
    const runningMs =
      this.mediaRecorder?.state === 'recording' && this.activeSegmentStartMs > 0
        ? Date.now() - this.activeSegmentStartMs
        : 0;
    return Math.max(0, (this.accumulatedMs + runningMs) / 1000);
  }

  async start(): Promise<void> {
    if (!isVoiceRecordingSupported()) {
      const msg =
        'Microphone recording is not supported in this browser or requires an HTTPS context.';
      this.onError?.(msg);
      this.onStateChange?.('ERROR');
      return;
    }

    this.cleanupTracksAndTimers();
    this.chunks = [];
    this.accumulatedMs = 0;
    this.activeSegmentStartMs = 0;

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      let msg = 'Unable to access device microphone.';
      if (err instanceof DOMException) {
        if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
          msg =
            'Microphone permission denied. Enable microphone access in browser/device settings to record voice SOS.';
        } else if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
          msg = 'No microphone hardware was detected on this device.';
        } else if (err.name === 'NotReadableError') {
          msg = 'Microphone is currently in use by another application.';
        }
      }
      this.onError?.(msg);
      this.onStateChange?.('ERROR');
      return;
    }

    try {
      const { mimeType } = detectSupportedAudioFormat();
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(this.stream, {
          mimeType,
          audioBitsPerSecond: 32000,
        });
      } catch {
        recorder = new MediaRecorder(this.stream);
      }

      this.resolvedMimeType = recorder.mimeType || mimeType || 'audio/webm';
      this.mediaRecorder = recorder;

      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) {
          this.chunks.push(ev.data);
        }
      };

      recorder.onerror = () => {
        this.cleanupTracksAndTimers();
        this.onError?.('Audio recording failed unexpectedly.');
        this.onStateChange?.('ERROR');
      };

      recorder.onstop = () => {
        const finalDurationSec = Math.max(0.5, Number(this.getElapsedSec().toFixed(1)));
        const finalMime = recorder.mimeType || this.resolvedMimeType || 'audio/webm';
        const blob = new Blob(this.chunks, { type: finalMime });
        this.cleanupTracksAndTimers();

        if (blob.size === 0) {
          this.onError?.('Recorded audio was empty. Please try recording again.');
          this.onStateChange?.('IDLE');
          return;
        }

        const previewUrl = URL.createObjectURL(blob);
        this.onStateChange?.('READY');
        this.onComplete?.({
          blob,
          mimeType: finalMime,
          durationSec: finalDurationSec,
          sizeBytes: blob.size,
          previewUrl,
        });
      };

      recorder.start(250);
      this.activeSegmentStartMs = Date.now();
      this.startTimer();
      this.onStateChange?.('RECORDING');
      this.onTick?.(0);
    } catch (err) {
      this.cleanupTracksAndTimers();
      this.onError?.(
        err instanceof Error ? err.message : 'Failed to initialize MediaRecorder.'
      );
      this.onStateChange?.('ERROR');
    }
  }

  pause(): void {
    if (!this.mediaRecorder || this.mediaRecorder.state !== 'recording') return;
    if (typeof this.mediaRecorder.pause === 'function') {
      this.mediaRecorder.pause();
      if (this.activeSegmentStartMs > 0) {
        this.accumulatedMs += Date.now() - this.activeSegmentStartMs;
        this.activeSegmentStartMs = 0;
      }
      this.stopTimer();
      this.onTick?.(this.getElapsedSec());
      this.onStateChange?.('PAUSED');
    }
  }

  resume(): void {
    if (!this.mediaRecorder || this.mediaRecorder.state !== 'paused') return;
    if (typeof this.mediaRecorder.resume === 'function') {
      this.mediaRecorder.resume();
      this.activeSegmentStartMs = Date.now();
      this.startTimer();
      this.onStateChange?.('RECORDING');
    }
  }

  stop(): void {
    if (!this.mediaRecorder) return;
    if (this.mediaRecorder.state === 'recording' && this.activeSegmentStartMs > 0) {
      this.accumulatedMs += Date.now() - this.activeSegmentStartMs;
      this.activeSegmentStartMs = 0;
    }
    this.stopTimer();
    if (this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
    }
  }

  cancel(): void {
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.onstop = null;
      try {
        this.mediaRecorder.stop();
      } catch {
        // Ignore
      }
    }
    this.chunks = [];
    this.accumulatedMs = 0;
    this.activeSegmentStartMs = 0;
    this.cleanupTracksAndTimers();
    this.onStateChange?.('IDLE');
  }

  private startTimer(): void {
    this.stopTimer();
    this.timerInterval = setInterval(() => {
      const elapsed = this.getElapsedSec();
      this.onTick?.(elapsed);
      if (elapsed >= this.maxDurationSec) {
        this.stop();
      }
    }, 200);
  }

  private stopTimer(): void {
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
  }

  private cleanupTracksAndTimers(): void {
    this.stopTimer();
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
  }
}
