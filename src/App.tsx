import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  AlertOctagon,
  Bell,
  LogIn,
  Menu,
  Search,
  ShieldAlert,
} from 'lucide-react';
import { CaseDetailsPanel } from './components/CaseDetailsPanel';
import { CaseNotesView } from './components/CaseNotesView';
import { EmergencyAlertOverlay } from './components/EmergencyAlertOverlay';
import { EmergencyMap } from './components/EmergencyMap';
import { LiveSosTestingView } from './components/LiveSosTestingView';
import { NearbyDevicesView } from './components/NearbyDevicesView';
import { NotificationInboxDrawer } from './components/NotificationInboxDrawer';
import { ReceivedAlertsView } from './components/ReceivedAlertsView';
import { RescueTeamsView } from './components/RescueTeamsView';
import { Sidebar, type DashboardTab } from './components/Sidebar';
import { SosCaseCard } from './components/SosCaseCard';
import { SosModal } from './components/SosModal';
import {
  auth,
  registerFcmTokenIfConfigured,
  signInWithGoogle,
  signOutUser,
  testFirestoreConnection,
} from './services/firebase';
import {
  acquireDeviceGpsFix,
  checkGpsPermissionState,
  type GpsPermissionState,
} from './services/geolocation';
import {
  meshTransport,
  PUBLISHED_HTTPS_APP_URL,
  type MeshCapabilityStatus,
} from './services/meshTransport';
import { notificationService } from './services/notifications';
import { sosEngine, type SosEngineStateSnapshot } from './services/sosEngine';
import type {
  EmergencyType,
  GeoFix,
  SosAlertRecord,
  UserDeviceProfile,
} from './types/sos';
import {
  calculateHaversineKm,
  getOrCreatePersistentDeviceId,
} from './utils/geo';

type CaseFilter = 'ALL' | 'PENDING' | 'ACCEPTED' | 'COMPLETED';

interface BatteryManagerLike extends EventTarget {
  level: number;
  charging: boolean;
}

interface NavigatorWithBattery extends Navigator {
  getBattery?: () => Promise<BatteryManagerLike>;
}

const RADIUS_OPTIONS = [
  { label: '5 km radius', value: 5 },
  { label: '10 km radius', value: 10 },
  { label: '25 km radius', value: 25 },
  { label: '50 km radius', value: 50 },
  { label: 'All distances', value: 500 },
];

const TAB_META: Record<
  DashboardTab,
  { breadcrumb: string; heading: string; subtitle: string }
> = {
  overview: {
    breadcrumb: 'Overview',
    heading: 'Response Overview',
    subtitle:
      'Live incoming emergency SOS queue, GPS coordinates, voice notes, and offline mesh sync.',
  },
  all_cases: {
    breadcrumb: 'All Cases',
    heading: 'All Emergency Cases',
    subtitle:
      'Search, filter, and manage every online Firestore alert and local mesh emergency record.',
  },
  incident_map: {
    breadcrumb: 'Incident Map',
    heading: 'Live Incident Map',
    subtitle:
      'Real-time geospatial pins for active, in-progress, and completed SOS alerts.',
  },
  rescue_teams: {
    breadcrumb: 'Rescue Teams',
    heading: 'Rescue Teams & Mesh Transport',
    subtitle:
      'Registered responder devices, active SOS deployments, BLE mesh peers, and cloud sync queue.',
  },
  case_notes: {
    breadcrumb: 'Case Notes',
    heading: 'Case Notes & Audit Log',
    subtitle:
      'Persistent field notes logged by responders and offline-to-online conflict reconciliation records.',
  },
  received_alerts: {
    breadcrumb: 'Received Alerts',
    heading: 'Received Emergency Alerts',
    subtitle:
      'Incoming FCM, WebSocket, and offline mesh SOS alerts with Accept, Reject, voice playback, and navigation links.',
  },
  nearby_devices: {
    breadcrumb: 'Nearby Devices',
    heading: 'Nearby Devices & Mesh Peers',
    subtitle:
      'Discover and connect to nearby phones via Android Nearby Connections, Web Bluetooth GATT, or live WebSocket.',
  },
  live_testing: {
    breadcrumb: 'Live SOS Testing',
    heading: 'Live Multi-Phone SOS Testing',
    subtitle:
      'Real-time diagnostics for Auth, FCM registration, GPS lock, offline Room/IndexedDB queue, and delivery ACK receipts.',
  },
};

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [firestoreReachable, setFirestoreReachable] = useState(true);
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);

  const [engineState, setEngineState] = useState<SosEngineStateSnapshot>({
    alerts: [],
    notifications: [],
    relayLogs: [],
    caseNotes: [],
    receipts: [],
    nearbyPeers: [],
    pendingQueue: [],
    pendingSyncCount: 0,
    lastSyncResult: null,
    escalationStatusBySosId: {},
    pendingNotificationAction: null,
    backendDiagnostics: {
      wsConnected: false,
      registeredDevicesCount: 0,
      connectedWebSocketsCount: 0,
      activePeers: [],
      lastNotifySummary: null,
      lastError: null,
    },
    liveMetrics: {
      userId: null,
      userDisplayName: 'Guest (Offline Mode)',
      authenticated: false,
      fcmTokenStatus: 'UNAUTHENTICATED',
      fcmTokenPreview: null,
      gpsFix: null,
      internetOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
      firestoreReachable: false,
      bluetoothStatus: 'Checking Bluetooth/Nearby...',
      nearbyDiscoveredCount: 0,
      totalSosSent: 0,
      totalSosReceived: 0,
      pendingOfflineCount: 0,
      deliveredCount: 0,
      notificationDeliveredCount: 0,
      failedCount: 0,
      connectionFailedCount: 0,
      lastConnectionError: null,
      waitingForNearbyDevice: true,
      deliveryModeSummary: 'IDLE',
      lastSyncAtMs: null,
    },
  });
  const [meshStatus, setMeshStatus] = useState<MeshCapabilityStatus>(() =>
    meshTransport.getStatus()
  );

  // Device GPS state
  const [currentFix, setCurrentFix] = useState<GeoFix | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [gpsPermissionState, setGpsPermissionState] =
    useState<GpsPermissionState>('prompt');
  const [isAcquiringGps, setIsAcquiringGps] = useState(false);
  const gpsWatchIdRef = useRef<number | null>(null);

  // User responder preferences
  const [alertRadiusKm, setAlertRadiusKm] = useState<number>(() => {
    const saved = window.localStorage.getItem('beaconmesh_radius_km');
    return saved ? Number(saved) || 25 : 25;
  });
  const [notifPermission, setNotifPermission] = useState<
    NotificationPermission | 'unsupported'
  >(() => notificationService.getPermissionState());
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(
    () => window.localStorage.getItem('beaconmesh_notifs') !== 'false'
  );
  const [fcmToken, setFcmToken] = useState<string | null>(null);
  const [fcmErrorReason, setFcmErrorReason] = useState<string | null>(null);
  const [batteryStatus, setBatteryStatus] = useState<{
    level: number | null;
    charging: boolean | null;
  }>({ level: null, charging: null });
  const batteryStatusRef = useRef(batteryStatus);
  batteryStatusRef.current = batteryStatus;

  // Navigation & UI state
  const [activeTab, setActiveTab] = useState<DashboardTab>('overview');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [filter, setFilter] = useState<CaseFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedSosId, setSelectedSosId] = useState<string | null>(null);
  const [isSosModalOpen, setIsSosModalOpen] = useState(false);
  const [isInboxOpen, setIsInboxOpen] = useState(false);
  const [dismissedNotifIds, setDismissedNotifIds] = useState<Set<string>>(
    () => new Set()
  );
  const [acceptingSosId, setAcceptingSosId] = useState<string | null>(null);
  const [completingSosId, setCompletingSosId] = useState<string | null>(null);
  const [retryingVoiceSosId, setRetryingVoiceSosId] = useState<string | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);

  const deviceId = useMemo(() => getOrCreatePersistentDeviceId(), []);

  // Google Maps quota listener
  useEffect(() => {
    const handler = () => setGmpQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', handler);
    return () => window.removeEventListener('gmp-quota-exceeded', handler);
  }, []);

  // Initialize SOS engine & mesh status listeners
  useEffect(() => {
    void sosEngine.init();
    const unsubEngine = sosEngine.subscribe((snapshot) => {
      setEngineState(snapshot);
    });
    const unsubMesh = meshTransport.onStatusChange((status) => {
      setMeshStatus(status);
    });
    void testFirestoreConnection().then((res) => {
      setFirestoreReachable(res.connected);
    });

    return () => {
      unsubEngine();
      unsubMesh();
    };
  }, []);

  // Online/Offline browser events + auto sync on reconnect
  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      void testFirestoreConnection().then((res) => setFirestoreReachable(res.connected));
      void sosEngine.refreshDeviceStatus();
      void sosEngine.syncOfflineQueue().then((res) => {
        if (res.synced > 0) {
          setActionFeedback({
            type: 'info',
            text: `Internet restored: synchronized ${res.synced} offline record(s)${
              res.conflicts > 0
                ? ` and reconciled ${res.conflicts} responder conflict(s).`
                : '.'
            }`,
          });
        }
      });
    };
    const handleOffline = () => {
      setIsOnline(false);
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Start live watch only after location permission is granted
  const startGpsWatch = useCallback(() => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) return;
    if (gpsWatchIdRef.current !== null) return;
    gpsWatchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        const fix: GeoFix = {
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracyMeters: pos.coords.accuracy ?? 20,
          capturedAtMs: pos.timestamp || Date.now(),
        };
        setCurrentFix(fix);
        sosEngine.setLocationFix(fix);
        setGpsPermissionState('granted');
        setGpsError(null);
      },
      () => {
        // Explicit user errors are surfaced by acquireDeviceGpsFix()
      },
      { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 }
    );
  }, []);

  // Permission-checked GPS acquisition with high-accuracy -> network location fallback (never fake coordinates)
  const refreshGps = useCallback(() => {
    setIsAcquiringGps(true);
    setGpsError(null);
    void acquireDeviceGpsFix().then((res) => {
      setIsAcquiringGps(false);
      setGpsPermissionState(res.permissionState);
      if (res.fix) {
        setCurrentFix(res.fix);
        sosEngine.setLocationFix(res.fix);
        setGpsError(null);
        startGpsWatch();
      } else {
        setCurrentFix(null);
        setGpsError(res.error);
      }
    });
  }, [startGpsWatch]);

  // On load: check permission first; only auto-acquire GPS if already granted (otherwise request after user interaction)
  useEffect(() => {
    let cancelled = false;
    void checkGpsPermissionState().then((perm) => {
      if (cancelled) return;
      setGpsPermissionState(perm);
      if (perm === 'granted') {
        refreshGps();
      } else if (perm === 'denied') {
        setGpsError(
          'Location permission denied. Enable Location access in browser or Android settings, then click Retry GPS.'
        );
      } else if (perm === 'unsupported') {
        setGpsError('Geolocation API is not supported by this browser.');
      }
    });

    return () => {
      cancelled = true;
      if (
        gpsWatchIdRef.current !== null &&
        typeof navigator !== 'undefined' &&
        'geolocation' in navigator
      ) {
        navigator.geolocation.clearWatch(gpsWatchIdRef.current);
        gpsWatchIdRef.current = null;
      }
    };
  }, [refreshGps]);

  // Listen for native Android FCM token events emitted by MainActivity.kt
  useEffect(() => {
    const onNativeFcmToken = (ev: Event) => {
      const detail = (ev as CustomEvent<string>).detail;
      if (typeof detail === 'string' && detail.trim()) {
        setFcmToken(detail.trim());
        setFcmErrorReason(null);
      }
    };
    window.addEventListener('android-fcm-token', onNativeFcmToken);
    return () => window.removeEventListener('android-fcm-token', onNativeFcmToken);
  }, []);

  // Firebase Auth listener & immediate context + FCM registration
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (nextUser) => {
      setUser(nextUser);

      if (nextUser && nextUser.emailVerified) {
        const baseProfile: UserDeviceProfile = {
          uid: nextUser.uid,
          displayName:
            nextUser.displayName || nextUser.email?.split('@')[0] || 'Responder',
          email: nextUser.email || 'unknown@example.com',
          deviceId,
          alertRadiusKm,
          notificationsEnabled,
          lastKnownLat: currentFix?.latitude,
          lastKnownLng: currentFix?.longitude,
          locationAccuracyM: currentFix?.accuracyMeters,
          batteryLevel: batteryStatusRef.current.level,
          isCharging: batteryStatusRef.current.charging,
        };
        sosEngine.setUserContext(nextUser, baseProfile);
        setAuthReady(true);

        const fcmRes = await registerFcmTokenIfConfigured();
        if (fcmRes.token) {
          setFcmToken(fcmRes.token);
          setFcmErrorReason(null);
        } else if (fcmRes.reason) {
          setFcmErrorReason(fcmRes.reason);
        }
        const profileWithFcm: UserDeviceProfile = {
          ...baseProfile,
          fcmToken: fcmRes.token || undefined,
        };
        sosEngine.setUserContext(nextUser, profileWithFcm);
        void sosEngine.upsertUserProfile(profileWithFcm);
      } else {
        setFcmToken(null);
        sosEngine.setUserContext(null, null);
        setAuthReady(true);
      }
    });
    return () => unsub();
  }, [deviceId]);

  // Keep user profile coordinates, radius & FCM token synced when updated
  useEffect(() => {
    window.localStorage.setItem('beaconmesh_radius_km', String(alertRadiusKm));
    window.localStorage.setItem(
      'beaconmesh_notifs',
      String(notificationsEnabled)
    );
    if (user && user.emailVerified) {
      const profile: UserDeviceProfile = {
        uid: user.uid,
        displayName: user.displayName || user.email?.split('@')[0] || 'Responder',
        email: user.email || 'unknown@example.com',
        deviceId,
        alertRadiusKm,
        notificationsEnabled,
        lastKnownLat: currentFix?.latitude,
        lastKnownLng: currentFix?.longitude,
        locationAccuracyM: currentFix?.accuracyMeters,
        fcmToken: fcmToken || undefined,
        batteryLevel: batteryStatusRef.current.level,
        isCharging: batteryStatusRef.current.charging,
      };
      sosEngine.setUserContext(user, profile);
      if (isOnline) {
        void sosEngine.upsertUserProfile(profile);
      }
    }
  }, [
    user,
    deviceId,
    alertRadiusKm,
    notificationsEnabled,
    currentFix,
    isOnline,
    fcmToken,
  ]);

  // Keep engine FCM registration telemetry synced
  useEffect(() => {
    if (!user || !user.emailVerified) {
      sosEngine.setFcmRegistrationState('UNAUTHENTICATED', null);
      return;
    }
    if (fcmToken) {
      sosEngine.setFcmRegistrationState(
        'REGISTERED',
        `${fcmToken.slice(0, 12)}...${fcmToken.slice(-6)}`
      );
      return;
    }
    if (notifPermission !== 'granted') {
      sosEngine.setFcmRegistrationState('PERMISSION_NEEDED', null);
      return;
    }
    sosEngine.setFcmRegistrationState('UNCONFIGURED', null);
  }, [user, fcmToken, notifPermission]);

  // Monitor real device battery hardware telemetry via Battery Status API
  useEffect(() => {
    if (typeof navigator === 'undefined') return;
    const navWithBattery = navigator as NavigatorWithBattery;
    if (typeof navWithBattery.getBattery !== 'function') return;

    let cancelled = false;
    let attachedBattery: BatteryManagerLike | null = null;

    const handleBatteryChange = () => {
      if (cancelled || !attachedBattery) return;
      const pct = Math.max(
        0,
        Math.min(100, Math.round(attachedBattery.level * 100))
      );
      const charging = Boolean(attachedBattery.charging);
      setBatteryStatus((prev) =>
        prev.level === pct && prev.charging === charging
          ? prev
          : { level: pct, charging }
      );
    };

    void navWithBattery
      .getBattery()
      .then((battery) => {
        if (cancelled) return;
        attachedBattery = battery;
        handleBatteryChange();
        battery.addEventListener('levelchange', handleBatteryChange);
        battery.addEventListener('chargingchange', handleBatteryChange);
      })
      .catch(() => {
        // Battery API unavailable or blocked by browser privacy policy
      });

    return () => {
      cancelled = true;
      if (attachedBattery) {
        attachedBattery.removeEventListener('levelchange', handleBatteryChange);
        attachedBattery.removeEventListener(
          'chargingchange',
          handleBatteryChange
        );
      }
    };
  }, []);

  // Push battery telemetry changes to backend device registry without Firestore write churn
  useEffect(() => {
    if (batteryStatus.level === null && batteryStatus.charging === null) return;
    if (!user || !user.emailVerified || !isOnline) return;
    const profile: UserDeviceProfile = {
      uid: user.uid,
      displayName: user.displayName || user.email?.split('@')[0] || 'Responder',
      email: user.email || 'unknown@example.com',
      deviceId,
      alertRadiusKm,
      notificationsEnabled,
      lastKnownLat: currentFix?.latitude,
      lastKnownLng: currentFix?.longitude,
      locationAccuracyM: currentFix?.accuracyMeters,
      fcmToken: fcmToken || undefined,
      batteryLevel: batteryStatus.level,
      isCharging: batteryStatus.charging,
    };
    sosEngine.setUserContext(user, profile);
    void sosEngine.registerDeviceWithBackend(profile);
  }, [
    batteryStatus,
    user,
    deviceId,
    alertRadiusKm,
    notificationsEnabled,
    currentFix,
    fcmToken,
    isOnline,
  ]);

  const effectiveOnline = isOnline && firestoreReachable;

  // Derived 6 KPI metrics from real data
  const metrics = useMemo(() => {
    const all = engineState.alerts;
    const newAlerts = all.filter((a) => a.status === 'PENDING').length;
    const inProgress = all.filter((a) => a.status === 'ACCEPTED').length;
    const completed = all.filter((a) => a.status === 'COMPLETED').length;
    const activeCases = newAlerts + inProgress;
    const registeredPeers = engineState.backendDiagnostics.activePeers.length;
    const blePeers = meshStatus.connectedBlePeers.length;
    const teamsAvailable =
      (registeredPeers > 0 ? registeredPeers : user ? 1 : 0) + blePeers;
    return {
      total: all.length,
      activeCases,
      newAlerts,
      teamsAvailable,
      inProgress,
      completed,
    };
  }, [
    engineState.alerts,
    engineState.backendDiagnostics.activePeers.length,
    meshStatus.connectedBlePeers.length,
    user,
  ]);

  const activeOverlayNotification = useMemo(
    () =>
      engineState.notifications.find(
        (n) => n.outcome === 'PENDING' && !dismissedNotifIds.has(n.notificationId)
      ) || null,
    [engineState.notifications, dismissedNotifIds]
  );

  const unreadInboxCount = useMemo(
    () =>
      engineState.notifications.filter(
        (n) => n.outcome === 'PENDING' || !n.read
      ).length,
    [engineState.notifications]
  );

  const filteredAlerts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return engineState.alerts.filter((a) => {
      if (filter !== 'ALL' && a.status !== filter) return false;
      if (
        currentFix &&
        alertRadiusKm < 500 &&
        Number.isFinite(a.latitude) &&
        Number.isFinite(a.longitude)
      ) {
        const dist = calculateHaversineKm(
          currentFix.latitude,
          currentFix.longitude,
          a.latitude,
          a.longitude
        );
        if (a.status === 'PENDING' && a.deviceId !== deviceId && dist > alertRadiusKm) {
          return false;
        }
      }
      if (!q) return true;
      return (
        a.sosId.toLowerCase().includes(q) ||
        a.senderName.toLowerCase().includes(q) ||
        a.message.toLowerCase().includes(q) ||
        (a.emergencyType || '').toLowerCase().includes(q) ||
        (a.responderName || '').toLowerCase().includes(q) ||
        (q === 'voice' && Boolean(a.voiceAudioId))
      );
    });
  }, [engineState.alerts, filter, searchQuery, currentFix, alertRadiusKm, deviceId]);

  const selectedAlert = useMemo(() => {
    if (selectedSosId) {
      const exact = engineState.alerts.find((a) => a.sosId === selectedSosId);
      if (exact) return exact;
    }
    return filteredAlerts[0] || engineState.alerts[0] || null;
  }, [selectedSosId, filteredAlerts, engineState.alerts]);

  const selectedCaseNotes = useMemo(() => {
    if (!selectedAlert) return [];
    return engineState.caseNotes.filter((n) => n.sosId === selectedAlert.sosId);
  }, [engineState.caseNotes, selectedAlert]);

  // Handlers
  const handleSignIn = async () => {
    setActionFeedback(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      setActionFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Google Sign-In failed.',
      });
    }
  };

  const handleToggleNotifications = async () => {
    if (notifPermission !== 'granted') {
      const result = await notificationService.requestPermission();
      setNotifPermission(result);
      if (result === 'denied') {
        setFcmErrorReason(
          'Notification permission denied in browser settings. Enable Notifications and retry.'
        );
        setActionFeedback({
          type: 'error',
          text: 'Notification permission denied. Allow notifications in Chrome/Android browser site settings, then click Retry.',
        });
        return;
      }
      if (result === 'unsupported') {
        setActionFeedback({
          type: 'error',
          text: 'Browser Notifications API is not supported in this context. Open the published HTTPS URL or native Android APK.',
        });
        return;
      }
      if (result === 'granted') {
        setNotificationsEnabled(true);
        const fcmRes = await registerFcmTokenIfConfigured();
        if (fcmRes.token) {
          setFcmToken(fcmRes.token);
          setFcmErrorReason(null);
          if (user && user.emailVerified) {
            await sosEngine.upsertUserProfile({
              uid: user.uid,
              displayName: user.displayName || 'Responder',
              email: user.email || 'unknown@example.com',
              deviceId,
              alertRadiusKm,
              notificationsEnabled: true,
              lastKnownLat: currentFix?.latitude,
              lastKnownLng: currentFix?.longitude,
              locationAccuracyM: currentFix?.accuracyMeters,
              fcmToken: fcmRes.token,
            });
          }
          setActionFeedback({
            type: 'success',
            text: 'Push notifications enabled and device FCM token saved to Firestore.',
          });
        } else if (fcmRes.reason) {
          setFcmErrorReason(fcmRes.reason);
          setActionFeedback({
            type: 'info',
            text: `Browser notifications enabled (${fcmRes.reason}).`,
          });
        }
      }
      return;
    }
    const nextEnabled = !notificationsEnabled;
    setNotificationsEnabled(nextEnabled);
    if (nextEnabled && !fcmToken && user && user.emailVerified) {
      const fcmRes = await registerFcmTokenIfConfigured();
      if (fcmRes.token) {
        setFcmToken(fcmRes.token);
        setFcmErrorReason(null);
      } else if (fcmRes.reason) {
        setFcmErrorReason(fcmRes.reason);
      }
    }
  };

  const handleSubmitSos = async (params: {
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
  }): Promise<SosAlertRecord> => {
    const record = await sosEngine.sendSosAlert({
      ...params,
      isOnline: effectiveOnline,
    });
    setSelectedSosId(record.sosId);
    const voiceLabel = record.voiceAudioId ? ' + voice note' : '';
    setActionFeedback({
      type: record.voiceUploadState === 'FAILED' ? 'info' : 'success',
      text:
        record.deliveryState === 'DELIVERED_ONLINE'
          ? record.voiceUploadState === 'FAILED'
            ? `SOS ${record.sosId} dispatched online; voice upload failed (saved locally for retry).`
            : `SOS ${record.sosId}${voiceLabel} dispatched online (${(
                record.escalationTiersKm || [1, 3, 5]
              ).join(' → ')} km tiers).`
          : `SOS ${record.sosId}${voiceLabel} saved locally (${record.deliveryState}) and queued for sync.`,
    });
    return record;
  };

  const handleRetryVoiceUpload = async (sosId: string) => {
    setRetryingVoiceSosId(sosId);
    setActionFeedback(null);
    try {
      const res = await sosEngine.retryVoiceUpload(sosId);
      if (res.ok) {
        setActionFeedback({
          type: 'success',
          text: `Voice recording for SOS ${sosId} uploaded and attached.`,
        });
      } else {
        setActionFeedback({
          type: 'error',
          text: res.error || 'Voice upload retry failed.',
        });
      }
    } finally {
      setRetryingVoiceSosId(null);
    }
  };

  const handleAcceptSos = useCallback(
    async (sosId: string) => {
      setAcceptingSosId(sosId);
      setActionFeedback(null);
      try {
        const res = await sosEngine.acceptSosAlert({
          sosId,
          responderName:
            user?.displayName || `Responder ${deviceId.slice(-6)}`,
          isOnline: effectiveOnline,
        });
        if (res.ok && res.record) {
          setSelectedSosId(sosId);
          setIsInboxOpen(false);
          setActiveTab((prev) =>
            prev === 'overview' || prev === 'all_cases' || prev === 'incident_map'
              ? prev
              : 'overview'
          );
          setActionFeedback({
            type: 'success',
            text: `SOS ${sosId} accepted. Exact GPS location & navigation unlocked in Case Details.`,
          });
        } else {
          setActionFeedback({
            type: 'error',
            text: res.error || 'Unable to accept SOS.',
          });
        }
      } finally {
        setAcceptingSosId(null);
      }
    },
    [user?.displayName, deviceId, effectiveOnline]
  );

  const handleRejectSos = useCallback(
    async (sosId: string, tierRadiusKm?: number) => {
      await sosEngine.rejectSosAlert({ sosId, tierRadiusKm });
      setActionFeedback({
        type: 'info',
        text: `SOS ${sosId} rejected on this device and escalated to next nearby responders.`,
      });
    },
    []
  );

  const handleCancelSos = async (sosId: string) => {
    setActionFeedback(null);
    const res = await sosEngine.cancelSosAlert({
      sosId,
      isOnline: effectiveOnline,
    });
    if (res.ok) {
      setActionFeedback({
        type: 'info',
        text: `SOS ${sosId} cancelled and all active responder alerts stopped.`,
      });
    } else {
      setActionFeedback({
        type: 'error',
        text: res.error || 'Unable to cancel SOS.',
      });
    }
  };

  const handleCompleteSos = async (sosId: string) => {
    setCompletingSosId(sosId);
    setActionFeedback(null);
    try {
      const res = await sosEngine.completeSosAlert({
        sosId,
        isOnline: effectiveOnline,
      });
      if (res.ok) {
        setActionFeedback({
          type: 'success',
          text: `SOS ${sosId} marked completed.`,
        });
      } else {
        setActionFeedback({
          type: 'error',
          text: res.error || 'Unable to complete SOS.',
        });
      }
    } finally {
      setCompletingSosId(null);
    }
  };

  // Process background/lock-screen notification click actions (ACCEPT / REJECT / OPEN)
  useEffect(() => {
    if (!engineState.pendingNotificationAction || !authReady) return;
    const req = sosEngine.consumePendingNotificationAction();
    if (!req) return;
    if (req.action === 'accept') {
      void handleAcceptSos(req.sosId);
    } else if (req.action === 'reject') {
      void handleRejectSos(req.sosId);
    } else {
      setSelectedSosId(req.sosId);
      setIsInboxOpen(true);
    }
  }, [
    engineState.pendingNotificationAction,
    authReady,
    handleAcceptSos,
    handleRejectSos,
  ]);

  const handleAddNote = async (sosId: string, content: string) => {
    await sosEngine.addCaseNote({
      sosId,
      authorName: user?.displayName || `Responder ${deviceId.slice(-6)}`,
      content,
    });
  };

  const handlePairBle = async () => {
    const res = await meshTransport.connectBlePeer();
    if (res.connected) {
      setActionFeedback({
        type: 'success',
        text: `Paired BLE mesh peer: ${res.peerName}`,
      });
    } else if (res.error) {
      setActionFeedback({
        type: 'error',
        text: res.error,
      });
    }
  };

  const handleSyncNow = async () => {
    setIsSyncing(true);
    try {
      const res = await sosEngine.syncOfflineQueue();
      setActionFeedback({
        type: 'info',
        text: `Sync complete: ${res.synced} record(s) synchronized${
          res.conflicts > 0 ? `, ${res.conflicts} conflict(s) reconciled` : ''
        }.`,
      });
    } finally {
      setIsSyncing(false);
    }
  };

  const currentTabMeta = TAB_META[activeTab];

  const renderIncomingQueueAndDetails = () => (
    <section
      aria-label="Emergency Cases and Details"
      className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start"
    >
      {/* Left: Incoming Emergency Cases Queue */}
      <div className="xl:col-span-6 space-y-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-slate-900">
                Emergency Cases
              </h2>
              <p className="text-xs text-slate-500">
                Incoming queue ordered by newest timestamp ({filteredAlerts.length})
              </p>
            </div>

            <div>
              <label htmlFor="radius-select" className="sr-only">
                Alert Radius
              </label>
              <select
                id="radius-select"
                value={alertRadiusKm}
                onChange={(e) => setAlertRadiusKm(Number(e.target.value))}
                className="px-3 py-1.5 text-xs font-medium bg-slate-50 border border-slate-200 rounded-lg text-slate-700 focus:outline-none focus:ring-2 focus:ring-slate-900"
              >
                {RADIUS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Search + Status Filters */}
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg shrink-0 overflow-x-auto">
              {(
                [
                  { key: 'ALL', label: 'All' },
                  { key: 'PENDING', label: 'Pending' },
                  { key: 'ACCEPTED', label: 'Accepted' },
                  { key: 'COMPLETED', label: 'Completed' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setFilter(tab.key)}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    filter === tab.key
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search SOS ID, type, sender..."
                className="w-full pl-9 pr-3 py-1.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-900"
              />
            </div>
          </div>
        </div>

        {/* Incoming Cases List */}
        {filteredAlerts.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-3">
            <ShieldAlert className="w-8 h-8 text-slate-300 mx-auto" />
            <div className="space-y-1">
              <p className="text-sm font-semibold text-slate-900">
                No emergency cases match this filter
              </p>
              <p className="text-xs text-slate-500">
                {filter === 'ALL'
                  ? 'Online Firestore alerts and offline BLE/mesh relays will appear here automatically.'
                  : `No ${filter.toLowerCase()} cases within the selected radius.`}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setIsSosModalOpen(true)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors"
            >
              <AlertOctagon className="w-4 h-4" />
              SEND SOS
            </button>
          </div>
        ) : (
          <div className="space-y-3 max-h-[680px] overflow-y-auto pr-1">
            {filteredAlerts.map((alert) => (
              <SosCaseCard
                key={alert.sosId}
                alert={alert}
                userFix={currentFix}
                currentUid={user?.uid}
                deviceId={deviceId}
                escalationStatus={engineState.escalationStatusBySosId[alert.sosId]}
                isSelected={selectedAlert?.sosId === alert.sosId}
                isAccepting={acceptingSosId === alert.sosId}
                isCompleting={completingSosId === alert.sosId}
                isRetryingVoice={retryingVoiceSosId === alert.sosId}
                onSelect={() => setSelectedSosId(alert.sosId)}
                onAccept={() => void handleAcceptSos(alert.sosId)}
                onReject={() => void handleRejectSos(alert.sosId)}
                onCancel={() => void handleCancelSos(alert.sosId)}
                onComplete={() => void handleCompleteSos(alert.sosId)}
                onRetryVoiceUpload={(id) => void handleRetryVoiceUpload(id)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Right: Case Details Panel */}
      <div className="xl:col-span-6">
        <CaseDetailsPanel
          alert={selectedAlert}
          userFix={currentFix}
          currentUid={user?.uid}
          deviceId={deviceId}
          escalationStatus={
            selectedAlert
              ? engineState.escalationStatusBySosId[selectedAlert.sosId]
              : undefined
          }
          notes={selectedCaseNotes}
          isAccepting={
            Boolean(selectedAlert) && acceptingSosId === selectedAlert?.sosId
          }
          isCompleting={
            Boolean(selectedAlert) && completingSosId === selectedAlert?.sosId
          }
          isRetryingVoice={
            Boolean(selectedAlert) &&
            retryingVoiceSosId === selectedAlert?.sosId
          }
          onAccept={(id) => void handleAcceptSos(id)}
          onReject={(id) => void handleRejectSos(id)}
          onCancel={(id) => void handleCancelSos(id)}
          onComplete={(id) => void handleCompleteSos(id)}
          onRetryVoiceUpload={(id) => void handleRetryVoiceUpload(id)}
          onAddNote={handleAddNote}
          onOpenOnMap={(id) => {
            setSelectedSosId(id);
            setActiveTab('incident_map');
          }}
        />
      </div>
    </section>
  );

  return (
    <div className="min-h-screen bg-[#EFF3F8] text-slate-900 flex">
      {/* Dark Navy Left Sidebar */}
      <Sidebar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
        pendingCount={metrics.newAlerts}
        totalCasesCount={metrics.total}
        teamsCount={metrics.teamsAvailable}
        notesCount={engineState.caseNotes.length}
        nearbyPeersCount={engineState.liveMetrics.nearbyDiscoveredCount}
        receivedAlertsCount={unreadInboxCount}
        pendingOfflineCount={engineState.pendingSyncCount}
        isOnline={effectiveOnline}
        wsConnected={engineState.backendDiagnostics.wsConnected}
        deviceId={deviceId}
        currentFix={currentFix}
        gpsError={gpsError}
        isAcquiringGps={isAcquiringGps}
        onRefreshGps={refreshGps}
        notificationsEnabled={notificationsEnabled}
        notifPermission={notifPermission}
        onToggleNotifications={() => void handleToggleNotifications()}
        user={user}
        onSignIn={() => void handleSignIn()}
        onSignOut={() => void signOutUser()}
        inboxUnreadCount={unreadInboxCount}
        onOpenInbox={() => {
          setIsInboxOpen(true);
          void sosEngine.markAllNotificationsRead();
        }}
      />

      {/* Right Main Workspace */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Required Google Maps Demo Key Quota Banner */}
        {gmpQuotaExceeded && (
          <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2 text-xs text-center">
            <span>
              Google Maps Platform quota reached. If you are the app owner, visit{' '}
              <a
                href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
                target="_blank"
                rel="noopener noreferrer"
                className="underline font-semibold text-amber-950 hover:text-amber-800"
              >
                maps developer site
              </a>{' '}
              for instructions to update your account.
            </span>
          </div>
        )}

        {/* Top Header */}
        <header className="bg-white border-b border-slate-200 px-5 lg:px-8 py-4">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={() => setMobileNavOpen(true)}
                className="lg:hidden p-2 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-100"
                aria-label="Open navigation menu"
              >
                <Menu className="w-4 h-4" />
              </button>

              <div className="min-w-0">
                <div className="text-xs font-medium text-slate-500">
                  Operations / {currentTabMeta.breadcrumb}
                </div>
                <h1 className="text-xl lg:text-2xl font-bold tracking-tight text-slate-900 truncate">
                  {currentTabMeta.heading}
                </h1>
              </div>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setIsInboxOpen(true);
                  void sosEngine.markAllNotificationsRead();
                }}
                className="inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-semibold text-slate-800 bg-slate-100 border border-slate-200 rounded-lg hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
              >
                <Bell className="w-4 h-4 text-red-600" />
                <span>Alert Inbox</span>
                {unreadInboxCount > 0 && (
                  <span className="font-mono tabular-nums font-bold text-red-700">
                    ({unreadInboxCount})
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setIsSosModalOpen(true)}
                className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-bold text-white bg-red-600 rounded-lg hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600 transition-colors whitespace-nowrap shrink-0 shadow-sm"
              >
                <AlertOctagon className="w-4 h-4" />
                SEND SOS
              </button>
            </div>
          </div>
        </header>

        {/* Main Content Area */}
        <main className="flex-1 px-5 lg:px-8 py-6 space-y-6 max-w-[1440px] w-full">
          {/* Subtitle & Offline/Auth Alerts */}
          <div className="space-y-3">
            <p className="text-sm text-slate-600">{currentTabMeta.subtitle}</p>

            {authReady && !user && effectiveOnline && (
              <div className="bg-white border border-slate-200 rounded-xl px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-slate-700">
                <span>
                  Sign in with Google to receive live Firestore SOS alerts, push notifications, and atomic responder locks. Offline local SOS & mesh relay operate without sign-in.
                </span>
                <button
                  type="button"
                  onClick={() => void handleSignIn()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  <LogIn className="w-3.5 h-3.5" />
                  Sign In with Google
                </button>
              </div>
            )}

            {authReady &&
              user &&
              user.emailVerified &&
              effectiveOnline &&
              notifPermission !== 'granted' &&
              notifPermission !== 'unsupported' && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
                  <span>
                    Enable browser push notifications to register this device&apos;s FCM token in Firestore and receive EMERGENCY SOS ALERT notifications in the background or when closed.
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleToggleNotifications()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 font-semibold text-white bg-amber-700 rounded-lg hover:bg-amber-800 whitespace-nowrap shrink-0"
                  >
                    <Bell className="w-3.5 h-3.5" />
                    Enable Push Notifications
                  </button>
                </div>
              )}

            {authReady &&
              user &&
              user.emailVerified &&
              notifPermission === 'granted' &&
              !fcmToken &&
              fcmErrorReason && (
                <div className="bg-white border border-slate-200 rounded-xl px-5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-slate-700">
                  <span>
                    FCM Web Push registration note: {fcmErrorReason}
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      const fcmRes = await registerFcmTokenIfConfigured();
                      if (fcmRes.token) {
                        setFcmToken(fcmRes.token);
                        setFcmErrorReason(null);
                        await sosEngine.upsertUserProfile({
                          uid: user.uid,
                          displayName: user.displayName || 'Responder',
                          email: user.email || 'unknown@example.com',
                          deviceId,
                          alertRadiusKm,
                          notificationsEnabled: true,
                          lastKnownLat: currentFix?.latitude,
                          lastKnownLng: currentFix?.longitude,
                          locationAccuracyM: currentFix?.accuracyMeters,
                          fcmToken: fcmRes.token,
                        });
                        setActionFeedback({
                          type: 'success',
                          text: 'FCM token registered and saved to Firestore.',
                        });
                      } else if (fcmRes.reason) {
                        setFcmErrorReason(fcmRes.reason);
                        setActionFeedback({
                          type: 'error',
                          text: fcmRes.reason,
                        });
                      }
                    }}
                    className="px-3 py-1 font-semibold text-slate-800 bg-slate-100 rounded-lg hover:bg-slate-200 whitespace-nowrap shrink-0"
                  >
                    Retry FCM Registration
                  </button>
                </div>
              )}

            {!currentFix && !gpsError && gpsPermissionState === 'prompt' && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
                <span>
                  Location permission is required to capture your genuine GPS latitude/longitude and alert responders within 5 km.
                </span>
                <button
                  type="button"
                  disabled={isAcquiringGps}
                  onClick={refreshGps}
                  className="px-3.5 py-1.5 font-semibold text-white bg-amber-700 rounded-lg hover:bg-amber-800 whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {isAcquiringGps ? 'Acquiring GPS...' : 'Enable GPS Location'}
                </button>
              </div>
            )}

            {meshStatus.bluetoothPolicyBlocked && !meshStatus.androidBridgeAvailable && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
                <span>
                  Embedded preview blocks Web Bluetooth (`Access to the feature bluetooth is disallowed by permissions policy`). Open the published HTTPS app or use the native Android APK for Bluetooth / Nearby Connections testing.
                </span>
                <a
                  href={PUBLISHED_HTTPS_APP_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3.5 py-1.5 font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 whitespace-nowrap shrink-0 text-center"
                >
                  Open Published HTTPS App
                </a>
              </div>
            )}

            {gpsError && (
              <div className="bg-red-50 border border-red-200 rounded-xl px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-red-900">
                <span>{gpsError}</span>
                <button
                  type="button"
                  disabled={isAcquiringGps}
                  onClick={refreshGps}
                  className="px-3.5 py-1.5 font-semibold text-white bg-red-700 rounded-lg hover:bg-red-800 whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {isAcquiringGps ? 'Retrying...' : 'Retry GPS'}
                </button>
              </div>
            )}

            {actionFeedback && (
              <div
                className={`border rounded-xl px-5 py-3 text-xs font-medium flex items-center justify-between gap-4 ${
                  actionFeedback.type === 'error'
                    ? 'bg-red-50 border-red-200 text-red-900'
                    : actionFeedback.type === 'success'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-white border-slate-300 text-slate-900'
                }`}
              >
                <span>{actionFeedback.text}</span>
                <button
                  type="button"
                  onClick={() => setActionFeedback(null)}
                  className="underline shrink-0"
                >
                  Dismiss
                </button>
              </div>
            )}
          </div>

          {/* Active Tab Content */}
          {activeTab === 'overview' && (
            <>
              {/* Large Red Emergency SOS Action Banner */}
              <section
                aria-label="Emergency SOS Trigger"
                className="bg-white border border-red-200 rounded-xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4"
              >
                <div className="space-y-1">
                  <div className="text-xs font-bold uppercase tracking-wider text-red-700">
                    Emergency Broadcast &amp; Offline Mesh Dispatch
                  </div>
                  <h2 className="text-lg font-bold text-slate-900">
                    Need immediate emergency help?
                  </h2>
                  <p className="text-xs text-slate-600">
                    Captures your GPS latitude/longitude, timestamp, optional message &amp; voice note, then alerts online responders within 5 km and nearby offline phones via mesh relay.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => setIsSosModalOpen(true)}
                  className="inline-flex items-center justify-center gap-3 px-8 py-4 text-base font-extrabold text-white bg-red-600 rounded-xl hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600 transition-colors whitespace-nowrap shrink-0 shadow-md"
                >
                  <AlertOctagon className="w-6 h-6" />
                  TRIGGER EMERGENCY SOS
                </button>
              </section>

              {/* 6 Dashboard Statistics Cards */}
              <section
                aria-label="Response Metrics"
                className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-4"
              >
                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <div className="text-xs font-medium text-slate-500">
                    Total Cases
                  </div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-slate-900">
                    {metrics.total}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    All logged alerts
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <div className="text-xs font-medium text-slate-500">
                    Active Cases
                  </div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-slate-900">
                    {metrics.activeCases}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Pending + in progress
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <div className="text-xs font-medium text-slate-500">
                    New SOS Alerts
                  </div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-red-600">
                    {metrics.newAlerts}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Awaiting response
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <div className="text-xs font-medium text-slate-500">
                    Teams Available
                  </div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-slate-900">
                    {metrics.teamsAvailable}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Online + BLE nodes
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <div className="text-xs font-medium text-slate-500">
                    In Progress
                  </div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-amber-700">
                    {metrics.inProgress}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Responder assigned
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
                  <div className="text-xs font-medium text-slate-500">
                    Completed
                  </div>
                  <div className="text-2xl font-bold font-mono tabular-nums text-emerald-700">
                    {metrics.completed}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Resolved cases
                  </div>
                </div>
              </section>

              {/* Incoming Queue + Case Details Panel */}
              {renderIncomingQueueAndDetails()}
            </>
          )}

          {activeTab === 'all_cases' && renderIncomingQueueAndDetails()}

          {activeTab === 'incident_map' && (
            <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
              <div className="xl:col-span-7 space-y-3">
                <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
                  <span className="text-xs font-medium text-slate-600">
                    Red: New SOS · Amber: In Progress · Green: Completed · Blue: Your GPS
                  </span>
                  <select
                    aria-label="Map Alert Radius"
                    value={alertRadiusKm}
                    onChange={(e) => setAlertRadiusKm(Number(e.target.value))}
                    className="px-3 py-1.5 text-xs font-medium bg-slate-50 border border-slate-200 rounded-lg text-slate-700"
                  >
                    {RADIUS_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <EmergencyMap
                  alerts={filteredAlerts}
                  selectedSosId={selectedAlert?.sosId || null}
                  currentUid={user?.uid}
                  deviceId={deviceId}
                  onSelectSos={setSelectedSosId}
                  onAcceptSos={(id) => void handleAcceptSos(id)}
                  userFix={currentFix}
                  isOnline={effectiveOnline}
                  acceptingSosId={acceptingSosId}
                />
              </div>

              <div className="xl:col-span-5">
                <CaseDetailsPanel
                  alert={selectedAlert}
                  userFix={currentFix}
                  currentUid={user?.uid}
                  deviceId={deviceId}
                  escalationStatus={
                    selectedAlert
                      ? engineState.escalationStatusBySosId[selectedAlert.sosId]
                      : undefined
                  }
                  notes={selectedCaseNotes}
                  isAccepting={
                    Boolean(selectedAlert) &&
                    acceptingSosId === selectedAlert?.sosId
                  }
                  isCompleting={
                    Boolean(selectedAlert) &&
                    completingSosId === selectedAlert?.sosId
                  }
                  isRetryingVoice={
                    Boolean(selectedAlert) &&
                    retryingVoiceSosId === selectedAlert?.sosId
                  }
                  onAccept={(id) => void handleAcceptSos(id)}
                  onReject={(id) => void handleRejectSos(id)}
                  onCancel={(id) => void handleCancelSos(id)}
                  onComplete={(id) => void handleCompleteSos(id)}
                  onRetryVoiceUpload={(id) => void handleRetryVoiceUpload(id)}
                  onAddNote={handleAddNote}
                />
              </div>
            </div>
          )}

          {activeTab === 'rescue_teams' && (
            <RescueTeamsView
              alerts={engineState.alerts}
              currentDeviceId={deviceId}
              isOnline={effectiveOnline}
              meshStatus={meshStatus}
              pendingSyncCount={engineState.pendingSyncCount}
              lastSyncResult={engineState.lastSyncResult}
              backendDiagnostics={engineState.backendDiagnostics}
              relayLogs={engineState.relayLogs}
              isSyncing={isSyncing}
              onRefreshPeers={() => sosEngine.refreshDeviceStatus()}
              onPairBle={handlePairBle}
              onDisconnectBle={(id) => meshTransport.disconnectBlePeer(id)}
              onSyncNow={handleSyncNow}
              onStartNativeDiscovery={() =>
                meshTransport.startNativeAndroidDiscovery()
              }
              onSelectCase={(sosId) => {
                setSelectedSosId(sosId);
                setActiveTab('overview');
              }}
            />
          )}

          {activeTab === 'case_notes' && (
            <CaseNotesView
              alerts={engineState.alerts}
              caseNotes={engineState.caseNotes}
              onAddNote={handleAddNote}
              onSelectCase={(sosId) => {
                setSelectedSosId(sosId);
                setActiveTab('overview');
              }}
            />
          )}

          {activeTab === 'received_alerts' && (
            <ReceivedAlertsView
              notifications={engineState.notifications}
              alerts={engineState.alerts}
              receipts={engineState.receipts}
              acceptingSosId={acceptingSosId}
              onAccept={(id) => void handleAcceptSos(id)}
              onReject={(id, tierKm) => void handleRejectSos(id, tierKm)}
              onOpenCase={(sosId) => {
                setSelectedSosId(sosId);
                setActiveTab('overview');
              }}
            />
          )}

          {activeTab === 'nearby_devices' && (
            <NearbyDevicesView
              currentDeviceId={deviceId}
              meshStatus={meshStatus}
              nearbyPeers={engineState.nearbyPeers}
              backendDiagnostics={engineState.backendDiagnostics}
              onScanNearby={async () => {
                const peers = await sosEngine.scanNearbyPeers();
                setActionFeedback({
                  type: 'info',
                  text: `Nearby scan completed: ${peers.length} endpoint(s) discovered.`,
                });
              }}
              onPairBle={handlePairBle}
              onDisconnectBle={(id) => meshTransport.disconnectBlePeer(id)}
              onConnectNearbyEndpoint={(endpointId) =>
                meshTransport.connectNativeNearbyEndpoint(endpointId)
              }
              onDisconnectNearbyEndpoint={(endpointId) =>
                meshTransport.disconnectNativeNearbyEndpoint(endpointId)
              }
              onRequestAndroidPermissions={() => {
                window.AndroidMeshBridge?.requestAndroidPermissions?.();
              }}
              onRefreshOnlinePeers={() => sosEngine.refreshDeviceStatus()}
            />
          )}

          {activeTab === 'live_testing' && (
            <LiveSosTestingView
              metrics={engineState.liveMetrics}
              deviceId={deviceId}
              meshStatus={meshStatus}
              receipts={engineState.receipts}
              pendingQueue={engineState.pendingQueue}
              alerts={engineState.alerts}
              fcmErrorReason={fcmErrorReason}
              gpsError={gpsError}
              lastSyncResult={engineState.lastSyncResult}
              isAcquiringGps={isAcquiringGps}
              isSyncing={isSyncing}
              currentFix={currentFix}
              onRefreshGps={refreshGps}
              onRefreshFcmToken={async () => {
                if (notifPermission !== 'granted') {
                  const perm = await notificationService.requestPermission();
                  setNotifPermission(perm);
                }
                const fcmRes = await registerFcmTokenIfConfigured();
                if (fcmRes.token) {
                  setFcmToken(fcmRes.token);
                  setFcmErrorReason(null);
                  if (user && user.emailVerified) {
                    await sosEngine.upsertUserProfile({
                      uid: user.uid,
                      displayName: user.displayName || 'Responder',
                      email: user.email || 'unknown@example.com',
                      deviceId,
                      alertRadiusKm,
                      notificationsEnabled: true,
                      lastKnownLat: currentFix?.latitude,
                      lastKnownLng: currentFix?.longitude,
                      locationAccuracyM: currentFix?.accuracyMeters,
                      fcmToken: fcmRes.token,
                    });
                  }
                  setActionFeedback({
                    type: 'success',
                    text: 'FCM token registered and saved to Firestore.',
                  });
                } else {
                  setFcmErrorReason(fcmRes.reason || 'FCM unavailable');
                  setActionFeedback({
                    type: 'error',
                    text: fcmRes.reason || 'Unable to register FCM token.',
                  });
                }
              }}
              onSendTestSos={async () => {
                if (!currentFix) {
                  setActionFeedback({
                    type: 'error',
                    text: 'Current GPS fix is required to send a Test SOS.',
                  });
                  return;
                }
                const sent = await sosEngine.sendTestSos({
                  fix: currentFix,
                  isOnline: effectiveOnline,
                  senderName:
                    user?.displayName || `Device ${deviceId.slice(-6)}`,
                });
                setSelectedSosId(sent.sosId);
                setActionFeedback({
                  type: 'success',
                  text: `Test SOS ${sent.sosId} dispatched (${sent.deliveryState}).`,
                });
              }}
              onCheckNearbyDevices={async () => {
                const peers = await sosEngine.scanNearbyPeers();
                setActionFeedback({
                  type: 'info',
                  text: `Nearby check finished: ${peers.length} peer(s) visible.`,
                });
              }}
              onBroadcastOfflineMesh={async () => {
                const res = await sosEngine.broadcastOfflineMeshNow();
                setActionFeedback({
                  type: 'info',
                  text:
                    res.packetsSent > 0
                      ? `Broadcasted ${res.packetsSent} pending SOS packet(s) via ${
                          res.transports.join(', ') || 'local mesh'
                        }.`
                      : 'No pending active SOS cases to broadcast.',
                });
              }}
              onSyncOfflineQueue={handleSyncNow}
              onResetTestMetrics={async () => {
                await sosEngine.resetTestMetrics();
                setActionFeedback({
                  type: 'info',
                  text: 'Test metrics reset (all active & completed cases preserved).',
                });
              }}
              onClearDeliveredLogs={async () => {
                const count = await sosEngine.clearDeliveredLogs();
                setActionFeedback({
                  type: 'info',
                  text: `Cleared ${count} local relay log(s)/receipt(s) (active & completed cases preserved).`,
                });
              }}
              onSelectCase={(sosId) => {
                setSelectedSosId(sosId);
                setActiveTab('overview');
              }}
            />
          )}
        </main>
      </div>

      <SosModal
        isOpen={isSosModalOpen}
        onClose={() => setIsSosModalOpen(false)}
        currentFix={currentFix}
        gpsError={gpsError}
        isAcquiringGps={isAcquiringGps}
        onRefreshGps={refreshGps}
        defaultSenderName={
          user?.displayName || `Device ${deviceId.slice(-6)}`
        }
        isOnline={effectiveOnline}
        onSubmitSos={handleSubmitSos}
      />

      <EmergencyAlertOverlay
        activeNotification={activeOverlayNotification}
        linkedAlert={
          activeOverlayNotification
            ? engineState.alerts.find(
                (a) => a.sosId === activeOverlayNotification.sosId
              )
            : undefined
        }
        isAccepting={
          Boolean(activeOverlayNotification) &&
          acceptingSosId === activeOverlayNotification?.sosId
        }
        onAccept={(id) => void handleAcceptSos(id)}
        onReject={(id, tierKm) => void handleRejectSos(id, tierKm)}
        onDismissToInbox={() => {
          if (activeOverlayNotification) {
            setDismissedNotifIds((prev) => {
              const next = new Set(prev);
              next.add(activeOverlayNotification.notificationId);
              return next;
            });
            setIsInboxOpen(true);
          }
        }}
      />

      <NotificationInboxDrawer
        isOpen={isInboxOpen}
        onClose={() => setIsInboxOpen(false)}
        notifications={engineState.notifications}
        acceptingSosId={acceptingSosId}
        onAccept={(id) => void handleAcceptSos(id)}
        onReject={(id, tierKm) => void handleRejectSos(id, tierKm)}
        onOpenCase={(sosId) => {
          setSelectedSosId(sosId);
          setActiveTab('overview');
        }}
      />
    </div>
  );
}
