import type { MeshPacket, MeshTransportKind, NearbyPeerRecord } from '../types/sos';

// Nordic UART / BeaconMesh custom GATT service UUIDs used by companion Android BLE peripherals
export const SOS_BLE_SERVICE_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const SOS_BLE_RX_CHAR_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'; // Write to peer
export const SOS_BLE_TX_CHAR_UUID = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'; // Notify from peer
const BROADCAST_CHANNEL_NAME = 'beaconmesh_sos_v1';

interface WebBluetoothCharacteristic extends EventTarget {
  value?: DataView;
  startNotifications(): Promise<WebBluetoothCharacteristic>;
  writeValueWithResponse(value: BufferSource): Promise<void>;
}

interface WebBluetoothService {
  getCharacteristic(uuid: string): Promise<WebBluetoothCharacteristic>;
}

interface WebBluetoothServer {
  connected: boolean;
  connect(): Promise<WebBluetoothServer>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<WebBluetoothService>;
}

interface WebBluetoothDevice extends EventTarget {
  id: string;
  name?: string;
  gatt?: WebBluetoothServer;
}

interface WebBluetoothNavigator {
  requestDevice(options: {
    filters?: Array<{ services?: string[] }>;
    optionalServices?: string[];
  }): Promise<WebBluetoothDevice>;
}

interface BlePeerConnection {
  deviceId: string;
  name: string;
  device: WebBluetoothDevice;
  rxCharacteristic: WebBluetoothCharacteristic | null;
  txCharacteristic: WebBluetoothCharacteristic | null;
  connectedAtMs: number;
}

export interface AndroidNativeMeshBridge {
  isAvailable?: () => boolean;
  startBleMesh?: () => void;
  startWifiDirectDiscovery?: () => void;
  startNearbyConnections?: () => void;
  stopNearbyConnections?: () => void;
  connectNearbyEndpoint?: (endpointId: string) => boolean;
  disconnectNearbyEndpoint?: (endpointId: string) => void;
  getDiscoveredNearbyPeersJson?: () => string;
  getRoomQueueCount?: () => number;
  getBluetoothEnabled?: () => boolean;
  getPermissionsStatusJson?: () => string;
  requestAndroidPermissions?: () => void;
  broadcastMeshPacket?: (packetJson: string) => boolean;
  getCachedSosPackets?: () => string;
  getPendingNativeNotificationsJson?: () => string;
  clearNativeNotification?: (sosId: string) => void;
  getMeshDiagnosticsJson?: () => string;
  getCapabilitySummary?: () => string;
}

declare global {
  interface Window {
    AndroidMeshBridge?: AndroidNativeMeshBridge;
  }
}

export const PUBLISHED_HTTPS_APP_URL =
  'https://ais-pre-fluqjfbqoqadz7iwufl5e4-938919846307.asia-northeast1.run.app';

export type BlePermissionState =
  | 'ready'
  | 'policy_blocked'
  | 'denied'
  | 'insecure_context'
  | 'unsupported';

interface DocumentWithPolicy extends Document {
  permissionsPolicy?: {
    allowsFeature?: (feature: string) => boolean;
  };
  featurePolicy?: {
    allowsFeature?: (feature: string) => boolean;
  };
}

function detectBluetoothPolicyBlocked(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const doc = document as DocumentWithPolicy;
    if (doc.permissionsPolicy && typeof doc.permissionsPolicy.allowsFeature === 'function') {
      return doc.permissionsPolicy.allowsFeature('bluetooth') === false;
    }
    if (doc.featurePolicy && typeof doc.featurePolicy.allowsFeature === 'function') {
      return doc.featurePolicy.allowsFeature('bluetooth') === false;
    }
  } catch {
    // Ignore unsupported policy inspection APIs
  }
  return false;
}

export interface MeshCapabilityStatus {
  webBluetoothSupported: boolean;
  isSecureContext: boolean;
  isEmbeddedPreview: boolean;
  bluetoothPolicyBlocked: boolean;
  blePermissionState: BlePermissionState;
  broadcastChannelSupported: boolean;
  androidBridgeAvailable: boolean;
  bluetoothEnabled: boolean | null;
  roomPendingQueueCount: number;
  connectedBlePeers: { deviceId: string; name: string; connectedAtMs: number }[];
  nearbyPeers: NearbyPeerRecord[];
  lastBleError: string | null;
}

type PacketListener = (packet: MeshPacket, transport: MeshTransportKind) => void;
type StatusListener = (status: MeshCapabilityStatus) => void;

class MeshTransportService {
  private channel: BroadcastChannel | null = null;
  private blePeers = new Map<string, BlePeerConnection>();
  private nearbyPeers = new Map<string, NearbyPeerRecord>();
  private bleRxBuffers = new Map<string, string>();
  private packetListeners = new Set<PacketListener>();
  private statusListeners = new Set<StatusListener>();
  private lastBleError: string | null = null;
  private policyBlockedDetected = false;
  private bleDeniedDetected = false;
  private initialized = false;

  init(): void {
    if (this.initialized) return;
    this.initialized = true;
    if (detectBluetoothPolicyBlocked()) {
      this.policyBlockedDetected = true;
      this.lastBleError =
        'Bluetooth is blocked by the embedded preview permissions policy. Open the published HTTPS application in a standalone tab or use the native Android APK.';
    }

    if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      this.channel.onmessage = (event: MessageEvent) => {
        const data = event.data as MeshPacket | undefined;
        if (data && data.sosId && data.packetId) {
          this.emitPacket(data, 'BROADCAST_MESH');
        }
      };
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('android-mesh-packet', (ev: Event) => {
        const customEv = ev as CustomEvent<string | MeshPacket>;
        try {
          const parsed =
            typeof customEv.detail === 'string'
              ? (JSON.parse(customEv.detail) as MeshPacket)
              : customEv.detail;
          if (parsed && parsed.sosId && parsed.packetId) {
            const transport: MeshTransportKind =
              parsed.payload?.sourceChannel === 'OFFLINE_BRIDGE_MESH'
                ? 'NEARBY_CONNECTIONS'
                : 'BLE_GATT';
            this.emitPacket(parsed, transport);
          }
        } catch (err) {
          console.warn('Invalid packet from AndroidMeshBridge:', err);
        }
      });

      window.addEventListener('android-nearby-peers', (ev: Event) => {
        const customEv = ev as CustomEvent<string | NearbyPeerRecord[]>;
        try {
          const peers =
            typeof customEv.detail === 'string'
              ? (JSON.parse(customEv.detail) as NearbyPeerRecord[])
              : customEv.detail;
          if (Array.isArray(peers)) {
            this.nearbyPeers.clear();
            for (const p of peers) {
              if (p?.peerId) {
                this.nearbyPeers.set(p.peerId, p);
              }
            }
            this.notifyStatus();
          }
        } catch (err) {
          console.warn('Invalid nearby peers payload from AndroidMeshBridge:', err);
        }
      });

      window.addEventListener('android-permission-status', () => {
        this.notifyStatus();
      });

      this.refreshNearbyPeersFromBridge();

      // Hydrate any SOS packets persisted natively in Android Room / SharedPreferences
      try {
        const cachedRaw = window.AndroidMeshBridge?.getCachedSosPackets?.();
        if (cachedRaw) {
          const cached = JSON.parse(cachedRaw) as MeshPacket[];
          if (Array.isArray(cached)) {
            for (const pkt of cached) {
              if (pkt && pkt.sosId && pkt.packetId) {
                queueMicrotask(() => this.emitPacket(pkt, 'NEARBY_CONNECTIONS'));
              }
            }
          }
        }
      } catch (err) {
        console.warn('Failed to hydrate native Android cached packets:', err);
      }
    }
  }

  refreshNearbyPeersFromBridge(): NearbyPeerRecord[] {
    if (typeof window === 'undefined' || !window.AndroidMeshBridge?.getDiscoveredNearbyPeersJson) {
      return Array.from(this.nearbyPeers.values());
    }
    try {
      const raw = window.AndroidMeshBridge.getDiscoveredNearbyPeersJson();
      const parsed = raw ? (JSON.parse(raw) as NearbyPeerRecord[]) : [];
      if (Array.isArray(parsed)) {
        this.nearbyPeers.clear();
        for (const peer of parsed) {
          if (peer?.peerId) {
            this.nearbyPeers.set(peer.peerId, peer);
          }
        }
        this.notifyStatus();
      }
    } catch {
      // Ignore malformed bridge JSON
    }
    return Array.from(this.nearbyPeers.values());
  }

  getStatus(): MeshCapabilityStatus {
    const webBluetoothSupported =
      typeof navigator !== 'undefined' && 'bluetooth' in navigator;
    const isSecureContext =
      typeof window !== 'undefined' ? Boolean(window.isSecureContext) : false;
    let isEmbeddedPreview = false;
    try {
      isEmbeddedPreview =
        typeof window !== 'undefined' && window.self !== window.top;
    } catch {
      isEmbeddedPreview = true;
    }
    const bluetoothPolicyBlocked =
      this.policyBlockedDetected || detectBluetoothPolicyBlocked();
    const broadcastChannelSupported = typeof BroadcastChannel !== 'undefined';
    const androidBridgeAvailable =
      typeof window !== 'undefined' &&
      Boolean(window.AndroidMeshBridge?.isAvailable?.() ?? window.AndroidMeshBridge);
    const bluetoothEnabled =
      typeof window !== 'undefined' && window.AndroidMeshBridge?.getBluetoothEnabled
        ? Boolean(window.AndroidMeshBridge.getBluetoothEnabled())
        : null;
    const roomPendingQueueCount =
      typeof window !== 'undefined' && window.AndroidMeshBridge?.getRoomQueueCount
        ? Number(window.AndroidMeshBridge.getRoomQueueCount() || 0)
        : 0;

    let blePermissionState: BlePermissionState = 'ready';
    if (!webBluetoothSupported) {
      blePermissionState = 'unsupported';
    } else if (!isSecureContext) {
      blePermissionState = 'insecure_context';
    } else if (bluetoothPolicyBlocked) {
      blePermissionState = 'policy_blocked';
    } else if (this.bleDeniedDetected) {
      blePermissionState = 'denied';
    }

    return {
      webBluetoothSupported,
      isSecureContext,
      isEmbeddedPreview,
      bluetoothPolicyBlocked,
      blePermissionState,
      broadcastChannelSupported,
      androidBridgeAvailable,
      bluetoothEnabled,
      roomPendingQueueCount,
      connectedBlePeers: Array.from(this.blePeers.values()).map((p) => ({
        deviceId: p.deviceId,
        name: p.name,
        connectedAtMs: p.connectedAtMs,
      })),
      nearbyPeers: Array.from(this.nearbyPeers.values()),
      lastBleError: this.lastBleError,
    };
  }

  onPacket(listener: PacketListener): () => void {
    this.packetListeners.add(listener);
    return () => this.packetListeners.delete(listener);
  }

  onStatusChange(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.getStatus());
    return () => this.statusListeners.delete(listener);
  }

  private notifyStatus(): void {
    const snapshot = this.getStatus();
    for (const listener of this.statusListeners) {
      listener(snapshot);
    }
  }

  private emitPacket(packet: MeshPacket, transport: MeshTransportKind): void {
    for (const listener of this.packetListeners) {
      listener(packet, transport);
    }
  }

  async connectBlePeer(): Promise<{ connected: boolean; peerName?: string; error?: string }> {
    if (typeof navigator === 'undefined' || !('bluetooth' in navigator)) {
      const msg =
        'Web Bluetooth API is not supported in this browser. Open FieldLink in Chrome/Edge on Android or Desktop over HTTPS, or install the native Android APK.';
      this.lastBleError = msg;
      this.notifyStatus();
      return { connected: false, error: msg };
    }

    if (typeof window !== 'undefined' && !window.isSecureContext) {
      const msg =
        'Web Bluetooth requires a secure HTTPS context. Open the published HTTPS application URL or use the native Android APK.';
      this.lastBleError = msg;
      this.notifyStatus();
      return { connected: false, error: msg };
    }

    if (detectBluetoothPolicyBlocked()) {
      this.policyBlockedDetected = true;
      const msg =
        'Bluetooth is disallowed by the embedded preview permissions policy. Open the published HTTPS application in a new browser tab or install the native Android APK to use Bluetooth / Nearby Connections.';
      this.lastBleError = msg;
      this.notifyStatus();
      return { connected: false, error: msg };
    }

    try {
      this.lastBleError = null;
      this.bleDeniedDetected = false;
      const bleNav = (navigator as unknown as { bluetooth: WebBluetoothNavigator })
        .bluetooth;
      const device = await bleNav.requestDevice({
        filters: [{ services: [SOS_BLE_SERVICE_UUID] }],
        optionalServices: [SOS_BLE_SERVICE_UUID],
      });

      if (!device.gatt) {
        throw new Error('Selected BLE device does not expose a GATT server.');
      }

      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(SOS_BLE_SERVICE_UUID);
      const rxCharacteristic = await service.getCharacteristic(SOS_BLE_RX_CHAR_UUID);
      const txCharacteristic = await service.getCharacteristic(SOS_BLE_TX_CHAR_UUID);

      await txCharacteristic.startNotifications();
      txCharacteristic.addEventListener('characteristicvaluechanged', (ev: Event) => {
        const target = ev.target as WebBluetoothCharacteristic;
        if (!target.value) return;
        const chunk = new TextDecoder().decode(target.value);
        this.handleIncomingBleChunk(device.id, chunk);
      });

      device.addEventListener('gattserverdisconnected', () => {
        this.blePeers.delete(device.id);
        this.bleRxBuffers.delete(device.id);
        this.notifyStatus();
      });

      const peerName = device.name || `BLE-Node-${device.id.slice(0, 6)}`;
      this.blePeers.set(device.id, {
        deviceId: device.id,
        name: peerName,
        device,
        rxCharacteristic,
        txCharacteristic,
        connectedAtMs: Date.now(),
      });

      this.notifyStatus();
      return { connected: true, peerName };
    } catch (err) {
      const errName = err instanceof Error ? err.name : '';
      const rawMsg =
        err instanceof Error ? err.message : 'Bluetooth pairing cancelled or failed.';
      let msg = rawMsg;

      if (
        errName === 'SecurityError' ||
        /permissions?\s*policy|feature\s*bluetooth\s*is\s*disallowed/i.test(rawMsg)
      ) {
        this.policyBlockedDetected = true;
        msg =
          'Bluetooth is disallowed by the embedded preview permissions policy. Open the published HTTPS application in a new browser tab or install the native Android APK to use Bluetooth / Nearby Connections.';
      } else if (errName === 'NotAllowedError') {
        this.bleDeniedDetected = true;
        msg =
          'Bluetooth permission was denied or cancelled. Allow Bluetooth permission in browser site settings and click Pair Web BLE Peer to retry.';
      } else if (errName === 'NotFoundError') {
        msg =
          'No nearby BeaconMesh BLE peripheral was selected. Ensure the other Android phone is running FieldLink with Bluetooth enabled, then retry.';
      }

      this.lastBleError = msg;
      this.notifyStatus();
      return { connected: false, error: msg };
    }
  }

  disconnectBlePeer(deviceId: string): void {
    const peer = this.blePeers.get(deviceId);
    if (peer?.device.gatt?.connected) {
      peer.device.gatt.disconnect();
    }
    this.blePeers.delete(deviceId);
    this.bleRxBuffers.delete(deviceId);
    this.notifyStatus();
  }

  private handleIncomingBleChunk(peerId: string, chunk: string): void {
    const prev = this.bleRxBuffers.get(peerId) || '';
    let combined = prev + chunk;
    if (combined.length > 65536) {
      combined = combined.slice(combined.length - 65536);
    }

    while (true) {
      const newlineIdx = combined.indexOf('\n');
      if (newlineIdx === -1) {
        this.bleRxBuffers.set(peerId, combined);
        return;
      }

      const line = combined.slice(0, newlineIdx).trim();
      combined = combined.slice(newlineIdx + 1);
      if (!line) continue;

      try {
        const packet = JSON.parse(line) as MeshPacket;
        if (packet && packet.sosId && packet.packetId) {
          this.emitPacket(packet, 'BLE_GATT');
        }
      } catch (err) {
        console.warn('Failed to parse BLE mesh packet:', err);
      }
    }
  }

  async broadcastPacket(packet: MeshPacket): Promise<MeshTransportKind[]> {
    const usedTransports: MeshTransportKind[] = [];

    // 1. Cross-window / PWA peer BroadcastChannel
    if (this.channel) {
      this.channel.postMessage(packet);
      usedTransports.push('BROADCAST_MESH');
    }

    // 2. Native Android Nearby Connections / BLE Advertising / Wi-Fi Direct Bridge
    if (typeof window !== 'undefined' && window.AndroidMeshBridge?.broadcastMeshPacket) {
      try {
        const ok = window.AndroidMeshBridge.broadcastMeshPacket(JSON.stringify(packet));
        if (ok) {
          usedTransports.push('NEARBY_CONNECTIONS');
        }
      } catch (err) {
        console.warn('AndroidMeshBridge broadcast failed:', err);
      }
    }

    // 3. Connected Web Bluetooth GATT Peripherals (20-byte safe chunking with newline delimiter)
    if (this.blePeers.size > 0) {
      const encoded = new TextEncoder().encode(`${JSON.stringify(packet)}\n`);
      const CHUNK_SIZE = 20;
      let anyBleSent = false;

      for (const peer of this.blePeers.values()) {
        if (!peer.device.gatt?.connected || !peer.rxCharacteristic) continue;
        try {
          for (let offset = 0; offset < encoded.length; offset += CHUNK_SIZE) {
            const slice = encoded.slice(offset, offset + CHUNK_SIZE);
            await peer.rxCharacteristic.writeValueWithResponse(slice);
          }
          anyBleSent = true;
        } catch (err) {
          console.warn(`BLE write failed for peer ${peer.name}:`, err);
        }
      }
      if (anyBleSent) {
        usedTransports.push('BLE_GATT');
      }
    }

    return usedTransports;
  }

  startNativeAndroidDiscovery(): boolean {
    if (typeof window === 'undefined' || !window.AndroidMeshBridge) {
      return false;
    }
    window.AndroidMeshBridge.startNearbyConnections?.();
    window.AndroidMeshBridge.startBleMesh?.();
    window.AndroidMeshBridge.startWifiDirectDiscovery?.();
    this.refreshNearbyPeersFromBridge();
    return true;
  }

  connectNativeNearbyEndpoint(endpointId: string): boolean {
    if (typeof window === 'undefined' || !window.AndroidMeshBridge?.connectNearbyEndpoint) {
      return false;
    }
    const ok = window.AndroidMeshBridge.connectNearbyEndpoint(endpointId);
    this.refreshNearbyPeersFromBridge();
    return ok;
  }

  disconnectNativeNearbyEndpoint(endpointId: string): void {
    window.AndroidMeshBridge?.disconnectNearbyEndpoint?.(endpointId);
    this.refreshNearbyPeersFromBridge();
  }
}

export const meshTransport = new MeshTransportService();
