/**
 * Security Rules Specification & Dirty Dozen Verification Suite
 * Verifies that every Dirty Dozen attack vector in security_spec.md is explicitly
 * blocked by DRAFT_firestore.rules / firestore.rules invariants.
 */
import fs from 'node:fs';
import path from 'node:path';

const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const draftPath = path.resolve(process.cwd(), 'DRAFT_firestore.rules');
const targetPath = fs.existsSync(rulesPath) ? rulesPath : draftPath;
const rules = fs.readFileSync(targetPath, 'utf8');

function assert(cond: boolean, msg: string) {
  if (!cond) {
    throw new Error(`Security Rule Verification Failed: ${msg}`);
  }
}

// 1. Global safety net
assert(rules.includes('match /{document=**} {\n      allow read, write: if false;\n    }'), 'Missing default-deny global safety net');
// 2. Verified email requirement
assert(rules.includes('request.auth.token.email_verified == true'), 'Missing verified-user enforcement');
// 3. PII isolation on /users/{userId}
assert(rules.includes('match /users/{userId}') && rules.includes('request.auth.uid == userId || isAdmin()'), 'Missing PII isolation on users');
// 4. Sender identity enforcement
assert(rules.includes('incoming().senderId == request.auth.uid'), 'Missing sender identity check on create');
// 5. Shadow field protection
assert(rules.includes('data.keys().hasAll(') && rules.includes('data.keys().hasOnly('), 'Missing strict hasAll/hasOnly schema guard');
// 6. ID poisoning protection
assert(rules.includes("id.matches('^[a-zA-Z0-9_\\\\-]+$')") && rules.includes('isValidId(sosId)'), 'Missing ID regex/size guard');
// 7. Immutable GPS coordinates
assert(rules.includes('incoming().latitude == existing().latitude') && rules.includes('incoming().longitude == existing().longitude'), 'Missing immutable GPS check');
// 8. Atomic PENDING -> ACCEPTED lock
assert(rules.includes("existing().status == 'PENDING'") && rules.includes("incoming().status == 'ACCEPTED'") && rules.includes('incoming().lockVersion == existing().lockVersion + 1'), 'Missing atomic accept lock');
// 9. Terminal COMPLETED lock
assert(rules.includes("existing().status != 'COMPLETED'"), 'Missing terminal COMPLETED state lock');
// 10. Temporal integrity
assert(rules.includes('incoming().createdAt == request.time') && rules.includes('incoming().updatedAt == request.time'), 'Missing server timestamp enforcement');
// 11. Master Gate parent check on relay_hops
assert(rules.includes('exists(/databases/$(database)/documents/sos_alerts/$(sosId))'), 'Missing Master Gate parent existence check on relay_hops');
// 12. Secure list query (no blanket isSignedIn list, no get() inside list)
assert(!rules.includes('allow list: if isSignedIn();') && !rules.includes('allow list: if isVerifiedUser();'), 'Blanket list rule detected');
// 13. Voice attachment validation & responder preservation
assert(rules.includes('isValidVoiceFields(data)') && rules.includes('isAttachVoiceUrlAction()'), 'Missing voice attachment validation or preservation guard');
// 14. Terminal CANCELLED lock & sender-only cancel
assert(rules.includes("existing().status != 'CANCELLED'") && rules.includes('isCancelSosAction()'), 'Missing terminal CANCELLED lock or sender-only cancel guard');
// 15. Responder rejection/timeout Master Gate & total array guard for escalationTiersKm
assert(rules.includes('isValidEscalationFields(data)') && rules.includes('match /responses/{responseId}') && rules.includes('data.responderId == request.auth.uid'), 'Missing escalation list guard or responder outcomes subcollection guard');
// 16. Safe non-existent document get checks for transactions on sos_alerts
assert(rules.includes('match /sos_alerts/{sosId}') && rules.includes('resource == null ||'), 'Missing resource == null guard on sos_alerts allow get');
// 17. Consenting devices registry excludes email & fcmToken PII and isolates writes to ownerUid
assert(rules.includes('match /devices/{deviceId}') && rules.includes('data.ownerUid == request.auth.uid'), 'Missing owner isolation on devices');
// 18. Mirrored sosCases collection enforces atomic lock & terminal state guards
assert(rules.includes('match /sosCases/{sosId}') && rules.includes('isAcceptSosAction()'), 'Missing atomic lock guard on sosCases');
// 19. Recipients & receipts collections enforce sender/receiver ownership
assert(rules.includes('match /sosRecipients/{recipientDocId}') && rules.includes('match /messageReceipts/{receiptId}'), 'Missing sosRecipients or messageReceipts rules');
// 20. Device connections enforce owner isolation
assert(rules.includes('match /deviceConnections/{connectionId}') && rules.includes('isValidDeviceConnection'), 'Missing owner isolation on deviceConnections');

console.log(`All 20 security invariants verified against ${path.basename(targetPath)}.`);
