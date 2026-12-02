import { onDocumentCreated, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';

const DATABASE_ID = 'ai-studio-9037e725-f78f-453f-a9b2-341ec0011146';

initializeApp();
const db = getFirestore(DATABASE_ID);
const messaging = getMessaging();

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

function encodeGeohash(latitude: number, longitude: number, precision = 5): string {
  const lat = Math.max(-90, Math.min(90, latitude));
  const lng = Math.max(-180, Math.min(180, longitude));
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let isEvenBit = true;
  let bit = 0;
  let ch = 0;
  let hash = '';

  while (hash.length < precision) {
    if (isEvenBit) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch |= 1 << (4 - bit);
        lngMin = mid;
      } else {
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch |= 1 << (4 - bit);
        latMin = mid;
      } else {
        latMax = mid;
      }
    }
    isEvenBit = !isEvenBit;
    if (bit < 4) {
      bit++;
    } else {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

function geohashPrecisionForRadiusKm(radiusKm: number): number {
  if (radiusKm <= 0.6) return 6;
  if (radiusKm <= 6) return 5;
  if (radiusKm <= 25) return 4;
  if (radiusKm <= 100) return 3;
  return 2;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function parseEscalationTiers(alert: FirebaseFirestore.DocumentData): number[] {
  const defaultNearby = Number(alert.nearbyRadiusKm ?? 5);
  const fallback =
    Number.isFinite(defaultNearby) && defaultNearby >= 0.5 && defaultNearby <= 500
      ? [Math.min(1, defaultNearby), Math.min(3, defaultNearby), defaultNearby]
      : [1, 3, 5];
  const raw = Array.isArray(alert.escalationTiersKm) ? alert.escalationTiersKm : fallback;
  const valid = raw
    .map((v: unknown) => Number(v))
    .filter((n: number) => Number.isFinite(n) && n >= 0.5 && n <= 500);
  const uniqueSorted = Array.from(new Set(valid)).sort((a, b) => a - b);
  return uniqueSorted.length > 0 ? uniqueSorted : [1, 3, 5];
}

async function dispatchTierForAlert(
  sosId: string,
  alert: FirebaseFirestore.DocumentData,
  tierIndex: number
): Promise<number> {
  if (alert.status !== 'PENDING') return 0;
  const tiers = parseEscalationTiers(alert);
  const clampedIdx = Math.min(tierIndex, tiers.length - 1);
  const tierRadiusKm = tiers[clampedIdx];
  const isFinalTier = clampedIdx === tiers.length - 1;
  const maxConfiguredRadius = Number(alert.nearbyRadiusKm ?? 5);
  const effectiveRadiusKm =
    Number.isFinite(maxConfiguredRadius) && maxConfiguredRadius > 0
      ? Math.max(tierRadiusKm, Math.min(tierRadiusKm, maxConfiguredRadius))
      : tierRadiusKm;

  const [responsesSnap, existingRecipientsSnap] = await Promise.all([
    db.collection('sos_alerts').doc(sosId).collection('responses').get(),
    db.collection('sosRecipients').where('sosId', '==', sosId).get(),
  ]);

  const excludedDeviceIds = new Set<string>([String(alert.deviceId || '')]);
  const excludedUids = new Set<string>([String(alert.senderId || '')]);

  for (const r of responsesSnap.docs) {
    const dId = r.data().deviceId;
    if (typeof dId === 'string') excludedDeviceIds.add(dId);
  }
  for (const r of existingRecipientsSnap.docs) {
    const rec = r.data();
    if (typeof rec.recipientDeviceId === 'string') excludedDeviceIds.add(rec.recipientDeviceId);
    if (typeof rec.recipientUid === 'string') excludedUids.add(rec.recipientUid);
  }

  // Geohash prefix query optimization for nearby radius when alert coordinates are present
  const centerPrecision = geohashPrecisionForRadiusKm(effectiveRadiusKm);
  const alertPrefix =
    typeof alert.latitude === 'number' && typeof alert.longitude === 'number'
      ? encodeGeohash(alert.latitude, alert.longitude, Math.max(2, centerPrecision - 1))
      : '';

  let userDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  if (alertPrefix) {
    const geohashSnap = await db
      .collection('users')
      .where('notificationsEnabled', '==', true)
      .where('geohash', '>=', alertPrefix)
      .where('geohash', '<=', `${alertPrefix}\uf8ff`)
      .get();
    userDocs = geohashSnap.docs;
  }

  if (userDocs.length === 0 && (!alert.latitude || !alert.longitude)) {
    const allEnabledSnap = await db
      .collection('users')
      .where('notificationsEnabled', '==', true)
      .get();
    userDocs = allEnabledSnap.docs;
  }

  const targets: Array<{
    uid: string;
    deviceId: string;
    token: string;
    distanceKm: number | null;
  }> = [];

  for (const docSnap of userDocs) {
    const user = docSnap.data();
    const uid = String(user.uid || docSnap.id);
    const deviceId = String(user.deviceId || '');
    if (!deviceId || excludedDeviceIds.has(deviceId) || excludedUids.has(uid)) continue;
    if (!user.fcmToken || typeof user.fcmToken !== 'string') continue;

    let distanceKm: number | null = null;
    if (typeof user.lastKnownLat === 'number' && typeof user.lastKnownLng === 'number') {
      distanceKm = haversineKm(
        alert.latitude,
        alert.longitude,
        user.lastKnownLat,
        user.lastKnownLng
      );
      const userRadius = Number(user.alertRadiusKm ?? 25);
      if (effectiveRadiusKm < 500 && distanceKm > effectiveRadiusKm) continue;
      if (userRadius < 500 && distanceKm > userRadius) continue;
    } else if (typeof alert.latitude === 'number' && typeof alert.longitude === 'number') {
      continue;
    }

    targets.push({ uid, deviceId, token: user.fcmToken, distanceKm });
  }

  if (targets.length === 0) return 0;

  const hasVoice = Boolean(alert.voiceAudioId);
  const timeoutSec = Number(alert.responseTimeoutSec ?? 30);
  const nowMs = Date.now();

  let successCount = 0;

  // Send privacy-sanitized government-style emergency alert + record delivery attempt & failure audit
  await Promise.all(
    targets.map(async ({ uid, deviceId, token, distanceKm }) => {
      const approxDist =
        distanceKm !== null ? Math.max(0.1, Math.round(distanceKm * 10) / 10) : null;
      const distText = approxDist !== null ? `~${approxDist.toFixed(1)} km away` : 'Nearby';
      const recipientDocId = `${sosId}_${deviceId}`;
      const recipientRef = db.collection('sosRecipients').doc(recipientDocId);
      const richBody = [
        'Someone nearby needs emergency help!',
        `Emergency message: ${String(alert.message || 'Immediate assistance requested.')}`,
        `Distance: ${distText}`,
        'Location: Open GPS location (Unlocks on ACCEPT SOS)',
      ].join('\n');

      // Atomic duplicate-send guard across concurrent sos_alerts / sosCases triggers
      try {
        await recipientRef.create({
          recipientDocId,
          sosId: String(alert.sosId),
          senderUid: String(alert.senderId),
          recipientUid: uid,
          recipientDeviceId: deviceId,
          channel: 'FCM',
          deliveryStatus: 'PENDING',
          ...(approxDist !== null ? { approximateDistanceKm: approxDist } : {}),
          createdAtMs: nowMs,
          updatedAt: FieldValue.serverTimestamp(),
        });
      } catch {
        // Another trigger/tier already claimed or sent to this recipientDeviceId for this sosId
        return;
      }

      try {
        await messaging.send({
          token,
          notification: {
            title: '🚨 EMERGENCY SOS ALERT',
            body: richBody,
          },
          android: {
            priority: 'high',
            ttl: timeoutSec * 1000,
            notification: {
              channelId: 'fieldlink_sos_emergency',
              priority: 'max',
              visibility: 'public',
              tag: `sos-alert-${sosId}`,
              defaultSound: true,
              defaultVibrateTimings: true,
            },
          },
          webpush: {
            headers: {
              Urgency: 'high',
              TTL: String(timeoutSec),
            },
            fcmOptions: {
              link: '/',
            },
          },
          data: {
            type: 'SOS_ALERT',
            sosId: String(alert.sosId),
            title: '🚨 EMERGENCY SOS ALERT',
            body: 'Someone nearby needs emergency help!',
            emergencyType: String(alert.emergencyType || 'Other'),
            peopleCount: String(alert.peopleCount ?? 1),
            description: String(alert.message || ''),
            senderId: String(alert.senderId),
            senderName: String(alert.senderName),
            senderDeviceId: String(alert.deviceId || ''),
            approximateDistanceKm: approxDist !== null ? String(approxDist) : '',
            tierRadiusKm: String(effectiveRadiusKm),
            tierIndex: String(tierIndex),
            responseTimeoutSec: String(timeoutSec),
            createdAtClientMs: String(alert.createdAtClientMs || nowMs),
            hasVoice: hasVoice ? 'true' : 'false',
            voiceAudioId: String(alert.voiceAudioId || ''),
            voiceDownloadUrl: String(alert.voiceDownloadUrl || ''),
            status: 'PENDING',
          },
        });
        successCount++;
        await recipientRef.update({
          deliveryStatus: 'SENT',
          updatedAt: FieldValue.serverTimestamp(),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message.slice(0, 300) : 'FCM send error';
        await recipientRef.update({
          deliveryStatus: 'FAILED',
          failureReason: msg,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    })
  );

  return successCount;
}

async function handleSosCreatedDoc(sosId: string, alert: FirebaseFirestore.DocumentData | undefined) {
  if (!alert || alert.status !== 'PENDING') return;
  const tiers = parseEscalationTiers(alert);
  for (let idx = 0; idx < Math.min(tiers.length, 5); idx++) {
    const sent = await dispatchTierForAlert(sosId, alert, idx);
    if (sent > 0) break;
  }
}

async function handleSosStatusChangeDoc(
  before: FirebaseFirestore.DocumentData | undefined,
  after: FirebaseFirestore.DocumentData | undefined
) {
  if (!before || !after || before.status === after.status) return;

  const senderSnap = await db.collection('users').doc(after.senderId).get();
  const senderData = senderSnap.data();

  if (after.status === 'ACCEPTED') {
    if (senderData?.fcmToken) {
      await messaging.send({
        token: senderData.fcmToken,
        notification: {
          title: 'SOS Accepted by Responder',
          body: `${after.responderName || 'A responder'} accepted your emergency SOS.`,
        },
        android: { priority: 'high' },
        data: {
          type: 'SOS_ACCEPTED_SENDER',
          sosId: String(after.sosId),
          status: 'ACCEPTED',
          responderId: String(after.responderId || ''),
          responderName: String(after.responderName || ''),
        },
      });
    }

    const usersSnap = await db.collection('users').where('notificationsEnabled', '==', true).get();
    const stopTokens: string[] = [];
    for (const u of usersSnap.docs) {
      const uData = u.data();
      if (
        uData.fcmToken &&
        uData.uid !== after.senderId &&
        uData.uid !== after.responderId
      ) {
        stopTokens.push(uData.fcmToken);
      }
    }
    if (stopTokens.length > 0) {
      await messaging.sendEachForMulticast({
        tokens: stopTokens,
        android: { priority: 'high' },
        data: {
          type: 'SOS_ASSIGNED_STOP',
          sosId: String(after.sosId),
          status: 'ACCEPTED',
          responderId: String(after.responderId || ''),
          responderName: String(after.responderName || ''),
        },
      });
    }
  } else if (after.status === 'COMPLETED' || after.status === 'CANCELLED') {
    if (senderData?.fcmToken) {
      await messaging.send({
        token: senderData.fcmToken,
        notification: {
          title: after.status === 'CANCELLED' ? 'SOS Cancelled' : 'SOS Case Completed',
          body:
            after.status === 'CANCELLED'
              ? `SOS (${after.sosId}) was cancelled.`
              : `Your SOS (${after.sosId}) has been marked completed.`,
        },
        data: {
          type: after.status === 'CANCELLED' ? 'SOS_CANCELLED' : 'SOS_COMPLETED',
          sosId: String(after.sosId),
          status: after.status,
        },
      });
    }
  }
}

export const onSosCreated = onDocumentCreated(
  { document: 'sos_alerts/{sosId}', database: DATABASE_ID },
  async (event) => {
    await handleSosCreatedDoc(event.params.sosId, event.data?.data());
  }
);

export const onSosCaseCreated = onDocumentCreated(
  { document: 'sosCases/{sosId}', database: DATABASE_ID },
  async (event) => {
    await handleSosCreatedDoc(event.params.sosId, event.data?.data());
  }
);

export const onSosRejectionCreated = onDocumentCreated(
  { document: 'sos_alerts/{sosId}/responses/{responseId}', database: DATABASE_ID },
  async (event) => {
    const response = event.data?.data();
    if (!response) return;
    if (response.outcome !== 'REJECTED' && response.outcome !== 'TIMED_OUT') return;

    const alertSnap = await db.collection('sos_alerts').doc(event.params.sosId).get();
    const alert = alertSnap.data();
    if (!alert || alert.status !== 'PENDING') return;

    const tiers = parseEscalationTiers(alert);
    const currentTierRadius = Number(response.tierRadiusKm ?? 1);
    const nextIdx = tiers.findIndex((t: unknown) => Number(t) > currentTierRadius);
    if (nextIdx >= 0) {
      await dispatchTierForAlert(event.params.sosId, alert, nextIdx);
    }
  }
);

export const onSosStatusUpdated = onDocumentUpdated(
  { document: 'sos_alerts/{sosId}', database: DATABASE_ID },
  async (event) => {
    await handleSosStatusChangeDoc(event.data?.before.data(), event.data?.after.data());
  }
);

export const onSosCaseStatusUpdated = onDocumentUpdated(
  { document: 'sosCases/{sosId}', database: DATABASE_ID },
  async (event) => {
    await handleSosStatusChangeDoc(event.data?.before.data(), event.data?.after.data());
  }
);
