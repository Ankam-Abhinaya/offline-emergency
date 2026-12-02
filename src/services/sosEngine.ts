import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import {
  db,
  getFirebaseIdToken,
  handleFirestoreError,
  OperationType,
  subscribeForegroundFcm,
  uploadVoiceToFirebaseStorage,
} from './firebase';
import { meshTransport } from './meshTransport';
import { notificationService } from './notifications';
import { offlineStore, reconcileRecords } from './offlineStore';
import { extensionForAudioMime } from './voiceRecorder';
import type {
  ActiveResponderDevice,
  CaseNoteRecord,
  EmergencyType,
  GeoFix,
  LiveSosTestingMetrics,
  MeshPacket,
  MeshTransportKind,
  MessageReceiptRecord,
  NearbyPeerRecord,
  NotificationInboxItem,
  NotificationOutcome,
  RelayLogEntry,
  SosAlertRecord,
  SosStatus,
  SyncQueueItem,
  UserDeviceProfile,
  VoiceUploadProvider,
} from '../types/sos';
import {
  arrayBufferToBase64,
  base64ToArrayBuffer,
  calculateHaversineKm,
  generateAudioId,
  generatePacketId,
  generateSosId,
  getOrCreatePersistentDeviceId,
  sanitizeId,
} from '../utils/geo';
import { encodeGeohash } from '../utils/geohash';

const SOS_COLLECTION = 'sos_alerts';
const SOS_CASES_COLLECTION = 'sosCases';
const USERS_COLLECTION = 'users';
const DEVICES_COLLECTION = 'devices';
const RECEIPTS_COLLECTION = 'messageReceipts';
const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const DEFAULT_MAX_HOPS = 5;
export const DEFAULT_NEARBY_RADIUS_KM = 5;
export const DEFAULT_ESCALATION_TIERS_KM = [1, 3, 5];
export const DEFAULT_RESPONSE_TIMEOUT_SEC = 30;

export function sanitizeSosMessage(msg: string): string {
  return msg.trim().slice(0, 500) || 'Emergency SOS assistance requested.';
}

export function sanitizeDisplayName(name: string): string {
  return name.trim().slice(0, 100) || 'Verified Responder';
}

export function sanitizeConflictNote(note?: string): string | undefined {
  if (!note) return undefined;
  return note.trim().slice(0, 300);
}

export function sanitizeEscalationTiersKm(tiers?: number[]): number[] {
  if (!Array.isArray(tiers) || tiers.length === 0) {
    return [...DEFAULT_ESCALATION_TIERS_KM];
  }
  const cleaned = tiers
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n >= 0.5 && n <= 500)
    .slice(0, 5);
  if (cleaned.length === 0) return [...DEFAULT_ESCALATION_TIERS_KM];
  return Array.from(new Set(cleaned)).sort((a, b) => a - b);
}

const ALLOWED_EMERGENCY_TYPES: readonly EmergencyType[] = [
  'Medical Emergency',
  'Accident',
  'Fire',
  'Personal Safety',
  'Other',
];

function sanitizeEmergencyType(raw?: string): EmergencyType | undefined {
  if (!raw) return undefined;
  return (ALLOWED_EMERGENCY_TYPES as readonly string[]).includes(raw)
    ? (raw as EmergencyType)
    : 'Other';
}

function buildFirestoreCreatePayload(
  record: SosAlertRecord,
  currentUid: string
): Record<string, unknown> {
  const safeUid = sanitizeId(currentUid);
  const safeLat = Number(record.latitude);
  const safeLng = Number(record.longitude);
  if (
    !Number.isFinite(safeLat) ||
    safeLat < -90 ||
    safeLat > 90 ||
    !Number.isFinite(safeLng) ||
    safeLng < -180 ||
    safeLng > 180
  ) {
    throw new Error(`Invalid SOS GPS coordinates for ${record.sosId}`);
  }

  const rawAcc = Number(record.accuracyMeters);
  const safeAccuracy = Number.isFinite(rawAcc)
    ? Math.max(0, Math.min(100000, rawAcc))
    : 0;

  const rawCreated = Number(record.createdAtClientMs);
  const safeCreatedAtMs =
    Number.isFinite(rawCreated) && rawCreated > 0
      ? Math.trunc(rawCreated)
      : Date.now();

  const rawExpires = Number(record.expiresAtMs);
  const safeExpiresAtMs =
    Number.isFinite(rawExpires) && rawExpires > safeCreatedAtMs
      ? Math.trunc(rawExpires)
      : safeCreatedAtMs + DEFAULT_TTL_MS;

  const rawHop = Number(record.hopCount);
  const safeHopCount = Number.isFinite(rawHop)
    ? Math.max(0, Math.min(10, Math.trunc(rawHop)))
    : 0;

  const rawMaxHops = Number(record.maxHops);
  const safeMaxHops = Number.isFinite(rawMaxHops)
    ? Math.max(1, Math.min(10, Math.trunc(rawMaxHops)))
    : DEFAULT_MAX_HOPS;

  const rawTimeout = Number(
    record.responseTimeoutSec ?? DEFAULT_RESPONSE_TIMEOUT_SEC
  );
  const safeTimeoutSec = Number.isFinite(rawTimeout)
    ? Math.max(10, Math.min(300, Math.trunc(rawTimeout)))
    : DEFAULT_RESPONSE_TIMEOUT_SEC;

  const rawSender = record.senderId ? String(record.senderId) : '';
  const safeSenderId =
    !rawSender ||
    rawSender === 'pending-redacted' ||
    rawSender.startsWith('offline-')
      ? safeUid
      : sanitizeId(rawSender);

  let safeSourceChannel: SosAlertRecord['sourceChannel'] =
    record.sourceChannel === 'ONLINE_FIRESTORE' ||
    record.sourceChannel === 'OFFLINE_BLE_MESH' ||
    record.sourceChannel === 'OFFLINE_BRIDGE_MESH'
      ? record.sourceChannel
      : 'OFFLINE_BLE_MESH';

  if (safeSenderId !== safeUid && safeSourceChannel === 'ONLINE_FIRESTORE') {
    safeSourceChannel = 'OFFLINE_BLE_MESH';
  }

  const rawHopRemaining = Number(
    record.hopCountRemaining ?? safeMaxHops - safeHopCount
  );
  const safeHopRemaining = Number.isFinite(rawHopRemaining)
    ? Math.max(0, Math.min(10, Math.trunc(rawHopRemaining)))
    : Math.max(0, safeMaxHops - safeHopCount);

  const rawNearbyRadius = Number(record.nearbyRadiusKm ?? DEFAULT_NEARBY_RADIUS_KM);
  const safeNearbyRadiusKm = Number.isFinite(rawNearbyRadius)
    ? Math.max(0.5, Math.min(500, rawNearbyRadius))
    : DEFAULT_NEARBY_RADIUS_KM;

  const geohash =
    record.geohash && record.geohash.length <= 16
      ? record.geohash
      : encodeGeohash(safeLat, safeLng, 7);

  const canBeAccepted =
    record.status === 'ACCEPTED' && Boolean(record.responderId);

  const base: Record<string, unknown> = {
    sosId: sanitizeId(record.sosId),
    senderId: safeSenderId,
    senderName: sanitizeDisplayName(record.senderName),
    deviceId: sanitizeId(record.deviceId || 'unknown-device'),
    message: sanitizeSosMessage(record.message),
    latitude: safeLat,
    longitude: safeLng,
    accuracyMeters: safeAccuracy,
    ...(geohash ? { geohash } : {}),
    nearbyRadiusKm: safeNearbyRadiusKm,
    status: canBeAccepted ? 'ACCEPTED' : 'PENDING',
    broadcastToResponders: true,
    sourceChannel: safeSourceChannel,
    hopCount: safeHopCount,
    maxHops: safeMaxHops,
    hopCountRemaining: safeHopRemaining,
    createdAtClientMs: safeCreatedAtMs,
    expiresAtMs: safeExpiresAtMs,
    lockVersion: canBeAccepted ? 1 : 0,
    escalationTiersKm: sanitizeEscalationTiersKm(record.escalationTiersKm),
    responseTimeoutSec: safeTimeoutSec,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  const safeEmergencyType = sanitizeEmergencyType(record.emergencyType);
  if (safeEmergencyType) {
    base.emergencyType = safeEmergencyType;
  }

  if (
    typeof record.peopleCount === 'number' &&
    Number.isFinite(record.peopleCount) &&
    record.peopleCount >= 1
  ) {
    base.peopleCount = Math.max(1, Math.min(500, Math.trunc(record.peopleCount)));
  }

  if (safeSourceChannel !== 'ONLINE_FIRESTORE' || safeSenderId !== safeUid) {
    base.syncedByUid = safeUid;
  }

  if (canBeAccepted && record.responderId) {
    const rawAcceptedMs = Number(record.acceptedAtClientMs);
    base.responderId = sanitizeId(record.responderId);
    base.responderName = sanitizeDisplayName(record.responderName || 'Responder');
    base.acceptedAtClientMs =
      Number.isFinite(rawAcceptedMs) && rawAcceptedMs > 0
        ? Math.trunc(rawAcceptedMs)
        : Date.now();
    base.acceptedAt = serverTimestamp();
    const safeNote = sanitizeConflictNote(record.conflictResolutionNote);
    if (safeNote) {
      base.conflictResolutionNote = safeNote;
    }
  }

  if (record.voiceAudioId) {
    const rawDur = Number(record.voiceDurationSec ?? 0);
    const rawSize = Number(record.voiceSizeBytes ?? 1);
    base.voiceAudioId = sanitizeId(record.voiceAudioId);
    base.voiceMimeType = (record.voiceMimeType || 'audio/webm').trim().slice(0, 64) || 'audio/webm';
    base.voiceDurationSec = Number.isFinite(rawDur)
      ? Math.max(0, Math.min(600, rawDur))
      : 0;
    base.voiceSizeBytes = Number.isFinite(rawSize)
      ? Math.max(1, Math.min(15728640, Math.trunc(rawSize)))
      : 1;
    const storagePath = record.voiceStoragePath?.trim();
    if (storagePath) {
      base.voiceStoragePath = storagePath.slice(0, 300);
    }
    const downloadUrl = record.voiceDownloadUrl?.trim();
    if (downloadUrl) {
      base.voiceDownloadUrl = downloadUrl.slice(0, 1000);
    }
    if (
      record.voiceUploadProvider === 'FIREBASE_STORAGE' ||
      record.voiceUploadProvider === 'BACKEND_RELAY' ||
      record.voiceUploadProvider === 'LOCAL_ONLY'
    ) {
      base.voiceUploadProvider = record.voiceUploadProvider;
    }
  }

  return base;
}

function docToSosRecord(data: Record<string, unknown>): SosAlertRecord {
  const status = (data.status as SosStatus) || 'PENDING';
  const voiceAudioId = data.voiceAudioId ? String(data.voiceAudioId) : undefined;
  const voiceDownloadUrl = data.voiceDownloadUrl
    ? String(data.voiceDownloadUrl)
    : undefined;
  return {
    sosId: String(data.sosId),
    senderId: String(data.senderId),
    senderName: String(data.senderName || 'Unknown'),
    deviceId: String(data.deviceId || 'unknown-device'),
    message: String(data.message || ''),
    emergencyType: data.emergencyType
      ? (String(data.emergencyType) as EmergencyType)
      : undefined,
    peopleCount:
      data.peopleCount !== undefined ? Number(data.peopleCount) : undefined,
    latitude: Number(data.latitude),
    longitude: Number(data.longitude),
    accuracyMeters: Number(data.accuracyMeters ?? 0),
    geohash: data.geohash ? String(data.geohash) : undefined,
    nearbyRadiusKm:
      data.nearbyRadiusKm !== undefined ? Number(data.nearbyRadiusKm) : DEFAULT_NEARBY_RADIUS_KM,
    status,
    broadcastToResponders: true,
    sourceChannel:
      (data.sourceChannel as SosAlertRecord['sourceChannel']) || 'ONLINE_FIRESTORE',
    hopCount: Number(data.hopCount ?? 0),
    maxHops: Number(data.maxHops ?? DEFAULT_MAX_HOPS),
    hopCountRemaining:
      data.hopCountRemaining !== undefined
        ? Number(data.hopCountRemaining)
        : Math.max(0, Number(data.maxHops ?? DEFAULT_MAX_HOPS) - Number(data.hopCount ?? 0)),
    createdAtClientMs: Number(data.createdAtClientMs ?? Date.now()),
    expiresAtMs: Number(data.expiresAtMs ?? Date.now() + DEFAULT_TTL_MS),
    lockVersion: Number(data.lockVersion ?? 0),
    escalationTiersKm: Array.isArray(data.escalationTiersKm)
      ? data.escalationTiersKm.map((n) => Number(n))
      : undefined,
    responseTimeoutSec:
      data.responseTimeoutSec !== undefined
        ? Number(data.responseTimeoutSec)
        : undefined,
    responderId: data.responderId ? String(data.responderId) : undefined,
    responderName: data.responderName ? String(data.responderName) : undefined,
    acceptedAtClientMs: data.acceptedAtClientMs
      ? Number(data.acceptedAtClientMs)
      : undefined,
    completedAtClientMs: data.completedAtClientMs
      ? Number(data.completedAtClientMs)
      : undefined,
    cancelledAtClientMs: data.cancelledAtClientMs
      ? Number(data.cancelledAtClientMs)
      : undefined,
    conflictResolutionNote: data.conflictResolutionNote
      ? String(data.conflictResolutionNote)
      : undefined,
    syncedByUid: data.syncedByUid ? String(data.syncedByUid) : undefined,
    voiceAudioId,
    voiceMimeType: data.voiceMimeType ? String(data.voiceMimeType) : undefined,
    voiceDurationSec:
      data.voiceDurationSec !== undefined ? Number(data.voiceDurationSec) : undefined,
    voiceSizeBytes:
      data.voiceSizeBytes !== undefined ? Number(data.voiceSizeBytes) : undefined,
    voiceStoragePath: data.voiceStoragePath
      ? String(data.voiceStoragePath)
      : undefined,
    voiceDownloadUrl,
    voiceUploadProvider: data.voiceUploadProvider
      ? (String(data.voiceUploadProvider) as VoiceUploadProvider)
      : undefined,
    voiceUploadState: voiceDownloadUrl
      ? 'UPLOADED'
      : voiceAudioId
      ? 'FAILED'
      : 'NONE',
    deliveryState: 'DELIVERED_ONLINE',
  };
}

export interface EscalationProgressStatus {
  tierIndex: number;
  tierRadiusKm: number | null;
  notifiedCount: number;
  tiersKm: number[];
  exhausted: boolean;
}

export interface PendingNotificationAction {
  action: 'accept' | 'reject' | 'open';
  sosId: string;
}

export interface BackendDeliveryDiagnostics {
  wsConnected: boolean;
  registeredDevicesCount: number;
  connectedWebSocketsCount: number;
  activePeers: ActiveResponderDevice[];
  lastNotifySummary: string | null;
  lastError: string | null;
}

export interface SosEngineStateSnapshot {
  alerts: SosAlertRecord[];
  notifications: NotificationInboxItem[];
  relayLogs: RelayLogEntry[];
  caseNotes: CaseNoteRecord[];
  receipts: MessageReceiptRecord[];
  nearbyPeers: NearbyPeerRecord[];
  pendingQueue: SyncQueueItem[];
  pendingSyncCount: number;
  lastSyncResult: string | null;
  escalationStatusBySosId: Record<string, EscalationProgressStatus>;
  pendingNotificationAction: PendingNotificationAction | null;
  backendDiagnostics: BackendDeliveryDiagnostics;
  liveMetrics: LiveSosTestingMetrics;
}

type EngineListener = (snapshot: SosEngineStateSnapshot) => void;

class SosEngine {
  private alertsMap = new Map<string, SosAlertRecord>();
  private notificationsMap = new Map<string, NotificationInboxItem>();
  private receiptsMap = new Map<string, MessageReceiptRecord>();
  private nearbyPeersMap = new Map<string, NearbyPeerRecord>();
  private escalationStatusBySosId = new Map<string, EscalationProgressStatus>();
  private pendingNotificationAction: PendingNotificationAction | null = null;
  private listeners = new Set<EngineListener>();
  private firestoreUnsub: Unsubscribe | null = null;
  private fcmUnsub: (() => void) | null = null;
  private meshUnsub: (() => void) | null = null;
  private meshStatusUnsub: (() => void) | null = null;
  private ws: WebSocket | null = null;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private currentUser: User | null = null;
  private currentProfile: UserDeviceProfile | null = null;
  private currentFix: GeoFix | null = null;
  private lastSyncResult: string | null = null;
  private lastSyncAtMs: number | null = null;
  private firestoreReachable = false;
  private fcmTokenStatus: LiveSosTestingMetrics['fcmTokenStatus'] = 'UNAUTHENTICATED';
  private fcmTokenPreview: string | null = null;
  private totalSosSentCount = 0;
  private totalSosReceivedCount = 0;
  private confirmedNotificationDeliveries = 0;
  private connectionFailedCount = 0;
  private lastConnectionError: string | null = null;
  private backendDiagnostics: BackendDeliveryDiagnostics = {
    wsConnected: false,
    registeredDevicesCount: 0,
    connectedWebSocketsCount: 0,
    activePeers: [],
    lastNotifySummary: null,
    lastError: null,
  };
  private deviceId = getOrCreatePersistentDeviceId();
  private initialized = false;
  private profileUpsertQueue: Promise<void> = Promise.resolve();
  private syncInFlight: Promise<{ synced: number; conflicts: number }> | null = null;

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    meshTransport.init();
    this.meshUnsub = meshTransport.onPacket((packet, transport) => {
      void this.handleIncomingMeshPacket(packet, transport);
    });
    this.meshStatusUnsub = meshTransport.onStatusChange((status) => {
      for (const peer of status.nearbyPeers) {
        this.nearbyPeersMap.set(peer.peerId, peer);
        void offlineStore.saveNearbyPeer(peer);
      }
      for (const blePeer of status.connectedBlePeers) {
        const peer: NearbyPeerRecord = {
          peerId: blePeer.deviceId,
          displayName: blePeer.name,
          transport: 'BLE_GATT',
          status: 'CONNECTED',
          lastSeenMs: blePeer.connectedAtMs,
        };
        this.nearbyPeersMap.set(peer.peerId, peer);
      }
      void this.emitState();
    });

    if (typeof window !== 'undefined') {
      // Check URL query params launched from background/lock-screen notification actions
      try {
        const urlParams = new URLSearchParams(window.location.search);
        const sosAction = urlParams.get('sosAction');
        const actionSosId = urlParams.get('sosId');
        if (
          actionSosId &&
          (sosAction === 'accept' || sosAction === 'reject' || sosAction === 'open')
        ) {
          this.pendingNotificationAction = {
            action: sosAction,
            sosId: actionSosId,
          };
          const cleanedUrl = window.location.pathname;
          window.history.replaceState({}, document.title, cleanedUrl);
        }
      } catch {
        // Ignore URL parsing issues
      }

      // Listen to Service Worker notification button clicks & background push sync events
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
          const msg = event.data as {
            type?: string;
            action?: 'accept' | 'reject' | 'open';
            sosId?: string;
            data?: Record<string, unknown>;
          } | null;
          if (
            msg?.type === 'FCM_NOTIFICATION_ACTION' &&
            msg.sosId &&
            (msg.action === 'accept' || msg.action === 'reject' || msg.action === 'open')
          ) {
            this.pendingNotificationAction = {
              action: msg.action,
              sosId: msg.sosId,
            };
            void this.emitState();
          } else if (msg?.type === 'FCM_BACKGROUND_EVENT' && msg.data) {
            this.handleFcmDataPayload(msg.data);
          }
        });
      }

      void subscribeForegroundFcm((payload) => {
        this.handleFcmDataPayload(
          (payload.data || {}) as Record<string, unknown>,
          payload.notification?.title,
          payload.notification?.body
        );
      }).then((unsub) => {
        this.fcmUnsub = unsub;
      });
    }

    // Hydrate persisted emergency records, notification inbox, receipts, peers & local voice cache
    const [savedAlerts, savedNotifications, savedReceipts, savedPeers] = await Promise.all([
      offlineStore.getAllAlerts(),
      offlineStore.getAllNotifications(),
      offlineStore.getReceipts(),
      offlineStore.getNearbyPeers(),
    ]);
    for (const alert of savedAlerts) {
      if (alert.voiceAudioId && !alert.voiceLocalReady) {
        const blobRec = await offlineStore.getVoiceBlob(alert.voiceAudioId);
        if (blobRec) {
          alert.voiceLocalReady = true;
        }
      }
      this.alertsMap.set(alert.sosId, alert);
    }
    for (const notif of savedNotifications) {
      const existing = this.notificationsMap.get(notif.sosId);
      if (!existing || notif.receivedAtMs >= existing.receivedAtMs) {
        this.notificationsMap.set(notif.sosId, notif);
      }
    }
    for (const receipt of savedReceipts) {
      this.receiptsMap.set(receipt.receiptId, receipt);
    }
    for (const peer of savedPeers) {
      this.nearbyPeersMap.set(peer.peerId, peer);
    }

    // Hydrate notifications received nativeside while WebView was closed
    if (typeof window !== 'undefined') {
      try {
        const nativeRaw =
          window.AndroidMeshBridge?.getPendingNativeNotificationsJson?.();
        if (nativeRaw) {
          const list = JSON.parse(nativeRaw) as NotificationInboxItem[];
          if (Array.isArray(list)) {
            for (const item of list) {
              if (item && item.sosId && !this.notificationsMap.has(item.sosId)) {
                this.notificationsMap.set(item.sosId, item);
                await offlineStore.saveNotification(item);
              }
            }
          }
        }
      } catch {
        // Ignore bridge parse errors
      }
    }

    await this.emitState();
  }

  consumePendingNotificationAction(): PendingNotificationAction | null {
    const next = this.pendingNotificationAction;
    this.pendingNotificationAction = null;
    return next;
  }

  setFcmRegistrationState(
    status: LiveSosTestingMetrics['fcmTokenStatus'],
    tokenPreview?: string | null
  ): void {
    this.fcmTokenStatus = status;
    this.fcmTokenPreview = tokenPreview ?? null;
    void this.emitState();
  }

  subscribe(listener: EngineListener): () => void {
    this.listeners.add(listener);
    void this.emitState();
    return () => this.listeners.delete(listener);
  }

  private computeLiveMetrics(
    alerts: SosAlertRecord[],
    pendingQueue: SyncQueueItem[],
    receipts: MessageReceiptRecord[],
    nearbyPeers: NearbyPeerRecord[]
  ): LiveSosTestingMetrics {
    const meshStatus = meshTransport.getStatus();
    const isOnline =
      typeof navigator !== 'undefined' ? navigator.onLine : true;

    const sentAlerts = alerts.filter(
      (a) =>
        a.deviceId === this.deviceId ||
        Boolean(this.currentUser?.uid && a.senderId === this.currentUser.uid)
    );
    const receivedAlerts = alerts.filter(
      (a) =>
        a.deviceId !== this.deviceId &&
        (!this.currentUser?.uid || a.senderId !== this.currentUser.uid)
    );

    const confirmedReceiptSosIds = new Set(
      receipts.filter((r) => r.status === 'CONFIRMED_RECEIVED').map((r) => r.sosId)
    );
    const awaitingAckCount = receipts.filter((r) => r.status === 'AWAITING_ACK').length;
    const confirmedFromAlerts = sentAlerts.filter(
      (a) => (a.deliveryConfirmedCount ?? 0) > 0
    ).length;
    const notificationDeliveredCount = Math.max(
      this.confirmedNotificationDeliveries,
      confirmedReceiptSosIds.size,
      confirmedFromAlerts
    );
    const receiptFailedCount = receipts.filter((r) => r.status === 'FAILED').length;
    const alertFailedCount = alerts.filter((a) => a.deliveryState === 'FAILED').length;
    const connectionFailedCount = Math.max(
      this.connectionFailedCount,
      receiptFailedCount + alertFailedCount
    );
    const latestReceiptErr =
      receipts.find((r) => r.status === 'FAILED' && r.failureReason)?.failureReason || null;
    const lastConnectionError =
      this.lastConnectionError ||
      latestReceiptErr ||
      meshStatus.lastBleError ||
      this.backendDiagnostics.lastError ||
      null;

    let bluetoothStatus = 'Web Bluetooth unsupported in this browser (0 connected)';
    if (meshStatus.androidBridgeAvailable) {
      bluetoothStatus =
        meshStatus.bluetoothEnabled === true
          ? 'Android Native Bluetooth & Nearby Ready'
          : meshStatus.bluetoothEnabled === false
          ? 'Android Bluetooth Disabled'
          : 'Android Native Mesh Bridge Connected';
    } else if (meshStatus.connectedBlePeers.length > 0) {
      bluetoothStatus = `Web BLE Connected (${meshStatus.connectedBlePeers.length} peer${
        meshStatus.connectedBlePeers.length > 1 ? 's' : ''
      })`;
    } else if (meshStatus.bluetoothPolicyBlocked) {
      bluetoothStatus = 'Blocked by Preview Permissions Policy (0 connected)';
    } else if (!meshStatus.isSecureContext) {
      bluetoothStatus = 'Requires Secure HTTPS Context (0 connected)';
    } else if (meshStatus.blePermissionState === 'denied') {
      bluetoothStatus = 'Bluetooth Permission Denied (0 connected)';
    } else if (meshStatus.webBluetoothSupported) {
      bluetoothStatus = 'Not Connected (Click Pair Web BLE Peer)';
    }

    const activeNearbyPeers = nearbyPeers.filter(
      (p) => Date.now() - p.lastSeenMs < 15 * 60 * 1000
    );
    const connectedNearbyCount =
      activeNearbyPeers.filter((p) => p.status === 'CONNECTED' || p.status === 'DISCOVERED')
        .length +
      meshStatus.connectedBlePeers.length +
      this.backendDiagnostics.activePeers.filter((p) => p.deviceId !== this.deviceId).length;
    const nearbyDiscoveredCount = Math.max(
      activeNearbyPeers.length,
      meshStatus.connectedBlePeers.length,
      this.backendDiagnostics.activePeers.filter((p) => p.deviceId !== this.deviceId).length
    );

    const waitingForNearbyDevice =
      connectedNearbyCount === 0 || awaitingAckCount > 0;

    const hasFcmOrOnline = isOnline && this.firestoreReachable;
    const hasMeshTransport =
      meshStatus.androidBridgeAvailable ||
      meshStatus.connectedBlePeers.length > 0 ||
      activeNearbyPeers.length > 0;
    const deliveryModeSummary: LiveSosTestingMetrics['deliveryModeSummary'] =
      hasFcmOrOnline && hasMeshTransport
        ? 'ONLINE_AND_NEARBY'
        : hasFcmOrOnline
        ? 'ONLINE_FCM'
        : hasMeshTransport
        ? 'OFFLINE_NEARBY'
        : 'IDLE';

    return {
      userId: this.currentUser?.uid || null,
      userDisplayName:
        this.currentUser?.displayName ||
        this.currentProfile?.displayName ||
        'Guest (Offline Mode)',
      authenticated: Boolean(this.currentUser && this.currentUser.emailVerified),
      fcmTokenStatus: this.currentUser?.emailVerified
        ? this.fcmTokenStatus
        : 'UNAUTHENTICATED',
      fcmTokenPreview: this.fcmTokenPreview,
      gpsFix: this.currentFix,
      internetOnline: isOnline,
      firestoreReachable: isOnline && this.firestoreReachable,
      bluetoothStatus,
      nearbyDiscoveredCount,
      totalSosSent: Math.max(this.totalSosSentCount, sentAlerts.length),
      totalSosReceived: Math.max(
        this.totalSosReceivedCount,
        receivedAlerts.length,
        this.notificationsMap.size
      ),
      pendingOfflineCount: pendingQueue.length + (meshStatus.roomPendingQueueCount || 0),
      deliveredCount: notificationDeliveredCount,
      notificationDeliveredCount,
      failedCount: connectionFailedCount,
      connectionFailedCount,
      lastConnectionError,
      waitingForNearbyDevice,
      deliveryModeSummary,
      lastSyncAtMs: this.lastSyncAtMs,
    };
  }

  private async emitState(): Promise<void> {
    const alerts = Array.from(this.alertsMap.values()).sort(
      (a, b) => b.createdAtClientMs - a.createdAtClientMs
    );
    const notifications = Array.from(this.notificationsMap.values()).sort(
      (a, b) => b.receivedAtMs - a.receivedAtMs
    );
    const receipts = Array.from(this.receiptsMap.values()).sort(
      (a, b) => b.createdAtMs - a.createdAtMs
    );
    const nearbyPeers = Array.from(this.nearbyPeersMap.values()).sort(
      (a, b) => b.lastSeenMs - a.lastSeenMs
    );
    const [relayLogs, queue, caseNotes] = await Promise.all([
      offlineStore.getRelayLogs(40),
      offlineStore.getSyncQueue(),
      offlineStore.getCaseNotes(),
    ]);
    const escalationStatusObj: Record<string, EscalationProgressStatus> = {};
    for (const [k, v] of this.escalationStatusBySosId.entries()) {
      escalationStatusObj[k] = v;
    }

    const liveMetrics = this.computeLiveMetrics(alerts, queue, receipts, nearbyPeers);

    const snapshot: SosEngineStateSnapshot = {
      alerts,
      notifications,
      relayLogs,
      caseNotes,
      receipts,
      nearbyPeers,
      pendingQueue: queue,
      pendingSyncCount: queue.length,
      lastSyncResult: this.lastSyncResult,
      escalationStatusBySosId: escalationStatusObj,
      pendingNotificationAction: this.pendingNotificationAction,
      backendDiagnostics: {
        ...this.backendDiagnostics,
        activePeers: [...this.backendDiagnostics.activePeers],
      },
      liveMetrics,
    };
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  async markAllNotificationsRead(): Promise<void> {
    for (const [sosId, item] of this.notificationsMap.entries()) {
      if (!item.read) {
        this.notificationsMap.set(sosId, { ...item, read: true });
      }
    }
    await offlineStore.markAllNotificationsRead();
    await this.emitState();
  }

  private handleFcmDataPayload(
    data: Record<string, unknown>,
    titleFallback?: string,
    bodyFallback?: string
  ): void {
    const eventType = String(data.type || 'SOS_ALERT');
    const sosId = data.sosId ? String(data.sosId) : '';
    if (!sosId) return;

    if (
      eventType === 'SOS_ASSIGNED_STOP' ||
      eventType === 'SOS_TIMED_OUT' ||
      eventType === 'SOS_COMPLETED' ||
      eventType === 'SOS_CANCELLED'
    ) {
      const mappedOutcome: NotificationOutcome =
        eventType === 'SOS_ASSIGNED_STOP'
          ? 'ASSIGNED_OTHER'
          : eventType === 'SOS_TIMED_OUT'
          ? 'TIMED_OUT'
          : eventType === 'SOS_COMPLETED'
          ? 'COMPLETED'
          : 'CANCELLED';
      void this.handleStopNotificationEvent(
        sosId,
        mappedOutcome,
        data.responderName ? String(data.responderName) : undefined,
        data.responderId ? String(data.responderId) : undefined
      );
      return;
    }

    if (eventType === 'SOS_ACCEPTED_SENDER') {
      const existing = this.alertsMap.get(sosId);
      if (existing && existing.status === 'PENDING') {
        const updated: SosAlertRecord = {
          ...existing,
          status: 'ACCEPTED',
          responderId: data.responderId ? String(data.responderId) : existing.responderId,
          responderName: data.responderName ? String(data.responderName) : existing.responderName,
          acceptedAtClientMs: existing.acceptedAtClientMs || Date.now(),
        };
        void this.ingestRemoteAlert(updated);
      }
      return;
    }

    if (
      eventType === 'SOS_ALERT' &&
      data.senderDeviceId !== this.deviceId &&
      data.deviceId !== this.deviceId
    ) {
      const approx =
        data.approximateDistanceKm && data.approximateDistanceKm !== ''
          ? Number(data.approximateDistanceKm)
          : null;
      const timeoutSec = data.responseTimeoutSec
        ? Number(data.responseTimeoutSec)
        : DEFAULT_RESPONSE_TIMEOUT_SEC;
      const item: NotificationInboxItem = {
        notificationId: String(data.notificationId || `fcm-${sosId}`),
        sosId,
        title: String(data.title || titleFallback || '🚨 EMERGENCY SOS ALERT'),
        body: String(
          data.body ||
            bodyFallback ||
            'Someone nearby needs emergency help!'
        ),
        emergencyType: data.emergencyType
          ? (String(data.emergencyType) as EmergencyType)
          : 'Other',
        peopleCount: data.peopleCount ? Number(data.peopleCount) : 1,
        description: String(data.description || data.message || ''),
        senderName: String(data.senderName || 'Nearby Person'),
        senderDeviceId: String(data.senderDeviceId || data.deviceId || 'remote'),
        approximateDistanceKm:
          approx !== null && Number.isFinite(approx) ? approx : null,
        tierRadiusKm: data.tierRadiusKm ? Number(data.tierRadiusKm) : 1,
        tierIndex: data.tierIndex ? Number(data.tierIndex) : 0,
        responseTimeoutSec: timeoutSec,
        expiresAtResponseMs: Date.now() + timeoutSec * 1000,
        createdAtClientMs: data.createdAtClientMs
          ? Number(data.createdAtClientMs)
          : Date.now(),
        receivedAtMs: Date.now(),
        voiceAudioId: data.voiceAudioId ? String(data.voiceAudioId) : undefined,
        voiceDownloadUrl: data.voiceDownloadUrl
          ? String(data.voiceDownloadUrl)
          : undefined,
        outcome: 'PENDING',
        read: false,
        source: 'FCM',
        receivedFromSources: ['FCM'],
      };
      void this.ingestIncomingNotification(item);
    }
  }

  private async ingestIncomingNotification(item: NotificationInboxItem): Promise<void> {
    if (item.senderDeviceId === this.deviceId) return;

    const existing = this.notificationsMap.get(item.sosId);
    // Never re-notify a responder who already rejected, timed out, or saw assignment
    if (
      existing &&
      (existing.outcome === 'REJECTED_SELF' ||
        existing.outcome === 'TIMED_OUT' ||
        existing.outcome === 'ACCEPTED_SELF' ||
        existing.outcome === 'ASSIGNED_OTHER' ||
        existing.outcome === 'COMPLETED' ||
        existing.outcome === 'CANCELLED')
    ) {
      return;
    }

    // Cross-transport deduplication: if both FCM & Nearby/WebSocket deliver the same sosId,
    // merge missing metadata silently WITHOUT firing a duplicate sound/banner or incrementing received count twice.
    if (existing) {
      const mergedSources = Array.from(
        new Set([
          ...(existing.receivedFromSources || [existing.source]),
          item.source,
        ])
      );
      const mergedItem: NotificationInboxItem = {
        ...existing,
        approximateDistanceKm:
          existing.approximateDistanceKm ?? item.approximateDistanceKm,
        voiceAudioId: existing.voiceAudioId || item.voiceAudioId,
        voiceDurationSec: existing.voiceDurationSec ?? item.voiceDurationSec,
        voiceDownloadUrl: existing.voiceDownloadUrl || item.voiceDownloadUrl,
        receivedFromSources: mergedSources,
      };
      this.notificationsMap.set(mergedItem.sosId, mergedItem);
      await offlineStore.saveNotification(mergedItem);
      await this.emitState();
      return;
    }

    const canonicalItem: NotificationInboxItem = {
      ...item,
      notificationId: item.notificationId || `notif-${item.sosId}`,
      receivedFromSources: item.receivedFromSources || [item.source],
    };

    this.totalSosReceivedCount++;
    this.notificationsMap.set(canonicalItem.sosId, canonicalItem);
    await offlineStore.saveNotification(canonicalItem);

    // Ensure a GPS-redacted alert placeholder exists if Firestore snapshot hasn't delivered yet
    if (!this.alertsMap.has(canonicalItem.sosId)) {
      const placeholder: SosAlertRecord = {
        sosId: canonicalItem.sosId,
        senderId: 'pending-redacted',
        senderName: canonicalItem.senderName,
        deviceId: canonicalItem.senderDeviceId,
        message: canonicalItem.description,
        emergencyType: canonicalItem.emergencyType || 'Other',
        peopleCount: canonicalItem.peopleCount ?? 1,
        latitude: Number.NaN,
        longitude: Number.NaN,
        accuracyMeters: 0,
        status: 'PENDING',
        broadcastToResponders: true,
        sourceChannel: 'ONLINE_FIRESTORE',
        hopCount: 0,
        maxHops: DEFAULT_MAX_HOPS,
        createdAtClientMs: canonicalItem.createdAtClientMs,
        expiresAtMs: canonicalItem.createdAtClientMs + DEFAULT_TTL_MS,
        lockVersion: 0,
        responseTimeoutSec: canonicalItem.responseTimeoutSec,
        voiceAudioId: canonicalItem.voiceAudioId,
        voiceDurationSec: canonicalItem.voiceDurationSec,
        voiceDownloadUrl: canonicalItem.voiceDownloadUrl,
        approximateDistanceKm: canonicalItem.approximateDistanceKm,
        deliveryState: 'DELIVERED_ONLINE',
      };
      this.alertsMap.set(placeholder.sosId, placeholder);
    }

    const notificationsEnabled = this.currentProfile?.notificationsEnabled ?? true;
    notificationService.notifyFromInboxItem(canonicalItem, notificationsEnabled);
    await this.emitState();
  }

  private async handleStopNotificationEvent(
    sosId: string,
    outcome: NotificationOutcome,
    responderName?: string,
    responderId?: string
  ): Promise<void> {
    notificationService.silenceSos(sosId);
    const existingNotif = this.notificationsMap.get(sosId);
    if (existingNotif && existingNotif.outcome === 'PENDING') {
      const updated: NotificationInboxItem = {
        ...existingNotif,
        outcome,
        assignedResponderName: responderName || existingNotif.assignedResponderName,
      };
      this.notificationsMap.set(sosId, updated);
      await offlineStore.saveNotification(updated);

      if (
        outcome === 'TIMED_OUT' &&
        this.currentUser?.emailVerified &&
        typeof navigator !== 'undefined' &&
        navigator.onLine
      ) {
        const responseId = sanitizeId(`resp-${this.currentUser.uid}-${this.deviceId}`);
        void setDoc(doc(db, SOS_COLLECTION, sosId, 'responses', responseId), {
          responseId,
          sosId: sanitizeId(sosId),
          responderId: sanitizeId(this.currentUser.uid),
          deviceId: sanitizeId(this.deviceId),
          outcome: 'TIMED_OUT',
          tierRadiusKm: Math.max(
            0.5,
            Math.min(500, Number(existingNotif.tierRadiusKm ?? 1))
          ),
          createdAtClientMs: Date.now(),
          createdAt: serverTimestamp(),
        }).catch(() => {
          // Ignore if parent doc does not exist in Firestore
        });
      }
    } else if (existingNotif && outcome !== 'TIMED_OUT') {
      const updated: NotificationInboxItem = {
        ...existingNotif,
        outcome,
        assignedResponderName: responderName || existingNotif.assignedResponderName,
      };
      this.notificationsMap.set(sosId, updated);
      await offlineStore.saveNotification(updated);
    }

    const existingAlert = this.alertsMap.get(sosId);
    if (existingAlert && existingAlert.status === 'PENDING') {
      if (outcome === 'ASSIGNED_OTHER') {
        const next: SosAlertRecord = {
          ...existingAlert,
          status: 'ACCEPTED',
          responderId: responderId || existingAlert.responderId || 'remote-responder',
          responderName: responderName || existingAlert.responderName || 'Another Responder',
          acceptedAtClientMs: existingAlert.acceptedAtClientMs || Date.now(),
        };
        this.alertsMap.set(sosId, next);
        await offlineStore.saveAlert(next);
        void this.broadcastControlPacket('SOS_ACCEPT', next);
      } else if (outcome === 'CANCELLED') {
        const next: SosAlertRecord = {
          ...existingAlert,
          status: 'CANCELLED',
          cancelledAtClientMs: existingAlert.cancelledAtClientMs || Date.now(),
        };
        this.alertsMap.set(sosId, next);
        await offlineStore.saveAlert(next);
        void this.broadcastControlPacket('SOS_CANCEL', next);
      } else if (outcome === 'COMPLETED') {
        const next: SosAlertRecord = {
          ...existingAlert,
          status: 'COMPLETED',
          completedAtClientMs: existingAlert.completedAtClientMs || Date.now(),
        };
        this.alertsMap.set(sosId, next);
        await offlineStore.saveAlert(next);
        void this.broadcastControlPacket('SOS_COMPLETE', next);
      }
    }

    await this.emitState();
  }

  async addCaseNote(params: {
    sosId: string;
    authorName?: string;
    content: string;
  }): Promise<CaseNoteRecord> {
    const cleanContent = params.content.trim().slice(0, 1000);
    if (!cleanContent) {
      throw new Error('Case note content cannot be empty.');
    }
    const note: CaseNoteRecord = {
      noteId: generatePacketId('note'),
      sosId: sanitizeId(params.sosId),
      authorName: sanitizeDisplayName(
        params.authorName ||
          this.currentUser?.displayName ||
          this.currentProfile?.displayName ||
          `Device ${this.deviceId.slice(-6)}`
      ),
      authorDeviceId: this.deviceId,
      content: cleanContent,
      createdAtMs: Date.now(),
    };
    await offlineStore.saveCaseNote(note);
    await this.emitState();
    return note;
  }

  async refreshDeviceStatus(): Promise<void> {
    const bridgePeers = meshTransport.refreshNearbyPeersFromBridge();
    for (const bp of bridgePeers) {
      this.nearbyPeersMap.set(bp.peerId, bp);
      void offlineStore.saveNearbyPeer(bp);
    }

    if (typeof fetch === 'undefined') return;
    const idToken = await getFirebaseIdToken();
    if (!idToken) {
      await this.emitState();
      return;
    }
    try {
      const res = await fetch('/api/devices/status', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        registeredDevicesCount?: number;
        connectedWebSocketsCount?: number;
        devices?: ActiveResponderDevice[];
      };
      this.backendDiagnostics.registeredDevicesCount =
        data.registeredDevicesCount ?? this.backendDiagnostics.registeredDevicesCount;
      this.backendDiagnostics.connectedWebSocketsCount =
        data.connectedWebSocketsCount ?? this.backendDiagnostics.connectedWebSocketsCount;
      if (Array.isArray(data.devices)) {
        this.backendDiagnostics.activePeers = data.devices;
        for (const d of data.devices) {
          if (d.deviceId !== this.deviceId && d.wsConnected) {
            this.nearbyPeersMap.set(d.deviceId, {
              peerId: d.deviceId,
              displayName: d.displayName,
              transport: 'WEBSOCKET_ONLINE',
              status: 'CONNECTED',
              geohash: d.geohash,
              lastSeenMs: d.updatedAtMs,
            });
          }
        }
      }
      await this.emitState();
    } catch {
      // Offline or unreachable
    }
  }

  setLocationFix(fix: GeoFix | null): void {
    this.currentFix = fix;
  }

  setUserContext(user: User | null, profile: UserDeviceProfile | null): void {
    const prevUid = this.currentUser?.uid;
    this.currentUser = user;
    this.currentProfile = profile;

    if (user && user.emailVerified && prevUid !== user.uid) {
      this.attachFirestoreListener();
      void this.connectBackendWebSocket();
      void this.syncOfflineQueue();
    } else if (!user) {
      if (this.firestoreUnsub) {
        this.firestoreUnsub();
        this.firestoreUnsub = null;
      }
      this.disconnectBackendWebSocket();
    }
  }

  private disconnectBackendWebSocket(): void {
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.backendDiagnostics.wsConnected = false;
  }

  private async connectBackendWebSocket(): Promise<void> {
    if (typeof window === 'undefined' || !this.currentUser?.emailVerified) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    const idToken = await getFirebaseIdToken();
    if (!idToken) return;

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws/sos`;

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'auth',
            idToken,
            deviceId: this.deviceId,
          })
        );
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as {
            type?: string;
            alert?: SosAlertRecord;
            notification?: NotificationInboxItem & { status?: SosStatus };
            sosId?: string;
            status?: SosStatus;
            responderId?: string;
            responderName?: string;
            acceptedAtClientMs?: number;
            completedAtClientMs?: number;
            cancelledAtClientMs?: number;
            tierIndex?: number;
            tierRadiusKm?: number | null;
            notifiedCount?: number;
            tiersKm?: number[];
            exhausted?: boolean;
          };

          if (msg.type === 'auth:ok') {
            this.backendDiagnostics.wsConnected = true;
            this.backendDiagnostics.lastError = null;
            void this.refreshDeviceStatus();
            void this.emitState();
          } else if (msg.type === 'sos:new' && msg.notification) {
            const n = msg.notification;
            const timeoutSec = n.responseTimeoutSec || DEFAULT_RESPONSE_TIMEOUT_SEC;
            const item: NotificationInboxItem = {
              notificationId: n.notificationId || `notif-${n.sosId}`,
              sosId: n.sosId,
              title: n.title || '🚨 EMERGENCY SOS ALERT',
              body: n.body || 'Someone nearby needs emergency help!',
              emergencyType: (n.emergencyType as EmergencyType) || 'Other',
              peopleCount: n.peopleCount ?? 1,
              description: n.description || '',
              senderName: n.senderName || 'Nearby Person',
              senderDeviceId: n.senderDeviceId || 'remote-device',
              approximateDistanceKm: n.approximateDistanceKm ?? null,
              tierRadiusKm: n.tierRadiusKm,
              tierIndex: n.tierIndex,
              responseTimeoutSec: timeoutSec,
              expiresAtResponseMs: Date.now() + timeoutSec * 1000,
              createdAtClientMs: n.createdAtClientMs || Date.now(),
              receivedAtMs: Date.now(),
              voiceAudioId: n.voiceAudioId,
              voiceDurationSec: n.voiceDurationSec,
              voiceDownloadUrl: n.voiceDownloadUrl,
              outcome: 'PENDING',
              read: false,
              source: 'WEBSOCKET',
              receivedFromSources: ['WEBSOCKET'],
            };
            void this.ingestIncomingNotification(item);
          } else if (msg.type === 'sos:new' && msg.alert) {
            void this.ingestRemoteAlert(msg.alert);
          } else if (msg.type === 'sos:timeout' && msg.sosId) {
            void this.handleStopNotificationEvent(msg.sosId, 'TIMED_OUT');
          } else if (msg.type === 'sos:assigned_stop' && msg.sosId) {
            void this.handleStopNotificationEvent(
              msg.sosId,
              'ASSIGNED_OTHER',
              msg.responderName,
              msg.responderId
            );
          } else if (msg.type === 'sos:escalation_update' && msg.sosId) {
            this.escalationStatusBySosId.set(msg.sosId, {
              tierIndex: msg.tierIndex ?? 0,
              tierRadiusKm: msg.tierRadiusKm ?? null,
              notifiedCount: msg.notifiedCount ?? 0,
              tiersKm: msg.tiersKm || [...DEFAULT_ESCALATION_TIERS_KM],
              exhausted: Boolean(msg.exhausted),
            });
            void this.emitState();
          } else if (msg.type === 'sos:status' && msg.sosId && msg.status) {
            const existing = this.alertsMap.get(msg.sosId);
            if (existing) {
              const updated: SosAlertRecord = {
                ...existing,
                status: msg.status,
                responderId: msg.responderId || existing.responderId,
                responderName: msg.responderName || existing.responderName,
                acceptedAtClientMs:
                  msg.acceptedAtClientMs || existing.acceptedAtClientMs,
                completedAtClientMs:
                  msg.completedAtClientMs || existing.completedAtClientMs,
                cancelledAtClientMs:
                  msg.cancelledAtClientMs || existing.cancelledAtClientMs,
              };
              void this.ingestRemoteAlert(updated);
            } else if (
              msg.status === 'ACCEPTED' ||
              msg.status === 'COMPLETED' ||
              msg.status === 'CANCELLED'
            ) {
              const mapped: NotificationOutcome =
                msg.status === 'ACCEPTED'
                  ? 'ASSIGNED_OTHER'
                  : msg.status === 'COMPLETED'
                  ? 'COMPLETED'
                  : 'CANCELLED';
              void this.handleStopNotificationEvent(
                msg.sosId,
                mapped,
                msg.responderName,
                msg.responderId
              );
            }
          } else if (msg.type === 'sos:reset_all') {
            void this.resetAllCases({ includeRemoteFirestore: false, skipBackendReset: true });
          } else if (
            msg.type === 'sos:receipt' &&
            (msg as { receipt?: MessageReceiptRecord }).receipt
          ) {
            const receipt = (msg as { receipt: MessageReceiptRecord }).receipt;
            this.receiptsMap.set(receipt.receiptId, receipt);
            void offlineStore.saveReceipt(receipt);
            const targetAlert = this.alertsMap.get(receipt.sosId);
            if (targetAlert && receipt.status === 'CONFIRMED_RECEIVED') {
              const confirmedCount = Array.from(this.receiptsMap.values()).filter(
                (r) => r.sosId === receipt.sosId && r.status === 'CONFIRMED_RECEIVED'
              ).length;
              const updatedAlert = {
                ...targetAlert,
                deliveryConfirmedCount: Math.max(
                  confirmedCount,
                  (targetAlert.deliveryConfirmedCount ?? 0) + 1
                ),
              };
              this.alertsMap.set(targetAlert.sosId, updatedAlert);
              void offlineStore.saveAlert(updatedAlert);
            }
            void this.emitState();
          }
        } catch {
          // Ignore malformed WS message
        }
      };

      ws.onclose = () => {
        this.backendDiagnostics.wsConnected = false;
        this.ws = null;
        void this.emitState();
        if (this.currentUser?.emailVerified && navigator.onLine) {
          this.wsReconnectTimer = setTimeout(() => {
            void this.connectBackendWebSocket();
          }, 4000);
        }
      };
    } catch (err) {
      this.backendDiagnostics.lastError =
        err instanceof Error ? err.message : 'WebSocket connection failed';
      void this.emitState();
    }
  }

  private async ingestRemoteAlert(remote: SosAlertRecord): Promise<void> {
    const existingLocal = this.alertsMap.get(remote.sosId);
    const merged = reconcileRecords(existingLocal, remote);
    if (merged.voiceAudioId && !merged.voiceLocalReady) {
      const localAudio = await offlineStore.getVoiceBlob(merged.voiceAudioId);
      if (localAudio) {
        merged.voiceLocalReady = true;
      }
    }
    this.alertsMap.set(merged.sosId, merged);
    await offlineStore.saveAlert(merged);

    const isSameDevice = merged.deviceId === this.deviceId;
    const isOwnSender =
      isSameDevice ||
      (Boolean(this.currentUser?.uid) &&
        merged.senderId === this.currentUser?.uid);

    if (merged.status === 'PENDING' && !isSameDevice) {
      await this.evaluateAndNotifyIncoming(merged, 'FIRESTORE');
    } else if (merged.status === 'ACCEPTED') {
      notificationService.notifySosAccepted(merged, isOwnSender);
      const acceptedByMe =
        Boolean(this.currentUser?.uid && merged.responderId === this.currentUser.uid) ||
        merged.responderId === `offline-${this.deviceId}`;
      const existingNotif = this.notificationsMap.get(merged.sosId);
      if (existingNotif) {
        const nextOutcome: NotificationOutcome = acceptedByMe
          ? 'ACCEPTED_SELF'
          : 'ASSIGNED_OTHER';
        if (existingNotif.outcome !== nextOutcome) {
          const updatedNotif: NotificationInboxItem = {
            ...existingNotif,
            outcome: nextOutcome,
            assignedResponderName: merged.responderName,
          };
          this.notificationsMap.set(merged.sosId, updatedNotif);
          await offlineStore.saveNotification(updatedNotif);
        }
      }
      if (existingLocal && existingLocal.status === 'PENDING') {
        void this.broadcastControlPacket('SOS_ACCEPT', merged);
      }
    } else if (merged.status === 'COMPLETED') {
      notificationService.notifySosCompleted(merged, isOwnSender);
      const existingNotif = this.notificationsMap.get(merged.sosId);
      if (existingNotif && existingNotif.outcome !== 'COMPLETED') {
        const updatedNotif = { ...existingNotif, outcome: 'COMPLETED' as const };
        this.notificationsMap.set(merged.sosId, updatedNotif);
        await offlineStore.saveNotification(updatedNotif);
      }
      if (existingLocal && existingLocal.status !== 'COMPLETED') {
        void this.broadcastControlPacket('SOS_COMPLETE', merged);
      }
    } else if (merged.status === 'CANCELLED') {
      notificationService.notifySosCancelled(merged);
      const existingNotif = this.notificationsMap.get(merged.sosId);
      if (existingNotif && existingNotif.outcome !== 'CANCELLED') {
        const updatedNotif = { ...existingNotif, outcome: 'CANCELLED' as const };
        this.notificationsMap.set(merged.sosId, updatedNotif);
        await offlineStore.saveNotification(updatedNotif);
      }
      if (existingLocal && existingLocal.status === 'PENDING') {
        void this.broadcastControlPacket('SOS_CANCEL', merged);
      }
    }
    await this.emitState();
  }

  async registerDeviceWithBackend(profile: UserDeviceProfile): Promise<void> {
    const idToken = await getFirebaseIdToken();
    if (!idToken) return;

    try {
      const res = await fetch('/api/devices/register', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          deviceId: profile.deviceId,
          displayName: profile.displayName,
          latitude: profile.lastKnownLat,
          longitude: profile.lastKnownLng,
          accuracyMeters: profile.locationAccuracyM,
          alertRadiusKm: profile.alertRadiusKm,
          notificationsEnabled: profile.notificationsEnabled,
          fcmToken: profile.fcmToken,
          batteryLevel:
            typeof profile.batteryLevel === 'number' ? profile.batteryLevel : null,
          isCharging:
            typeof profile.isCharging === 'boolean' ? profile.isCharging : null,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          registeredDevicesCount?: number;
          activeWebSocketsCount?: number;
        };
        this.backendDiagnostics.registeredDevicesCount =
          data.registeredDevicesCount ?? 1;
        this.backendDiagnostics.connectedWebSocketsCount =
          data.activeWebSocketsCount ?? 0;
        this.backendDiagnostics.lastError = null;
        void this.refreshDeviceStatus();
      } else {
        const errBody = await res.text();
        this.backendDiagnostics.lastError = `Device registration HTTP ${res.status}: ${errBody}`;
      }
    } catch (err) {
      this.backendDiagnostics.lastError =
        err instanceof Error ? err.message : 'Backend registration failed';
    }
    await this.emitState();
  }

  async upsertUserProfile(profile: UserDeviceProfile): Promise<void> {
    const run = this.profileUpsertQueue.then(() =>
      this.performUpsertUserProfile(profile)
    );
    this.profileUpsertQueue = run.catch(() => undefined);
    return run;
  }

  private async performUpsertUserProfile(profile: UserDeviceProfile): Promise<void> {
    if (!this.currentUser || !this.currentUser.emailVerified) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;

    const uid = sanitizeId(this.currentUser.uid);
    const path = `${USERS_COLLECTION}/${uid}`;
    try {
      const ref = doc(db, USERS_COLLECTION, uid);
      const rawEmail = (
        profile.email ||
        this.currentUser.email ||
        'user@fieldlink.local'
      )
        .trim()
        .slice(0, 200);
      const safeEmail = rawEmail.length >= 3 ? rawEmail : 'user@fieldlink.local';
      const rawRadius = Number(profile.alertRadiusKm);
      const safeRadius = Number.isFinite(rawRadius)
        ? Math.max(1, Math.min(500, rawRadius))
        : 25;

      const basePayload: Record<string, unknown> = {
        uid,
        displayName: sanitizeDisplayName(
          profile.displayName || this.currentUser.displayName || 'Responder'
        ),
        email: safeEmail,
        deviceId: sanitizeId(profile.deviceId || this.deviceId),
        alertRadiusKm: safeRadius,
        notificationsEnabled: Boolean(profile.notificationsEnabled),
        updatedAt: serverTimestamp(),
      };

      if (
        typeof profile.lastKnownLat === 'number' &&
        Number.isFinite(profile.lastKnownLat) &&
        profile.lastKnownLat >= -90 &&
        profile.lastKnownLat <= 90
      ) {
        basePayload.lastKnownLat = profile.lastKnownLat;
      }
      if (
        typeof profile.lastKnownLng === 'number' &&
        Number.isFinite(profile.lastKnownLng) &&
        profile.lastKnownLng >= -180 &&
        profile.lastKnownLng <= 180
      ) {
        basePayload.lastKnownLng = profile.lastKnownLng;
      }
      if (
        typeof profile.lastKnownLat === 'number' &&
        Number.isFinite(profile.lastKnownLat) &&
        typeof profile.lastKnownLng === 'number' &&
        Number.isFinite(profile.lastKnownLng)
      ) {
        basePayload.geohash = encodeGeohash(profile.lastKnownLat, profile.lastKnownLng, 7);
      }
      basePayload.lastActiveAtMs = Date.now();
      if (
        typeof profile.locationAccuracyM === 'number' &&
        Number.isFinite(profile.locationAccuracyM)
      ) {
        basePayload.locationAccuracyM = Math.max(
          0,
          Math.min(100000, profile.locationAccuracyM)
        );
      }

      let persistedFcmToken = profile.fcmToken?.trim() || undefined;

      await runTransaction(db, async (tx) => {
        const existingSnap = await tx.get(ref);
        if (!existingSnap.exists()) {
          const createPayload: Record<string, unknown> = {
            ...basePayload,
            createdAt: serverTimestamp(),
          };
          if (persistedFcmToken) {
            createPayload.fcmToken = persistedFcmToken.slice(0, 512);
          }
          tx.set(ref, createPayload);
          return;
        }

        const existingData = existingSnap.data() as Record<string, unknown>;
        const existingToken =
          typeof existingData.fcmToken === 'string' && existingData.fcmToken.trim()
            ? existingData.fcmToken.trim()
            : undefined;
        persistedFcmToken = persistedFcmToken || existingToken;

        const existingCreatedAt = existingData.createdAt;
        const hasValidCreatedAt =
          existingCreatedAt instanceof Timestamp ||
          (typeof existingCreatedAt === 'object' &&
            existingCreatedAt !== null &&
            'toMillis' in existingCreatedAt);

        const nextPayload: Record<string, unknown> = {
          ...basePayload,
          createdAt: hasValidCreatedAt ? existingCreatedAt : serverTimestamp(),
        };
        if (persistedFcmToken) {
          nextPayload.fcmToken = persistedFcmToken.slice(0, 512);
        }

        tx.set(ref, nextPayload, { merge: false });
      });

      this.firestoreReachable = true;
      if (persistedFcmToken) {
        this.fcmTokenStatus = 'REGISTERED';
        this.fcmTokenPreview = `${persistedFcmToken.slice(0, 12)}...${persistedFcmToken.slice(-6)}`;
      }

      // Mirror non-PII device proximity record into /devices/{deviceId}
      const cleanDeviceId = sanitizeId(profile.deviceId || this.deviceId);
      const devRef = doc(db, DEVICES_COLLECTION, cleanDeviceId);
      const meshStatus = meshTransport.getStatus();
      void getDoc(devRef)
        .then((devSnap) => {
          if (devSnap.exists() && devSnap.data()?.ownerUid !== uid) {
            return;
          }
          return setDoc(devRef, {
            deviceId: cleanDeviceId,
            ownerUid: uid,
            displayName: sanitizeDisplayName(
              profile.displayName || this.currentUser?.displayName || 'Responder'
            ),
            ...(typeof basePayload.geohash === 'string' ? { geohash: basePayload.geohash } : {}),
            nearbyRadiusKm: Math.max(0.5, Math.min(500, safeRadius)),
            consentNotifications: Boolean(profile.notificationsEnabled),
            ...(typeof meshStatus.bluetoothEnabled === 'boolean'
              ? { bluetoothEnabled: meshStatus.bluetoothEnabled }
              : {}),
            lastActiveAtMs: Date.now(),
            updatedAt: serverTimestamp(),
          });
        })
        .catch(() => {
          // Non-fatal if device ID was previously claimed by another account
        });

      await this.registerDeviceWithBackend({
        ...profile,
        uid,
        fcmToken: persistedFcmToken,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('client is offline') || msg.includes('Failed to get document')) {
        this.firestoreReachable = false;
        return;
      }
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  private attachFirestoreListener(): void {
    if (this.firestoreUnsub) {
      this.firestoreUnsub();
      this.firestoreUnsub = null;
    }
    const q = query(
      collection(db, SOS_COLLECTION),
      where('broadcastToResponders', '==', true),
      limit(150)
    );

    this.firestoreUnsub = onSnapshot(
      q,
      (snapshot) => {
        this.firestoreReachable = true;
        void (async () => {
          let removedAny = false;
          for (const change of snapshot.docChanges()) {
            if (change.type === 'removed') {
              const removedId = change.doc.id;
              const local = this.alertsMap.get(removedId);
              if (local && !local.pendingCreateSync) {
                this.alertsMap.delete(removedId);
                this.notificationsMap.delete(removedId);
                this.escalationStatusBySosId.delete(removedId);
                await offlineStore.deleteAlert(removedId);
                removedAny = true;
              }
              continue;
            }
            const remote = docToSosRecord(change.doc.data() as Record<string, unknown>);
            await this.ingestRemoteAlert(remote);
          }
          if (removedAny) {
            await this.emitState();
          }
        })();
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, SOS_COLLECTION);
      }
    );
  }

  async resetAllCases(options?: {
    includeRemoteFirestore?: boolean;
    skipBackendReset?: boolean;
  }): Promise<{ clearedLocal: number; clearedRemote: number }> {
    let clearedLocal = 0;
    for (const [sosId, alert] of this.alertsMap.entries()) {
      if (alert.status === 'PENDING' || alert.status === 'ACCEPTED') {
        continue;
      }
      this.alertsMap.delete(sosId);
      this.notificationsMap.delete(sosId);
      this.escalationStatusBySosId.delete(sosId);
      await offlineStore.deleteAlert(sosId);
      clearedLocal++;
    }

    let clearedRemote = 0;
    const idToken = !options?.skipBackendReset ? await getFirebaseIdToken() : null;
    if (idToken && typeof fetch !== 'undefined') {
      try {
        await fetch('/api/sos/reset', {
          method: 'POST',
          headers: { Authorization: `Bearer ${idToken}` },
        });
      } catch {
        // Offline or unreachable
      }
    }

    if (
      options?.includeRemoteFirestore &&
      this.currentUser?.emailVerified &&
      typeof navigator !== 'undefined' &&
      navigator.onLine
    ) {
      try {
        const snap = await getDocs(
          query(
            collection(db, SOS_COLLECTION),
            where('broadcastToResponders', '==', true),
            limit(150)
          )
        );
        for (const docSnap of snap.docs) {
          const data = docSnap.data() as { status?: string };
          if (data.status === 'PENDING' || data.status === 'ACCEPTED') {
            continue;
          }
          try {
            await deleteDoc(doc(db, SOS_COLLECTION, docSnap.id));
            clearedRemote++;
          } catch {
            // Non-admin accounts only clear local view per firestore.rules
          }
        }
      } catch {
        // Ignore query error if offline
      }
    }

    await this.emitState();
    return { clearedLocal, clearedRemote };
  }

  private async evaluateAndNotifyIncoming(
    alert: SosAlertRecord,
    source: NotificationInboxItem['source'] = 'FIRESTORE'
  ): Promise<void> {
    if (Date.now() > alert.expiresAtMs || alert.status !== 'PENDING') return;

    const existingNotif = this.notificationsMap.get(alert.sosId);
    if (existingNotif) {
      // Cross-transport deduplication: record source provenance silently without firing a duplicate notification
      const prevSources = existingNotif.receivedFromSources || [existingNotif.source];
      if (!prevSources.includes(source)) {
        const updated = {
          ...existingNotif,
          receivedFromSources: [...prevSources, source],
        };
        this.notificationsMap.set(alert.sosId, updated);
        await offlineStore.saveNotification(updated);
      }
      return;
    }

    const radiusKm = this.currentProfile?.alertRadiusKm ?? DEFAULT_NEARBY_RADIUS_KM;
    let distanceKm: number | null = null;
    if (
      this.currentFix &&
      Number.isFinite(alert.latitude) &&
      Number.isFinite(alert.longitude)
    ) {
      distanceKm = calculateHaversineKm(
        this.currentFix.latitude,
        this.currentFix.longitude,
        alert.latitude,
        alert.longitude
      );
      if (radiusKm < 500 && distanceKm > radiusKm) {
        return; // Outside user's configured nearby alert radius
      }
    }

    const approxDist =
      distanceKm !== null && Number.isFinite(distanceKm)
        ? Math.max(0.1, Math.round(distanceKm * 10) / 10)
        : null;
    const timeoutSec = alert.responseTimeoutSec ?? DEFAULT_RESPONSE_TIMEOUT_SEC;

    const item: NotificationInboxItem = {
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
      tierRadiusKm: alert.escalationTiersKm?.[0] ?? 1,
      tierIndex: 0,
      responseTimeoutSec: timeoutSec,
      expiresAtResponseMs: Date.now() + timeoutSec * 1000,
      createdAtClientMs: alert.createdAtClientMs,
      receivedAtMs: Date.now(),
      voiceAudioId: alert.voiceAudioId,
      voiceDurationSec: alert.voiceDurationSec,
      voiceDownloadUrl: alert.voiceDownloadUrl,
      outcome: 'PENDING',
      read: false,
      source,
      receivedFromSources: [source],
    };

    const locationLine =
      Number.isFinite(alert.latitude) &&
      Number.isFinite(alert.longitude) &&
      source === 'MESH'
        ? `${alert.latitude.toFixed(5)}, ${alert.longitude.toFixed(5)} (Open GPS location)`
        : 'Open GPS location (Unlocks on ACCEPT SOS)';

    this.totalSosReceivedCount++;
    this.notificationsMap.set(alert.sosId, item);
    await offlineStore.saveNotification(item);

    const notificationsEnabled = this.currentProfile?.notificationsEnabled ?? true;
    notificationService.notifyFromInboxItem(item, notificationsEnabled, locationLine);
  }

  private async mirrorCreateToSosCases(
    sosId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    if (!this.currentUser?.emailVerified) return;
    try {
      const ref = doc(db, SOS_CASES_COLLECTION, sosId);
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        await setDoc(ref, payload);
      }
    } catch {
      // Non-fatal mirror write
    }
  }

  private async mirrorStatusToSosCases(
    sosId: string,
    updateFields: Record<string, unknown>
  ): Promise<void> {
    if (!this.currentUser?.emailVerified) return;
    try {
      const ref = doc(db, SOS_CASES_COLLECTION, sosId);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        await updateDoc(ref, updateFields);
      }
    } catch {
      // Non-fatal mirror write
    }
  }

  private async triggerBackendSosNotify(record: SosAlertRecord): Promise<void> {
    const idToken = await getFirebaseIdToken();
    if (!idToken) return;

    try {
      const res = await fetch('/api/sos/notify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          sosId: record.sosId,
          deviceId: record.deviceId,
          senderName: record.senderName,
          message: record.message,
          emergencyType: record.emergencyType,
          peopleCount: record.peopleCount,
          latitude: record.latitude,
          longitude: record.longitude,
          accuracyMeters: record.accuracyMeters,
          nearbyRadiusKm: record.nearbyRadiusKm ?? DEFAULT_NEARBY_RADIUS_KM,
          createdAtClientMs: record.createdAtClientMs,
          expiresAtMs: record.expiresAtMs,
          escalationTiersKm: record.escalationTiersKm,
          responseTimeoutSec: record.responseTimeoutSec,
          voiceAudioId: record.voiceAudioId,
          voiceMimeType: record.voiceMimeType,
          voiceDurationSec: record.voiceDurationSec,
          voiceSizeBytes: record.voiceSizeBytes,
          voiceStoragePath: record.voiceStoragePath,
          voiceDownloadUrl: record.voiceDownloadUrl,
          voiceUploadProvider: record.voiceUploadProvider,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          eligibleDevicesCount?: number;
          wsDeliveredCount?: number;
          fcmDeliveredCount?: number;
          fcmError?: string | null;
          tierRadiusKm?: number | null;
          tiersKm?: number[];
        };
        this.escalationStatusBySosId.set(record.sosId, {
          tierIndex: 0,
          tierRadiusKm: data.tierRadiusKm ?? null,
          notifiedCount: data.eligibleDevicesCount ?? 0,
          tiersKm: data.tiersKm || record.escalationTiersKm || [...DEFAULT_ESCALATION_TIERS_KM],
          exhausted: (data.eligibleDevicesCount ?? 0) === 0,
        });
        const confirmedPushes =
          (data.fcmDeliveredCount ?? 0) + (data.wsDeliveredCount ?? 0);
        if (confirmedPushes > 0) {
          this.confirmedNotificationDeliveries += confirmedPushes;
          const liveAlert = this.alertsMap.get(record.sosId);
          if (liveAlert) {
            const updatedAlert: SosAlertRecord = {
              ...liveAlert,
              deliveryConfirmedCount:
                (liveAlert.deliveryConfirmedCount ?? 0) + confirmedPushes,
            };
            this.alertsMap.set(record.sosId, updatedAlert);
            await offlineStore.saveAlert(updatedAlert);
          }
        }
        if (data.fcmError) {
          this.connectionFailedCount++;
          this.lastConnectionError = data.fcmError;
        }
        this.backendDiagnostics.lastNotifySummary = `Tier ${
          data.tierRadiusKm ?? 'all'
        } km matched ${data.eligibleDevicesCount ?? 0} device(s): ${
          data.wsDeliveredCount ?? 0
        } via WebSocket, ${data.fcmDeliveredCount ?? 0} via FCM${
          data.fcmError ? ` (${data.fcmError})` : ''
        }`;
        this.backendDiagnostics.lastError = data.fcmError || null;
      } else {
        const text = await res.text();
        const errMsg = `Backend notify error ${res.status}: ${text}`;
        this.connectionFailedCount++;
        this.lastConnectionError = errMsg;
        this.backendDiagnostics.lastError = errMsg;
      }
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : 'Backend notify request failed';
      this.connectionFailedCount++;
      this.lastConnectionError = errMsg;
      this.backendDiagnostics.lastError = errMsg;
    }
    await this.emitState();
  }

  private async triggerBackendStatusBroadcast(record: SosAlertRecord): Promise<void> {
    const idToken = await getFirebaseIdToken();
    if (!idToken) return;

    try {
      await fetch('/api/sos/status', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          sosId: record.sosId,
          status: record.status,
          responderId: record.responderId,
          responderName: record.responderName,
          acceptedAtClientMs: record.acceptedAtClientMs,
          completedAtClientMs: record.completedAtClientMs,
          cancelledAtClientMs: record.cancelledAtClientMs,
        }),
      });
    } catch {
      // Non-fatal if offline
    }
  }

  private async uploadVoiceWithRetry(params: {
    sosId: string;
    audioId: string;
    blob: Blob;
    mimeType: string;
  }): Promise<{
    storagePath: string;
    downloadUrl: string;
    provider: VoiceUploadProvider;
  }> {
    const ext = extensionForAudioMime(params.mimeType);
    let lastStorageError: unknown = null;

    // 1. Primary path: Firebase Storage (with 1 automatic retry)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await uploadVoiceToFirebaseStorage({
          sosId: params.sosId,
          audioId: params.audioId,
          blob: params.blob,
          mimeType: params.mimeType,
          extension: ext,
          timeoutMs: 8000,
        });
        return {
          storagePath: res.storagePath,
          downloadUrl: res.downloadUrl,
          provider: 'FIREBASE_STORAGE',
        };
      } catch (err) {
        lastStorageError = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    }

    // 2. Fallback path: Authenticated Backend Relay (/api/sos/:sosId/audio)
    const idToken = await getFirebaseIdToken();
    if (idToken) {
      const arrayBuf = await params.blob.arrayBuffer();
      const res = await fetch(`/api/sos/${encodeURIComponent(params.sosId)}/audio`, {
        method: 'POST',
        headers: {
          'Content-Type': params.mimeType || 'audio/webm',
          'X-Audio-Id': params.audioId,
          Authorization: `Bearer ${idToken}`,
        },
        body: arrayBuf,
      });
      if (res.ok) {
        const data = (await res.json()) as {
          storagePath: string;
          downloadUrl: string;
        };
        return {
          storagePath: data.storagePath,
          downloadUrl: data.downloadUrl,
          provider: 'BACKEND_RELAY',
        };
      }
    }

    throw lastStorageError instanceof Error
      ? lastStorageError
      : new Error('Voice audio cloud upload failed.');
  }

  async ensureVoiceAudioBlob(alert: SosAlertRecord): Promise<Blob | null> {
    if (!alert.voiceAudioId) return null;

    const cached = await offlineStore.getVoiceBlob(alert.voiceAudioId);
    if (cached) {
      return new Blob([cached.data], { type: cached.mimeType || 'audio/webm' });
    }

    if (!alert.voiceDownloadUrl) {
      return null;
    }

    const headers: Record<string, string> = {};
    if (alert.voiceDownloadUrl.startsWith('/api/')) {
      const idToken = await getFirebaseIdToken();
      if (!idToken) {
        throw new Error('Sign in to download remote voice audio.');
      }
      headers.Authorization = `Bearer ${idToken}`;
    }

    const res = await fetch(alert.voiceDownloadUrl, { headers });
    if (!res.ok) {
      throw new Error(`Failed to fetch voice audio (HTTP ${res.status}).`);
    }

    const buf = await res.arrayBuffer();
    const mimeType =
      alert.voiceMimeType || res.headers.get('content-type') || 'audio/webm';
    await offlineStore.saveVoiceBlob({
      audioId: alert.voiceAudioId,
      sosId: alert.sosId,
      mimeType,
      durationSec: alert.voiceDurationSec ?? 0,
      sizeBytes: buf.byteLength,
      data: buf,
      createdAtMs: Date.now(),
    });

    const latest = this.alertsMap.get(alert.sosId);
    if (latest) {
      const updated = { ...latest, voiceLocalReady: true };
      this.alertsMap.set(updated.sosId, updated);
      await offlineStore.saveAlert(updated);
      await this.emitState();
    }

    return new Blob([buf], { type: mimeType });
  }

  async retryVoiceUpload(sosId: string): Promise<{ ok: boolean; error?: string }> {
    const existing = this.alertsMap.get(sosId);
    if (!existing || !existing.voiceAudioId) {
      return { ok: false, error: 'Voice attachment not found.' };
    }
    if (!this.currentUser?.emailVerified) {
      return {
        ok: false,
        error: 'Sign in with a verified Google account to upload voice audio.',
      };
    }

    const blobRec = await offlineStore.getVoiceBlob(existing.voiceAudioId);
    if (!blobRec) {
      return {
        ok: false,
        error: 'Local voice audio file is unavailable on this device.',
      };
    }

    const uploadingState: SosAlertRecord = {
      ...existing,
      voiceUploadState: 'UPLOADING',
      voiceUploadError: undefined,
    };
    this.alertsMap.set(sosId, uploadingState);
    await this.emitState();

    try {
      const blob = new Blob([blobRec.data], { type: blobRec.mimeType });
      const uploadRes = await this.uploadVoiceWithRetry({
        sosId,
        audioId: existing.voiceAudioId,
        blob,
        mimeType: blobRec.mimeType,
      });

      const ref = doc(db, SOS_COLLECTION, sosId);
      const snap = await getDocFromServer(ref).catch(() => getDoc(ref));
      const snapData = snap.exists() ? (snap.data() as Record<string, unknown>) : null;
      if (
        snapData &&
        snapData.status !== 'COMPLETED' &&
        snapData.status !== 'CANCELLED' &&
        Boolean(snapData.voiceAudioId) &&
        (snapData.senderId === this.currentUser.uid ||
          snapData.syncedByUid === this.currentUser.uid)
      ) {
        await updateDoc(ref, {
          voiceStoragePath: uploadRes.storagePath.slice(0, 300),
          voiceDownloadUrl: uploadRes.downloadUrl.slice(0, 1000),
          voiceUploadProvider: uploadRes.provider,
          updatedAt: serverTimestamp(),
        });
      }

      const uploadedRecord: SosAlertRecord = {
        ...existing,
        voiceStoragePath: uploadRes.storagePath,
        voiceDownloadUrl: uploadRes.downloadUrl,
        voiceUploadProvider: uploadRes.provider,
        voiceUploadState: 'UPLOADED',
        voicePendingUpload: false,
        voiceUploadError: undefined,
      };
      this.alertsMap.set(sosId, uploadedRecord);
      await offlineStore.saveAlert(uploadedRecord);
      await this.emitState();
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Retry upload failed.';
      const failedRecord: SosAlertRecord = {
        ...existing,
        voiceUploadState: 'FAILED',
        voiceUploadError: msg,
        voicePendingUpload: true,
      };
      this.alertsMap.set(sosId, failedRecord);
      await offlineStore.saveAlert(failedRecord);
      await this.emitState();
      return { ok: false, error: msg };
    }
  }

  private async broadcastVoiceChunks(
    record: SosAlertRecord,
    audioBuffer: ArrayBuffer,
    visitedDevices: string[] = [this.deviceId],
    hopCount = record.hopCount
  ): Promise<void> {
    if (!record.voiceAudioId) return;
    const RAW_CHUNK_SIZE = 1500;
    const totalChunks = Math.max(1, Math.ceil(audioBuffer.byteLength / RAW_CHUNK_SIZE));
    const bytes = new Uint8Array(audioBuffer);

    for (let idx = 0; idx < totalChunks; idx++) {
      const live = this.alertsMap.get(record.sosId);
      if (live && live.status !== 'PENDING') {
        break;
      }

      const slice = bytes.slice(idx * RAW_CHUNK_SIZE, (idx + 1) * RAW_CHUNK_SIZE);
      const sliceBuf = slice.buffer.slice(
        slice.byteOffset,
        slice.byteOffset + slice.byteLength
      );
      const packet: MeshPacket = {
        type: 'SOS_AUDIO_CHUNK',
        packetId: generatePacketId(`vchk-${idx}`),
        sosId: record.sosId,
        hopCount,
        maxHops: record.maxHops,
        expiresAtMs: record.expiresAtMs,
        sentAtMs: Date.now(),
        originDeviceId: record.deviceId,
        visitedDevices,
        payload: { ...record, hopCount },
        audioChunk: {
          audioId: record.voiceAudioId,
          sosId: record.sosId,
          chunkIndex: idx,
          totalChunks,
          mimeType: record.voiceMimeType || 'audio/webm',
          durationSec: record.voiceDurationSec ?? 0,
          sizeBytes: audioBuffer.byteLength,
          dataBase64: arrayBufferToBase64(sliceBuf),
        },
      };
      await meshTransport.broadcastPacket(packet);
    }

    await offlineStore.appendRelayLog({
      sosId: record.sosId,
      packetId: generatePacketId('vaud'),
      transport: 'BROADCAST_MESH',
      direction: 'OUTBOUND',
      summary: `Streamed ${totalChunks} voice audio chunk(s) (${Math.round(
        audioBuffer.byteLength / 1024
      )} KB) over local mesh.`,
      hopNumber: hopCount,
      timestampMs: Date.now(),
    });
  }

  async sendSosAlert(params: {
    message: string;
    emergencyType?: EmergencyType;
    peopleCount?: number;
    fix: GeoFix;
    senderName?: string;
    isOnline: boolean;
    escalationTiersKm?: number[];
    responseTimeoutSec?: number;
    voiceRecording?: {
      blob: Blob;
      mimeType: string;
      durationSec: number;
    } | null;
  }): Promise<SosAlertRecord> {
    const now = Date.now();
    const sosId = generateSosId();
    const senderId = sanitizeId(
      this.currentUser?.uid || `offline-${this.deviceId}`
    );
    const senderName = sanitizeDisplayName(
      params.senderName ||
        this.currentUser?.displayName ||
        this.currentProfile?.displayName ||
        `Device ${this.deviceId.slice(-6)}`
    );

    const escalationTiersKm = sanitizeEscalationTiersKm(params.escalationTiersKm);
    const responseTimeoutSec = Math.max(
      10,
      Math.min(
        300,
        Math.trunc(params.responseTimeoutSec ?? DEFAULT_RESPONSE_TIMEOUT_SEC)
      )
    );

    let voiceAudioId: string | undefined;
    let voiceArrayBuffer: ArrayBuffer | null = null;
    if (params.voiceRecording && params.voiceRecording.blob.size > 0) {
      voiceAudioId = generateAudioId();
      voiceArrayBuffer = await params.voiceRecording.blob.arrayBuffer();
      await offlineStore.saveVoiceBlob({
        audioId: voiceAudioId,
        sosId,
        mimeType: params.voiceRecording.mimeType || 'audio/webm',
        durationSec: params.voiceRecording.durationSec,
        sizeBytes: voiceArrayBuffer.byteLength,
        data: voiceArrayBuffer,
        createdAtMs: now,
      });
    }

    const sanitizedPeopleCount =
      typeof params.peopleCount === 'number' &&
      Number.isFinite(params.peopleCount) &&
      params.peopleCount >= 1
        ? Math.max(1, Math.min(500, Math.trunc(params.peopleCount)))
        : 1;

    const geohash = encodeGeohash(params.fix.latitude, params.fix.longitude, 7);

    const record: SosAlertRecord = {
      sosId,
      senderId,
      senderName,
      deviceId: this.deviceId,
      message: sanitizeSosMessage(params.message),
      emergencyType: params.emergencyType || 'Other',
      peopleCount: sanitizedPeopleCount,
      latitude: params.fix.latitude,
      longitude: params.fix.longitude,
      accuracyMeters: params.fix.accuracyMeters,
      geohash,
      nearbyRadiusKm: DEFAULT_NEARBY_RADIUS_KM,
      status: 'PENDING',
      broadcastToResponders: true,
      sourceChannel:
        params.isOnline && this.currentUser?.emailVerified
          ? 'ONLINE_FIRESTORE'
          : typeof window !== 'undefined' && window.AndroidMeshBridge?.isAvailable?.()
          ? 'OFFLINE_BRIDGE_MESH'
          : 'OFFLINE_BLE_MESH',
      hopCount: 0,
      maxHops: DEFAULT_MAX_HOPS,
      hopCountRemaining: DEFAULT_MAX_HOPS,
      createdAtClientMs: now,
      expiresAtMs: now + DEFAULT_TTL_MS,
      lockVersion: 0,
      escalationTiersKm,
      responseTimeoutSec,
      deliveryState: 'SENDING',
      ...(voiceAudioId && params.voiceRecording
        ? {
            voiceAudioId,
            voiceMimeType: params.voiceRecording.mimeType || 'audio/webm',
            voiceDurationSec: params.voiceRecording.durationSec,
            voiceSizeBytes: params.voiceRecording.blob.size,
            voiceUploadProvider: 'LOCAL_ONLY' as VoiceUploadProvider,
            voiceUploadState: params.isOnline ? 'UPLOADING' : 'QUEUED_OFFLINE',
            voicePendingUpload: true,
            voiceLocalReady: true,
          }
        : {
            voiceUploadState: 'NONE',
          }),
    };

    this.totalSosSentCount++;
    this.alertsMap.set(record.sosId, record);
    await offlineStore.saveAlert(record);
    await this.emitState();

    const onlineCapable =
      params.isOnline && Boolean(this.currentUser && this.currentUser.emailVerified);
    // Broadcast via Nearby Connections / BLE / Broadcast mesh regardless of online state
    // so both FCM + Nearby operate concurrently when both are available (receivers deduplicate by sosId).
    const meshTransports = await this.broadcastControlPacket('SOS_ALERT', record);
    if (voiceArrayBuffer && record.voiceAudioId) {
      await this.broadcastVoiceChunks(record, voiceArrayBuffer);
    }

    const hasNearbyPeerTransport =
      meshTransports.includes('NEARBY_CONNECTIONS') ||
      meshTransports.includes('BLE_GATT') ||
      meshTransports.includes('WIFI_DIRECT') ||
      meshTransports.includes('BROADCAST_MESH');

    const computedDeliveryMode: SosAlertRecord['deliveryMode'] =
      onlineCapable && hasNearbyPeerTransport
        ? 'DUAL_ONLINE_AND_NEARBY'
        : onlineCapable
        ? 'FCM_ONLINE'
        : 'NEARBY_OFFLINE';

    if (onlineCapable && this.currentUser) {
      let preparedRecord: SosAlertRecord = {
        ...record,
        deliveryMode: computedDeliveryMode,
      };

      if (voiceAudioId && params.voiceRecording) {
        try {
          const uploadRes = await this.uploadVoiceWithRetry({
            sosId: record.sosId,
            audioId: voiceAudioId,
            blob: params.voiceRecording.blob,
            mimeType: params.voiceRecording.mimeType,
          });
          preparedRecord = {
            ...preparedRecord,
            voiceStoragePath: uploadRes.storagePath,
            voiceDownloadUrl: uploadRes.downloadUrl,
            voiceUploadProvider: uploadRes.provider,
            voiceUploadState: 'UPLOADED',
            voicePendingUpload: false,
            voiceUploadError: undefined,
          };
        } catch (err) {
          const uploadErrMsg =
            err instanceof Error ? err.message : 'Voice upload failed.';
          preparedRecord = {
            ...preparedRecord,
            voiceUploadState: 'FAILED',
            voiceUploadError: uploadErrMsg,
            voicePendingUpload: true,
          };
        }
      }

      const path = `${SOS_COLLECTION}/${preparedRecord.sosId}`;
      try {
        const firestorePayload = buildFirestoreCreatePayload(
          preparedRecord,
          this.currentUser.uid
        );
        await setDoc(doc(db, SOS_COLLECTION, preparedRecord.sosId), firestorePayload);
        this.firestoreReachable = true;
        this.lastSyncAtMs = Date.now();
        void this.mirrorCreateToSosCases(preparedRecord.sosId, firestorePayload);

        const delivered: SosAlertRecord = {
          ...preparedRecord,
          deliveryState: 'DELIVERED_ONLINE',
          deliveryMode: computedDeliveryMode,
          pendingCreateSync: false,
        };
        this.alertsMap.set(delivered.sosId, delivered);
        await offlineStore.saveAlert(delivered);
        await offlineStore.appendRelayLog({
          sosId: delivered.sosId,
          packetId: generatePacketId('fs'),
          transport: 'FIRESTORE_SYNC',
          direction: 'OUTBOUND',
          summary: delivered.voiceAudioId
            ? `Dispatched ${computedDeliveryMode} SOS + voice attachment (${delivered.voiceUploadState}).`
            : `Dispatched ${computedDeliveryMode} (${escalationTiersKm.join(' -> ')} km tiers).`,
          hopNumber: 0,
          timestampMs: Date.now(),
        });

        await this.triggerBackendSosNotify(delivered);
        await this.emitState();
        return delivered;
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        this.connectionFailedCount++;
        this.lastConnectionError = errMsg;
        if (errMsg.includes('permission') || errMsg.includes('PERMISSION_DENIED')) {
          handleFirestoreError(error, OperationType.CREATE, path);
        }
        console.warn('Firestore send failed, falling back to offline Nearby/mesh:', errMsg);
      }
    }

    const offlineFailureReason =
      !params.isOnline && meshTransports.length === 0
        ? 'Offline and no nearby device connected yet. Waiting for nearby device or internet sync.'
        : undefined;
    if (offlineFailureReason) {
      this.lastConnectionError = offlineFailureReason;
    }

    const offlineRecord: SosAlertRecord = {
      ...record,
      deliveryMode: 'NEARBY_OFFLINE',
      deliveryState: meshTransports.length > 0 ? 'RELAYED_MESH' : 'QUEUED_OFFLINE',
      pendingCreateSync: true,
      voiceUploadState: voiceAudioId ? 'QUEUED_OFFLINE' : 'NONE',
      ...(offlineFailureReason ? { deliveryFailureReason: offlineFailureReason } : {}),
    };
    this.alertsMap.set(offlineRecord.sosId, offlineRecord);
    await offlineStore.saveAlert(offlineRecord);
    await offlineStore.enqueueSync({
      sosId: offlineRecord.sosId,
      action: 'CREATE',
      record: offlineRecord,
      queuedAtMs: Date.now(),
    });
    await this.emitState();
    return offlineRecord;
  }

  async acceptSosAlert(params: {
    sosId: string;
    responderName?: string;
    isOnline: boolean;
  }): Promise<{ ok: boolean; record?: SosAlertRecord; error?: string }> {
    let existing = this.alertsMap.get(params.sosId);
    const existingNotif = this.notificationsMap.get(params.sosId);
    if (existing && existing.status !== 'PENDING') {
      return {
        ok: false,
        error: `SOS already ${existing.status.toLowerCase()} by ${
          existing.responderName || 'another responder'
        }.`,
      };
    }

    const responderId = sanitizeId(
      this.currentUser?.uid || `offline-${this.deviceId}`
    );
    const responderName = sanitizeDisplayName(
      params.responderName ||
        this.currentUser?.displayName ||
        this.currentProfile?.displayName ||
        `Responder ${this.deviceId.slice(-6)}`
    );
    const acceptedAtClientMs = Date.now();

    if (params.isOnline && this.currentUser && this.currentUser.emailVerified) {
      // 1. Atomic claim check via backend escalation coordinator (stops escalation timers & notifies Person A + stops other responders + reveals exact GPS)
      let backendAlert: SosAlertRecord | null = null;
      const idToken = await getFirebaseIdToken();
      if (idToken) {
        try {
          const acceptRes = await fetch(
            `/api/sos/${encodeURIComponent(params.sosId)}/accept`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${idToken}`,
              },
              body: JSON.stringify({
                deviceId: this.deviceId,
                responderName,
              }),
            }
          );
          if (acceptRes.status === 409) {
            const errJson = (await acceptRes.json()) as {
              error?: string;
              responderName?: string;
            };
            await this.handleStopNotificationEvent(
              params.sosId,
              'ASSIGNED_OTHER',
              errJson.responderName
            );
            return {
              ok: false,
              error: errJson.error || 'SOS was already accepted by another responder.',
            };
          }
          if (acceptRes.ok) {
            const acceptData = (await acceptRes.json()) as {
              alert?: SosAlertRecord;
            };
            if (acceptData.alert && Number.isFinite(acceptData.alert.latitude)) {
              backendAlert = acceptData.alert;
              existing = existing
                ? {
                    ...existing,
                    ...acceptData.alert,
                    latitude: acceptData.alert.latitude,
                    longitude: acceptData.alert.longitude,
                    accuracyMeters: acceptData.alert.accuracyMeters,
                  }
                : acceptData.alert;
            }
          }
        } catch {
          // Proceed with Firestore atomic transaction if backend request fails transiently
        }
      }

      if (!existing && !backendAlert) {
        // Attempt direct Firestore lookup if opened straight from push notification
        try {
          const snap = await getDoc(doc(db, SOS_COLLECTION, params.sosId));
          if (snap.exists()) {
            existing = docToSosRecord(snap.data() as Record<string, unknown>);
          }
        } catch {
          // Handled below
        }
      }

      if (!existing) {
        return { ok: false, error: 'SOS alert record not found.' };
      }

      const path = `${SOS_COLLECTION}/${params.sosId}`;
      try {
        let txResult: SosAlertRecord | null = null;
        await runTransaction(db, async (tx) => {
          const ref = doc(db, SOS_COLLECTION, params.sosId);
          const snap = await tx.get(ref);
          if (!snap.exists()) {
            const createdAccepted: SosAlertRecord = {
              ...existing!,
              status: 'ACCEPTED',
              responderId,
              responderName,
              acceptedAtClientMs,
              lockVersion: 1,
              syncedByUid: this.currentUser!.uid,
            };
            const payload = buildFirestoreCreatePayload(
              createdAccepted,
              this.currentUser!.uid
            );
            tx.set(ref, payload);
            txResult = createdAccepted;
            return;
          }

          const live = docToSosRecord(snap.data() as Record<string, unknown>);
          if (live.status !== 'PENDING') {
            throw new Error(
              `CONFLICT:Already ${live.status.toLowerCase()} by ${
                live.responderName || live.responderId || 'another responder'
              }`
            );
          }

          const nextLock = live.lockVersion + 1;
          tx.update(ref, {
            status: 'ACCEPTED',
            responderId,
            responderName,
            acceptedAtClientMs,
            acceptedAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            lockVersion: nextLock,
          });

          txResult = {
            ...live,
            status: 'ACCEPTED',
            responderId,
            responderName,
            acceptedAtClientMs,
            lockVersion: nextLock,
            deliveryState: 'DELIVERED_ONLINE',
          };
        });

        if (txResult) {
          const acceptedResult = txResult as SosAlertRecord;
          void this.mirrorStatusToSosCases(params.sosId, {
            status: 'ACCEPTED',
            responderId,
            responderName,
            acceptedAtClientMs,
            acceptedAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            lockVersion: acceptedResult.lockVersion,
          });
          notificationService.silenceSos(params.sosId);
          if (existingNotif) {
            const updatedNotif: NotificationInboxItem = {
              ...existingNotif,
              outcome: 'ACCEPTED_SELF',
              assignedResponderName: responderName,
              read: true,
            };
            this.notificationsMap.set(params.sosId, updatedNotif);
            await offlineStore.saveNotification(updatedNotif);
          }
          this.alertsMap.set(params.sosId, txResult);
          await offlineStore.saveAlert(txResult);
          await offlineStore.dequeueSync(params.sosId);
          await this.broadcastControlPacket('SOS_ACCEPT', txResult);
          await this.triggerBackendStatusBroadcast(txResult);
          await offlineStore.appendRelayLog({
            sosId: params.sosId,
            packetId: generatePacketId('ack'),
            transport: 'FIRESTORE_SYNC',
            direction: 'OUTBOUND',
            summary: `Accepted atomically by ${responderName}; stopped further alerts & revealed GPS.`,
            hopNumber: 0,
            timestampMs: Date.now(),
          });
          await this.emitState();
          return { ok: true, record: txResult };
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.startsWith('CONFLICT:')) {
          return { ok: false, error: msg.replace('CONFLICT:', '') };
        }
        if (msg.includes('permission') || msg.includes('PERMISSION_DENIED')) {
          handleFirestoreError(error, OperationType.UPDATE, path);
        }
        console.warn('Online accept failed, falling back to offline claim:', msg);
      }
    }

    if (!existing) {
      return { ok: false, error: 'SOS alert record not found.' };
    }

    const offlineAccepted: SosAlertRecord = {
      ...existing,
      status: 'ACCEPTED',
      responderId,
      responderName,
      acceptedAtClientMs,
      lockVersion: existing.lockVersion + 1,
      pendingAcceptSync: true,
      localOfflineClaimResponderId: responderId,
      localOfflineClaimResponderName: responderName,
      localOfflineClaimAtMs: acceptedAtClientMs,
      deliveryState: 'QUEUED_OFFLINE',
    };

    notificationService.silenceSos(params.sosId);
    if (existingNotif) {
      const updatedNotif: NotificationInboxItem = {
        ...existingNotif,
        outcome: 'ACCEPTED_SELF',
        assignedResponderName: responderName,
        read: true,
      };
      this.notificationsMap.set(params.sosId, updatedNotif);
      await offlineStore.saveNotification(updatedNotif);
    }
    this.alertsMap.set(params.sosId, offlineAccepted);
    await offlineStore.saveAlert(offlineAccepted);
    await offlineStore.enqueueSync({
      sosId: params.sosId,
      action: existing.pendingCreateSync ? 'CREATE' : 'ACCEPT',
      record: offlineAccepted,
      queuedAtMs: acceptedAtClientMs,
    });
    await this.broadcastControlPacket('SOS_ACCEPT', offlineAccepted);
    await this.emitState();
    return { ok: true, record: offlineAccepted };
  }

  async rejectSosAlert(params: {
    sosId: string;
    tierRadiusKm?: number;
  }): Promise<{ ok: boolean; escalated?: boolean; nextTierRadiusKm?: number | null }> {
    notificationService.silenceSos(params.sosId);
    const existingNotif =
      this.notificationsMap.get(params.sosId) ||
      (await offlineStore.getAllNotifications()).find((n) => n.sosId === params.sosId);
    const baseNotif: NotificationInboxItem = existingNotif || {
      notificationId: `notif-${params.sosId}`,
      sosId: params.sosId,
      title: 'EMERGENCY SOS ALERT',
      body: 'A person nearby needs emergency assistance.',
      description: this.alertsMap.get(params.sosId)?.message || '',
      senderName: this.alertsMap.get(params.sosId)?.senderName || 'Nearby Sender',
      senderDeviceId: this.alertsMap.get(params.sosId)?.deviceId || 'unknown',
      approximateDistanceKm: null,
      responseTimeoutSec: DEFAULT_RESPONSE_TIMEOUT_SEC,
      createdAtClientMs: this.alertsMap.get(params.sosId)?.createdAtClientMs || Date.now(),
      receivedAtMs: Date.now(),
      outcome: 'REJECTED_SELF',
      read: true,
      source: 'FIRESTORE',
    };

    const updatedNotif: NotificationInboxItem = {
      ...baseNotif,
      outcome: 'REJECTED_SELF',
      read: true,
    };
    this.notificationsMap.set(params.sosId, updatedNotif);
    await offlineStore.saveNotification(updatedNotif);
    await offlineStore.updateNotificationsBySosId(params.sosId, {
      outcome: 'REJECTED_SELF',
      read: true,
    });

    let escalated = false;
    let nextTierRadiusKm: number | null = null;

    const idToken = await getFirebaseIdToken();
    if (idToken && typeof fetch !== 'undefined') {
      try {
        const res = await fetch(
          `/api/sos/${encodeURIComponent(params.sosId)}/reject`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({ deviceId: this.deviceId }),
          }
        );
        if (res.ok) {
          const data = (await res.json()) as {
            escalated?: boolean;
            nextTierRadiusKm?: number | null;
          };
          escalated = Boolean(data.escalated);
          nextTierRadiusKm = data.nextTierRadiusKm ?? null;
        }
      } catch {
        // Offline or unreachable
      }
    }

    // Record rejection audit doc in Firestore if signed in and parent alert exists
    if (this.currentUser?.emailVerified && typeof navigator !== 'undefined' && navigator.onLine) {
      try {
        const responseId = sanitizeId(`resp-${this.currentUser.uid}-${this.deviceId}`);
        const ref = doc(db, SOS_COLLECTION, params.sosId, 'responses', responseId);
        await setDoc(ref, {
          responseId,
          sosId: sanitizeId(params.sosId),
          responderId: sanitizeId(this.currentUser.uid),
          deviceId: sanitizeId(this.deviceId),
          outcome: 'REJECTED',
          tierRadiusKm: Math.max(
            0.5,
            Math.min(500, Number(params.tierRadiusKm ?? existingNotif?.tierRadiusKm ?? 1))
          ),
          createdAtClientMs: Date.now(),
          createdAt: serverTimestamp(),
        });
      } catch {
        // Parent doc may not exist in Firestore yet if purely WS/offline
      }
    }

    await offlineStore.appendRelayLog({
      sosId: params.sosId,
      packetId: generatePacketId('rej'),
      transport: 'FIRESTORE_SYNC',
      direction: 'OUTBOUND',
      summary: `Rejected SOS locally on this device; escalated to next responders.`,
      hopNumber: 0,
      timestampMs: Date.now(),
    });

    await this.emitState();
    return { ok: true, escalated, nextTierRadiusKm };
  }

  async cancelSosAlert(params: {
    sosId: string;
    isOnline: boolean;
  }): Promise<{ ok: boolean; error?: string }> {
    const existing = this.alertsMap.get(params.sosId);
    if (!existing) {
      return { ok: false, error: 'SOS alert not found.' };
    }
    if (existing.status !== 'PENDING') {
      return { ok: false, error: 'Only pending SOS alerts can be cancelled.' };
    }
    const isSender =
      existing.deviceId === this.deviceId ||
      Boolean(this.currentUser?.uid && existing.senderId === this.currentUser.uid);
    if (!isSender) {
      return { ok: false, error: 'Only the original SOS sender can cancel this alert.' };
    }

    const cancelledAtClientMs = Date.now();
    if (params.isOnline && this.currentUser && this.currentUser.emailVerified) {
      const path = `${SOS_COLLECTION}/${params.sosId}`;
      try {
        let updated: SosAlertRecord | null = null;
        await runTransaction(db, async (tx) => {
          const ref = doc(db, SOS_COLLECTION, params.sosId);
          const snap = await tx.get(ref);
          if (!snap.exists()) {
            throw new Error('SOS document missing in Firestore.');
          }
          const live = docToSosRecord(snap.data() as Record<string, unknown>);
          if (live.status !== 'PENDING') {
            throw new Error(`Cannot cancel SOS in ${live.status} state.`);
          }
          const nextLock = live.lockVersion + 1;
          tx.update(ref, {
            status: 'CANCELLED',
            cancelledAtClientMs,
            cancelledAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            lockVersion: nextLock,
          });
          updated = {
            ...live,
            status: 'CANCELLED',
            cancelledAtClientMs,
            lockVersion: nextLock,
            deliveryState: 'DELIVERED_ONLINE',
          };
        });

        if (updated) {
          const cancelledResult = updated as SosAlertRecord;
          void this.mirrorStatusToSosCases(params.sosId, {
            status: 'CANCELLED',
            cancelledAtClientMs,
            cancelledAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            lockVersion: cancelledResult.lockVersion,
          });
          notificationService.notifySosCancelled(updated);
          this.alertsMap.set(params.sosId, updated);
          await offlineStore.saveAlert(updated);
          await this.broadcastControlPacket('SOS_CANCEL', updated);
          await this.triggerBackendStatusBroadcast(updated);
          await this.emitState();
          return { ok: true };
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes('permission') || msg.includes('PERMISSION_DENIED')) {
          handleFirestoreError(error, OperationType.UPDATE, path);
        }
        return { ok: false, error: msg };
      }
    }

    const offlineCancelled: SosAlertRecord = {
      ...existing,
      status: 'CANCELLED',
      cancelledAtClientMs,
      lockVersion: existing.lockVersion + 1,
      pendingCancelSync: true,
      deliveryState: 'QUEUED_OFFLINE',
    };
    notificationService.notifySosCancelled(offlineCancelled);
    this.alertsMap.set(params.sosId, offlineCancelled);
    await offlineStore.saveAlert(offlineCancelled);
    await offlineStore.enqueueSync({
      sosId: params.sosId,
      action: 'CANCEL',
      record: offlineCancelled,
      queuedAtMs: cancelledAtClientMs,
    });
    await this.broadcastControlPacket('SOS_CANCEL', offlineCancelled);
    await this.emitState();
    return { ok: true };
  }

  async completeSosAlert(params: {
    sosId: string;
    isOnline: boolean;
  }): Promise<{ ok: boolean; error?: string }> {
    const existing = this.alertsMap.get(params.sosId);
    if (!existing) {
      return { ok: false, error: 'SOS record not found.' };
    }
    if (existing.status !== 'ACCEPTED') {
      return {
        ok: false,
        error: 'Only accepted SOS cases can be marked completed.',
      };
    }

    const completedAtClientMs = Date.now();
    if (params.isOnline && this.currentUser && this.currentUser.emailVerified) {
      const path = `${SOS_COLLECTION}/${params.sosId}`;
      try {
        let updated: SosAlertRecord | null = null;
        await runTransaction(db, async (tx) => {
          const ref = doc(db, SOS_COLLECTION, params.sosId);
          const snap = await tx.get(ref);
          if (!snap.exists()) {
            throw new Error('SOS document missing in Firestore.');
          }
          const live = docToSosRecord(snap.data() as Record<string, unknown>);
          if (live.status !== 'ACCEPTED') {
            throw new Error(`Cannot complete SOS in ${live.status} state.`);
          }
          const nextLock = live.lockVersion + 1;
          tx.update(ref, {
            status: 'COMPLETED',
            completedAtClientMs,
            completedAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            lockVersion: nextLock,
          });
          updated = {
            ...live,
            status: 'COMPLETED',
            completedAtClientMs,
            lockVersion: nextLock,
            deliveryState: 'DELIVERED_ONLINE',
          };
        });

        if (updated) {
          const completedResult = updated as SosAlertRecord;
          void this.mirrorStatusToSosCases(params.sosId, {
            status: 'COMPLETED',
            completedAtClientMs,
            completedAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            lockVersion: completedResult.lockVersion,
          });
          notificationService.silenceSos(params.sosId);
          this.alertsMap.set(params.sosId, updated);
          await offlineStore.saveAlert(updated);
          await this.broadcastControlPacket('SOS_COMPLETE', updated);
          await this.triggerBackendStatusBroadcast(updated);
          await this.emitState();
          return { ok: true };
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes('permission') || msg.includes('PERMISSION_DENIED')) {
          handleFirestoreError(error, OperationType.UPDATE, path);
        }
        return { ok: false, error: msg };
      }
    }

    const offlineCompleted: SosAlertRecord = {
      ...existing,
      status: 'COMPLETED',
      completedAtClientMs,
      lockVersion: existing.lockVersion + 1,
      pendingCompleteSync: true,
      deliveryState: 'QUEUED_OFFLINE',
    };
    notificationService.silenceSos(params.sosId);
    this.alertsMap.set(params.sosId, offlineCompleted);
    await offlineStore.saveAlert(offlineCompleted);
    await offlineStore.enqueueSync({
      sosId: params.sosId,
      action: 'COMPLETE',
      record: offlineCompleted,
      queuedAtMs: completedAtClientMs,
    });
    await this.broadcastControlPacket('SOS_COMPLETE', offlineCompleted);
    await this.emitState();
    return { ok: true };
  }

  private async broadcastControlPacket(
    type: MeshPacket['type'],
    record: SosAlertRecord,
    visitedDevices: string[] = [this.deviceId],
    hopCount = record.hopCount,
    hopCountRemaining = Math.max(0, record.maxHops - hopCount)
  ): Promise<MeshTransportKind[]> {
    const packet: MeshPacket = {
      type,
      packetId: generatePacketId(type === 'SOS_ALERT' ? 'sos' : 'ack'),
      sosId: record.sosId,
      hopCount,
      maxHops: record.maxHops,
      hopCountRemaining,
      expiresAtMs: record.expiresAtMs,
      sentAtMs: Date.now(),
      originDeviceId: record.deviceId,
      visitedDevices,
      payload: {
        ...record,
        hopCount,
        hopCountRemaining,
      },
    };

    const transports = await meshTransport.broadcastPacket(packet);
    if (transports.length > 0) {
      if (type === 'SOS_ALERT') {
        const awaitingReceipt: MessageReceiptRecord = {
          receiptId: `rcpt-${packet.packetId}`,
          sosId: record.sosId,
          packetId: packet.packetId,
          senderDeviceId: this.deviceId,
          receiverDeviceId: 'pending-peer',
          transport: transports[0],
          includesVoice: Boolean(record.voiceAudioId),
          status: 'AWAITING_ACK',
          createdAtMs: Date.now(),
        };
        this.receiptsMap.set(awaitingReceipt.receiptId, awaitingReceipt);
        await offlineStore.saveReceipt(awaitingReceipt);
      }
      await offlineStore.appendRelayLog({
        sosId: record.sosId,
        packetId: packet.packetId,
        transport: transports[0],
        direction: 'OUTBOUND',
        summary: `Sent ${type} (hop ${hopCount}/${record.maxHops}, remaining ${hopCountRemaining}) via ${transports.join(', ')}`,
        hopNumber: hopCount,
        timestampMs: Date.now(),
      });
    }
    return transports;
  }

  private async sendDeliveryAck(
    incomingPacket: MeshPacket,
    record: SosAlertRecord,
    transport: MeshTransportKind,
    includesVoice: boolean
  ): Promise<void> {
    const receiverName = sanitizeDisplayName(
      this.currentUser?.displayName ||
        this.currentProfile?.displayName ||
        `Device ${this.deviceId.slice(-6)}`
    );
    const ackPacket: MeshPacket = {
      type: 'SOS_DELIVERY_ACK',
      packetId: generatePacketId('dlvr'),
      sosId: incomingPacket.sosId,
      hopCount: 0,
      maxHops: incomingPacket.maxHops,
      hopCountRemaining: incomingPacket.maxHops,
      expiresAtMs: incomingPacket.expiresAtMs,
      sentAtMs: Date.now(),
      originDeviceId: this.deviceId,
      visitedDevices: [this.deviceId],
      payload: record,
      ackForPacketId: incomingPacket.packetId,
      ackByDeviceId: this.deviceId,
      ackByName: receiverName,
      includesVoice,
    };
    await meshTransport.broadcastPacket(ackPacket);

    const receiptId = sanitizeId(`rcpt-${incomingPacket.sosId}-${this.deviceId}`);
    const confirmedReceipt: MessageReceiptRecord = {
      receiptId,
      sosId: incomingPacket.sosId,
      packetId: incomingPacket.packetId,
      senderDeviceId: incomingPacket.originDeviceId,
      receiverDeviceId: this.deviceId,
      receiverName,
      transport,
      includesVoice,
      status: 'CONFIRMED_RECEIVED',
      createdAtMs: incomingPacket.sentAtMs,
      confirmedAtMs: Date.now(),
    };
    this.receiptsMap.set(receiptId, confirmedReceipt);
    await offlineStore.saveReceipt(confirmedReceipt);

    // Report confirmed delivery receipt to server & Firestore when online
    const idToken = await getFirebaseIdToken();
    if (idToken && typeof fetch !== 'undefined' && navigator.onLine) {
      void fetch('/api/sos/receipt', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          receiptId,
          sosId: incomingPacket.sosId,
          packetId: incomingPacket.packetId,
          senderDeviceId: incomingPacket.originDeviceId,
          senderUid: record.senderId,
          receiverDeviceId: this.deviceId,
          receiverName,
          transport,
          includesVoice,
          status: 'CONFIRMED_RECEIVED',
          createdAtMs: incomingPacket.sentAtMs,
        }),
      }).catch(() => undefined);
    }
    if (this.currentUser?.emailVerified && typeof navigator !== 'undefined' && navigator.onLine) {
      const cleanSenderUid = sanitizeId(
        record.senderId && !record.senderId.startsWith('offline-') && record.senderId !== 'pending-redacted'
          ? record.senderId
          : this.currentUser.uid
      );
      void setDoc(doc(db, RECEIPTS_COLLECTION, receiptId), {
        receiptId,
        sosId: sanitizeId(incomingPacket.sosId),
        packetId: sanitizeId(incomingPacket.packetId),
        senderDeviceId: sanitizeId(incomingPacket.originDeviceId || 'unknown-device'),
        senderUid: cleanSenderUid,
        receiverUid: sanitizeId(this.currentUser.uid),
        receiverDeviceId: sanitizeId(this.deviceId),
        transport,
        includesVoice,
        status: 'CONFIRMED_RECEIVED',
        createdAtMs: incomingPacket.sentAtMs,
        confirmedAtMs: Date.now(),
        updatedAt: serverTimestamp(),
      }).catch(() => undefined);
    }
  }

  async handleIncomingMeshPacket(
    packet: MeshPacket,
    transport: MeshTransportKind
  ): Promise<void> {
    if (Date.now() > packet.expiresAtMs) {
      await offlineStore.appendRelayLog({
        sosId: packet.sosId,
        packetId: packet.packetId,
        transport,
        direction: 'INBOUND',
        summary: `Dropped expired ${packet.type} packet.`,
        hopNumber: packet.hopCount,
        timestampMs: Date.now(),
      });
      await this.emitState();
      return;
    }

    if (packet.visitedDevices.includes(this.deviceId)) {
      return;
    }

    if (packet.type === 'SOS_DELIVERY_ACK') {
      const ackId = packet.ackForPacketId || packet.packetId;
      const receiptId = sanitizeId(`rcpt-${packet.sosId}-${packet.ackByDeviceId || 'peer'}`);
      const receipt: MessageReceiptRecord = {
        receiptId,
        sosId: packet.sosId,
        packetId: ackId,
        senderDeviceId: packet.payload.deviceId || this.deviceId,
        receiverDeviceId: packet.ackByDeviceId || packet.originDeviceId,
        receiverName: packet.ackByName,
        transport,
        includesVoice: Boolean(packet.includesVoice),
        status: 'CONFIRMED_RECEIVED',
        createdAtMs: packet.sentAtMs,
        confirmedAtMs: Date.now(),
      };
      this.receiptsMap.set(receiptId, receipt);
      await offlineStore.saveReceipt(receipt);
      const localTarget = this.alertsMap.get(packet.sosId);
      if (localTarget) {
        const updated = {
          ...localTarget,
          deliveryConfirmedCount: (localTarget.deliveryConfirmedCount ?? 0) + 1,
        };
        this.alertsMap.set(packet.sosId, updated);
        await offlineStore.saveAlert(updated);
      }
      await offlineStore.appendRelayLog({
        sosId: packet.sosId,
        packetId: packet.packetId,
        transport,
        direction: 'INBOUND',
        summary: `Delivery confirmed by ${packet.ackByName || packet.ackByDeviceId || 'nearby peer'}${
          packet.includesVoice ? ' (with voice)' : ''
        }.`,
        hopNumber: packet.hopCount,
        timestampMs: Date.now(),
      });
      await this.emitState();
      return;
    }

    const incomingRemaining =
      packet.hopCountRemaining ?? Math.max(0, packet.maxHops - packet.hopCount);
    if (packet.hopCount > packet.maxHops || incomingRemaining <= 0) {
      await offlineStore.appendRelayLog({
        sosId: packet.sosId,
        packetId: packet.packetId,
        transport,
        direction: 'INBOUND',
        summary: `Dropped ${packet.type}: hop limit exhausted (remaining=${incomingRemaining}).`,
        hopNumber: packet.hopCount,
        timestampMs: Date.now(),
      });
      await this.emitState();
      return;
    }

    const local = this.alertsMap.get(packet.sosId);

    if (packet.type === 'SOS_AUDIO_CHUNK' && packet.audioChunk) {
      if (local && local.status !== 'PENDING') {
        return;
      }

      const chunk = packet.audioChunk;
      const chunkDedupKey = `${packet.sosId}:${chunk.audioId}:chunk:${chunk.chunkIndex}`;
      if (await offlineStore.hasSeenPacket(chunkDedupKey)) {
        return;
      }
      await offlineStore.markPacketSeen({
        packetKey: chunkDedupKey,
        sosId: packet.sosId,
        status: 'PENDING',
        seenAtMs: Date.now(),
        expiresAtMs: packet.expiresAtMs,
      });

      await offlineStore.saveAudioChunk({
        chunkKey: chunkDedupKey,
        sosId: chunk.sosId,
        audioId: chunk.audioId,
        chunkIndex: chunk.chunkIndex,
        totalChunks: chunk.totalChunks,
        mimeType: chunk.mimeType,
        durationSec: chunk.durationSec,
        sizeBytes: chunk.sizeBytes,
        dataBase64: chunk.dataBase64,
        receivedAtMs: Date.now(),
      });

      const receivedChunks = await offlineStore.getAudioChunksForAudio(chunk.audioId);
      const baseAlert: SosAlertRecord = local || {
        ...packet.payload,
        hopCount: packet.hopCount,
        deliveryState: 'RELAYED_MESH',
        pendingCreateSync: true,
      };

      let voiceLocalReady = baseAlert.voiceLocalReady;
      if (receivedChunks.length >= chunk.totalChunks) {
        const decodedParts = receivedChunks.map(
          (c) => new Uint8Array(base64ToArrayBuffer(c.dataBase64))
        );
        const totalLen = decodedParts.reduce((acc, p) => acc + p.byteLength, 0);
        const mergedBytes = new Uint8Array(totalLen);
        let offset = 0;
        for (const part of decodedParts) {
          mergedBytes.set(part, offset);
          offset += part.byteLength;
        }
        await offlineStore.saveVoiceBlob({
          audioId: chunk.audioId,
          sosId: chunk.sosId,
          mimeType: chunk.mimeType,
          durationSec: chunk.durationSec,
          sizeBytes: mergedBytes.byteLength,
          data: mergedBytes.buffer,
          createdAtMs: Date.now(),
        });
        await offlineStore.deleteAudioChunksForAudio(chunk.audioId);
        voiceLocalReady = true;

        await offlineStore.appendRelayLog({
          sosId: packet.sosId,
          packetId: packet.packetId,
          transport,
          direction: 'INBOUND',
          summary: `Reassembled complete voice SOS (${chunk.totalChunks} chunks, ${Math.round(
            mergedBytes.byteLength / 1024
          )} KB) via ${transport}.`,
          hopNumber: packet.hopCount,
          timestampMs: Date.now(),
        });
      }

      const updatedAlert: SosAlertRecord = {
        ...baseAlert,
        voiceAudioId: chunk.audioId,
        voiceMimeType: chunk.mimeType,
        voiceDurationSec: chunk.durationSec,
        voiceSizeBytes: chunk.sizeBytes,
        voiceChunksReceived: receivedChunks.length,
        voiceChunksTotal: chunk.totalChunks,
        voiceLocalReady,
      };
      this.alertsMap.set(updatedAlert.sosId, updatedAlert);
      await offlineStore.saveAlert(updatedAlert);
      if (voiceLocalReady) {
        await this.sendDeliveryAck(packet, updatedAlert, transport, true);
      }
      await this.emitState();

      const nextHop = packet.hopCount + 1;
      const nextRemaining = Math.max(0, incomingRemaining - 1);
      if (nextRemaining > 0 && nextHop <= packet.maxHops && updatedAlert.status === 'PENDING') {
        const relayPacket: MeshPacket = {
          ...packet,
          packetId: generatePacketId(`vchk-${chunk.chunkIndex}`),
          hopCount: nextHop,
          hopCountRemaining: nextRemaining,
          visitedDevices: [...packet.visitedDevices, this.deviceId],
          payload: { ...updatedAlert, hopCount: nextHop, hopCountRemaining: nextRemaining },
        };
        await meshTransport.broadcastPacket(relayPacket);
      }
      return;
    }

    const dedupKey = `${packet.sosId}:${packet.type}:${packet.payload.lockVersion}:${packet.payload.responderId || 'none'}`;
    if (await offlineStore.hasSeenPacket(dedupKey)) {
      return;
    }
    await offlineStore.markPacketSeen({
      packetKey: dedupKey,
      sosId: packet.sosId,
      status: packet.payload.status,
      seenAtMs: Date.now(),
      expiresAtMs: packet.expiresAtMs,
    });

    if (
      packet.type === 'SOS_ACCEPT' ||
      packet.type === 'SOS_COMPLETE' ||
      packet.type === 'SOS_CANCEL'
    ) {
      notificationService.silenceSos(packet.sosId);

      let nextRecord: SosAlertRecord;
      if (
        local &&
        local.status === 'ACCEPTED' &&
        local.responderId &&
        packet.payload.responderId &&
        local.responderId !== packet.payload.responderId &&
        packet.type === 'SOS_ACCEPT'
      ) {
        const incomingWins =
          (packet.payload.acceptedAtClientMs ?? Infinity) <
          (local.acceptedAtClientMs ?? Infinity);
        const winner = incomingWins ? packet.payload : local;
        const loser = incomingWins ? local : packet.payload;
        nextRecord = {
          ...winner,
          latitude: local.latitude,
          longitude: local.longitude,
          accuracyMeters: local.accuracyMeters,
          conflictResolutionNote: `Offline mesh conflict: Provisional priority to ${
            winner.responderName || winner.responderId
          } over ${
            loser.responderName || loser.responderId
          } (awaiting server atomic verification).`,
        };
      } else {
        nextRecord = {
          ...packet.payload,
          latitude: local ? local.latitude : packet.payload.latitude,
          longitude: local ? local.longitude : packet.payload.longitude,
          accuracyMeters: local
            ? local.accuracyMeters
            : packet.payload.accuracyMeters,
          deliveryState: 'RELAYED_MESH',
        };
      }

      this.alertsMap.set(nextRecord.sosId, nextRecord);
      await offlineStore.saveAlert(nextRecord);
      await offlineStore.appendRelayLog({
        sosId: packet.sosId,
        packetId: packet.packetId,
        transport,
        direction: 'INBOUND',
        summary: `Received ${packet.type} via ${transport}; halted further SOS alerts.`,
        hopNumber: packet.hopCount,
        timestampMs: Date.now(),
      });

      const existingNotif = this.notificationsMap.get(nextRecord.sosId);
      if (existingNotif) {
        const outcome: NotificationOutcome =
          packet.type === 'SOS_CANCEL'
            ? 'CANCELLED'
            : packet.type === 'SOS_COMPLETE'
            ? 'COMPLETED'
            : 'ASSIGNED_OTHER';
        const updatedNotif: NotificationInboxItem = {
          ...existingNotif,
          outcome,
          assignedResponderName: nextRecord.responderName,
        };
        this.notificationsMap.set(nextRecord.sosId, updatedNotif);
        await offlineStore.saveNotification(updatedNotif);
      }

      const isOwnSender = nextRecord.deviceId === this.deviceId;
      if (nextRecord.status === 'ACCEPTED') {
        notificationService.notifySosAccepted(nextRecord, isOwnSender);
      } else if (nextRecord.status === 'COMPLETED') {
        notificationService.notifySosCompleted(nextRecord, isOwnSender);
      } else if (nextRecord.status === 'CANCELLED') {
        notificationService.notifySosCancelled(nextRecord);
      }

      const nextHopCtrl = packet.hopCount + 1;
      const nextRemCtrl = Math.max(0, incomingRemaining - 1);
      if (nextRemCtrl > 0 && nextHopCtrl <= packet.maxHops) {
        await this.broadcastControlPacket(
          packet.type,
          nextRecord,
          [...packet.visitedDevices, this.deviceId],
          nextHopCtrl,
          nextRemCtrl
        );
      }
      await this.emitState();
      return;
    }

    if (local && local.status !== 'PENDING') {
      const stopType =
        local.status === 'COMPLETED'
          ? 'SOS_COMPLETE'
          : local.status === 'CANCELLED'
          ? 'SOS_CANCEL'
          : 'SOS_ACCEPT';
      await this.broadcastControlPacket(stopType, local, [this.deviceId], 0, local.maxHops);
      return;
    }

    const storedRecord: SosAlertRecord = {
      ...packet.payload,
      hopCount: packet.hopCount,
      hopCountRemaining: incomingRemaining,
      deliveryState: 'RELAYED_MESH',
      pendingCreateSync: !local ? true : local.pendingCreateSync,
    };

    this.alertsMap.set(storedRecord.sosId, storedRecord);
    await offlineStore.saveAlert(storedRecord);
    if (storedRecord.pendingCreateSync) {
      await offlineStore.enqueueSync({
        sosId: storedRecord.sosId,
        action: 'CREATE',
        record: storedRecord,
        queuedAtMs: Date.now(),
      });
    }

    await offlineStore.appendRelayLog({
      sosId: packet.sosId,
      packetId: packet.packetId,
      transport,
      direction: 'INBOUND',
      summary: `Received SOS from ${storedRecord.senderName} via ${transport} (hop ${packet.hopCount}/${packet.maxHops}, remaining ${incomingRemaining}).`,
      hopNumber: packet.hopCount,
      timestampMs: Date.now(),
    });

    await this.sendDeliveryAck(packet, storedRecord, transport, false);

    if (storedRecord.deviceId !== this.deviceId) {
      await this.evaluateAndNotifyIncoming(storedRecord, 'MESH');
    }

    const nextHop = packet.hopCount + 1;
    const nextRemaining = Math.max(0, incomingRemaining - 1);
    if (nextRemaining > 0 && nextHop <= packet.maxHops && storedRecord.status === 'PENDING') {
      await this.broadcastControlPacket(
        'SOS_ALERT',
        storedRecord,
        [...packet.visitedDevices, this.deviceId],
        nextHop,
        nextRemaining
      );
    }

    await this.emitState();
  }

  async sendTestSos(params: {
    fix: GeoFix;
    message?: string;
    emergencyType?: EmergencyType;
    isOnline: boolean;
    senderName?: string;
  }): Promise<SosAlertRecord> {
    return this.sendSosAlert({
      message: params.message?.trim() || 'TEST SOS - EMERGENCY! I NEED HELP. PLEASE RESPOND.',
      emergencyType: params.emergencyType || 'Personal Safety',
      peopleCount: 1,
      fix: params.fix,
      senderName: params.senderName,
      isOnline: params.isOnline,
      escalationTiersKm: [1, 3, DEFAULT_NEARBY_RADIUS_KM],
      responseTimeoutSec: DEFAULT_RESPONSE_TIMEOUT_SEC,
    });
  }

  async scanNearbyPeers(): Promise<NearbyPeerRecord[]> {
    meshTransport.startNativeAndroidDiscovery();
    await this.refreshDeviceStatus();
    return Array.from(this.nearbyPeersMap.values()).sort(
      (a, b) => b.lastSeenMs - a.lastSeenMs
    );
  }

  async broadcastOfflineMeshNow(): Promise<{ packetsSent: number; transports: MeshTransportKind[] }> {
    const activePending = Array.from(this.alertsMap.values()).filter(
      (a) => a.status === 'PENDING'
    );
    const transportsUsed = new Set<MeshTransportKind>();
    let packetsSent = 0;
    for (const alert of activePending) {
      const t = await this.broadcastControlPacket('SOS_ALERT', alert);
      for (const kind of t) transportsUsed.add(kind);
      packetsSent++;
      if (alert.voiceAudioId) {
        const blobRec = await offlineStore.getVoiceBlob(alert.voiceAudioId);
        if (blobRec) {
          await this.broadcastVoiceChunks(alert, blobRec.data);
          packetsSent++;
        }
      }
    }
    await this.emitState();
    return { packetsSent, transports: Array.from(transportsUsed) };
  }

  /**
   * Resets diagnostic counters ONLY. Never deletes PENDING or ACCEPTED active cases or pending offline sync items.
   */
  async resetTestMetrics(): Promise<void> {
    this.totalSosSentCount = 0;
    this.totalSosReceivedCount = 0;
    this.confirmedNotificationDeliveries = 0;
    this.connectionFailedCount = 0;
    this.lastConnectionError = null;
    this.lastSyncResult = 'Test diagnostic counters reset (active cases preserved).';
    this.backendDiagnostics.lastNotifySummary = null;
    this.backendDiagnostics.lastError = null;
    await this.emitState();
  }

  /**
   * Clears delivered local relay logs & confirmed delivery receipts while
   * strictly preserving ALL active (PENDING/ACCEPTED) and COMPLETED cases and pending offline sync items.
   */
  async clearDeliveredLogs(): Promise<number> {
    const clearedLogs = await offlineStore.clearClosedLogsPreservingActive();
    let clearedReceipts = 0;
    for (const [id, r] of this.receiptsMap.entries()) {
      if (r.status === 'CONFIRMED_RECEIVED') {
        this.receiptsMap.delete(id);
        clearedReceipts++;
      }
    }
    this.lastSyncResult = `Cleared ${clearedLogs} relay log(s) and ${clearedReceipts} confirmed receipt(s) (active & completed cases preserved).`;
    await this.emitState();
    return clearedLogs + clearedReceipts;
  }

  async syncOfflineQueue(): Promise<{ synced: number; conflicts: number }> {
    if (this.syncInFlight) {
      return this.syncInFlight;
    }
    const run = this.performSyncOfflineQueue();
    this.syncInFlight = run;
    try {
      return await run;
    } finally {
      if (this.syncInFlight === run) {
        this.syncInFlight = null;
      }
    }
  }

  private async performSyncOfflineQueue(): Promise<{
    synced: number;
    conflicts: number;
  }> {
    if (!this.currentUser || !this.currentUser.emailVerified) {
      return { synced: 0, conflicts: 0 };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return { synced: 0, conflicts: 0 };
    }

    const queue = await offlineStore.getSyncQueue();
    if (queue.length === 0) return { synced: 0, conflicts: 0 };

    let synced = 0;
    let conflicts = 0;
    const currentUid = sanitizeId(this.currentUser.uid);

    for (const item of queue) {
      const ref = doc(db, SOS_COLLECTION, item.sosId);
      const path = `${SOS_COLLECTION}/${item.sosId}`;
      try {
        let recordToSync = { ...item.record };
        const hasValidCoords =
          Number.isFinite(recordToSync.latitude) &&
          recordToSync.latitude >= -90 &&
          recordToSync.latitude <= 90 &&
          Number.isFinite(recordToSync.longitude) &&
          recordToSync.longitude >= -180 &&
          recordToSync.longitude <= 180;

        // Do not attempt to write redacted notification placeholders to Firestore
        if (!hasValidCoords || recordToSync.senderId === 'pending-redacted') {
          const remoteSnap = await getDocFromServer(ref).catch(() => null);
          if (remoteSnap && remoteSnap.exists()) {
            const remote = docToSosRecord(
              remoteSnap.data() as Record<string, unknown>
            );
            const merged = reconcileRecords(recordToSync, remote);
            this.alertsMap.set(merged.sosId, merged);
            await offlineStore.saveAlert(merged);
          }
          await offlineStore.dequeueSync(item.sosId);
          continue;
        }

        if (recordToSync.voiceAudioId && !recordToSync.voiceDownloadUrl) {
          const voiceRec = await offlineStore.getVoiceBlob(recordToSync.voiceAudioId);
          if (voiceRec) {
            try {
              const uploadRes = await this.uploadVoiceWithRetry({
                sosId: recordToSync.sosId,
                audioId: recordToSync.voiceAudioId,
                blob: new Blob([voiceRec.data], { type: voiceRec.mimeType }),
                mimeType: voiceRec.mimeType,
              });
              recordToSync = {
                ...recordToSync,
                voiceStoragePath: uploadRes.storagePath,
                voiceDownloadUrl: uploadRes.downloadUrl,
                voiceUploadProvider: uploadRes.provider,
                voiceUploadState: 'UPLOADED',
                voicePendingUpload: false,
                voiceUploadError: undefined,
              };
            } catch (err) {
              recordToSync.voiceUploadState = 'FAILED';
              recordToSync.voiceUploadError =
                err instanceof Error ? err.message : 'Offline voice sync upload failed.';
            }
          }
        }

        if (item.action === 'CREATE') {
          let createdRemote = false;
          let createdRecord: SosAlertRecord | null = null;
          let existingRemote: SosAlertRecord | null = null;
          let needAttachVoice = false;

          await runTransaction(db, async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists()) {
              const normalizedSender =
                !recordToSync.senderId ||
                recordToSync.senderId === 'pending-redacted' ||
                recordToSync.senderId.startsWith('offline-')
                  ? currentUid
                  : recordToSync.senderId;

              const createPayload = buildFirestoreCreatePayload(
                {
                  ...recordToSync,
                  senderId: normalizedSender,
                },
                currentUid
              );
              tx.set(ref, createPayload);
              createdRemote = true;
              createdRecord = {
                ...recordToSync,
                senderId: normalizedSender,
                deliveryState: 'DELIVERED_ONLINE',
                pendingCreateSync: false,
              };
              return;
            }

            const remote = docToSosRecord(snap.data() as Record<string, unknown>);
            existingRemote = remote;

            if (
              remote.voiceAudioId &&
              recordToSync.voiceStoragePath?.trim() &&
              recordToSync.voiceDownloadUrl?.trim() &&
              recordToSync.voiceUploadProvider &&
              !remote.voiceDownloadUrl &&
              remote.status !== 'COMPLETED' &&
              remote.status !== 'CANCELLED' &&
              (remote.senderId === currentUid || remote.syncedByUid === currentUid)
            ) {
              tx.update(ref, {
                voiceStoragePath: recordToSync.voiceStoragePath.trim().slice(0, 300),
                voiceDownloadUrl: recordToSync.voiceDownloadUrl.trim().slice(0, 1000),
                voiceUploadProvider: recordToSync.voiceUploadProvider,
                updatedAt: serverTimestamp(),
              });
              needAttachVoice = true;
            }
          });

          if (createdRemote && createdRecord) {
            const savedRecord = createdRecord as SosAlertRecord;
            void this.mirrorCreateToSosCases(
              savedRecord.sosId,
              buildFirestoreCreatePayload(savedRecord, currentUid)
            );
            this.alertsMap.set(savedRecord.sosId, savedRecord);
            await offlineStore.saveAlert(savedRecord);
            if (savedRecord.status === 'PENDING') {
              await this.triggerBackendSosNotify(savedRecord);
            }
          } else if (existingRemote) {
            const remote = existingRemote as SosAlertRecord;
            if (needAttachVoice) {
              remote.voiceStoragePath = recordToSync.voiceStoragePath;
              remote.voiceDownloadUrl = recordToSync.voiceDownloadUrl;
              remote.voiceUploadProvider = recordToSync.voiceUploadProvider;
            }
            const merged = reconcileRecords(recordToSync, remote);
            if (merged.conflictResolutionNote) conflicts++;
            this.alertsMap.set(merged.sosId, merged);
            await offlineStore.saveAlert(merged);
          }

          await offlineStore.dequeueSync(item.sosId);
          synced++;
        } else if (item.action === 'ACCEPT') {
          let pendingVoiceAttach: {
            voiceStoragePath: string;
            voiceDownloadUrl: string;
            voiceUploadProvider: VoiceUploadProvider;
          } | null = null;
          let reconciledRemote: SosAlertRecord | null = null;

          await runTransaction(db, async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists()) {
              const createAccepted = buildFirestoreCreatePayload(
                {
                  ...recordToSync,
                  status: 'ACCEPTED',
                  responderId: currentUid,
                },
                currentUid
              );
              tx.set(ref, createAccepted);
              return;
            }
            const remote = docToSosRecord(snap.data() as Record<string, unknown>);
            if (remote.status === 'PENDING') {
              tx.update(ref, {
                status: 'ACCEPTED',
                responderId: currentUid,
                responderName: sanitizeDisplayName(
                  recordToSync.responderName ||
                    this.currentUser!.displayName ||
                    'Responder'
                ),
                acceptedAtClientMs:
                  Number.isFinite(recordToSync.acceptedAtClientMs) &&
                  (recordToSync.acceptedAtClientMs ?? 0) > 0
                    ? Math.trunc(recordToSync.acceptedAtClientMs!)
                    : Date.now(),
                acceptedAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
                lockVersion: remote.lockVersion + 1,
              });
              if (
                remote.voiceAudioId &&
                recordToSync.voiceStoragePath?.trim() &&
                recordToSync.voiceDownloadUrl?.trim() &&
                recordToSync.voiceUploadProvider &&
                !remote.voiceDownloadUrl &&
                (remote.senderId === currentUid || remote.syncedByUid === currentUid)
              ) {
                pendingVoiceAttach = {
                  voiceStoragePath: recordToSync.voiceStoragePath.trim().slice(0, 300),
                  voiceDownloadUrl: recordToSync.voiceDownloadUrl.trim().slice(0, 1000),
                  voiceUploadProvider: recordToSync.voiceUploadProvider,
                };
              }
            } else {
              reconciledRemote = remote;
            }
          });

          if (pendingVoiceAttach) {
            try {
              await updateDoc(ref, {
                ...(pendingVoiceAttach as Record<string, unknown>),
                updatedAt: serverTimestamp(),
              });
            } catch {
              // Non-fatal if voice URL attach races with completion
            }
          }

          if (reconciledRemote) {
            const merged = reconcileRecords(recordToSync, reconciledRemote);
            if (merged.conflictResolutionNote) conflicts++;
            this.alertsMap.set(merged.sosId, merged);
            await offlineStore.saveAlert(merged);
          }

          await offlineStore.dequeueSync(item.sosId);
          synced++;
        } else if (item.action === 'COMPLETE') {
          await runTransaction(db, async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const remote = docToSosRecord(snap.data() as Record<string, unknown>);
            if (
              remote.status === 'ACCEPTED' &&
              (remote.responderId === currentUid || remote.senderId === currentUid)
            ) {
              tx.update(ref, {
                status: 'COMPLETED',
                completedAtClientMs: item.record.completedAtClientMs || Date.now(),
                completedAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
                lockVersion: remote.lockVersion + 1,
              });
            }
          });
          await offlineStore.dequeueSync(item.sosId);
          synced++;
        } else if (item.action === 'CANCEL') {
          await runTransaction(db, async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists()) return;
            const remote = docToSosRecord(snap.data() as Record<string, unknown>);
            if (remote.status === 'PENDING' && remote.senderId === currentUid) {
              tx.update(ref, {
                status: 'CANCELLED',
                cancelledAtClientMs: item.record.cancelledAtClientMs || Date.now(),
                cancelledAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
                lockVersion: remote.lockVersion + 1,
              });
            }
          });
          await offlineStore.dequeueSync(item.sosId);
          synced++;
        }

        await offlineStore.appendRelayLog({
          sosId: item.sosId,
          packetId: generatePacketId('sync'),
          transport: 'FIRESTORE_SYNC',
          direction: 'SYNC',
          summary: `Synchronized offline ${item.action} to Firestore.`,
          hopNumber: item.record.hopCount,
          timestampMs: Date.now(),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes('permission') || msg.includes('PERMISSION_DENIED')) {
          handleFirestoreError(error, OperationType.WRITE, path);
        }
        console.warn(`Sync deferred for ${item.sosId}:`, msg);
      }
    }

    for (const alert of this.alertsMap.values()) {
      if (
        alert.voiceAudioId &&
        !alert.voiceDownloadUrl &&
        alert.voicePendingUpload &&
        !alert.pendingCreateSync &&
        alert.status !== 'COMPLETED' &&
        alert.status !== 'CANCELLED' &&
        (alert.senderId === currentUid || alert.syncedByUid === currentUid)
      ) {
        const retryRes = await this.retryVoiceUpload(alert.sosId);
        if (retryRes.ok) {
          synced++;
        }
      }
    }

    if (synced > 0) {
      this.lastSyncAtMs = Date.now();
    }
    this.lastSyncResult = `Synced ${synced} offline record(s)${
      conflicts > 0 ? ` (${conflicts} conflict(s) reconciled)` : ''
    }.`;
    await this.emitState();
    return { synced, conflicts };
  }
}

export const sosEngine = new SosEngine();
