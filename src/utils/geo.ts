import type { SosAlertRecord } from '../types/sos';

const VALID_ID_REGEX = /^[a-zA-Z0-9_\-]+$/;

export function canViewExactLocation(
  alert: SosAlertRecord,
  currentUid: string | undefined,
  deviceId: string
): boolean {
  if (!Number.isFinite(alert.latitude) || !Number.isFinite(alert.longitude)) {
    return false;
  }
  const isSender =
    alert.deviceId === deviceId ||
    Boolean(currentUid && alert.senderId === currentUid);
  if (isSender) return true;
  if (alert.status === 'PENDING' || alert.status === 'CANCELLED') {
    return false;
  }
  return (
    Boolean(currentUid && alert.responderId === currentUid) ||
    alert.responderId === `offline-${deviceId}` ||
    alert.localOfflineClaimResponderId === `offline-${deviceId}`
  );
}

export function isValidId(value: string): boolean {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 && VALID_ID_REGEX.test(value);
}

export function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_\-]/g, '-').slice(0, 128);
  return cleaned.length > 0 ? cleaned : `id-${Date.now()}`;
}

export function generateSosId(): string {
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/[^a-zA-Z0-9\-]/g, '')
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `sos-${randomPart}`.slice(0, 128);
}

export function generatePacketId(prefix = 'pkt'): string {
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/[^a-zA-Z0-9\-]/g, '')
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${randomPart}`.slice(0, 128);
}

export function getOrCreatePersistentDeviceId(): string {
  const STORAGE_KEY = 'beaconmesh_device_id';
  if (typeof window === 'undefined' || !window.localStorage) {
    return 'node-server-test';
  }
  const existing = window.localStorage.getItem(STORAGE_KEY);
  if (existing && isValidId(existing)) {
    return existing;
  }
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 10);
  const created = sanitizeId(`dev-${suffix}`);
  window.localStorage.setItem(STORAGE_KEY, created);
  return created;
}

export function calculateHaversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function buildGoogleMapsUrl(lat: number, lng: number): string {
  const safeLat = Number(lat);
  const safeLng = Number(lng);
  if (!Number.isFinite(safeLat) || !Number.isFinite(safeLng)) {
    return 'https://maps.google.com';
  }
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    `${safeLat.toFixed(6)},${safeLng.toFixed(6)}`
  )}`;
}

export function buildGoogleMapsNavigateUrl(lat: number, lng: number): string {
  const safeLat = Number(lat);
  const safeLng = Number(lng);
  if (!Number.isFinite(safeLat) || !Number.isFinite(safeLng)) {
    return 'https://maps.google.com';
  }
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(
    `${safeLat.toFixed(6)},${safeLng.toFixed(6)}`
  )}&travelmode=driving`;
}

export function formatTimestamp(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatDistanceKm(km: number | null): string {
  if (km === null || !Number.isFinite(km)) return 'Distance unknown';
  if (km < 1) return `${Math.round(km * 1000)} m away`;
  return `${km.toFixed(1)} km away`;
}

export function generateAudioId(): string {
  return generatePacketId('aud');
}

export function formatDurationSec(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return '00:00';
  }
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64');
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

