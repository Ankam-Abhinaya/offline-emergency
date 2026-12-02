export type SosStatus = 'PENDING' | 'ACCEPTED' | 'COMPLETED' | 'CANCELLED';

export type SourceChannel =
  | 'ONLINE_FIRESTORE'
  | 'OFFLINE_BLE_MESH'
  | 'OFFLINE_BRIDGE_MESH';

export type MeshTransportKind =
  | 'BLE_GATT'
  | 'WIFI_DIRECT'
  | 'NEARBY_CONNECTIONS'
  | 'BROADCAST_MESH'
  | 'FIRESTORE_SYNC';

export type DeliveryState =
  | 'SENDING'
  | 'DELIVERED_ONLINE'
  | 'QUEUED_OFFLINE'
  | 'RELAYED_MESH'
  | 'FAILED';

export type VoiceUploadProvider =
  | 'FIREBASE_STORAGE'
  | 'BACKEND_RELAY'
  | 'LOCAL_ONLY';

export type VoiceUploadState =
  | 'NONE'
  | 'UPLOADING'
  | 'UPLOADED'
  | 'QUEUED_OFFLINE'
  | 'FAILED';

export interface GeoFix {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  capturedAtMs: number;
}

export type EmergencyType =
  | 'Medical Emergency'
  | 'Accident'
  | 'Fire'
  | 'Personal Safety'
  | 'Other';

export type NotificationOutcome =
  | 'PENDING'
  | 'ACCEPTED_SELF'
  | 'REJECTED_SELF'
  | 'TIMED_OUT'
  | 'ASSIGNED_OTHER'
  | 'COMPLETED'
  | 'CANCELLED';

export interface NotificationInboxItem {
  notificationId: string;
  sosId: string;
  title: string;
  body: string;
  emergencyType?: EmergencyType;
  peopleCount?: number;
  description: string;
  senderName: string;
  senderDeviceId: string;
  approximateDistanceKm: number | null;
  tierRadiusKm?: number;
  tierIndex?: number;
  responseTimeoutSec: number;
  expiresAtResponseMs?: number;
  createdAtClientMs: number;
  receivedAtMs: number;
  voiceAudioId?: string;
  voiceDurationSec?: number;
  voiceDownloadUrl?: string;
  outcome: NotificationOutcome;
  assignedResponderName?: string;
  read: boolean;
  source: 'FCM' | 'WEBSOCKET' | 'FIRESTORE' | 'MESH';
  receivedFromSources?: Array<'FCM' | 'WEBSOCKET' | 'FIRESTORE' | 'MESH'>;
}

export interface CaseNoteRecord {
  id?: number;
  noteId: string;
  sosId: string;
  authorName: string;
  authorDeviceId: string;
  content: string;
  createdAtMs: number;
}

export interface SosAlertRecord {
  sosId: string;
  senderId: string;
  senderName: string;
  deviceId: string;
  message: string;
  emergencyType?: EmergencyType;
  peopleCount?: number;
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  geohash?: string;
  nearbyRadiusKm?: number;
  status: SosStatus;
  broadcastToResponders: true;
  sourceChannel: SourceChannel;
  hopCount: number;
  maxHops: number;
  hopCountRemaining?: number;
  createdAtClientMs: number;
  expiresAtMs: number;
  lockVersion: number;
  escalationTiersKm?: number[];
  responseTimeoutSec?: number;
  responderId?: string;
  responderName?: string;
  acceptedAtClientMs?: number;
  completedAtClientMs?: number;
  cancelledAtClientMs?: number;
  conflictResolutionNote?: string;
  syncedByUid?: string;

  // Voice SOS attachment metadata (persisted to Firestore when present)
  voiceAudioId?: string;
  voiceMimeType?: string;
  voiceDurationSec?: number;
  voiceSizeBytes?: number;
  voiceStoragePath?: string;
  voiceDownloadUrl?: string;
  voiceUploadProvider?: VoiceUploadProvider;

  // Client-only metadata (stripped before writing to Firestore)
  deliveryState?: DeliveryState;
  deliveryMode?: 'FCM_ONLINE' | 'NEARBY_OFFLINE' | 'DUAL_ONLINE_AND_NEARBY';
  pendingCreateSync?: boolean;
  pendingAcceptSync?: boolean;
  pendingCompleteSync?: boolean;
  pendingCancelSync?: boolean;
  localOfflineClaimResponderId?: string;
  localOfflineClaimResponderName?: string;
  localOfflineClaimAtMs?: number;
  lastUpdatedLocalMs?: number;
  voiceUploadState?: VoiceUploadState;
  voiceUploadError?: string;
  voicePendingUpload?: boolean;
  voiceLocalReady?: boolean;
  voiceChunksReceived?: number;
  voiceChunksTotal?: number;
  approximateDistanceKm?: number | null;
  deliveryConfirmedCount?: number;
  deliveryFailureReason?: string;
}

export interface VoiceBlobRecord {
  audioId: string;
  sosId: string;
  mimeType: string;
  durationSec: number;
  sizeBytes: number;
  data: ArrayBuffer;
  createdAtMs: number;
}

export interface VoiceChunkTransferPayload {
  audioId: string;
  sosId: string;
  chunkIndex: number;
  totalChunks: number;
  mimeType: string;
  durationSec: number;
  sizeBytes: number;
  dataBase64: string;
}

export interface VoiceChunkRecord {
  chunkKey: string;
  sosId: string;
  audioId: string;
  chunkIndex: number;
  totalChunks: number;
  mimeType: string;
  durationSec: number;
  sizeBytes: number;
  dataBase64: string;
  receivedAtMs: number;
}

export interface MeshPacket {
  type:
    | 'SOS_ALERT'
    | 'SOS_ACCEPT'
    | 'SOS_COMPLETE'
    | 'SOS_CANCEL'
    | 'SOS_AUDIO_CHUNK'
    | 'SOS_DELIVERY_ACK';
  packetId: string;
  sosId: string;
  hopCount: number;
  maxHops: number;
  hopCountRemaining?: number;
  expiresAtMs: number;
  sentAtMs: number;
  originDeviceId: string;
  visitedDevices: string[];
  payload: SosAlertRecord;
  audioChunk?: VoiceChunkTransferPayload;
  ackForPacketId?: string;
  ackByDeviceId?: string;
  ackByName?: string;
  includesVoice?: boolean;
}

export interface MessageReceiptRecord {
  receiptId: string;
  sosId: string;
  packetId: string;
  senderDeviceId: string;
  receiverDeviceId: string;
  receiverName?: string;
  transport: MeshTransportKind | 'FCM' | 'WEBSOCKET';
  includesVoice: boolean;
  status: 'AWAITING_ACK' | 'CONFIRMED_RECEIVED' | 'FAILED';
  failureReason?: string;
  createdAtMs: number;
  confirmedAtMs?: number;
}

export interface NearbyPeerRecord {
  peerId: string;
  displayName: string;
  transport: 'NEARBY_CONNECTIONS' | 'BLE_GATT' | 'WIFI_DIRECT' | 'WEBSOCKET_ONLINE';
  status: 'DISCOVERED' | 'CONNECTING' | 'CONNECTED' | 'DISCONNECTED';
  distanceMeters?: number | null;
  geohash?: string;
  lastSeenMs: number;
}

export interface LiveSosTestingMetrics {
  userId: string | null;
  userDisplayName: string;
  authenticated: boolean;
  fcmTokenStatus: 'REGISTERED' | 'PERMISSION_NEEDED' | 'UNCONFIGURED' | 'UNAUTHENTICATED';
  fcmTokenPreview: string | null;
  gpsFix: GeoFix | null;
  internetOnline: boolean;
  firestoreReachable: boolean;
  bluetoothStatus: string;
  nearbyDiscoveredCount: number;
  totalSosSent: number;
  totalSosReceived: number;
  pendingOfflineCount: number;
  deliveredCount: number;
  notificationDeliveredCount: number;
  failedCount: number;
  connectionFailedCount: number;
  lastConnectionError: string | null;
  waitingForNearbyDevice: boolean;
  deliveryModeSummary: 'ONLINE_AND_NEARBY' | 'ONLINE_FCM' | 'OFFLINE_NEARBY' | 'IDLE';
  lastSyncAtMs: number | null;
}

export interface RelayLogEntry {
  id?: number;
  sosId: string;
  packetId: string;
  transport: MeshTransportKind;
  direction: 'OUTBOUND' | 'INBOUND' | 'SYNC';
  summary: string;
  hopNumber: number;
  timestampMs: number;
}

export interface UserDeviceProfile {
  uid: string;
  displayName: string;
  email: string;
  deviceId: string;
  alertRadiusKm: number;
  notificationsEnabled: boolean;
  lastKnownLat?: number;
  lastKnownLng?: number;
  locationAccuracyM?: number;
  geohash?: string;
  fcmToken?: string;
  batteryLevel?: number | null;
  isCharging?: boolean | null;
  lastActiveAtMs?: number;
}

export interface ActiveResponderDevice {
  deviceId: string;
  displayName: string;
  alertRadiusKm: number;
  updatedAtMs: number;
  hasLocation: boolean;
  geohash?: string;
  wsConnected: boolean;
  fcmRegistered?: boolean;
  batteryLevel?: number | null;
  isCharging?: boolean | null;
}

export interface SyncQueueItem {
  sosId: string;
  action: 'CREATE' | 'ACCEPT' | 'COMPLETE' | 'CANCEL';
  record: SosAlertRecord;
  queuedAtMs: number;
}
