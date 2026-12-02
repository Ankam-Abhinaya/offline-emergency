/**
 * End-to-End SOS Workflow Verification Suite
 * Exercises the core logic across scenarios 1–10:
 * - SOS ID & GPS preservation (Google Maps URL check)
 * - Haversine radius filtering
 * - Offline IndexedDB-fallback persistence across store re-reads
 * - Mesh relay hop limits, TTL expiration, deduplication, and stop-on-accept
 * - Offline dual-accept conflict reconciliation
 * - Atomic lock transition validation
 */
import assert from 'node:assert/strict';
import {
  buildGoogleMapsNavigateUrl,
  buildGoogleMapsUrl,
  calculateHaversineKm,
  canViewExactLocation,
  generateSosId,
  isValidId,
} from '../src/utils/geo';
import { offlineStore, reconcileRecords } from '../src/services/offlineStore';
import {
  acquireDeviceGpsFix,
  checkGpsPermissionState,
} from '../src/services/geolocation';
import { meshTransport } from '../src/services/meshTransport';
import { sosEngine } from '../src/services/sosEngine';
import type { MeshPacket, NotificationInboxItem, SosAlertRecord } from '../src/types/sos';

async function runTests() {
  console.log('Running BeaconMesh SOS workflow verification tests...');

  // 1. Unique SOS ID & ID validation
  const id1 = generateSosId();
  const id2 = generateSosId();
  assert.notEqual(id1, id2, 'SOS IDs must be unique');
  assert.equal(isValidId(id1), true, 'Generated SOS ID must satisfy Firestore ID rules');

  // 2. Google Maps URL preserves exact sender coordinates (Scenario 6)
  const senderLat = 37.774929;
  const senderLng = -122.419416;
  const mapsUrl = buildGoogleMapsUrl(senderLat, senderLng);
  assert.ok(
    mapsUrl.includes('37.774929') && mapsUrl.includes('-122.419416'),
    'Google Maps URL must contain original sender coordinates'
  );

  // 3. Haversine radius distance calculation (Scenario 2/nearby alerts)
  const sfToOaklandKm = calculateHaversineKm(37.7749, -122.4194, 37.8044, -122.2712);
  assert.ok(sfToOaklandKm > 10 && sfToOaklandKm < 16, `Expected ~13km, got ${sfToOaklandKm}`);

  // 4. Offline SOS send + local persistence (Scenario 2 & 10)
  await sosEngine.init();
  const offlineSos = await sosEngine.sendSosAlert({
    message: 'Trapped hiker on ridge trail',
    emergencyType: 'Medical Emergency',
    peopleCount: 3,
    fix: {
      latitude: senderLat,
      longitude: senderLng,
      accuracyMeters: 8,
      capturedAtMs: Date.now(),
    },
    senderName: 'Phone A',
    isOnline: false,
  });
  assert.equal(offlineSos.status, 'PENDING');
  assert.equal(offlineSos.deliveryState, 'QUEUED_OFFLINE');
  assert.equal(offlineSos.emergencyType, 'Medical Emergency');
  assert.equal(offlineSos.peopleCount, 3);
  const persisted = await offlineStore.getAlert(offlineSos.sosId);
  assert.ok(persisted, 'Offline SOS must persist in offlineStore');
  assert.equal(persisted?.latitude, senderLat);
  assert.equal(persisted?.longitude, senderLng);
  assert.equal(persisted?.emergencyType, 'Medical Emergency');
  assert.equal(persisted?.peopleCount, 3);

  const savedNote = await sosEngine.addCaseNote({
    sosId: offlineSos.sosId,
    authorName: 'Dispatch Team 1',
    content: 'Trailhead rescue unit notified.',
  });
  const storedNotes = await offlineStore.getCaseNotes(offlineSos.sosId);
  assert.equal(storedNotes.length, 1);
  assert.equal(storedNotes[0].noteId, savedNote.noteId);
  assert.equal(storedNotes[0].content, 'Trailhead rescue unit notified.');

  // 5. Mesh relay from Phone A -> Phone B -> Phone C preserving original GPS (Scenario 3)
  const relaySosId = generateSosId();
  const incomingPacket: MeshPacket = {
    type: 'SOS_ALERT',
    packetId: 'pkt-relay-1',
    sosId: relaySosId,
    hopCount: 1,
    maxHops: 5,
    expiresAtMs: Date.now() + 600_000,
    sentAtMs: Date.now(),
    originDeviceId: 'dev-phone-a',
    visitedDevices: ['dev-phone-a', 'dev-phone-b'],
    payload: {
      sosId: relaySosId,
      senderId: 'uid-phone-a',
      senderName: 'Phone A',
      deviceId: 'dev-phone-a',
      message: 'Flooded road, vehicle stranded',
      latitude: 34.052235,
      longitude: -118.243683,
      accuracyMeters: 12,
      status: 'PENDING',
      broadcastToResponders: true,
      sourceChannel: 'OFFLINE_BLE_MESH',
      hopCount: 1,
      maxHops: 5,
      createdAtClientMs: Date.now() - 5000,
      expiresAtMs: Date.now() + 600_000,
      lockVersion: 0,
    },
  };

  await sosEngine.handleIncomingMeshPacket(incomingPacket, 'BLE_GATT');
  const relayedLocal = await offlineStore.getAlert(relaySosId);
  assert.ok(relayedLocal, 'Relayed SOS must be saved locally');
  assert.equal(relayedLocal?.latitude, 34.052235, 'Original latitude must be preserved on relay');
  assert.equal(relayedLocal?.longitude, -118.243683, 'Original longitude must be preserved on relay');

  // 6. Duplicate packet prevention (Scenario 9)
  await sosEngine.handleIncomingMeshPacket(incomingPacket, 'BLE_GATT');
  const logsAfterDup = await offlineStore.getRelayLogs(40);
  const matchingInbound = logsAfterDup.filter(
    (l) => l.sosId === relaySosId && l.direction === 'INBOUND'
  );
  assert.equal(matchingInbound.length, 1, 'Duplicate mesh packet must not be processed twice');

  // 7. Expired packet rejection
  const expiredSosId = generateSosId();
  await sosEngine.handleIncomingMeshPacket(
    {
      ...incomingPacket,
      packetId: 'pkt-expired-1',
      sosId: expiredSosId,
      expiresAtMs: Date.now() - 1000,
      payload: { ...incomingPacket.payload, sosId: expiredSosId },
    },
    'BLE_GATT'
  );
  const expiredStored = await offlineStore.getAlert(expiredSosId);
  assert.equal(expiredStored, undefined, 'Expired SOS packet must be dropped');

  // 8. Accept SOS offline + stop further alerts (Scenario 4 & 5)
  const acceptRes = await sosEngine.acceptSosAlert({
    sosId: relaySosId,
    responderName: 'Phone C Responder',
    isOnline: false,
  });
  assert.equal(acceptRes.ok, true);
  assert.equal(acceptRes.record?.status, 'ACCEPTED');

  // Second accept attempt must be rejected by lock check (Scenario 7)
  const secondAcceptRes = await sosEngine.acceptSosAlert({
    sosId: relaySosId,
    responderName: 'Phone D Responder',
    isOnline: false,
  });
  assert.equal(secondAcceptRes.ok, false, 'Already accepted SOS must reject second responder');

  // 9. Offline dual-accept conflict reconciliation when Firestore syncs (Scenario 8)
  const localClaim: SosAlertRecord = {
    ...relayedLocal!,
    status: 'ACCEPTED',
    responderId: 'uid-offline-responder-b',
    responderName: 'Responder B',
    acceptedAtClientMs: Date.now() - 2000,
    lockVersion: 1,
    localOfflineClaimResponderId: 'uid-offline-responder-b',
    localOfflineClaimResponderName: 'Responder B',
    localOfflineClaimAtMs: Date.now() - 2000,
  };
  const remoteAtomicWinner: SosAlertRecord = {
    ...relayedLocal!,
    status: 'ACCEPTED',
    responderId: 'uid-online-responder-c',
    responderName: 'Responder C',
    acceptedAtClientMs: Date.now() - 3000,
    lockVersion: 1,
  };
  const reconciled = reconcileRecords(localClaim, remoteAtomicWinner);
  assert.equal(reconciled.responderId, 'uid-online-responder-c');
  assert.ok(
    reconciled.conflictResolutionNote?.includes('Responder C'),
    'Conflict note must clearly identify confirmed server winner'
  );
  assert.equal(reconciled.latitude, 34.052235, 'Reconciliation must preserve original GPS');

  // 10. Voice SOS offline send + local audio Blob persistence
  const syntheticAudioBytes = new Uint8Array(3600); // >2 chunks at 1500B/chunk
  for (let i = 0; i < syntheticAudioBytes.length; i++) {
    syntheticAudioBytes[i] = (i * 7 + 13) % 256;
  }
  const voiceBlob = new Blob([syntheticAudioBytes], { type: 'audio/webm;codecs=opus' });
  const voiceSos = await sosEngine.sendSosAlert({
    message: 'Injured climber needing airlift',
    fix: {
      latitude: 36.5785,
      longitude: -118.2923,
      accuracyMeters: 6,
      capturedAtMs: Date.now(),
    },
    senderName: 'Phone A Voice',
    isOnline: false,
    voiceRecording: {
      blob: voiceBlob,
      mimeType: 'audio/webm;codecs=opus',
      durationSec: 12.5,
    },
  });
  assert.ok(voiceSos.voiceAudioId, 'Voice SOS must attach voiceAudioId');
  assert.equal(voiceSos.voiceDurationSec, 12.5);
  assert.equal(voiceSos.voiceUploadState, 'QUEUED_OFFLINE');
  const storedVoiceBlob = await offlineStore.getVoiceBlob(voiceSos.voiceAudioId!);
  assert.ok(storedVoiceBlob, 'Voice blob must be stored locally when offline');
  assert.equal(storedVoiceBlob?.sizeBytes, 3600);

  // 11. Chunked offline audio mesh transfer + reassembly + duplicate chunk rejection
  const { arrayBufferToBase64, generateAudioId } = await import('../src/utils/geo');
  const chunkSosId = generateSosId();
  const chunkAudioId = generateAudioId();
  const part1 = syntheticAudioBytes.slice(0, 1800);
  const part2 = syntheticAudioBytes.slice(1800);

  const chunkBaseAlert: SosAlertRecord = {
    sosId: chunkSosId,
    senderId: 'uid-voice-a',
    senderName: 'Phone A Voice',
    deviceId: 'dev-voice-a',
    message: 'Mesh voice relay test',
    latitude: 36.5785,
    longitude: -118.2923,
    accuracyMeters: 9,
    status: 'PENDING',
    broadcastToResponders: true,
    sourceChannel: 'OFFLINE_BLE_MESH',
    hopCount: 1,
    maxHops: 5,
    createdAtClientMs: Date.now(),
    expiresAtMs: Date.now() + 600_000,
    lockVersion: 0,
    voiceAudioId: chunkAudioId,
    voiceMimeType: 'audio/webm',
    voiceDurationSec: 8,
    voiceSizeBytes: 3600,
  };

  await sosEngine.handleIncomingMeshPacket(
    {
      type: 'SOS_ALERT',
      packetId: 'pkt-va-meta',
      sosId: chunkSosId,
      hopCount: 1,
      maxHops: 5,
      expiresAtMs: Date.now() + 600_000,
      sentAtMs: Date.now(),
      originDeviceId: 'dev-voice-a',
      visitedDevices: ['dev-voice-a'],
      payload: chunkBaseAlert,
    },
    'BLE_GATT'
  );

  const chunk1Packet: MeshPacket = {
    type: 'SOS_AUDIO_CHUNK',
    packetId: 'pkt-va-c0',
    sosId: chunkSosId,
    hopCount: 1,
    maxHops: 5,
    expiresAtMs: Date.now() + 600_000,
    sentAtMs: Date.now(),
    originDeviceId: 'dev-voice-a',
    visitedDevices: ['dev-voice-a'],
    payload: chunkBaseAlert,
    audioChunk: {
      audioId: chunkAudioId,
      sosId: chunkSosId,
      chunkIndex: 0,
      totalChunks: 2,
      mimeType: 'audio/webm',
      durationSec: 8,
      sizeBytes: 3600,
      dataBase64: arrayBufferToBase64(part1.buffer.slice(part1.byteOffset, part1.byteOffset + part1.byteLength)),
    },
  };
  await sosEngine.handleIncomingMeshPacket(chunk1Packet, 'BLE_GATT');
  // Send duplicate chunk 0 — must be ignored cleanly
  await sosEngine.handleIncomingMeshPacket(chunk1Packet, 'BLE_GATT');

  await sosEngine.handleIncomingMeshPacket(
    {
      ...chunk1Packet,
      packetId: 'pkt-va-c1',
      audioChunk: {
        ...chunk1Packet.audioChunk!,
        chunkIndex: 1,
        dataBase64: arrayBufferToBase64(part2.buffer.slice(part2.byteOffset, part2.byteOffset + part2.byteLength)),
      },
    },
    'BLE_GATT'
  );

  const reassembled = await offlineStore.getVoiceBlob(chunkAudioId);
  assert.ok(reassembled, 'Reassembled voice audio must be saved locally');
  assert.equal(reassembled?.sizeBytes, 3600);
  const reassembledView = new Uint8Array(reassembled!.data);
  assert.deepEqual(reassembledView, syntheticAudioBytes, 'Reassembled audio bytes must match original');

  // 12. Accepting voice SOS preserves original voice attachment
  const acceptVoiceRes = await sosEngine.acceptSosAlert({
    sosId: chunkSosId,
    responderName: 'Phone B Responder',
    isOnline: false,
  });
  assert.equal(acceptVoiceRes.ok, true);
  assert.equal(acceptVoiceRes.record?.voiceAudioId, chunkAudioId, 'Accepting SOS must preserve voice attachment');
  const postAcceptBlob = await offlineStore.getVoiceBlob(chunkAudioId);
  assert.ok(postAcceptBlob, 'Original voice audio must remain available after accept');

  // 13. Google Maps Navigate URL preserves exact sender GPS coordinates
  const navUrl = buildGoogleMapsNavigateUrl(senderLat, senderLng);
  assert.ok(
    navUrl.includes('maps/dir/') &&
      navUrl.includes('destination=37.774929%2C-122.419416'),
    `Navigate URL must preserve exact destination coordinates, got ${navUrl}`
  );

  // 14. GPS privacy gate (canViewExactLocation) hides coordinates before acceptance
  const pendingOtherAlert: SosAlertRecord = {
    sosId: 'sos-privacy-check',
    senderId: 'uid-other-sender',
    senderName: 'Person A',
    deviceId: 'dev-other-sender',
    message: 'Need rescue',
    latitude: 37.774929,
    longitude: -122.419416,
    accuracyMeters: 5,
    status: 'PENDING',
    broadcastToResponders: true,
    sourceChannel: 'ONLINE_FIRESTORE',
    hopCount: 0,
    maxHops: 5,
    createdAtClientMs: Date.now(),
    expiresAtMs: Date.now() + 600_000,
    lockVersion: 0,
  };
  assert.equal(
    canViewExactLocation(pendingOtherAlert, 'uid-responder-b', 'dev-responder-b'),
    false,
    'Responder B must NOT see exact GPS while SOS is PENDING'
  );
  assert.equal(
    canViewExactLocation(pendingOtherAlert, 'uid-other-sender', 'dev-other-sender'),
    true,
    'Original sender must always see exact SOS GPS'
  );
  const acceptedByB: SosAlertRecord = {
    ...pendingOtherAlert,
    status: 'ACCEPTED',
    responderId: 'uid-responder-b',
    responderName: 'Responder B',
  };
  assert.equal(
    canViewExactLocation(acceptedByB, 'uid-responder-b', 'dev-responder-b'),
    true,
    'Assigned responder must see exact GPS after acceptance'
  );
  assert.equal(
    canViewExactLocation(acceptedByB, 'uid-responder-c', 'dev-responder-c'),
    false,
    'Unassigned Responder C must NOT see exact GPS when accepted by Responder B'
  );

  // 15. Persistent notification inbox storage & updateNotificationsBySosId
  const testNotif: NotificationInboxItem = {
    notificationId: 'notif-inbox-1',
    sosId: 'sos-privacy-check',
    title: 'EMERGENCY SOS ALERT',
    body: 'A person nearby needs emergency assistance.',
    emergencyType: 'Fire',
    peopleCount: 2,
    description: 'Kitchen fire spreading',
    senderName: 'Person A',
    senderDeviceId: 'dev-other-sender',
    approximateDistanceKm: 1.4,
    tierRadiusKm: 3,
    tierIndex: 1,
    responseTimeoutSec: 30,
    createdAtClientMs: Date.now(),
    receivedAtMs: Date.now(),
    outcome: 'PENDING',
    read: false,
    source: 'WEBSOCKET',
  };
  await offlineStore.saveNotification(testNotif);
  await offlineStore.updateNotificationsBySosId('sos-privacy-check', {
    outcome: 'TIMED_OUT',
    read: true,
  });
  const storedNotifs = await offlineStore.getAllNotifications();
  const matchedNotif = storedNotifs.find((n) => n.notificationId === 'notif-inbox-1');
  assert.equal(matchedNotif?.outcome, 'TIMED_OUT');
  assert.equal(matchedNotif?.read, true);

  // 16. Reject SOS updates inbox notification to REJECTED_SELF
  const rejectRes = await sosEngine.rejectSosAlert({
    sosId: 'sos-privacy-check',
    tierRadiusKm: 3,
  });
  assert.equal(rejectRes.ok, true);
  const afterRejectNotifs = await offlineStore.getAllNotifications();
  const rejectedEntry = afterRejectNotifs.find((n) => n.sosId === 'sos-privacy-check');
  assert.equal(rejectedEntry?.outcome, 'REJECTED_SELF');

  // 17. Sender cancel SOS transitions PENDING -> CANCELLED and blocks later acceptance
  const cancelRes = await sosEngine.cancelSosAlert({
    sosId: offlineSos.sosId,
    isOnline: false,
  });
  assert.equal(cancelRes.ok, true, 'Original sender must be able to cancel pending SOS');
  const cancelledAlert = await offlineStore.getAlert(offlineSos.sosId);
  assert.equal(cancelledAlert?.status, 'CANCELLED');
  const acceptAfterCancel = await sosEngine.acceptSosAlert({
    sosId: offlineSos.sosId,
    responderName: 'Late Responder',
    isOnline: false,
  });
  assert.equal(acceptAfterCancel.ok, false, 'Cancelled SOS must reject subsequent accept attempts');

  // 18. Reset closed cases strictly preserves active PENDING and ACCEPTED cases
  const remainingBeforeReset = await offlineStore.getAllAlerts();
  const activeCountBefore = remainingBeforeReset.filter(
    (a) => a.status === 'PENDING' || a.status === 'ACCEPTED'
  ).length;
  assert.ok(activeCountBefore >= 1, 'Active cases must exist before reset test');
  await sosEngine.resetAllCases({
    includeRemoteFirestore: false,
    skipBackendReset: true,
  });
  const remainingAfterReset = await offlineStore.getAllAlerts();
  assert.equal(
    remainingAfterReset.filter((a) => a.status === 'PENDING' || a.status === 'ACCEPTED').length,
    activeCountBefore,
    'Active PENDING and ACCEPTED cases must never be removed'
  );

  // 19. Responder battery threshold (< 15% critical flag) & dispatch power prioritization
  const { assessResponderBattery, sortRespondersByPowerReadiness } = await import(
    '../src/utils/battery'
  );
  assert.equal(assessResponderBattery(14, false).isCriticallyLow, true);
  assert.equal(assessResponderBattery(14, false).state, 'CRITICAL');
  assert.equal(assessResponderBattery(15, false).isCriticallyLow, false);
  assert.equal(assessResponderBattery(15, false).state, 'LOW');
  assert.equal(assessResponderBattery(10, true).isCriticallyLow, false);
  assert.equal(assessResponderBattery(10, true).state, 'CHARGING');

  const nowTs = Date.now();
  const sortedResponders = sortRespondersByPowerReadiness([
    {
      deviceId: 'dev_crit',
      displayName: 'Critical Team',
      alertRadiusKm: 25,
      updatedAtMs: nowTs,
      hasLocation: true,
      wsConnected: true,
      batteryLevel: 12,
      isCharging: false,
    },
    {
      deviceId: 'dev_low',
      displayName: 'Low Team',
      alertRadiusKm: 25,
      updatedAtMs: nowTs,
      hasLocation: true,
      wsConnected: true,
      batteryLevel: 28,
      isCharging: false,
    },
    {
      deviceId: 'dev_ready',
      displayName: 'High Power Team',
      alertRadiusKm: 25,
      updatedAtMs: nowTs,
      hasLocation: true,
      wsConnected: true,
      batteryLevel: 84,
      isCharging: false,
    },
  ]);
  assert.deepEqual(
    sortedResponders.map((p) => p.deviceId),
    ['dev_ready', 'dev_low', 'dev_crit'],
    'Sufficiently powered teams must sort ahead of low and critically low (<15%) devices'
  );

  // 20. Base32 geohash encoding and 9-cell proximity prefixes for 5 km queries
  const { encodeGeohash, getGeohashPrefixesForRadiusKm } = await import(
    '../src/utils/geohash'
  );
  const sfHash = encodeGeohash(37.7749, -122.4194, 7);
  assert.equal(sfHash.length, 7);
  assert.ok(sfHash.startsWith('9q8yy'));
  const prefixes5km = getGeohashPrefixesForRadiusKm(37.7749, -122.4194, 5);
  assert.ok(prefixes5km.length >= 1 && prefixes5km.length <= 9);
  assert.ok(prefixes5km.includes(sfHash.slice(0, 5)));

  // 21. Multi-hop hopCountRemaining exhaustion drops packet cleanly
  const exhaustedSosId = generateSosId();
  await sosEngine.handleIncomingMeshPacket(
    {
      ...incomingPacket,
      packetId: 'pkt-exhausted-hop-1',
      sosId: exhaustedSosId,
      hopCount: 5,
      maxHops: 5,
      hopCountRemaining: 0,
      payload: {
        ...incomingPacket.payload,
        sosId: exhaustedSosId,
        hopCount: 5,
        hopCountRemaining: 0,
      },
    },
    'NEARBY_CONNECTIONS'
  );
  const exhaustedStored = await offlineStore.getAlert(exhaustedSosId);
  assert.equal(
    exhaustedStored,
    undefined,
    'Packets with hopCountRemaining <= 0 must be dropped cleanly'
  );

  // 22. Explicit SOS_DELIVERY_ACK marks receipt CONFIRMED_RECEIVED (never fabricated before ACK)
  const sentAckTest = await sosEngine.sendSosAlert({
    message: 'ACK confirmation test',
    fix: {
      latitude: 37.7749,
      longitude: -122.4194,
      accuracyMeters: 10,
      capturedAtMs: Date.now(),
    },
    senderName: 'Phone A',
    isOnline: false,
  });
  const preAckReceipts = (await offlineStore.getReceipts(sentAckTest.sosId)).filter(
    (r) => r.status === 'CONFIRMED_RECEIVED'
  );
  assert.equal(
    preAckReceipts.length,
    0,
    'Offline SOS must NOT fabricate CONFIRMED_RECEIVED before peer ACK arrives'
  );

  await sosEngine.handleIncomingMeshPacket(
    {
      type: 'SOS_DELIVERY_ACK',
      packetId: 'pkt-ack-confirm-1',
      sosId: sentAckTest.sosId,
      hopCount: 0,
      maxHops: 5,
      hopCountRemaining: 1,
      expiresAtMs: Date.now() + 600_000,
      sentAtMs: Date.now(),
      originDeviceId: 'dev-phone-b',
      visitedDevices: ['dev-phone-b'],
      ackForPacketId: 'pkt-orig-1',
      ackByDeviceId: 'dev-phone-b',
      ackByName: 'Phone B',
      includesVoice: false,
      payload: sentAckTest,
    },
    'NEARBY_CONNECTIONS'
  );
  const postAckReceipts = (await offlineStore.getReceipts(sentAckTest.sosId)).filter(
    (r) => r.status === 'CONFIRMED_RECEIVED'
  );
  assert.equal(
    postAckReceipts.length,
    1,
    'Receipt must transition to CONFIRMED_RECEIVED after explicit SOS_DELIVERY_ACK'
  );

  // 23. resetTestMetrics() & clearDeliveredLogs() strictly preserve active AND completed cases
  const completedRecord: SosAlertRecord = {
    ...sentAckTest,
    sosId: generateSosId(),
    status: 'COMPLETED',
    completedAtClientMs: Date.now(),
  };
  await offlineStore.saveAlert(completedRecord);
  const alertsBeforeCleanup = await offlineStore.getAllAlerts();
  const activeBeforeCleanup = alertsBeforeCleanup.filter(
    (a) => a.status === 'PENDING' || a.status === 'ACCEPTED'
  ).length;
  const completedBeforeCleanup = alertsBeforeCleanup.filter(
    (a) => a.status === 'COMPLETED'
  ).length;

  await sosEngine.resetTestMetrics();
  await sosEngine.clearDeliveredLogs();

  const alertsAfterCleanup = await offlineStore.getAllAlerts();
  assert.equal(
    alertsAfterCleanup.filter((a) => a.status === 'PENDING' || a.status === 'ACCEPTED').length,
    activeBeforeCleanup,
    'clearDeliveredLogs and resetTestMetrics must preserve all active cases'
  );
  assert.equal(
    alertsAfterCleanup.filter((a) => a.status === 'COMPLETED').length,
    completedBeforeCleanup,
    'clearDeliveredLogs and resetTestMetrics must preserve all completed cases'
  );

  // 24. Cross-transport deduplication across MESH and FCM (only 1 inbox alert & no double count)
  let latestSnapshot: Awaited<ReturnType<typeof sosEngine.init>> extends void
    ? {
        notifications: NotificationInboxItem[];
        liveMetrics: import('../src/types/sos').LiveSosTestingMetrics;
      } | null
    : never = null;
  const unsubTest = sosEngine.subscribe((snap) => {
    latestSnapshot = {
      notifications: snap.notifications,
      liveMetrics: snap.liveMetrics,
    };
  });
  await new Promise((r) => setTimeout(r, 20));

  const dedupSosId = generateSosId();
  await sosEngine.handleIncomingMeshPacket(
    {
      ...incomingPacket,
      packetId: 'pkt-dedup-mesh-1',
      sosId: dedupSosId,
      hopCount: 0,
      maxHops: 5,
      hopCountRemaining: 5,
      originDeviceId: 'dev-phone-alpha',
      visitedDevices: ['dev-phone-alpha'],
      payload: {
        ...incomingPacket.payload,
        sosId: dedupSosId,
        deviceId: 'dev-phone-alpha',
        senderName: 'Phone Alpha',
        message: 'Bridge collapsed near river',
      },
    },
    'NEARBY_CONNECTIONS'
  );
  await new Promise((r) => setTimeout(r, 20));

  const receivedBeforeFcmDup = latestSnapshot!.liveMetrics.totalSosReceived;
  const matchingAfterMesh = latestSnapshot!.notifications.filter(
    (n) => n.sosId === dedupSosId
  );
  assert.equal(matchingAfterMesh.length, 1, 'MESH packet should create 1 inbox item');

  const engineInternal = sosEngine as unknown as {
    handleFcmDataPayload: (data: Record<string, unknown>) => void;
  };
  engineInternal.handleFcmDataPayload({
    type: 'SOS_ALERT',
    sosId: dedupSosId,
    senderDeviceId: 'dev-phone-alpha',
    senderName: 'Phone Alpha',
    emergencyType: 'Rescue',
    description: 'Bridge collapsed near river',
    approximateDistanceKm: '1.2',
  });
  await new Promise((r) => setTimeout(r, 30));

  const matchingAfterFcm = latestSnapshot!.notifications.filter(
    (n) => n.sosId === dedupSosId
  );
  assert.equal(
    matchingAfterFcm.length,
    1,
    'Cross-transport MESH + FCM delivery must not create duplicate inbox notifications'
  );
  assert.equal(
    latestSnapshot!.liveMetrics.totalSosReceived,
    receivedBeforeFcmDup,
    'Cross-transport duplicate must not double-increment totalSosReceived'
  );
  assert.ok(
    matchingAfterFcm[0].receivedFromSources?.includes('MESH') &&
      matchingAfterFcm[0].receivedFromSources?.includes('FCM'),
    'Merged notification must record both MESH and FCM sources'
  );

  // 25. Honest non-fabricated live metrics: offline SOS does not increment delivered count until real ACK
  const deliveredBeforeOfflineSend = latestSnapshot!.liveMetrics.notificationDeliveredCount;

  const honestSos = await sosEngine.sendSosAlert({
    message: 'Honest offline metric verification',
    fix: {
      latitude: 37.7749,
      longitude: -122.4194,
      accuracyMeters: 10,
      capturedAtMs: Date.now(),
    },
    senderName: 'Phone A',
    isOnline: false,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    latestSnapshot!.liveMetrics.notificationDeliveredCount,
    deliveredBeforeOfflineSend,
    'Offline SOS send must NOT fabricate notificationDeliveredCount before receiver ACK'
  );
  assert.equal(
    latestSnapshot!.liveMetrics.waitingForNearbyDevice,
    true,
    'Waiting for nearby device must be true when no nearby peer is connected/ACKed'
  );

  await sosEngine.handleIncomingMeshPacket(
    {
      type: 'SOS_DELIVERY_ACK',
      packetId: 'pkt-honest-ack-1',
      sosId: honestSos.sosId,
      hopCount: 0,
      maxHops: 5,
      hopCountRemaining: 1,
      expiresAtMs: Date.now() + 600_000,
      sentAtMs: Date.now(),
      originDeviceId: 'dev-phone-bravo',
      visitedDevices: ['dev-phone-bravo'],
      ackForPacketId: 'pkt-honest-orig-1',
      ackByDeviceId: 'dev-phone-bravo',
      ackByName: 'Phone Bravo',
      includesVoice: false,
      payload: honestSos,
    },
    'NEARBY_CONNECTIONS'
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    latestSnapshot!.liveMetrics.notificationDeliveredCount >= deliveredBeforeOfflineSend + 1,
    'notificationDeliveredCount must increment only after explicit receiver ACK'
  );
  unsubTest();

  // 26. Honest BLE capability & non-fabricated GPS checks (no automatic BLE prompt or fake coords)
  const capStatus = meshTransport.getStatus();
  assert.equal(
    capStatus.connectedBlePeers.length,
    0,
    'BLE must never claim connected without real GATT connection'
  );
  assert.ok(
    typeof capStatus.blePermissionState === 'string' &&
      ['ready', 'policy_blocked', 'denied', 'insecure_context', 'unsupported'].includes(
        capStatus.blePermissionState
      ),
    'blePermissionState must be a valid explicit capability state'
  );
  const gpsPerm = await checkGpsPermissionState();
  assert.equal(gpsPerm, 'unsupported', 'Headless Node without navigator.geolocation must report unsupported');
  const gpsAttempt = await acquireDeviceGpsFix();
  assert.equal(gpsAttempt.fix, null, 'GPS helper must never fabricate coordinates when unavailable');
  assert.ok(gpsAttempt.error && gpsAttempt.error.length > 0, 'GPS helper must return an explicit error reason');

  console.log('All FieldLink SOS + Voice + Notification + Mesh workflow tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
