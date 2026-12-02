import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

process.env.NODE_ENV = 'test';

async function runBackendTests() {
  const {
    createSosServer,
    findEligibleNearbyDevices,
    buildSanitizedPushNotification,
    sanitizeEscalationTiers,
    sanitizeBatteryTelemetry,
    clearSosServerStateForTests,
    upsertDeviceForTests,
  } = await import('../server');
  clearSosServerStateForTests();
  const app = createSosServer();
  const server = http.createServer(app);

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    console.log('Running FieldLink backend delivery, escalation & auth tests...');

    // 1. Health endpoint
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      projectId: string;
      fcmServerPushEnabled: boolean;
      vapidConfigured: boolean;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.projectId, 'stalwart-way-191ww');
    assert.equal(typeof healthJson.fcmServerPushEnabled, 'boolean');
    assert.equal(typeof healthJson.vapidConfigured, 'boolean');

    // 2. Auth gate: unauthenticated device registration, SOS notify, accept & reject must return 401
    const regUnauth = await fetch(`${baseUrl}/api/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev_test_1', alertRadiusKm: 25 }),
    });
    assert.equal(regUnauth.status, 401, 'Unauthenticated /api/devices/register must reject with 401');

    const statusUnauth = await fetch(`${baseUrl}/api/devices/status`);
    assert.equal(statusUnauth.status, 401, 'Unauthenticated /api/devices/status must reject with 401');

    const notifyUnauth = await fetch(`${baseUrl}/api/sos/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sosId: 'SOS_TEST_1',
        deviceId: 'dev_test_1',
        latitude: 37.7749,
        longitude: -122.4194,
      }),
    });
    assert.equal(notifyUnauth.status, 401, 'Unauthenticated /api/sos/notify must reject with 401');

    const acceptUnauth = await fetch(`${baseUrl}/api/sos/SOS_TEST_1/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev_test_2', responderName: 'Responder' }),
    });
    assert.equal(acceptUnauth.status, 401, 'Unauthenticated /api/sos/:sosId/accept must reject with 401');

    const rejectUnauth = await fetch(`${baseUrl}/api/sos/SOS_TEST_1/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev_test_2' }),
    });
    assert.equal(rejectUnauth.status, 401, 'Unauthenticated /api/sos/:sosId/reject must reject with 401');

    const sosStatusUnauth = await fetch(`${baseUrl}/api/sos/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sosId: 'SOS_TEST_1', status: 'ACCEPTED' }),
    });
    assert.equal(sosStatusUnauth.status, 401, 'Unauthenticated /api/sos/status must reject with 401');

    const audioUploadUnauth = await fetch(`${baseUrl}/api/sos/SOS_TEST_1/audio`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/webm', 'X-Audio-Id': 'aud_test_1' },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    assert.equal(audioUploadUnauth.status, 401, 'Unauthenticated audio upload must reject with 401');

    const audioDownloadUnauth = await fetch(`${baseUrl}/api/sos/SOS_TEST_1/audio/aud_test_1`);
    assert.equal(audioDownloadUnauth.status, 401, 'Unauthenticated audio download must reject with 401');

    const resetUnauth = await fetch(`${baseUrl}/api/sos/reset`, {
      method: 'POST',
    });
    assert.equal(resetUnauth.status, 401, 'Unauthenticated /api/sos/reset must reject with 401');

    const receiptUnauth = await fetch(`${baseUrl}/api/sos/receipt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sosId: 'SOS_TEST_1', packetId: 'pkt_1' }),
    });
    assert.equal(receiptUnauth.status, 401, 'Unauthenticated /api/sos/receipt must reject with 401');

    const diagUnauth = await fetch(`${baseUrl}/api/sos/diagnostics`);
    assert.equal(diagUnauth.status, 401, 'Unauthenticated /api/sos/diagnostics must reject with 401');

    // 3. Invalid bearer token must also return 401
    const badBearer = await fetch(`${baseUrl}/api/sos/notify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer invalid.jwt.token',
      },
      body: JSON.stringify({
        sosId: 'SOS_TEST_1',
        deviceId: 'dev_test_1',
        latitude: 37.7749,
        longitude: -122.4194,
      }),
    });
    assert.equal(badBearer.status, 401, 'Malformed bearer token must return 401');

    // 4. Escalation tiers sanitization defaults to [1, 3, 5] and sorts custom values
    assert.deepEqual(sanitizeEscalationTiers(undefined), [1, 3, 5]);
    assert.deepEqual(sanitizeEscalationTiers([5, 1, 3, 3]), [1, 3, 5]);
    assert.deepEqual(sanitizeEscalationTiers([10, 2]), [2, 10]);

    // 5. Progressive radius distribution & exclusion (1 km -> 3 km -> 5 km)
    const now = Date.now();
    // Sender at (37.7749, -122.4194)
    upsertDeviceForTests({
      uid: 'uid-sender',
      deviceId: 'dev_sender',
      displayName: 'Sender A',
      latitude: 37.7749,
      longitude: -122.4194,
      alertRadiusKm: 10,
      notificationsEnabled: true,
      updatedAtMs: now,
    });
    // ~0.55 km away (within 1 km tier)
    upsertDeviceForTests({
      uid: 'uid-r1',
      deviceId: 'dev_resp_0_5km',
      displayName: 'Responder Near',
      latitude: 37.7798,
      longitude: -122.4194,
      alertRadiusKm: 10,
      notificationsEnabled: true,
      updatedAtMs: now,
    });
    // ~2.22 km away (within 3 km tier, outside 1 km tier)
    upsertDeviceForTests({
      uid: 'uid-r2',
      deviceId: 'dev_resp_2_2km',
      displayName: 'Responder Mid',
      latitude: 37.7949,
      longitude: -122.4194,
      alertRadiusKm: 10,
      notificationsEnabled: true,
      updatedAtMs: now,
    });
    // ~4.11 km away (within 5 km tier, outside 3 km tier)
    upsertDeviceForTests({
      uid: 'uid-r3',
      deviceId: 'dev_resp_4_1km',
      displayName: 'Responder Far',
      latitude: 37.8119,
      longitude: -122.4194,
      alertRadiusKm: 10,
      notificationsEnabled: true,
      updatedAtMs: now,
    });
    // Notifications disabled (never eligible)
    upsertDeviceForTests({
      uid: 'uid-r4',
      deviceId: 'dev_resp_muted',
      displayName: 'Responder Muted',
      latitude: 37.7755,
      longitude: -122.4194,
      alertRadiusKm: 10,
      notificationsEnabled: false,
      updatedAtMs: now,
    });

    const tier1 = findEligibleNearbyDevices('dev_sender', 37.7749, -122.4194, {
      maxRadiusKm: 1,
      includeUnknownLocation: false,
    });
    assert.deepEqual(
      tier1.map((t) => t.device.deviceId),
      ['dev_resp_0_5km'],
      'Tier 1 (1 km) must include only responders within 1 km and exclude sender & muted devices'
    );

    const notifiedSet = new Set(tier1.map((t) => t.device.deviceId));
    const tier2 = findEligibleNearbyDevices('dev_sender', 37.7749, -122.4194, {
      maxRadiusKm: 3,
      excludeDeviceIds: notifiedSet,
      includeUnknownLocation: false,
    });
    assert.deepEqual(
      tier2.map((t) => t.device.deviceId),
      ['dev_resp_2_2km'],
      'Tier 2 (3 km) must notify newly eligible responders without re-notifying Tier 1'
    );

    // Unknown-location devices must be excluded when strict 5 km sender GPS filtering is active
    upsertDeviceForTests({
      uid: 'uid-unknown-loc',
      deviceId: 'dev_resp_unknown_loc',
      displayName: 'Responder Unknown GPS',
      alertRadiusKm: 10,
      notificationsEnabled: true,
      updatedAtMs: now,
    });

    notifiedSet.add('dev_resp_2_2km');
    const tier3 = findEligibleNearbyDevices('dev_sender', 37.7749, -122.4194, {
      maxRadiusKm: 5,
      excludeDeviceIds: notifiedSet,
      includeUnknownLocation: false,
    });
    assert.deepEqual(
      tier3.map((t) => t.device.deviceId),
      ['dev_resp_4_1km'],
      'Tier 3 (5 km) must escalate to newly eligible responders up to 5 km and exclude unknown-location devices'
    );

    // 6. Privacy-sanitized push notification must match government-style format & redact exact GPS
    const sanitized = buildSanitizedPushNotification(
      {
        sosId: 'sos-privacy-1',
        senderId: 'uid-sender',
        senderName: 'Sender A',
        deviceId: 'dev_sender',
        message: 'Multi-car pileup on highway',
        emergencyType: 'Accident',
        peopleCount: 4,
        latitude: 37.774929,
        longitude: -122.419416,
        accuracyMeters: 6,
        status: 'PENDING',
        broadcastToResponders: true,
        sourceChannel: 'ONLINE_FIRESTORE',
        hopCount: 0,
        maxHops: 5,
        createdAtClientMs: now,
        expiresAtMs: now + 600_000,
        lockVersion: 0,
      },
      2.23,
      3,
      1,
      30
    );
    assert.equal(sanitized.title, '🚨 EMERGENCY SOS ALERT');
    assert.equal(sanitized.body, 'Someone nearby needs emergency help!');
    assert.equal(sanitized.emergencyType, 'Accident');
    assert.equal(sanitized.approximateDistanceKm, 2.2);
    assert.equal('latitude' in sanitized, false, 'Sanitized push payload must not include latitude');
    assert.equal('longitude' in sanitized, false, 'Sanitized push payload must not include longitude');
    assert.equal('accuracyMeters' in sanitized, false, 'Sanitized push payload must not include accuracyMeters');

    const sanitizedCloserWithVoice = buildSanitizedPushNotification(
      {
        sosId: 'sos-privacy-voice-2',
        senderId: 'uid-sender',
        senderName: 'Sender A',
        deviceId: 'dev_sender',
        message: 'Medical collapse near gate',
        emergencyType: 'Medical Emergency',
        peopleCount: 1,
        latitude: 37.774929,
        longitude: -122.419416,
        accuracyMeters: 5,
        status: 'PENDING',
        broadcastToResponders: true,
        sourceChannel: 'ONLINE_FIRESTORE',
        hopCount: 0,
        maxHops: 5,
        createdAtClientMs: now,
        expiresAtMs: now + 600_000,
        lockVersion: 0,
        voiceAudioId: 'aud_voice_2',
        voiceDownloadUrl: '/api/sos/sos-privacy-voice-2/audio/aud_voice_2',
      },
      0.56,
      1,
      0,
      30
    );
    assert.equal(sanitizedCloserWithVoice.approximateDistanceKm, 0.6);
    assert.equal(
      sanitizedCloserWithVoice.voiceDownloadUrl,
      '/api/sos/sos-privacy-voice-2/audio/aud_voice_2'
    );
    assert.equal('latitude' in sanitizedCloserWithVoice, false);

    // 7. Battery telemetry sanitization & preservation
    const validBattery = sanitizeBatteryTelemetry(78.6, true);
    assert.deepEqual(validBattery, { ok: true, batteryLevel: 79, isCharging: true });

    const preservedBattery = sanitizeBatteryTelemetry(undefined, undefined, {
      batteryLevel: 42,
      isCharging: false,
    });
    assert.deepEqual(preservedBattery, { ok: true, batteryLevel: 42, isCharging: false });

    const clearedBattery = sanitizeBatteryTelemetry(null, null, {
      batteryLevel: 42,
      isCharging: false,
    });
    assert.deepEqual(clearedBattery, { ok: true, batteryLevel: null, isCharging: null });

    const invalidBatteryHigh = sanitizeBatteryTelemetry(101, false);
    assert.equal(invalidBatteryHigh.ok, false);
    const invalidBatteryNegative = sanitizeBatteryTelemetry(-1, false);
    assert.equal(invalidBatteryNegative.ok, false);
    const invalidChargingFlag = sanitizeBatteryTelemetry(55, 'yes');
    assert.equal(invalidChargingFlag.ok, false);

    console.log('All FieldLink backend delivery, escalation & auth tests passed!');
  } finally {
    clearSosServerStateForTests();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

runBackendTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
