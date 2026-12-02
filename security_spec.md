# Security Specification: Offline Emergency Mesh & Real-Time SOS System

## 1. Data Invariants
1. **Authentication & Verification**: No unauthenticated client may read, list, create, update, or delete any user profile, SOS alert, or relay hop record. All writes and emergency reads require `request.auth != null && request.auth.token.email_verified == true`.
2. **PII Isolation**: User email addresses, notification tokens (`fcmToken`), and private device settings reside exclusively in `/users/{userId}` and are readable/writable only by the owning `userId` (or bootstrapped admin). SOS alerts do not store email addresses or phone numbers.
3. **Immutable Sender & Origin Coordinates**: Once created, `sosId`, `senderId`, `senderName`, `deviceId`, `message`, `latitude`, `longitude`, `accuracyMeters`, `createdAtClientMs`, `expiresAtMs`, and `createdAt` cannot be modified by any responder or relay node.
4. **Atomic Claim Locking**: An SOS alert can transition from `PENDING` to `ACCEPTED` exactly once. `responderId` must match `request.auth.uid`, `lockVersion` must increment by `1`, and once `status == 'ACCEPTED'`, no other responder can overwrite `responderId` or `acceptedAt`.
5. **Terminal State Locking**: Once an SOS reaches `COMPLETED`, no further client updates are permitted (except admin override).
6. **Temporal Integrity**: `createdAt`, `updatedAt`, `acceptedAt`, and `completedAt` must equal `request.time` at the moment of the corresponding operation.
7. **Relay Hop Parent Integrity**: A `relay_hops/{hopId}` document cannot exist without an existing parent `sos_alerts/{sosId}` document (`exists(...)`).
8. **Voice Audio Preservation**: Voice attachment metadata (`voiceAudioId`, `voiceMimeType`, `voiceDurationSec`, `voiceSizeBytes`) cannot be altered or deleted by responders when accepting or completing an SOS. Only the original sender or syncing device may update `voiceStoragePath` / `voiceDownloadUrl` / `voiceUploadProvider` during retry or offline-to-online sync.
9. **Sender-Only Cancellation & Terminal CANCELLED Lock**: Only the original verified `senderId` may transition a `PENDING` SOS to `CANCELLED`. Once `CANCELLED`, no responder can accept or modify the alert.
10. **Escalation & Responder Outcome Integrity**: `escalationTiersKm` is strictly bounded (list length 1–5, positive finite km up to 500) and `responses/{responseId}` audit records require parent `sos_alerts/{sosId}` existence (`exists(...)`), `responderId == request.auth.uid`, and immutable outcome logging (`REJECTED` or `TIMED_OUT`).
11. **Consenting Device Geohash Registry (`devices`)**: Public responder discovery is restricted to `/devices/{deviceId}` without email or FCM tokens; writes require `ownerUid == request.auth.uid` and `updatedAt == request.time`.
12. **Mirrored Case Parity (`sosCases`)**: `/sosCases/{sosId}` enforces identical immutable origin coordinates, atomic claim locking (`lockVersion + 1`), and terminal `COMPLETED`/`CANCELLED` locks as `/sos_alerts/{sosId}`.
13. **Recipient & Delivery Receipt Integrity (`sosRecipients`, `messageReceipts`)**: Delivery records and receiver ACK receipts (`AWAITING_ACK` -> `CONFIRMED_RECEIVED` / `FAILED`) can only be created or updated by verified participants (`senderUid` or `recipientUid`/`receiverUid` == `request.auth.uid`) with immutable `sosId` and `receiptId`.
14. **Owner-Isolated Device Connections (`deviceConnections`)**: Nearby Connections / BLE / Wi-Fi Direct peer link logs require `ownerUid == request.auth.uid` for reads and writes.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unauthenticated SOS Read/Write**: Unauthenticated user attempts `get` or `list` on `/sos_alerts` -> `PERMISSION_DENIED`.
2. **Unverified Email Spoof**: Authenticated user with `email_verified: false` attempts to create `/sos_alerts/sos-1` -> `PERMISSION_DENIED`.
3. **PII Scraping**: User B attempts `get` on `/users/{userA}` to read User A's email/FCM token -> `PERMISSION_DENIED`.
4. **Sender Identity Spoofing**: User B creates `/sos_alerts/sos-2` with `senderId: "userA"` -> `PERMISSION_DENIED`.
5. **Shadow / Ghost Field Injection**: User A creates `/sos_alerts/sos-3` including extra field `isAdminVerified: true` -> `PERMISSION_DENIED` (`keys().hasOnly(...)`).
6. **ID Poisoning**: User A writes to `/sos_alerts/invalid$id/../admin` or a 500-char ID -> `PERMISSION_DENIED` (`isValidId`).
7. **Coordinate Tampering on Accept**: Responder B accepts an SOS while altering `latitude` or `longitude` to their own location -> `PERMISSION_DENIED`.
8. **Double-Accept Hijack**: Responder C attempts to overwrite `responderId` on an already `ACCEPTED` SOS -> `PERMISSION_DENIED`.
9. **State Shortcutting**: Responder B attempts to transition `PENDING` directly to `COMPLETED` -> `PERMISSION_DENIED`.
10. **Terminal State Mutation**: Any user attempts to reopen a `COMPLETED` or `CANCELLED` SOS back to `PENDING` -> `PERMISSION_DENIED`.
11. **Timestamp Forgery**: User A creates an SOS with backdated `createdAt` instead of `request.time` -> `PERMISSION_DENIED`.
12. **Orphaned Relay Hop**: User writes `/sos_alerts/nonexistent-sos/relay_hops/hop-1` -> `PERMISSION_DENIED`.
13. **Unauthorized Cancel**: Non-sender Responder B attempts to set `status: "CANCELLED"` -> `PERMISSION_DENIED` (`isCancelSosAction`).
14. **Orphaned Responder Outcome**: User writes `/sos_alerts/missing-sos/responses/resp-1` -> `PERMISSION_DENIED`.
15. **Impersonated Rejection**: User B logs a rejection under `responderId: "userC"` -> `PERMISSION_DENIED`.
16. **Device Registry Ownership Spoof**: User B attempts to overwrite User A's `/devices/{deviceId}` -> `PERMISSION_DENIED`.
17. **Forged Delivery Receipt**: Third-party User C attempts to fabricate a `/messageReceipts/{receiptId}` between User A and User B -> `PERMISSION_DENIED`.
18. **Cross-User Connection Telemetry Snooping**: User B attempts to read or write User A's `/deviceConnections/{connectionId}` -> `PERMISSION_DENIED`.
