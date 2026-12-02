import type { GeoFix } from '../types/sos';

export type GpsPermissionState = 'granted' | 'prompt' | 'denied' | 'unsupported';

export interface GpsAcquisitionResult {
  fix: GeoFix | null;
  permissionState: GpsPermissionState;
  error: string | null;
  modeUsed?: 'high_accuracy' | 'network_fallback';
}

export async function checkGpsPermissionState(): Promise<GpsPermissionState> {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    return 'unsupported';
  }
  try {
    const perms = (
      navigator as Navigator & {
        permissions?: {
          query: (desc: { name: PermissionName }) => Promise<{ state: PermissionState }>;
        };
      }
    ).permissions;
    if (!perms || typeof perms.query !== 'function') {
      return 'prompt';
    }
    const status = await perms.query({ name: 'geolocation' as PermissionName });
    if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
      return status.state;
    }
    return 'prompt';
  } catch {
    return 'prompt';
  }
}

function getCurrentPositionOnce(
  options: PositionOptions
): Promise<GeolocationPosition> {
  return new Promise<GeolocationPosition>((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, options);
  });
}

function toGeoFix(pos: GeolocationPosition): GeoFix {
  return {
    latitude: pos.coords.latitude,
    longitude: pos.coords.longitude,
    accuracyMeters: pos.coords.accuracy ?? 25,
    capturedAtMs: pos.timestamp || Date.now(),
  };
}

/**
 * Acquires genuine GPS coordinates from the OS Location provider.
 * 1. Tries enableHighAccuracy=true first where supported.
 * 2. On timeout / position unavailable, retries with OS fused/network location
 *    (enableHighAccuracy=false) before reporting GPS unavailable.
 * Never returns fake or fallback hardcoded coordinates.
 */
export async function acquireDeviceGpsFix(): Promise<GpsAcquisitionResult> {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    return {
      fix: null,
      permissionState: 'unsupported',
      error: 'Geolocation API is not supported by this browser.',
    };
  }

  if (typeof window !== 'undefined' && !window.isSecureContext) {
    return {
      fix: null,
      permissionState: 'unsupported',
      error: 'GPS location requires HTTPS. Open the published HTTPS URL or native Android app.',
    };
  }

  try {
    const highAccPos = await getCurrentPositionOnce({
      enableHighAccuracy: true,
      timeout: 15000,
      maximumAge: 5000,
    });
    return {
      fix: toGeoFix(highAccPos),
      permissionState: 'granted',
      error: null,
      modeUsed: 'high_accuracy',
    };
  } catch (err) {
    const geoErr = err as GeolocationPositionError | undefined;
    if (geoErr && geoErr.code === 1 /* PERMISSION_DENIED */) {
      return {
        fix: null,
        permissionState: 'denied',
        error:
          'Location permission denied. Enable Location access in browser or Android settings, then click Retry GPS.',
      };
    }

    // Second real attempt: allow OS Wi-Fi / cell fused location when indoor GPS satellite lock times out
    try {
      const balancedPos = await getCurrentPositionOnce({
        enableHighAccuracy: false,
        timeout: 12000,
        maximumAge: 30000,
      });
      return {
        fix: toGeoFix(balancedPos),
        permissionState: 'granted',
        error: null,
        modeUsed: 'network_fallback',
      };
    } catch (fallbackErr) {
      const fbErr = fallbackErr as GeolocationPositionError | undefined;
      if (fbErr && fbErr.code === 1 /* PERMISSION_DENIED */) {
        return {
          fix: null,
          permissionState: 'denied',
          error:
            'Location permission denied. Enable Location access in browser or Android settings, then click Retry GPS.',
        };
      }
      const perm = await checkGpsPermissionState();
      if (fbErr && fbErr.code === 2 /* POSITION_UNAVAILABLE */) {
        return {
          fix: null,
          permissionState: perm,
          error:
            'GPS unavailable: device location signal could not be obtained. Turn on Device Location / GPS and click Retry GPS.',
        };
      }
      return {
        fix: null,
        permissionState: perm,
        error:
          'GPS acquisition timed out (GPS unavailable). Move near a window or outdoors, enable Location Services, and click Retry GPS.',
      };
    }
  }
}
