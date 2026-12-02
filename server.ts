import express, { type Request, type Response } from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { cert, getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { getMessaging } from 'firebase-admin/messaging';
import { WebSocket, WebSocketServer } from 'ws';
import { encodeGeohash, getGeohashPrefixesForRadiusKm } from './src/utils/geohash';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfigPath = path.resolve(__dirname, 'firebase-applet-config.json');
const firebaseConfig = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf8')) as {
  projectId: string;
  firestoreDatabaseId?: string;
};

function createAdminApp() {
  if (getApps().length) return getApp();
  const rawSa = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawSa) {
    try {
      const parsedSa = JSON.parse(rawSa);
      return initializeApp({
        credential: cert(parsedSa),
        projectId: firebaseConfig.projectId,
      });
    } catch (err) {
      console.warn(
        'Invalid FIREBASE_SERVICE_ACCOUNT_JSON; falling back to default credentials:',
        err instanceof Error ? err.message : String(err)
      );
    }
  }
  return initializeApp({ projectId: firebaseConfig.projectId });
}

const adminApp = createAdminApp();
const adminAuth = getAuth(adminApp);

export interface RegisteredDevice {
  uid: string;
  deviceId: string;
  displayName: string;
  latitude?: number;
  longitude?: number;
  accuracyMeters?: number;
  geohash?: string;
  alertRadiusKm: number;
  notificationsEnabled: boolean;
  fcmToken?: string;
  batteryLevel?: number | null;
  isCharging?: boolean | null;
  bluetoothEnabled?: boolean | null;
  lastActiveAtMs?: number;
  updatedAtMs: number;
}

export interface FullSosRecord {
  sosId: string;
  senderId: string;
  senderName: string;
  deviceId: string;
  message: string;
  emergencyType?: string;
  peopleCount?: number;
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  geohash?: string;
  nearbyRadiusKm?: number;
  status: 'PENDING' | 'ACCEPTED' | 'COMPLETED' | 'CANCELLED';
  broadcastToResponders: true;
  sourceChannel: string;
  hopCount: number;
  maxHops: number;
  hopCountRemaining?: number;
  createdAtClientMs: number;
  expiresAtMs: number;
  lockVersion: number;
  voiceAudioId?: string;
  voiceMimeType?: string;
  voiceDurationSec?: number;
  voiceSizeBytes?: number;
  voiceStoragePath?: string;
  voiceDownloadUrl?: string;
  voiceUploadProvider?: string;
}

export interface ServerRecipientLog {
  recipientDocId: string;
  sosId: string;
  senderUid: string;
  recipientUid: string;
  recipientDeviceId: string;
  channel: 'FCM' | 'WEBSOCKET';
  deliveryStatus: 'SENT' | 'CONFIRMED_RECEIVED' | 'ACCEPTED' | 'REJECTED' | 'TIMED_OUT' | 'FAILED';
  approximateDistanceKm: number | null;
  failureReason?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ServerMessageReceipt {
  receiptId: string;
  sosId: string;
  packetId: string;
  senderDeviceId: string;
  senderUid: string;
  receiverUid: string;
  receiverDeviceId: string;
  receiverName: string;
  transport: string;
  includesVoice: boolean;
  status: 'AWAITING_ACK' | 'CONFIRMED_RECEIVED' | 'FAILED';
  failureReason?: string;
  createdAtMs: number;
  confirmedAtMs?: number;
}

export interface SosEscalationSession {
  sosId: string;
  senderUid: string;
  senderDeviceId: string;
  fullAlert: FullSosRecord;
  tiersKm: number[];
  currentTierIndex: number;
  responseTimeoutMs: number;
  status: 'PENDING' | 'ACCEPTED' | 'COMPLETED' | 'CANCELLED';
  exhausted: boolean;
  notifiedDeviceIds: Set<string>;
  currentTierPendingDeviceIds: Set<string>;
  rejectedDeviceIds: Set<string>;
  timedOutDeviceIds: Set<string>;
  responderId?: string;
  responderName?: string;
  acceptedAtClientMs?: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export const DEFAULT_NEARBY_RADIUS_KM = 5;
const DEFAULT_ESCALATION_TIERS_KM = [1, 3, DEFAULT_NEARBY_RADIUS_KM];
const DEFAULT_RESPONSE_TIMEOUT_SEC = 30;

const registeredDevices = new Map<string, RegisteredDevice>();
const deviceSockets = new Map<string, { ws: WebSocket; uid: string; deviceId: string }>();
const sosSessions = new Map<string, SosEscalationSession>();
const sosRecipientsLog = new Map<string, ServerRecipientLog>();
const messageReceiptsLog = new Map<string, ServerMessageReceipt>();

export function clearSosServerStateForTests(): void {
  for (const session of sosSessions.values()) {
    if (session.timer) clearTimeout(session.timer);
  }
  sosSessions.clear();
  registeredDevices.clear();
  deviceSockets.clear();
  sosRecipientsLog.clear();
  messageReceiptsLog.clear();
}

export function upsertDeviceForTests(device: RegisteredDevice): void {
  const enriched: RegisteredDevice = {
    ...device,
    geohash:
      device.geohash ||
      (typeof device.latitude === 'number' && typeof device.longitude === 'number'
        ? encodeGeohash(device.latitude, device.longitude, 7)
        : undefined),
    lastActiveAtMs: device.lastActiveAtMs ?? device.updatedAtMs,
  };
  registeredDevices.set(enriched.deviceId, enriched);
}

export function getSosSessionForTests(sosId: string): SosEscalationSession | undefined {
  return sosSessions.get(sosId);
}

export function getRecipientLogsForTests(sosId: string): ServerRecipientLog[] {
  return Array.from(sosRecipientsLog.values()).filter((r) => r.sosId === sosId);
}

export function getMessageReceiptsForTests(sosId: string): ServerMessageReceipt[] {
  return Array.from(messageReceiptsLog.values()).filter((r) => r.sosId === sosId);
}

export function sanitizeBatteryTelemetry(
  rawBatteryLevel: unknown,
  rawIsCharging: unknown,
  existing?: Pick<RegisteredDevice, 'batteryLevel' | 'isCharging'>
): { ok: true; batteryLevel: number | null; isCharging: boolean | null } | { ok: false; error: string } {
  let batteryLevel: number | null = existing?.batteryLevel ?? null;
  if (rawBatteryLevel === null) {
    batteryLevel = null;
  } else if (rawBatteryLevel !== undefined) {
    const parsedBattery =
      typeof rawBatteryLevel === 'number'
        ? rawBatteryLevel
        : Number(rawBatteryLevel);
    if (
      !Number.isFinite(parsedBattery) ||
      parsedBattery < 0 ||
      parsedBattery > 100
    ) {
      return { ok: false, error: 'Invalid batteryLevel.' };
    }
    batteryLevel = Math.round(parsedBattery);
  }

  let isCharging: boolean | null = existing?.isCharging ?? null;
  if (rawIsCharging === null) {
    isCharging = null;
  } else if (rawIsCharging !== undefined) {
    if (typeof rawIsCharging !== 'boolean') {
      return { ok: false, error: 'Invalid isCharging.' };
    }
    isCharging = rawIsCharging;
  }

  return { ok: true, batteryLevel, isCharging };
}

function calculateHaversineKm(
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

function isValidId(val: unknown): val is string {
  return (
    typeof val === 'string' &&
    val.length >= 1 &&
    val.length <= 128 &&
    /^[a-zA-Z0-9_\-]+$/.test(val)
  );
}

async function verifyBearerToken(req: Request): Promise<DecodedIdToken | null> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return null;
  }
  const token = header.slice(7).trim();
  if (!token) return null;
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    if (!decoded.email_verified) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function sanitizeEscalationTiers(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [...DEFAULT_ESCALATION_TIERS_KM];
  }
  const cleaned = raw
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n >= 0.5 && n <= 500)
    .slice(0, 5);
  if (cleaned.length === 0) {
    return [...DEFAULT_ESCALATION_TIERS_KM];
  }
  return Array.from(new Set(cleaned)).sort((a, b) => a - b);
}

export function findEligibleNearbyDevices(
  senderDeviceId: string,
  latitude: number,
  longitude: number,
  options?: {
    maxRadiusKm?: number;
    excludeDeviceIds?: Set<string>;
    excludeUid?: string;
    includeUnknownLocation?: boolean;
  }
): Array<{ device: RegisteredDevice; distanceKm: number | null }> {
  const eligible: Array<{ device: RegisteredDevice; distanceKm: number | null }> = [];
  const staleCutoffMs = Date.now() - 24 * 60 * 60 * 1000;
  const geohashPrefixes =
    options?.maxRadiusKm !== undefined && options.maxRadiusKm < 500
      ? getGeohashPrefixesForRadiusKm(latitude, longitude, options.maxRadiusKm)
      : [];

  for (const device of registeredDevices.values()) {
    if (device.deviceId === senderDeviceId) continue;
    if (options?.excludeUid && device.uid === options.excludeUid) continue;
    if (options?.excludeDeviceIds?.has(device.deviceId)) continue;
    if (!device.notificationsEnabled) continue;
    if (device.updatedAtMs < staleCutoffMs) continue;

    let distanceKm: number | null = null;
    if (
      typeof device.latitude === 'number' &&
      typeof device.longitude === 'number'
    ) {
      // Geohash coarse pre-filter when both device geohash and bounded tier prefixes exist
      if (geohashPrefixes.length > 0 && device.geohash) {
        const matchesPrefix = geohashPrefixes.some((prefix) =>
          device.geohash!.startsWith(prefix)
        );
        // Only short-circuit if precision is coarser than distance edge; Haversine remains authoritative
        if (!matchesPrefix && options?.maxRadiusKm !== undefined && options.maxRadiusKm <= 5) {
          // Compute exact Haversine anyway on border edge safety, skip clearly distant devices
          const d = calculateHaversineKm(latitude, longitude, device.latitude, device.longitude);
          if (d > options.maxRadiusKm) continue;
        }
      }

      distanceKm = calculateHaversineKm(
        latitude,
        longitude,
        device.latitude,
        device.longitude
      );
      if (
        options?.maxRadiusKm !== undefined &&
        options.maxRadiusKm < 500 &&
        distanceKm > options.maxRadiusKm
      ) {
        continue;
      }
      if (device.alertRadiusKm < 500 && distanceKm > device.alertRadiusKm) {
        continue;
      }
    } else if (options?.includeUnknownLocation === false) {
      continue;
    }

    eligible.push({ device, distanceKm });
  }
  return eligible.sort((a, b) => (a.distanceKm ?? 9999) - (b.distanceKm ?? 9999));
}

/**
 * Privacy-sanitized emergency notification payload.
 * Never exposes exact sender latitude/longitude/accuracy prior to responder acceptance.
 */
export function buildSanitizedPushNotification(
  alert: FullSosRecord,
  distanceKm: number | null,
  tierRadiusKm: number,
  tierIndex: number,
  responseTimeoutSec: number
) {
  const approxDist =
    distanceKm !== null && Number.isFinite(distanceKm)
      ? Math.max(0.1, Math.round(distanceKm * 10) / 10)
      : null;

  return {
    notificationId: `notif-${alert.sosId}-t${tierIndex}`,
    sosId: alert.sosId,
    title: '🚨 EMERGENCY SOS ALERT',
    body: 'Someone nearby needs emergency help!',
    emergencyType: alert.emergencyType || 'Other',
    peopleCount: alert.peopleCount ?? 1,
    description: alert.message,
    senderId: alert.senderId,
    senderName: alert.senderName,
    senderDeviceId: alert.deviceId,
    approximateDistanceKm: approxDist,
    tierRadiusKm,
    tierIndex,
    responseTimeoutSec,
    expiresAtResponseMs: Date.now() + responseTimeoutSec * 1000,
    createdAtClientMs: alert.createdAtClientMs,
    expiresAtMs: alert.expiresAtMs,
    status: 'PENDING' as const,
    voiceAudioId: alert.voiceAudioId,
    voiceMimeType: alert.voiceMimeType,
    voiceDurationSec: alert.voiceDurationSec,
    voiceDownloadUrl: alert.voiceDownloadUrl,
  };
}

function sendWsToDevice(deviceId: string, payload: unknown): boolean {
  const sock = deviceSockets.get(deviceId);
  if (sock && sock.ws.readyState === WebSocket.OPEN) {
    sock.ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function pruneStaleFcmTokens(tokens: string[], responses: Array<{ success: boolean; error?: { code?: string } }>): void {
  const staleTokens = new Set<string>();
  responses.forEach((resp, idx) => {
    const code = resp.error?.code;
    if (
      !resp.success &&
      (code === 'messaging/registration-token-not-registered' ||
        code === 'messaging/invalid-registration-token')
    ) {
      staleTokens.add(tokens[idx]);
    }
  });
  if (staleTokens.size === 0) return;
  for (const dev of registeredDevices.values()) {
    if (dev.fcmToken && staleTokens.has(dev.fcmToken)) {
      dev.fcmToken = undefined;
    }
  }
}

async function sendFcmEmergencyPush(
  tokens: string[],
  notificationPayload: ReturnType<typeof buildSanitizedPushNotification>
): Promise<{ delivered: number; error: string | null }> {
  if (tokens.length === 0) {
    return { delivered: 0, error: null };
  }
  if (process.env.ENABLE_FCM_SERVER_PUSH === 'false') {
    return {
      delivered: 0,
      error: 'FCM server push explicitly disabled via ENABLE_FCM_SERVER_PUSH=false.',
    };
  }
  try {
    const messaging = getMessaging(adminApp);
    const distText =
      notificationPayload.approximateDistanceKm !== null
        ? `~${notificationPayload.approximateDistanceKm.toFixed(1)} km away`
        : 'Nearby';
    const richPushBody = [
      notificationPayload.body,
      `Emergency message: ${notificationPayload.description}`,
      `Distance: ${distText}`,
      'Location: Open GPS location (Unlocks on ACCEPT SOS)',
    ].join('\n');

    const result = await messaging.sendEachForMulticast({
      tokens,
      notification: {
        title: notificationPayload.title,
        body: richPushBody,
      },
      android: {
        priority: 'high',
        ttl: notificationPayload.responseTimeoutSec * 1000,
        notification: {
          channelId: 'fieldlink_sos_emergency',
          priority: 'max',
          visibility: 'public',
          tag: `sos-alert-${notificationPayload.sosId}`,
          defaultSound: true,
          defaultVibrateTimings: true,
        },
      },
      webpush: {
        headers: {
          Urgency: 'high',
          TTL: String(notificationPayload.responseTimeoutSec),
        },
        fcmOptions: {
          link: '/',
        },
      },
      data: {
        type: 'SOS_ALERT',
        notificationId: notificationPayload.notificationId,
        sosId: notificationPayload.sosId,
        title: notificationPayload.title,
        body: notificationPayload.body,
        emergencyType: String(notificationPayload.emergencyType),
        peopleCount: String(notificationPayload.peopleCount),
        description: notificationPayload.description,
        senderId: notificationPayload.senderId,
        senderName: notificationPayload.senderName,
        senderDeviceId: notificationPayload.senderDeviceId,
        approximateDistanceKm:
          notificationPayload.approximateDistanceKm !== null
            ? String(notificationPayload.approximateDistanceKm)
            : '',
        tierRadiusKm: String(notificationPayload.tierRadiusKm),
        tierIndex: String(notificationPayload.tierIndex),
        responseTimeoutSec: String(notificationPayload.responseTimeoutSec),
        createdAtClientMs: String(notificationPayload.createdAtClientMs),
        hasVoice: notificationPayload.voiceAudioId ? 'true' : 'false',
        voiceAudioId: String(notificationPayload.voiceAudioId || ''),
        voiceDownloadUrl: String(notificationPayload.voiceDownloadUrl || ''),
        status: 'PENDING',
      },
    });
    pruneStaleFcmTokens(tokens, result.responses);
    const firstErr = result.responses.find((r) => !r.success)?.error?.message;
    return {
      delivered: result.successCount,
      error:
        result.failureCount > 0
          ? `${result.failureCount} FCM token(s) failed${firstErr ? `: ${firstErr}` : '.'}`
          : null,
    };
  } catch (err) {
    return {
      delivered: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function sendFcmStopOrStatusPush(params: {
  tokens: string[];
  type:
    | 'SOS_ACCEPTED_SENDER'
    | 'SOS_ASSIGNED_STOP'
    | 'SOS_TIMED_OUT'
    | 'SOS_COMPLETED'
    | 'SOS_CANCELLED';
  sosId: string;
  title?: string;
  body?: string;
  responderId?: string;
  responderName?: string;
}): Promise<void> {
  if (params.tokens.length === 0 || process.env.ENABLE_FCM_SERVER_PUSH === 'false') {
    return;
  }
  try {
    const messaging = getMessaging(adminApp);
    const result = await messaging.sendEachForMulticast({
      tokens: params.tokens,
      ...(params.title && params.body
        ? {
            notification: {
              title: params.title,
              body: params.body,
            },
          }
        : {}),
      android: { priority: 'high' },
      webpush: {
        headers: {
          Urgency: 'high',
        },
        fcmOptions: {
          link: '/',
        },
      },
      data: {
        type: params.type,
        sosId: params.sosId,
        responderId: params.responderId || '',
        responderName: params.responderName || '',
      },
    });
    pruneStaleFcmTokens(params.tokens, result.responses);
  } catch {
    // Non-fatal if server credentials are unavailable in local preview
  }
}

async function dispatchNextEscalationTier(session: SosEscalationSession): Promise<{
  notifiedCount: number;
  wsDeliveredCount: number;
  fcmTokensTargeted: number;
  fcmDeliveredCount: number;
  fcmError: string | null;
  tierRadiusKm: number | null;
}> {
  if (session.status !== 'PENDING') {
    return {
      notifiedCount: 0,
      wsDeliveredCount: 0,
      fcmTokensTargeted: 0,
      fcmDeliveredCount: 0,
      fcmError: null,
      tierRadiusKm: null,
    };
  }

  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = null;
  }

  let wsDeliveredCount = 0;
  let fcmTokensTargeted = 0;
  let fcmDeliveredCount = 0;
  let fcmError: string | null = null;
  let notifiedCount = 0;
  let dispatchedTierRadius: number | null = null;

  const hasValidSenderCoords =
    Number.isFinite(session.fullAlert.latitude) &&
    Number.isFinite(session.fullAlert.longitude);

  // Advance across tiers until at least 1 eligible responder within 5 km is found or tiers are exhausted
  while (session.currentTierIndex < session.tiersKm.length) {
    const tierRadiusKm = session.tiersKm[session.currentTierIndex];

    const exclude = new Set<string>([
      ...session.notifiedDeviceIds,
      ...session.rejectedDeviceIds,
      ...session.timedOutDeviceIds,
    ]);

    const eligible = findEligibleNearbyDevices(
      session.senderDeviceId,
      session.fullAlert.latitude,
      session.fullAlert.longitude,
      {
        maxRadiusKm: tierRadiusKm,
        excludeDeviceIds: exclude,
        excludeUid: session.senderUid,
        includeUnknownLocation: !hasValidSenderCoords,
      }
    );

    if (eligible.length === 0) {
      session.currentTierIndex++;
      continue;
    }

    dispatchedTierRadius = tierRadiusKm;
    session.currentTierPendingDeviceIds.clear();
    const responseTimeoutSec = Math.round(session.responseTimeoutMs / 1000);
    const fcmDeliveries: Array<{
      device: RegisteredDevice;
      distanceKm: number | null;
      token: string;
      payload: ReturnType<typeof buildSanitizedPushNotification>;
    }> = [];

    for (const { device, distanceKm } of eligible) {
      session.notifiedDeviceIds.add(device.deviceId);
      session.currentTierPendingDeviceIds.add(device.deviceId);
      notifiedCount++;

      const payload = buildSanitizedPushNotification(
        session.fullAlert,
        distanceKm,
        tierRadiusKm,
        session.currentTierIndex,
        responseTimeoutSec
      );

      const wsSent = sendWsToDevice(device.deviceId, { type: 'sos:new', notification: payload });
      if (wsSent) {
        wsDeliveredCount++;
      }

      const recipientDocId = `${session.sosId}_${device.deviceId}`;
      const nowMs = Date.now();
      sosRecipientsLog.set(recipientDocId, {
        recipientDocId,
        sosId: session.sosId,
        senderUid: session.senderUid,
        recipientUid: device.uid,
        recipientDeviceId: device.deviceId,
        channel: device.fcmToken ? 'FCM' : 'WEBSOCKET',
        deliveryStatus: wsSent ? 'SENT' : 'FAILED',
        approximateDistanceKm: payload.approximateDistanceKm,
        ...(!wsSent && !device.fcmToken
          ? { failureReason: 'No active WebSocket or registered FCM token on device.' }
          : {}),
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });

      if (device.fcmToken) {
        fcmDeliveries.push({ device, distanceKm, token: device.fcmToken, payload });
      }
    }

    if (fcmDeliveries.length > 0) {
      fcmTokensTargeted = fcmDeliveries.length;
      const results = await Promise.all(
        fcmDeliveries.map(async ({ device, token, payload }) => {
          const res = await sendFcmEmergencyPush([token], payload);
          const recipientDocId = `${session.sosId}_${device.deviceId}`;
          const existingLog = sosRecipientsLog.get(recipientDocId);
          if (existingLog) {
            existingLog.deliveryStatus =
              res.delivered > 0 || existingLog.deliveryStatus === 'SENT' ? 'SENT' : 'FAILED';
            if (res.error && res.delivered === 0) {
              existingLog.failureReason = res.error;
            }
            existingLog.updatedAtMs = Date.now();
          }
          return res;
        })
      );
      fcmDeliveredCount = results.reduce((sum, r) => sum + r.delivered, 0);
      fcmError = results.find((r) => r.error)?.error ?? null;
    }

    // Notify sender of escalation round progress
    sendWsToDevice(session.senderDeviceId, {
      type: 'sos:escalation_update',
      sosId: session.sosId,
      tierIndex: session.currentTierIndex,
      tierRadiusKm,
      notifiedCount,
      tiersKm: session.tiersKm,
      exhausted: false,
    });

    // Schedule timeout escalation if no one accepts within responseTimeoutMs
    session.timer = setTimeout(() => {
      void handleTierTimeout(session.sosId);
    }, session.responseTimeoutMs);
    session.timer.unref?.();
    break;
  }

  if (notifiedCount === 0 && session.currentTierIndex >= session.tiersKm.length) {
    session.exhausted = true;
    sendWsToDevice(session.senderDeviceId, {
      type: 'sos:escalation_update',
      sosId: session.sosId,
      tierIndex: session.currentTierIndex,
      tierRadiusKm: session.tiersKm[session.tiersKm.length - 1] ?? null,
      notifiedCount: 0,
      tiersKm: session.tiersKm,
      exhausted: true,
    });
  }

  return {
    notifiedCount,
    wsDeliveredCount,
    fcmTokensTargeted,
    fcmDeliveredCount,
    fcmError,
    tierRadiusKm: dispatchedTierRadius,
  };
}

async function handleTierTimeout(sosId: string): Promise<void> {
  const session = sosSessions.get(sosId);
  if (!session || session.status !== 'PENDING') return;

  const timedOutTier = session.tiersKm[session.currentTierIndex];
  const timedOutTokens: string[] = [];
  for (const deviceId of session.currentTierPendingDeviceIds) {
    session.timedOutDeviceIds.add(deviceId);
    sendWsToDevice(deviceId, {
      type: 'sos:timeout',
      sosId,
      tierRadiusKm: timedOutTier,
    });
    const dev = registeredDevices.get(deviceId);
    if (dev?.fcmToken) timedOutTokens.push(dev.fcmToken);
  }
  if (timedOutTokens.length > 0) {
    void sendFcmStopOrStatusPush({
      tokens: timedOutTokens,
      type: 'SOS_TIMED_OUT',
      sosId,
    });
  }
  session.currentTierPendingDeviceIds.clear();
  session.currentTierIndex++;

  await dispatchNextEscalationTier(session);
}

export function createSosServer() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      projectId: firebaseConfig.projectId,
      registeredDevices: registeredDevices.size,
      connectedSockets: deviceSockets.size,
      activeSosSessions: sosSessions.size,
      fcmServerPushEnabled: process.env.ENABLE_FCM_SERVER_PUSH !== 'false',
      vapidConfigured: Boolean(process.env.VITE_FIREBASE_VAPID_KEY?.trim()),
    });
  });

  app.post('/api/devices/register', async (req: Request, res: Response) => {
    const decoded = await verifyBearerToken(req);
    if (!decoded) {
      res.status(401).json({ error: 'Unauthorized: valid verified Firebase ID token required.' });
      return;
    }

    const body = req.body as Record<string, unknown>;
    if (!isValidId(body.deviceId)) {
      res.status(400).json({ error: 'Invalid deviceId.' });
      return;
    }

    const alertRadiusKm = Number(body.alertRadiusKm ?? 25);
    if (!Number.isFinite(alertRadiusKm) || alertRadiusKm < 1 || alertRadiusKm > 500) {
      res.status(400).json({ error: 'Invalid alertRadiusKm.' });
      return;
    }

    const lat = body.latitude !== undefined ? Number(body.latitude) : undefined;
    const lng = body.longitude !== undefined ? Number(body.longitude) : undefined;
    if (lat !== undefined && (!Number.isFinite(lat) || lat < -90 || lat > 90)) {
      res.status(400).json({ error: 'Invalid latitude.' });
      return;
    }
    if (lng !== undefined && (!Number.isFinite(lng) || lng < -180 || lng > 180)) {
      res.status(400).json({ error: 'Invalid longitude.' });
      return;
    }

    const existingDevice = registeredDevices.get(body.deviceId);
    const fcmToken =
      typeof body.fcmToken === 'string' && body.fcmToken.length > 0
        ? body.fcmToken.slice(0, 512)
        : existingDevice?.fcmToken;

    const batteryCheck = sanitizeBatteryTelemetry(
      body.batteryLevel,
      body.isCharging,
      existingDevice
    );
    if (!batteryCheck.ok) {
      res.status(400).json({ error: batteryCheck.error });
      return;
    }
    const { batteryLevel, isCharging } = batteryCheck;

    const geohash =
      lat !== undefined && lng !== undefined ? encodeGeohash(lat, lng, 7) : existingDevice?.geohash;
    const nowMs = Date.now();

    const record: RegisteredDevice = {
      uid: decoded.uid,
      deviceId: body.deviceId,
      displayName:
        typeof body.displayName === 'string' && body.displayName.trim()
          ? body.displayName.trim().slice(0, 100)
          : decoded.name || 'Verified Responder',
      latitude: lat,
      longitude: lng,
      accuracyMeters:
        body.accuracyMeters !== undefined ? Number(body.accuracyMeters) : undefined,
      geohash,
      alertRadiusKm,
      notificationsEnabled: body.notificationsEnabled !== false,
      fcmToken,
      batteryLevel,
      isCharging,
      bluetoothEnabled:
        typeof body.bluetoothEnabled === 'boolean'
          ? body.bluetoothEnabled
          : existingDevice?.bluetoothEnabled ?? null,
      lastActiveAtMs: nowMs,
      updatedAtMs: nowMs,
    };

    registeredDevices.set(record.deviceId, record);

    res.json({
      ok: true,
      deviceId: record.deviceId,
      geohash: record.geohash || null,
      registeredDevicesCount: registeredDevices.size,
      activeWebSocketsCount: deviceSockets.size,
      fcmTokenSaved: Boolean(record.fcmToken),
    });
  });

  app.get('/api/devices/status', async (req: Request, res: Response) => {
    const decoded = await verifyBearerToken(req);
    if (!decoded) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    const activePeers = Array.from(registeredDevices.values()).filter(
      (d) => Date.now() - d.updatedAtMs < 24 * 60 * 60 * 1000
    );
    const fcmReadyCount = activePeers.filter((d) => Boolean(d.fcmToken)).length;

    const devices = activePeers.map((d) => ({
      deviceId: d.deviceId,
      displayName: d.displayName,
      alertRadiusKm: d.alertRadiusKm,
      updatedAtMs: d.updatedAtMs,
      lastActiveAtMs: d.lastActiveAtMs ?? d.updatedAtMs,
      hasLocation: typeof d.latitude === 'number' && typeof d.longitude === 'number',
      geohash: d.geohash,
      wsConnected: deviceSockets.has(d.deviceId),
      fcmRegistered: Boolean(d.fcmToken),
      bluetoothEnabled: d.bluetoothEnabled ?? null,
      batteryLevel: typeof d.batteryLevel === 'number' ? d.batteryLevel : null,
      isCharging: typeof d.isCharging === 'boolean' ? d.isCharging : null,
    }));

    res.json({
      ok: true,
      registeredDevicesCount: activePeers.length,
      connectedWebSocketsCount: deviceSockets.size,
      fcmRegisteredDevicesCount: fcmReadyCount,
      fcmServerPushEnabled: process.env.ENABLE_FCM_SERVER_PUSH !== 'false',
      devices,
    });
  });

  app.post('/api/sos/notify', async (req: Request, res: Response) => {
    const decoded = await verifyBearerToken(req);
    if (!decoded) {
      res.status(401).json({ error: 'Unauthorized: Firebase ID token required.' });
      return;
    }

    const body = req.body as Record<string, unknown>;
    if (!isValidId(body.sosId) || !isValidId(body.deviceId)) {
      res.status(400).json({ error: 'Invalid sosId or deviceId.' });
      return;
    }

    const lat = Number(body.latitude);
    const lng = Number(body.longitude);
    const accuracyMeters = Number(body.accuracyMeters ?? 0);
    if (
      !Number.isFinite(lat) ||
      lat < -90 ||
      lat > 90 ||
      !Number.isFinite(lng) ||
      lng < -180 ||
      lng > 180
    ) {
      res.status(400).json({ error: 'Valid GPS coordinates are required.' });
      return;
    }

    if (sosSessions.has(body.sosId)) {
      res.json({
        ok: true,
        deduplicated: true,
        eligibleDevicesCount: 0,
        wsDeliveredCount: 0,
        fcmDeliveredCount: 0,
      });
      return;
    }

    const allowedEmergencyTypes = new Set([
      'Medical Emergency',
      'Accident',
      'Fire',
      'Personal Safety',
      'Other',
    ]);
    const emergencyType =
      typeof body.emergencyType === 'string' && allowedEmergencyTypes.has(body.emergencyType)
        ? body.emergencyType
        : 'Other';
    const rawPeopleCount = Number(body.peopleCount);
    const peopleCount =
      Number.isFinite(rawPeopleCount) && rawPeopleCount >= 1 && rawPeopleCount <= 500
        ? Math.trunc(rawPeopleCount)
        : 1;

    const nearbyRadiusRaw = Number(body.nearbyRadiusKm ?? DEFAULT_NEARBY_RADIUS_KM);
    const nearbyRadiusKm =
      Number.isFinite(nearbyRadiusRaw) && nearbyRadiusRaw >= 0.5 && nearbyRadiusRaw <= 500
        ? nearbyRadiusRaw
        : DEFAULT_NEARBY_RADIUS_KM;

    const tiersKm = Array.isArray(body.escalationTiersKm) && body.escalationTiersKm.length > 0
      ? sanitizeEscalationTiers(body.escalationTiersKm)
      : sanitizeEscalationTiers(
          nearbyRadiusKm === DEFAULT_NEARBY_RADIUS_KM
            ? DEFAULT_ESCALATION_TIERS_KM
            : [Math.min(1, nearbyRadiusKm), nearbyRadiusKm]
        );
    const rawTimeoutSec = Number(body.responseTimeoutSec ?? DEFAULT_RESPONSE_TIMEOUT_SEC);
    const responseTimeoutSec =
      Number.isFinite(rawTimeoutSec) && rawTimeoutSec >= 10 && rawTimeoutSec <= 300
        ? Math.trunc(rawTimeoutSec)
        : DEFAULT_RESPONSE_TIMEOUT_SEC;
    const geohash = encodeGeohash(lat, lng, 7);

    const fullAlert: FullSosRecord = {
      sosId: body.sosId,
      senderId: decoded.uid,
      senderName:
        typeof body.senderName === 'string' && body.senderName.trim()
          ? body.senderName.trim().slice(0, 100)
          : decoded.name || 'SOS Sender',
      deviceId: body.deviceId,
      message:
        typeof body.message === 'string' && body.message.trim()
          ? body.message.trim().slice(0, 500)
          : 'Emergency SOS requested',
      emergencyType,
      peopleCount,
      latitude: lat,
      longitude: lng,
      accuracyMeters: Number.isFinite(accuracyMeters) ? accuracyMeters : 0,
      geohash,
      nearbyRadiusKm,
      status: 'PENDING',
      broadcastToResponders: true,
      sourceChannel: 'ONLINE_FIRESTORE',
      hopCount: 0,
      maxHops: 5,
      hopCountRemaining: 5,
      createdAtClientMs: Number(body.createdAtClientMs ?? Date.now()),
      expiresAtMs: Number(body.expiresAtMs ?? Date.now() + 4 * 60 * 60 * 1000),
      lockVersion: 0,
      ...(isValidId(body.voiceAudioId)
        ? {
            voiceAudioId: body.voiceAudioId,
            voiceMimeType:
              typeof body.voiceMimeType === 'string'
                ? body.voiceMimeType.slice(0, 64)
                : 'audio/webm',
            voiceDurationSec: Number(body.voiceDurationSec ?? 0),
            voiceSizeBytes: Number(body.voiceSizeBytes ?? 0),
            voiceStoragePath:
              typeof body.voiceStoragePath === 'string'
                ? body.voiceStoragePath.slice(0, 300)
                : undefined,
            voiceDownloadUrl:
              typeof body.voiceDownloadUrl === 'string'
                ? body.voiceDownloadUrl.slice(0, 1000)
                : undefined,
            voiceUploadProvider:
              typeof body.voiceUploadProvider === 'string'
                ? body.voiceUploadProvider
                : undefined,
          }
        : {}),
    };

    const session: SosEscalationSession = {
      sosId: fullAlert.sosId,
      senderUid: decoded.uid,
      senderDeviceId: fullAlert.deviceId,
      fullAlert,
      tiersKm,
      currentTierIndex: 0,
      responseTimeoutMs: responseTimeoutSec * 1000,
      status: 'PENDING',
      exhausted: false,
      notifiedDeviceIds: new Set<string>(),
      currentTierPendingDeviceIds: new Set<string>(),
      rejectedDeviceIds: new Set<string>(),
      timedOutDeviceIds: new Set<string>(),
      timer: null,
    };

    sosSessions.set(fullAlert.sosId, session);

    const dispatchResult = await dispatchNextEscalationTier(session);

    res.json({
      ok: true,
      deduplicated: false,
      geohash,
      nearbyRadiusKm,
      eligibleDevicesCount: dispatchResult.notifiedCount,
      wsDeliveredCount: dispatchResult.wsDeliveredCount,
      fcmTokensTargeted: dispatchResult.fcmTokensTargeted,
      fcmDeliveredCount: dispatchResult.fcmDeliveredCount,
      fcmError: dispatchResult.fcmError,
      tierRadiusKm: dispatchResult.tierRadiusKm,
      tiersKm,
      responseTimeoutSec,
      recipientAttempts: getRecipientLogsForTests(fullAlert.sosId),
    });
  });

  // Atomic responder acceptance on backend escalation coordinator + full GPS reveal for accepted responder
  app.post('/api/sos/:sosId/accept', async (req: Request, res: Response) => {
    const decoded = await verifyBearerToken(req);
    if (!decoded) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    const sosId = String(req.params.sosId || '');
    const body = req.body as Record<string, unknown>;
    if (!isValidId(sosId) || (body.deviceId !== undefined && !isValidId(body.deviceId))) {
      res.status(400).json({ error: 'Invalid sosId or deviceId.' });
      return;
    }

    const responderDeviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
    const responderName =
      typeof body.responderName === 'string' && body.responderName.trim()
        ? body.responderName.trim().slice(0, 100)
        : decoded.name || 'Responder';

    const session = sosSessions.get(sosId);
    if (!session) {
      // Session might be from offline/Firestore prior to server restart; broadcast stop cleanly
      res.json({
        ok: true,
        sessionFound: false,
        responderId: decoded.uid,
        responderName,
        acceptedAtClientMs: Date.now(),
      });
      return;
    }

    if (session.status !== 'PENDING') {
      res.status(409).json({
        error: `SOS already ${session.status.toLowerCase()} by ${
          session.responderName || 'another responder'
        }.`,
        status: session.status,
        responderName: session.responderName,
      });
      return;
    }

    // Atomic transition in single-threaded Node event loop
    session.status = 'ACCEPTED';
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    const acceptedAtClientMs = Date.now();
    session.responderId = decoded.uid;
    session.responderName = responderName;
    session.acceptedAtClientMs = acceptedAtClientMs;
    session.fullAlert.status = 'ACCEPTED';
    session.fullAlert.lockVersion = 1;
    session.currentTierPendingDeviceIds.clear();

    // 1. Notify Person A (SOS Sender)
    sendWsToDevice(session.senderDeviceId, {
      type: 'sos:status',
      sosId,
      status: 'ACCEPTED',
      responderId: decoded.uid,
      responderName,
      acceptedAtClientMs,
    });

    const senderDev = registeredDevices.get(session.senderDeviceId);
    if (senderDev?.fcmToken) {
      void sendFcmStopOrStatusPush({
        tokens: [senderDev.fcmToken],
        type: 'SOS_ACCEPTED_SENDER',
        sosId,
        title: 'SOS Accepted by Responder',
        body: `${responderName} accepted your emergency SOS and is en route.`,
        responderId: decoded.uid,
        responderName,
      });
    }

    // 2. Notify all other notified/connected responders to stop active alerts & relaying
    const otherFcmTokens: string[] = [];
    for (const sock of deviceSockets.values()) {
      if (
        sock.deviceId !== session.senderDeviceId &&
        sock.deviceId !== responderDeviceId &&
        sock.ws.readyState === WebSocket.OPEN
      ) {
        sock.ws.send(
          JSON.stringify({
            type: 'sos:assigned_stop',
            sosId,
            status: 'ACCEPTED',
            responderId: decoded.uid,
            responderName,
            acceptedAtClientMs,
          })
        );
      }
    }
    for (const devId of session.notifiedDeviceIds) {
      if (devId === responderDeviceId || devId === session.senderDeviceId) continue;
      const dev = registeredDevices.get(devId);
      if (dev?.fcmToken) otherFcmTokens.push(dev.fcmToken);
    }
    if (otherFcmTokens.length > 0) {
      void sendFcmStopOrStatusPush({
        tokens: otherFcmTokens,
        type: 'SOS_ASSIGNED_STOP',
        sosId,
        responderId: decoded.uid,
        responderName,
      });
    }

    res.json({
      ok: true,
      sessionFound: true,
      responderId: decoded.uid,
      responderName,
      acceptedAtClientMs,
      alert: session.fullAlert,
    });
  });

  // Responder Reject -> record rejection and immediately escalate if current tier exhausted
  app.post('/api/sos/:sosId/reject', async (req: Request, res: Response) => {
    const decoded = await verifyBearerToken(req);
    if (!decoded) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    const sosId = String(req.params.sosId || '');
    const body = req.body as Record<string, unknown>;
    if (!isValidId(sosId) || !isValidId(body.deviceId)) {
      res.status(400).json({ error: 'Invalid sosId or deviceId.' });
      return;
    }

    const session = sosSessions.get(sosId);
    if (!session || session.status !== 'PENDING') {
      res.json({ ok: true, escalated: false, status: session?.status || 'UNKNOWN' });
      return;
    }

    session.rejectedDeviceIds.add(body.deviceId);
    session.notifiedDeviceIds.add(body.deviceId);
    session.currentTierPendingDeviceIds.delete(body.deviceId);

    let escalated = false;
    let nextTierRadiusKm: number | null = null;
    if (session.currentTierPendingDeviceIds.size === 0) {
      if (session.timer) {
        clearTimeout(session.timer);
        session.timer = null;
      }
      session.currentTierIndex++;
      const nextRes = await dispatchNextEscalationTier(session);
      escalated = nextRes.notifiedCount > 0;
      nextTierRadiusKm = nextRes.tierRadiusKm;
    }

    res.json({
      ok: true,
      escalated,
      nextTierRadiusKm,
      exhausted: session.exhausted,
    });
  });

  // Authenticated voice audio storage relay (safe fallback when Firebase Storage rules/CORS are uninitialized)
  const audioCacheDir = path.resolve(__dirname, '.sos-audio-cache');
  app.post(
    '/api/sos/:sosId/audio',
    express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '16mb' }),
    async (req: Request, res: Response) => {
      const decoded = await verifyBearerToken(req);
      if (!decoded) {
        res.status(401).json({ error: 'Unauthorized: verified Firebase ID token required.' });
        return;
      }

      const sosId = String(req.params.sosId || '');
      const audioId = String(req.headers['x-audio-id'] || '');
      const mimeHeader = String(req.headers['content-type'] || 'audio/webm');
      if (!isValidId(sosId) || !isValidId(audioId)) {
        res.status(400).json({ error: 'Invalid sosId or x-audio-id header.' });
        return;
      }

      const bodyBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (bodyBuf.length === 0 || bodyBuf.length > 15 * 1024 * 1024) {
        res.status(400).json({ error: 'Audio payload must be between 1 byte and 15 MB.' });
        return;
      }

      fs.mkdirSync(audioCacheDir, { recursive: true });
      const fileBase = `${sosId}__${audioId}`;
      const binPath = path.join(audioCacheDir, `${fileBase}.bin`);
      const metaPath = path.join(audioCacheDir, `${fileBase}.json`);

      if (!fs.existsSync(binPath)) {
        fs.writeFileSync(binPath, bodyBuf);
        fs.writeFileSync(
          metaPath,
          JSON.stringify({
            sosId,
            audioId,
            uploaderUid: decoded.uid,
            mimeType: mimeHeader.slice(0, 64),
            sizeBytes: bodyBuf.length,
            uploadedAtMs: Date.now(),
          })
        );
      }

      const downloadPath = `/api/sos/${encodeURIComponent(sosId)}/audio/${encodeURIComponent(audioId)}`;
      res.json({
        ok: true,
        storagePath: `relay_audio/${sosId}/${audioId}`,
        downloadUrl: downloadPath,
        sizeBytes: bodyBuf.length,
      });
    }
  );

  app.get('/api/sos/:sosId/audio/:audioId', async (req: Request, res: Response) => {
    const decoded = await verifyBearerToken(req);
    if (!decoded) {
      res.status(401).json({ error: 'Unauthorized: verified Firebase ID token required.' });
      return;
    }

    const sosId = String(req.params.sosId || '');
    const audioId = String(req.params.audioId || '');
    if (!isValidId(sosId) || !isValidId(audioId)) {
      res.status(400).json({ error: 'Invalid sosId or audioId.' });
      return;
    }

    const fileBase = `${sosId}__${audioId}`;
    const binPath = path.join(audioCacheDir, `${fileBase}.bin`);
    const metaPath = path.join(audioCacheDir, `${fileBase}.json`);
    if (!fs.existsSync(binPath)) {
      res.status(404).json({ error: 'Audio recording not found.' });
      return;
    }

    let mimeType = 'audio/webm';
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { mimeType?: string };
        if (meta.mimeType) mimeType = meta.mimeType;
      } catch {
        // Fallback to default MIME
      }
    }

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.sendFile(binPath);
  });

  app.post('/api/sos/status', async (req: Request, res: Response) => {
    const decoded = await verifyBearerToken(req);
    if (!decoded) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    const body = req.body as Record<string, unknown>;
    if (!isValidId(body.sosId)) {
      res.status(400).json({ error: 'Invalid sosId.' });
      return;
    }
    const status = String(body.status);
    if (status !== 'ACCEPTED' && status !== 'COMPLETED' && status !== 'CANCELLED') {
      res.status(400).json({ error: 'Invalid status update.' });
      return;
    }

    const session = sosSessions.get(body.sosId);
    if (session) {
      if (status === 'CANCELLED' && session.senderUid !== decoded.uid) {
        res.status(403).json({ error: 'Only the original SOS sender can cancel this alert.' });
        return;
      }
      session.status = status;
      session.fullAlert.status = status;
      if (session.timer) {
        clearTimeout(session.timer);
        session.timer = null;
      }

      if (status === 'CANCELLED' || status === 'COMPLETED') {
        const stopTokens: string[] = [];
        for (const devId of session.notifiedDeviceIds) {
          const dev = registeredDevices.get(devId);
          if (dev?.fcmToken) stopTokens.push(dev.fcmToken);
        }
        if (stopTokens.length > 0) {
          void sendFcmStopOrStatusPush({
            tokens: stopTokens,
            type: status === 'CANCELLED' ? 'SOS_CANCELLED' : 'SOS_COMPLETED',
            sosId: body.sosId,
            responderId: typeof body.responderId === 'string' ? body.responderId : decoded.uid,
            responderName:
              typeof body.responderName === 'string'
                ? body.responderName
                : decoded.name || 'Responder',
          });
        }
      }
    }

    let wsBroadcastCount = 0;
    for (const sock of deviceSockets.values()) {
      if (sock.ws.readyState === WebSocket.OPEN) {
        sock.ws.send(
          JSON.stringify({
            type: 'sos:status',
            sosId: body.sosId,
            status,
            responderId: body.responderId || decoded.uid,
            responderName: body.responderName || decoded.name || 'Responder',
            acceptedAtClientMs: body.acceptedAtClientMs,
            completedAtClientMs: body.completedAtClientMs,
            cancelledAtClientMs: body.cancelledAtClientMs,
          })
        );
        wsBroadcastCount++;
      }
    }

    res.json({ ok: true, wsBroadcastCount });
  });

    // Explicit receiver delivery receipt confirmation (marks delivered ONLY after receiving device ACKs)
    app.post('/api/sos/receipt', async (req: Request, res: Response) => {
      const decoded = await verifyBearerToken(req);
      if (!decoded) {
        res.status(401).json({ error: 'Unauthorized.' });
        return;
      }

      const body = req.body as Record<string, unknown>;
      if (
        !isValidId(body.sosId) ||
        !isValidId(body.packetId) ||
        !isValidId(body.receiverDeviceId) ||
        !isValidId(body.senderDeviceId)
      ) {
        res.status(400).json({ error: 'Invalid receipt identifiers.' });
        return;
      }

      const status = body.status === 'FAILED' ? 'FAILED' : 'CONFIRMED_RECEIVED';
      const nowMs = Date.now();
      const receiptId = isValidId(body.receiptId)
        ? body.receiptId
        : `rcpt-${body.sosId}-${body.receiverDeviceId}`;
      const session = sosSessions.get(body.sosId);

      const receipt: ServerMessageReceipt = {
        receiptId,
        sosId: body.sosId,
        packetId: body.packetId,
        senderDeviceId: body.senderDeviceId,
        senderUid: session?.senderUid || (isValidId(body.senderUid) ? body.senderUid : decoded.uid),
        receiverUid: decoded.uid,
        receiverDeviceId: body.receiverDeviceId,
        receiverName:
          typeof body.receiverName === 'string' && body.receiverName.trim()
            ? body.receiverName.trim().slice(0, 100)
            : decoded.name || 'Responder Device',
        transport:
          typeof body.transport === 'string' && body.transport.trim()
            ? body.transport.trim().slice(0, 40)
            : 'WEBSOCKET',
        includesVoice: body.includesVoice === true,
        status,
        ...(typeof body.failureReason === 'string' && body.failureReason.trim()
          ? { failureReason: body.failureReason.trim().slice(0, 300) }
          : {}),
        createdAtMs: Number(body.createdAtMs ?? nowMs),
        ...(status === 'CONFIRMED_RECEIVED' ? { confirmedAtMs: nowMs } : {}),
      };

      messageReceiptsLog.set(receiptId, receipt);

      const recipientDocId = `${body.sosId}_${body.receiverDeviceId}`;
      const recipientLog = sosRecipientsLog.get(recipientDocId);
      if (recipientLog && status === 'CONFIRMED_RECEIVED') {
        recipientLog.deliveryStatus = 'CONFIRMED_RECEIVED';
        recipientLog.updatedAtMs = nowMs;
      }

      sendWsToDevice(body.senderDeviceId, {
        type: 'sos:receipt',
        receipt,
      });

      res.json({ ok: true, receipt });
    });

    app.get('/api/sos/diagnostics', async (req: Request, res: Response) => {
      const decoded = await verifyBearerToken(req);
      if (!decoded) {
        res.status(401).json({ error: 'Unauthorized.' });
        return;
      }

      const activePeers = Array.from(registeredDevices.values()).filter(
        (d) => Date.now() - d.updatedAtMs < 24 * 60 * 60 * 1000
      );

      res.json({
        ok: true,
        defaultNearbyRadiusKm: DEFAULT_NEARBY_RADIUS_KM,
        registeredDevicesCount: activePeers.length,
        connectedWebSocketsCount: deviceSockets.size,
        fcmRegisteredDevicesCount: activePeers.filter((d) => Boolean(d.fcmToken)).length,
        activeSessionsCount: sosSessions.size,
        recentRecipients: Array.from(sosRecipientsLog.values())
          .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
          .slice(0, 50),
        recentReceipts: Array.from(messageReceiptsLog.values())
          .sort((a, b) => b.createdAtMs - a.createdAtMs)
          .slice(0, 50),
      });
    });

    app.post('/api/sos/reset', async (req: Request, res: Response) => {
    const decoded = await verifyBearerToken(req);
    if (!decoded) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    const isAdminUser = decoded.email === 'ankamabhinaya07@gmail.com';
    let clearedCount = 0;

    for (const [sosId, session] of sosSessions.entries()) {
      if (session.status === 'PENDING' || session.status === 'ACCEPTED') {
        continue;
      }
      if (isAdminUser || session.senderUid === decoded.uid) {
        if (session.timer) {
          clearTimeout(session.timer);
          session.timer = null;
        }
        sosSessions.delete(sosId);
        clearedCount++;
      }
    }

    res.json({ ok: true, clearedCount });
  });

  return app;
}

async function startServer() {
  const app = createSosServer();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws/sos' });

  wss.on('connection', (ws) => {
    let boundDeviceId: string | null = null;

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          idToken?: string;
          deviceId?: string;
        };
        if (msg.type === 'auth' && msg.idToken && isValidId(msg.deviceId)) {
          const decoded = await adminAuth.verifyIdToken(msg.idToken);
          if (!decoded.email_verified) {
            ws.close(4003, 'Verified email required');
            return;
          }
          boundDeviceId = msg.deviceId;
          deviceSockets.set(boundDeviceId, {
            ws,
            uid: decoded.uid,
            deviceId: boundDeviceId,
          });
          ws.send(JSON.stringify({ type: 'auth:ok', deviceId: boundDeviceId }));
        }
      } catch {
        ws.close(4001, 'Invalid auth token');
      }
    });

    ws.on('close', () => {
      if (boundDeviceId) {
        const existing = deviceSockets.get(boundDeviceId);
        if (existing?.ws === ws) {
          deviceSockets.delete(boundDeviceId);
        }
      }
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT || 3000);
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`FieldLink SOS server listening on http://0.0.0.0:${PORT}`);
  });
}

if (process.env.NODE_ENV !== 'test') {
  void startServer();
}
