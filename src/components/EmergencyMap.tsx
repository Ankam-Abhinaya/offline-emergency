import React, { useEffect, useMemo, useState } from 'react';
import {
  APIProvider,
  AdvancedMarker,
  InfoWindow,
  Map as GoogleMap,
  Pin,
  useAdvancedMarkerRef,
  useMap,
} from '@vis.gl/react-google-maps';
import { ExternalLink, Lock, MapPin, Navigation, WifiOff } from 'lucide-react';
import type { GeoFix, SosAlertRecord } from '../types/sos';
import {
  buildGoogleMapsNavigateUrl,
  buildGoogleMapsUrl,
  canViewExactLocation,
  formatTimestamp,
} from '../utils/geo';

interface EmergencyMapProps {
  alerts: SosAlertRecord[];
  selectedSosId: string | null;
  currentUid?: string;
  deviceId: string;
  onSelectSos: (sosId: string | null) => void;
  onAcceptSos: (sosId: string) => void;
  userFix: GeoFix | null;
  isOnline: boolean;
  acceptingSosId: string | null;
}

const DEFAULT_CENTER = { lat: 37.7749, lng: -122.4194 };

function MapViewportSync({
  selectedAlert,
  userFix,
}: {
  selectedAlert: SosAlertRecord | null;
  userFix: GeoFix | null;
}) {
  const map = useMap();

  useEffect(() => {
    if (!map) return;
    if (
      selectedAlert &&
      Number.isFinite(selectedAlert.latitude) &&
      Number.isFinite(selectedAlert.longitude)
    ) {
      map.panTo({ lat: selectedAlert.latitude, lng: selectedAlert.longitude });
      if ((map.getZoom() ?? 0) < 13) {
        map.setZoom(14);
      }
    } else if (userFix) {
      map.panTo({ lat: userFix.latitude, lng: userFix.longitude });
    }
  }, [map, selectedAlert, userFix]);

  return null;
}

function SosPinMarker({
  alert,
  isSelected,
  onSelect,
  onClose,
  onAccept,
  isAccepting,
}: {
  alert: SosAlertRecord;
  isSelected: boolean;
  onSelect: () => void;
  onClose: () => void;
  onAccept: () => void;
  isAccepting: boolean;
}) {
  const [markerRef, marker] = useAdvancedMarkerRef();

  const colors =
    alert.status === 'PENDING'
      ? { bg: '#DC2626', border: '#991B1B', glyph: '#FFFFFF' }
      : alert.status === 'ACCEPTED'
      ? { bg: '#D97706', border: '#92400E', glyph: '#FFFFFF' }
      : { bg: '#16A34A', border: '#166534', glyph: '#FFFFFF' };

  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={{ lat: alert.latitude, lng: alert.longitude }}
        title={`${alert.status} SOS: ${alert.senderName}`}
        onClick={onSelect}
      >
        <Pin
          background={colors.bg}
          borderColor={colors.border}
          glyphColor={colors.glyph}
          scale={isSelected ? 1.25 : 1.0}
        />
      </AdvancedMarker>

      {isSelected && marker && (
        <InfoWindow anchor={marker} maxWidth={300} onCloseClick={onClose}>
          <div className="p-1 text-slate-900 space-y-2 max-w-[270px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-900 truncate">
                {alert.senderName}
              </span>
              <span
                className={`text-[11px] font-semibold ${
                  alert.status === 'PENDING'
                    ? 'text-red-700'
                    : alert.status === 'ACCEPTED'
                    ? 'text-amber-700'
                    : 'text-emerald-700'
                }`}
              >
                {alert.status}
              </span>
            </div>
            <p className="text-xs text-slate-700 leading-snug">{alert.message}</p>
            <div className="text-[11px] font-mono tabular-nums text-slate-500">
              {alert.latitude.toFixed(5)}, {alert.longitude.toFixed(5)} (±
              {Math.round(alert.accuracyMeters)}m)
            </div>
            <div className="text-[11px] text-slate-500">
              {formatTimestamp(alert.createdAtClientMs)}
            </div>
            {alert.responderName && (
              <div className="text-[11px] text-amber-800 font-medium">
                Responder: {alert.responderName}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <a
                href={buildGoogleMapsNavigateUrl(alert.latitude, alert.longitude)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
              >
                <Navigation className="w-3 h-3" />
                Navigate
              </a>
              <a
                href={buildGoogleMapsUrl(alert.latitude, alert.longitude)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 rounded-md hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
              >
                <ExternalLink className="w-3 h-3" />
                View Pin
              </a>
              {alert.status === 'PENDING' && (
                <button
                  type="button"
                  disabled={isAccepting}
                  onClick={onAccept}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-white bg-emerald-700 rounded-md hover:bg-emerald-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  {isAccepting ? 'Claiming...' : 'Accept SOS'}
                </button>
              )}
            </div>
          </div>
        </InfoWindow>
      )}
    </>
  );
}

export const EmergencyMap: React.FC<EmergencyMapProps> = ({
  alerts,
  selectedSosId,
  currentUid,
  deviceId,
  onSelectSos,
  onAcceptSos,
  userFix,
  isOnline,
  acceptingSosId,
}) => {
  const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';
  const [mapLoadError, setMapLoadError] = useState(false);

  // Privacy enforcement: only plot pins for alerts the user is authorized to inspect
  const authorizedAlerts = useMemo(
    () => alerts.filter((a) => canViewExactLocation(a, currentUid, deviceId)),
    [alerts, currentUid, deviceId]
  );
  const hiddenCount = alerts.length - authorizedAlerts.length;

  const selectedAlert =
    authorizedAlerts.find((a) => a.sosId === selectedSosId) || null;

  const initialCenter = selectedAlert
    ? { lat: selectedAlert.latitude, lng: selectedAlert.longitude }
    : userFix
    ? { lat: userFix.latitude, lng: userFix.longitude }
    : authorizedAlerts[0]
    ? { lat: authorizedAlerts[0].latitude, lng: authorizedAlerts[0].longitude }
    : DEFAULT_CENTER;

  useEffect(() => {
    const onQuota = () => setMapLoadError(true);
    window.addEventListener('gmp-quota-exceeded', onQuota);
    return () => window.removeEventListener('gmp-quota-exceeded', onQuota);
  }, []);

  if (!apiKey || !isOnline || mapLoadError) {
    return (
      <div className="h-[420px] lg:h-[500px] bg-slate-100 border border-slate-200 rounded-xl flex flex-col justify-between p-6">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-slate-900 font-semibold text-base">
              {!isOnline ? (
                <WifiOff className="w-4 h-4 text-amber-600" />
              ) : (
                <MapPin className="w-4 h-4 text-slate-600" />
              )}
              <span>
                {!isOnline
                  ? 'Offline Coordinate Map Mode'
                  : 'Google Maps Coordinate Registry'}
              </span>
            </div>
            <p className="text-sm text-slate-600">
              {!isOnline
                ? 'Interactive map tiles are paused offline. Authorized SOS coordinates remain preserved locally and can launch Google Maps navigation once connected.'
                : 'Map key unavailable or quota reached. Authorized emergency coordinates remain accessible below.'}
            </p>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto my-4 divide-y divide-slate-200 bg-white border border-slate-200 rounded-lg">
          {authorizedAlerts.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center p-6 text-sm text-slate-500 text-center gap-1.5">
              <Lock className="w-5 h-5 text-slate-400" />
              <span>
                {hiddenCount > 0
                  ? `${hiddenCount} pending SOS coordinate(s) protected until accepted.`
                  : 'No authorized SOS coordinates recorded yet.'}
              </span>
            </div>
          ) : (
            authorizedAlerts.slice(0, 8).map((a) => (
              <div
                key={a.sosId}
                className="flex items-center justify-between gap-4 px-4 py-3 text-sm"
              >
                <div className="min-w-0">
                  <div className="font-medium text-slate-900 truncate">
                    {a.senderName} · {a.status}
                  </div>
                  <div className="text-xs font-mono tabular-nums text-slate-500">
                    {a.latitude.toFixed(6)}, {a.longitude.toFixed(6)} (±
                    {Math.round(a.accuracyMeters)}m)
                  </div>
                </div>
                <a
                  href={buildGoogleMapsNavigateUrl(a.latitude, a.longitude)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
                >
                  <Navigation className="w-3.5 h-3.5" />
                  Navigate
                </a>
              </div>
            ))
          )}
        </div>

        {userFix && (
          <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-slate-600">
            <Navigation className="w-3.5 h-3.5 text-blue-600" />
            <span>
              Your device GPS: {userFix.latitude.toFixed(5)},{' '}
              {userFix.longitude.toFixed(5)} (±{Math.round(userFix.accuracyMeters)}
              m)
            </span>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="h-[420px] lg:h-[500px] w-full rounded-xl overflow-hidden border border-slate-200 bg-slate-100 relative">
      {hiddenCount > 0 && (
        <div className="absolute top-3 left-3 z-10 bg-white/95 border border-slate-200 rounded-lg px-3 py-1.5 text-[11px] font-medium text-slate-700 shadow-sm flex items-center gap-1.5">
          <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          <span>
            {hiddenCount} pending alert pin{hiddenCount === 1 ? '' : 's'} masked until accepted
          </span>
        </div>
      )}

      <APIProvider apiKey={apiKey} libraries={['marker']}>
        <GoogleMap
          mapId="DEMO_MAP_ID"
          defaultCenter={initialCenter}
          defaultZoom={12}
          gestureHandling="greedy"
          internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
          style={{ width: '100%', height: '100%' }}
        >
          <MapViewportSync selectedAlert={selectedAlert} userFix={userFix} />

          {userFix && (
            <AdvancedMarker
              position={{ lat: userFix.latitude, lng: userFix.longitude }}
              title="Your Current Device GPS"
            >
              <Pin
                background="#2563EB"
                borderColor="#1E40AF"
                glyphColor="#FFFFFF"
                scale={0.9}
              />
            </AdvancedMarker>
          )}

          {authorizedAlerts.map((alert) => (
            <SosPinMarker
              key={alert.sosId}
              alert={alert}
              isSelected={selectedSosId === alert.sosId}
              onSelect={() => onSelectSos(alert.sosId)}
              onClose={() => onSelectSos(null)}
              onAccept={() => onAcceptSos(alert.sosId)}
              isAccepting={acceptingSosId === alert.sosId}
            />
          ))}
        </GoogleMap>
      </APIProvider>
    </div>
  );
};
