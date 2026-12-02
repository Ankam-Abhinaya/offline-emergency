import type { NotificationInboxItem, SosAlertRecord } from '../types/sos';

class NotificationService {
  private notifiedKeys = new Set<string>();
  private silencedSosIds = new Set<string>();
  private activeBrowserNotifs = new Map<string, Notification>();

  async requestPermission(): Promise<NotificationPermission | 'unsupported'> {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return 'unsupported';
    }
    if (Notification.permission === 'granted') {
      return 'granted';
    }
    return Notification.requestPermission();
  }

  getPermissionState(): NotificationPermission | 'unsupported' {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return 'unsupported';
    }
    return Notification.permission;
  }

  silenceSos(sosId: string): void {
    this.silencedSosIds.add(sosId);
    const active = this.activeBrowserNotifs.get(sosId);
    if (active) {
      try {
        active.close();
      } catch {
        // Ignore close errors
      }
      this.activeBrowserNotifs.delete(sosId);
    }
    if (typeof window !== 'undefined') {
      window.AndroidMeshBridge?.clearNativeNotification?.(sosId);
    }
  }

  private playAlertTone(kind: 'SOS' | 'ACCEPTED' | 'COMPLETED'): void {
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return;
    try {
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = kind === 'SOS' ? 'sawtooth' : 'sine';
      if (kind === 'SOS') {
        osc.frequency.setValueAtTime(880, now);
        osc.frequency.setValueAtTime(660, now + 0.16);
        osc.frequency.setValueAtTime(880, now + 0.32);
        osc.frequency.setValueAtTime(660, now + 0.48);
      } else if (kind === 'ACCEPTED') {
        osc.frequency.setValueAtTime(523.25, now);
        osc.frequency.setValueAtTime(659.25, now + 0.12);
      } else {
        osc.frequency.setValueAtTime(587.33, now);
        osc.frequency.setValueAtTime(783.99, now + 0.12);
      }

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(kind === 'SOS' ? 0.14 : 0.1, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + (kind === 'SOS' ? 0.62 : 0.42));

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + (kind === 'SOS' ? 0.65 : 0.44));
    } catch {
      // Ignore autoplay blocks prior to user gesture
    }
  }

  private showBrowserNotification(
    sosId: string,
    title: string,
    body: string,
    tag: string
  ): void {
    if (
      typeof window === 'undefined' ||
      !('Notification' in window) ||
      Notification.permission !== 'granted'
    ) {
      return;
    }
    try {
      const notif = new Notification(title, {
        body,
        tag,
        requireInteraction: tag.startsWith('sos-alert-'),
      });
      if (tag.startsWith('sos-alert-')) {
        this.activeBrowserNotifs.set(sosId, notif);
        notif.onclick = () => {
          window.focus();
          notif.close();
        };
      }
    } catch {
      // Ignore notification errors in restricted iframes
    }
  }

  /**
   * Privacy-preserving government-style emergency alert notification.
   * Uses unified tag `sos-alert-${sosId}` so FCM Push & local Nearby/WebSocket
   * never produce stacked duplicate notifications on the same device.
   */
  notifyFromInboxItem(
    item: NotificationInboxItem,
    enabled: boolean,
    locationSummary?: string
  ): boolean {
    if (!enabled) return false;
    if (item.outcome !== 'PENDING') return false;
    if (this.silencedSosIds.has(item.sosId)) return false;

    const dedupKey = `${item.sosId}:PENDING`;
    if (this.notifiedKeys.has(dedupKey)) return false;
    this.notifiedKeys.add(dedupKey);

    this.playAlertTone('SOS');

    const distText =
      item.approximateDistanceKm !== null &&
      Number.isFinite(item.approximateDistanceKm)
        ? `~${Math.max(0.1, Math.round(item.approximateDistanceKm * 10) / 10)} km away`
        : 'Nearby';
    const voiceTag = item.voiceAudioId
      ? ` (Voice Note ${Math.round(item.voiceDurationSec || 0)}s)`
      : '';
    const locationLine =
      locationSummary ||
      (item.source === 'MESH'
        ? 'Open GPS location in FieldLink Alert'
        : 'Open GPS location (Unlocks on ACCEPT SOS)');

    const bodyLines = [
      item.body || 'Someone nearby needs emergency help!',
      `Emergency message: ${item.description || 'Immediate assistance requested.'}${voiceTag}`,
      `Distance: ${distText}`,
      `Location: ${locationLine}`,
    ].join('\n');

    this.showBrowserNotification(
      item.sosId,
      item.title || '🚨 EMERGENCY SOS ALERT',
      bodyLines,
      `sos-alert-${item.sosId}`
    );
    return true;
  }

  notifyNewPendingSos(
    alert: SosAlertRecord,
    distanceKm: number | null,
    enabled: boolean
  ): boolean {
    if (!enabled) return false;
    if (alert.status !== 'PENDING') return false;
    if (Date.now() > alert.expiresAtMs) return false;

    const approxDist =
      distanceKm !== null && Number.isFinite(distanceKm)
        ? Math.max(0.1, Math.round(distanceKm * 10) / 10)
        : null;

    const locationLine =
      Number.isFinite(alert.latitude) &&
      Number.isFinite(alert.longitude) &&
      alert.sourceChannel !== 'ONLINE_FIRESTORE'
        ? `${alert.latitude.toFixed(5)}, ${alert.longitude.toFixed(5)} (Open GPS location)`
        : 'Open GPS location (Unlocks on ACCEPT SOS)';

    return this.notifyFromInboxItem(
      {
        notificationId: `notif-${alert.sosId}`,
        sosId: alert.sosId,
        title: '🚨 EMERGENCY SOS ALERT',
        body: 'Someone nearby needs emergency help!',
        emergencyType: alert.emergencyType || 'Other',
        peopleCount: alert.peopleCount ?? 1,
        description: alert.message,
        senderName: alert.senderName,
        senderDeviceId: alert.deviceId,
        approximateDistanceKm: approxDist,
        responseTimeoutSec: alert.responseTimeoutSec ?? 30,
        createdAtClientMs: alert.createdAtClientMs,
        receivedAtMs: Date.now(),
        voiceAudioId: alert.voiceAudioId,
        voiceDurationSec: alert.voiceDurationSec,
        voiceDownloadUrl: alert.voiceDownloadUrl,
        outcome: 'PENDING',
        read: false,
        source: 'FIRESTORE',
      },
      enabled,
      locationLine
    );
  }

  notifySosAccepted(alert: SosAlertRecord, isSender: boolean): boolean {
    this.silenceSos(alert.sosId);
    const dedupKey = `${alert.sosId}:ACCEPTED`;
    if (this.notifiedKeys.has(dedupKey)) return false;
    this.notifiedKeys.add(dedupKey);

    if (!isSender) return false;

    this.playAlertTone('ACCEPTED');
    this.showBrowserNotification(
      alert.sosId,
      'SOS Accepted by Responder',
      `${alert.responderName || 'A responder'} accepted your SOS (${alert.sosId}). Help is on the way.`,
      `sos-accepted-${alert.sosId}`
    );
    return true;
  }

  notifySosCompleted(alert: SosAlertRecord, isSender: boolean): boolean {
    this.silenceSos(alert.sosId);
    const dedupKey = `${alert.sosId}:COMPLETED`;
    if (this.notifiedKeys.has(dedupKey)) return false;
    this.notifiedKeys.add(dedupKey);

    if (!isSender) return false;

    this.playAlertTone('COMPLETED');
    this.showBrowserNotification(
      alert.sosId,
      'SOS Case Completed',
      `Your SOS (${alert.sosId}) has been marked completed.`,
      `sos-completed-${alert.sosId}`
    );
    return true;
  }

  notifySosCancelled(alert: SosAlertRecord): void {
    this.silenceSos(alert.sosId);
    this.notifiedKeys.add(`${alert.sosId}:CANCELLED`);
  }
}

export const notificationService = new NotificationService();
