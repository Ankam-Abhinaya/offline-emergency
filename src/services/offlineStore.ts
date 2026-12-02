import type {
  CaseNoteRecord,
  MessageReceiptRecord,
  NearbyPeerRecord,
  NotificationInboxItem,
  RelayLogEntry,
  SosAlertRecord,
  SyncQueueItem,
  VoiceBlobRecord,
  VoiceChunkRecord,
} from '../types/sos';

const DB_NAME = 'beaconmesh_sos_db';
const DB_VERSION = 5;
const STORE_ALERTS = 'alerts';
const STORE_SEEN = 'seen_packets';
const STORE_RELAY_LOG = 'relay_log';
const STORE_SYNC_QUEUE = 'sync_queue';
const STORE_VOICE_BLOBS = 'voice_blobs';
const STORE_VOICE_CHUNKS = 'voice_chunks';
const STORE_CASE_NOTES = 'case_notes';
const STORE_NOTIFICATIONS = 'notification_inbox';
const STORE_MESSAGE_RECEIPTS = 'message_receipts';
const STORE_NEARBY_DEVICES = 'nearby_devices';

export interface SeenPacketRecord {
  packetKey: string;
  sosId: string;
  status: string;
  seenAtMs: number;
  expiresAtMs: number;
}

class OfflineStore {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private memoryFallback = {
    alerts: new Map<string, SosAlertRecord>(),
    seen: new Map<string, SeenPacketRecord>(),
    logs: [] as RelayLogEntry[],
    syncQueue: new Map<string, SyncQueueItem>(),
    voiceBlobs: new Map<string, VoiceBlobRecord>(),
    voiceChunks: new Map<string, VoiceChunkRecord>(),
    caseNotes: [] as CaseNoteRecord[],
    notifications: new Map<string, NotificationInboxItem>(),
    receipts: new Map<string, MessageReceiptRecord>(),
    nearbyPeers: new Map<string, NearbyPeerRecord>(),
  };

  private hasIndexedDb(): boolean {
    return typeof indexedDB !== 'undefined';
  }

  private openDb(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_ALERTS)) {
            db.createObjectStore(STORE_ALERTS, { keyPath: 'sosId' });
          }
          if (!db.objectStoreNames.contains(STORE_SEEN)) {
            db.createObjectStore(STORE_SEEN, { keyPath: 'packetKey' });
          }
          if (!db.objectStoreNames.contains(STORE_RELAY_LOG)) {
            db.createObjectStore(STORE_RELAY_LOG, { keyPath: 'id', autoIncrement: true });
          }
          if (!db.objectStoreNames.contains(STORE_SYNC_QUEUE)) {
            db.createObjectStore(STORE_SYNC_QUEUE, { keyPath: 'sosId' });
          }
          if (!db.objectStoreNames.contains(STORE_VOICE_BLOBS)) {
            db.createObjectStore(STORE_VOICE_BLOBS, { keyPath: 'audioId' });
          }
          if (!db.objectStoreNames.contains(STORE_VOICE_CHUNKS)) {
            const chunkStore = db.createObjectStore(STORE_VOICE_CHUNKS, {
              keyPath: 'chunkKey',
            });
            chunkStore.createIndex('by_audioId', 'audioId', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_CASE_NOTES)) {
            db.createObjectStore(STORE_CASE_NOTES, { keyPath: 'noteId' });
          }
          if (!db.objectStoreNames.contains(STORE_NOTIFICATIONS)) {
            const notifStore = db.createObjectStore(STORE_NOTIFICATIONS, {
              keyPath: 'notificationId',
            });
            notifStore.createIndex('by_sosId', 'sosId', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_MESSAGE_RECEIPTS)) {
            const receiptStore = db.createObjectStore(STORE_MESSAGE_RECEIPTS, {
              keyPath: 'receiptId',
            });
            receiptStore.createIndex('by_sosId', 'sosId', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_NEARBY_DEVICES)) {
            db.createObjectStore(STORE_NEARBY_DEVICES, { keyPath: 'peerId' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return this.dbPromise;
  }

  private async runTx<T>(
    storeName: string,
    mode: IDBTransactionMode,
    fn: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> {
    const db = await this.openDb();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = fn(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async saveAlert(record: SosAlertRecord): Promise<void> {
    const withTimestamp: SosAlertRecord = {
      ...record,
      lastUpdatedLocalMs: Date.now(),
    };
    if (!this.hasIndexedDb()) {
      this.memoryFallback.alerts.set(withTimestamp.sosId, withTimestamp);
      return;
    }
    await this.runTx(STORE_ALERTS, 'readwrite', (store) => store.put(withTimestamp));
  }

  async getAlert(sosId: string): Promise<SosAlertRecord | undefined> {
    if (!this.hasIndexedDb()) {
      return this.memoryFallback.alerts.get(sosId);
    }
    return this.runTx<SosAlertRecord | undefined>(STORE_ALERTS, 'readonly', (store) =>
      store.get(sosId)
    );
  }

  async getAllAlerts(): Promise<SosAlertRecord[]> {
    if (!this.hasIndexedDb()) {
      return Array.from(this.memoryFallback.alerts.values()).sort(
        (a, b) => b.createdAtClientMs - a.createdAtClientMs
      );
    }
    const list = await this.runTx<SosAlertRecord[]>(STORE_ALERTS, 'readonly', (store) =>
      store.getAll()
    );
    return (list || []).sort((a, b) => b.createdAtClientMs - a.createdAtClientMs);
  }

  async deleteAlert(sosId: string): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.alerts.delete(sosId);
      return;
    }
    await this.runTx(STORE_ALERTS, 'readwrite', (store) => store.delete(sosId));
  }

  async clearAllData(): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.alerts.clear();
      this.memoryFallback.seen.clear();
      this.memoryFallback.logs = [];
      this.memoryFallback.syncQueue.clear();
      this.memoryFallback.voiceBlobs.clear();
      this.memoryFallback.voiceChunks.clear();
      this.memoryFallback.caseNotes = [];
      this.memoryFallback.notifications.clear();
      this.memoryFallback.receipts.clear();
      this.memoryFallback.nearbyPeers.clear();
      return;
    }
    const storeNames = [
      STORE_ALERTS,
      STORE_SEEN,
      STORE_RELAY_LOG,
      STORE_SYNC_QUEUE,
      STORE_VOICE_BLOBS,
      STORE_VOICE_CHUNKS,
      STORE_CASE_NOTES,
      STORE_NOTIFICATIONS,
      STORE_MESSAGE_RECEIPTS,
      STORE_NEARBY_DEVICES,
    ];
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeNames, 'readwrite');
      for (const name of storeNames) {
        tx.objectStore(name).clear();
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  /**
   * Clears only relay diagnostics and confirmed local delivery receipts while
   * strictly preserving ALL PENDING and ACCEPTED active cases & pending offline sync items.
   */
  async clearClosedLogsPreservingActive(): Promise<number> {
    const allReceipts = await this.getReceipts();
    let clearedCount = 0;

    if (!this.hasIndexedDb()) {
      clearedCount += this.memoryFallback.logs.length;
      this.memoryFallback.logs = [];
      for (const [id, r] of this.memoryFallback.receipts.entries()) {
        if (r.status === 'CONFIRMED_RECEIVED') {
          this.memoryFallback.receipts.delete(id);
          clearedCount++;
        }
      }
      return clearedCount;
    }

    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_RELAY_LOG, STORE_MESSAGE_RECEIPTS], 'readwrite');
      const logStore = tx.objectStore(STORE_RELAY_LOG);
      logStore.clear();
      const receiptStore = tx.objectStore(STORE_MESSAGE_RECEIPTS);
      for (const r of allReceipts) {
        if (r.status === 'CONFIRMED_RECEIVED') {
          receiptStore.delete(r.receiptId);
          clearedCount++;
        }
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return clearedCount;
  }

  async hasSeenPacket(packetKey: string): Promise<boolean> {
    if (!this.hasIndexedDb()) {
      return this.memoryFallback.seen.has(packetKey);
    }
    const existing = await this.runTx<SeenPacketRecord | undefined>(
      STORE_SEEN,
      'readonly',
      (store) => store.get(packetKey)
    );
    return Boolean(existing);
  }

  async markPacketSeen(record: SeenPacketRecord): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.seen.set(record.packetKey, record);
      return;
    }
    await this.runTx(STORE_SEEN, 'readwrite', (store) => store.put(record));
  }

  async enqueueSync(item: SyncQueueItem): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.syncQueue.set(item.sosId, item);
      return;
    }
    await this.runTx(STORE_SYNC_QUEUE, 'readwrite', (store) => store.put(item));
  }

  async dequeueSync(sosId: string): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.syncQueue.delete(sosId);
      return;
    }
    await this.runTx(STORE_SYNC_QUEUE, 'readwrite', (store) => store.delete(sosId));
  }

  async getSyncQueue(): Promise<SyncQueueItem[]> {
    if (!this.hasIndexedDb()) {
      return Array.from(this.memoryFallback.syncQueue.values()).sort(
        (a, b) => a.queuedAtMs - b.queuedAtMs
      );
    }
    const items = await this.runTx<SyncQueueItem[]>(STORE_SYNC_QUEUE, 'readonly', (store) =>
      store.getAll()
    );
    return (items || []).sort((a, b) => a.queuedAtMs - b.queuedAtMs);
  }

  async appendRelayLog(entry: Omit<RelayLogEntry, 'id'>): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.logs.unshift({ ...entry, id: this.memoryFallback.logs.length + 1 });
      if (this.memoryFallback.logs.length > 120) {
        this.memoryFallback.logs.length = 120;
      }
      return;
    }
    await this.runTx(STORE_RELAY_LOG, 'readwrite', (store) => store.add(entry));
  }

  async getRelayLogs(limit = 40): Promise<RelayLogEntry[]> {
    if (!this.hasIndexedDb()) {
      return this.memoryFallback.logs.slice(0, limit);
    }
    const all = await this.runTx<RelayLogEntry[]>(STORE_RELAY_LOG, 'readonly', (store) =>
      store.getAll()
    );
    return (all || [])
      .sort((a, b) => b.timestampMs - a.timestampMs)
      .slice(0, limit);
  }

  async saveVoiceBlob(record: VoiceBlobRecord): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.voiceBlobs.set(record.audioId, record);
      return;
    }
    await this.runTx(STORE_VOICE_BLOBS, 'readwrite', (store) => store.put(record));
  }

  async getVoiceBlob(audioId: string): Promise<VoiceBlobRecord | undefined> {
    if (!this.hasIndexedDb()) {
      return this.memoryFallback.voiceBlobs.get(audioId);
    }
    return this.runTx<VoiceBlobRecord | undefined>(STORE_VOICE_BLOBS, 'readonly', (store) =>
      store.get(audioId)
    );
  }

  async saveAudioChunk(record: VoiceChunkRecord): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.voiceChunks.set(record.chunkKey, record);
      return;
    }
    await this.runTx(STORE_VOICE_CHUNKS, 'readwrite', (store) => store.put(record));
  }

  async getAudioChunksForAudio(audioId: string): Promise<VoiceChunkRecord[]> {
    if (!this.hasIndexedDb()) {
      return Array.from(this.memoryFallback.voiceChunks.values())
        .filter((c) => c.audioId === audioId)
        .sort((a, b) => a.chunkIndex - b.chunkIndex);
    }
    const db = await this.openDb();
    return new Promise<VoiceChunkRecord[]>((resolve, reject) => {
      const tx = db.transaction(STORE_VOICE_CHUNKS, 'readonly');
      const store = tx.objectStore(STORE_VOICE_CHUNKS);
      const index = store.index('by_audioId');
      const req = index.getAll(audioId);
      req.onsuccess = () =>
        resolve(
          ((req.result as VoiceChunkRecord[]) || []).sort(
            (a, b) => a.chunkIndex - b.chunkIndex
          )
        );
      req.onerror = () => reject(req.error);
    });
  }

  async deleteAudioChunksForAudio(audioId: string): Promise<void> {
    if (!this.hasIndexedDb()) {
      for (const [key, val] of this.memoryFallback.voiceChunks.entries()) {
        if (val.audioId === audioId) {
          this.memoryFallback.voiceChunks.delete(key);
        }
      }
      return;
    }
    const existing = await this.getAudioChunksForAudio(audioId);
    if (existing.length === 0) return;
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_VOICE_CHUNKS, 'readwrite');
      const store = tx.objectStore(STORE_VOICE_CHUNKS);
      for (const chunk of existing) {
        store.delete(chunk.chunkKey);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async saveCaseNote(note: CaseNoteRecord): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.caseNotes.unshift(note);
      return;
    }
    await this.runTx(STORE_CASE_NOTES, 'readwrite', (store) => store.put(note));
  }

  async getCaseNotes(sosId?: string): Promise<CaseNoteRecord[]> {
    const list = !this.hasIndexedDb()
      ? [...this.memoryFallback.caseNotes]
      : (await this.runTx<CaseNoteRecord[]>(STORE_CASE_NOTES, 'readonly', (store) =>
          store.getAll()
        )) || [];
    return list
      .filter((n) => (!sosId ? true : n.sosId === sosId))
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  async saveNotification(item: NotificationInboxItem): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.notifications.set(item.notificationId, item);
      return;
    }
    await this.runTx(STORE_NOTIFICATIONS, 'readwrite', (store) => store.put(item));
  }

  async getAllNotifications(): Promise<NotificationInboxItem[]> {
    const list = !this.hasIndexedDb()
      ? Array.from(this.memoryFallback.notifications.values())
      : (await this.runTx<NotificationInboxItem[]>(
          STORE_NOTIFICATIONS,
          'readonly',
          (store) => store.getAll()
        )) || [];
    return list.sort((a, b) => b.receivedAtMs - a.receivedAtMs);
  }

  async updateNotificationsBySosId(
    sosId: string,
    patch: Partial<NotificationInboxItem>
  ): Promise<void> {
    const all = await this.getAllNotifications();
    const matching = all.filter((n) => n.sosId === sosId);
    for (const item of matching) {
      await this.saveNotification({ ...item, ...patch });
    }
  }

  async markAllNotificationsRead(): Promise<void> {
    const all = await this.getAllNotifications();
    for (const item of all) {
      if (!item.read) {
        await this.saveNotification({ ...item, read: true });
      }
    }
  }

  async saveReceipt(receipt: MessageReceiptRecord): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.receipts.set(receipt.receiptId, receipt);
      return;
    }
    await this.runTx(STORE_MESSAGE_RECEIPTS, 'readwrite', (store) => store.put(receipt));
  }

  async getReceipts(sosId?: string): Promise<MessageReceiptRecord[]> {
    const list = !this.hasIndexedDb()
      ? Array.from(this.memoryFallback.receipts.values())
      : (await this.runTx<MessageReceiptRecord[]>(
          STORE_MESSAGE_RECEIPTS,
          'readonly',
          (store) => store.getAll()
        )) || [];
    return list
      .filter((r) => (!sosId ? true : r.sosId === sosId))
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  async saveNearbyPeer(peer: NearbyPeerRecord): Promise<void> {
    if (!this.hasIndexedDb()) {
      this.memoryFallback.nearbyPeers.set(peer.peerId, peer);
      return;
    }
    await this.runTx(STORE_NEARBY_DEVICES, 'readwrite', (store) => store.put(peer));
  }

  async getNearbyPeers(): Promise<NearbyPeerRecord[]> {
    const list = !this.hasIndexedDb()
      ? Array.from(this.memoryFallback.nearbyPeers.values())
      : (await this.runTx<NearbyPeerRecord[]>(STORE_NEARBY_DEVICES, 'readonly', (store) =>
          store.getAll()
        )) || [];
    return list.sort((a, b) => b.lastSeenMs - a.lastSeenMs);
  }
}

export const offlineStore = new OfflineStore();

/**
 * Merges a remote Firestore SOS record with a local IndexedDB record.
 * Handles offline-to-online conflict reconciliation when two disconnected
 * responders accepted the same SOS before connectivity returned, while preserving
 * local voice attachment readiness and immutable sender audio metadata.
 */
export function reconcileRecords(
  local: SosAlertRecord | undefined,
  remote: SosAlertRecord
): SosAlertRecord {
  if (!local) {
    return {
      ...remote,
      deliveryState: 'DELIVERED_ONLINE',
      pendingCreateSync: false,
      pendingAcceptSync: false,
      pendingCompleteSync: false,
      pendingCancelSync: false,
      voiceUploadState: remote.voiceDownloadUrl ? 'UPLOADED' : remote.voiceAudioId ? 'FAILED' : 'NONE',
    };
  }

  let conflictNote = remote.conflictResolutionNote || local.conflictResolutionNote;

  // Detect offline dual-accept conflict:
  // Local device had an offline claim by responder Y, while remote Firestore
  // has confirmed atomic lock by responder X.
  if (
    local.localOfflineClaimResponderId &&
    remote.responderId &&
    local.localOfflineClaimResponderId !== remote.responderId &&
    (remote.status === 'ACCEPTED' || remote.status === 'COMPLETED')
  ) {
    conflictNote = `Conflict reconciled: Confirmed assignment to ${
      remote.responderName || remote.responderId
    } (server atomic lock). Offline claim by ${
      local.localOfflineClaimResponderName || local.localOfflineClaimResponderId
    } superseded.`;
  }

  const voiceAudioId = remote.voiceAudioId || local.voiceAudioId;
  const voiceDownloadUrl = remote.voiceDownloadUrl || local.voiceDownloadUrl;

  return {
    ...remote,
    // Strictly preserve original sender GPS coordinates & metadata
    latitude: Number.isFinite(remote.latitude) ? remote.latitude : local.latitude,
    longitude: Number.isFinite(remote.longitude) ? remote.longitude : local.longitude,
    accuracyMeters: Number.isFinite(remote.latitude)
      ? remote.accuracyMeters
      : local.accuracyMeters,
    senderId: remote.senderId,
    senderName: remote.senderName,
    geohash: remote.geohash || local.geohash,
    nearbyRadiusKm: remote.nearbyRadiusKm ?? local.nearbyRadiusKm,
    hopCountRemaining: remote.hopCountRemaining ?? local.hopCountRemaining,
    emergencyType: remote.emergencyType || local.emergencyType,
    peopleCount: remote.peopleCount ?? local.peopleCount,
    escalationTiersKm: remote.escalationTiersKm || local.escalationTiersKm,
    responseTimeoutSec: remote.responseTimeoutSec ?? local.responseTimeoutSec,
    cancelledAtClientMs: remote.cancelledAtClientMs ?? local.cancelledAtClientMs,
    voiceAudioId,
    voiceMimeType: remote.voiceMimeType || local.voiceMimeType,
    voiceDurationSec: remote.voiceDurationSec ?? local.voiceDurationSec,
    voiceSizeBytes: remote.voiceSizeBytes ?? local.voiceSizeBytes,
    voiceStoragePath: remote.voiceStoragePath || local.voiceStoragePath,
    voiceDownloadUrl,
    voiceUploadProvider: remote.voiceUploadProvider || local.voiceUploadProvider,
    voiceLocalReady: local.voiceLocalReady,
    voiceUploadState: voiceDownloadUrl
      ? 'UPLOADED'
      : local.voicePendingUpload
      ? local.voiceUploadState
      : voiceAudioId
      ? 'FAILED'
      : 'NONE',
    voicePendingUpload: voiceDownloadUrl ? false : local.voicePendingUpload,
    conflictResolutionNote: conflictNote,
    deliveryState: 'DELIVERED_ONLINE',
    pendingCreateSync: false,
    pendingAcceptSync: false,
    pendingCompleteSync: false,
    pendingCancelSync: false,
  };
}
