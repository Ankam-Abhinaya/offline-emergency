# FieldLink Companion Android Native Bridge & 3-Phone Live Testing Guide

## Architecture Honesty Note
This repository is a **Vite + React + Express/WebSocket PWA** (`src/`, `server.ts`, `functions/`) paired with **companion native Android Kotlin source modules** in `/android-native-bridge/`.

Web browsers cannot invoke Google Nearby Connections API, BLE GATT peripheral advertising, or Wi-Fi Direct P2P sockets directly. Wrapping the PWA inside `MainActivity` (`/android-native-bridge/MainActivity.kt`) exposes `window.AndroidMeshBridge` so the web UI seamlessly drives real native Android radios and Room SQLite storage.

---

## Building the Android Companion APK

1. Create a new Android Studio project (or open your Android module `app/`) with package/namespace `com.beaconmesh.sos`.
2. Copy all files from `/android-native-bridge/` into `app/src/main/java/com/beaconmesh/sos/` (and `AndroidManifest.xml` / `build.gradle.kts` into `app/`).
3. Place your Firebase project's `google-services.json` (`stalwart-way-191ww`) inside `app/`.
4. `MainActivity.kt` defaults `FIELDLINK_APP_URL` to `https://ais-pre-fluqjfbqoqadz7iwufl5e4-938919846307.asia-northeast1.run.app` (swap to your local dev server LAN/ngrok HTTPS URL if testing against local Vite).
5. Build **Debug APK** (`./gradlew assembleDebug`) and install via USB (`adb install -r app-debug.apk`) on 2+ physical Android devices (Phone A, Phone B).

---

## Multi-Phone Live Testing Checklist (Phone A, Phone B, Phone C)

### 1. Permissions & Onboarding on Each Phone
- Open the app on all 3 phones and grant **Location (Fine)**, **Nearby Devices / Bluetooth**, **Nearby Wi-Fi Devices**, **Microphone**, and **Notifications**.
- Verify in **Live SOS Testing**:
  - **Logged-in User & Auth**: Authenticated (for online FCM/Firestore test).
  - **FCM Registration**: `REGISTERED`.
  - **GPS Latitude & Longitude**: Valid live coordinates.
  - **Bluetooth / Nearby API**: `Android Native Bluetooth & Nearby Ready`.

### 2. Test 1 — Online Emergency Push Notification & Atomic Accept (Phone A -> Phone B & C)
1. Ensure Phone A, Phone B, and Phone C are online and within 5 km (configurable `nearbyRadiusKm`).
2. Press **TRIGGER EMERGENCY SOS** on Phone A, confirm dispatch, optionally record voice, and send.
3. Verify Phone B and Phone C receive **EMERGENCY SOS ALERT** (including lock-screen notification if Phone B is backgrounded/locked) while Phone A does **not** self-notify.
4. On Phone B, press **ACCEPT SOS**.
5. Verify:
   - Status changes to `ACCEPTED` atomically.
   - Phone B sees exact GPS coordinates, Google Maps Navigation link, description, and voice playback.
   - Phone A sees that Phone B accepted the emergency.
   - Phone C sees the alert dismissed/marked `ASSIGNED_OTHER`.

### 3. Test 2 — Complete Offline Direct Transfer via Google Nearby Connections (Phone A -> Phone B)
1. Enable **Airplane Mode** (Wi-Fi/Cellular data OFF) on Phone A and Phone B, keeping **Bluetooth ON** and **Location ON**.
2. Open **Nearby Devices** on both phones and verify they discover and connect via `NEARBY_CONNECTIONS` (`Strategy.P2P_CLUSTER`).
3. Send an SOS (with optional voice recording) from Phone A.
4. Verify Phone B receives the SOS + audio payload via Nearby Connections, sends back `SOS_DELIVERY_ACK`, and Phone A's **Message Delivery Receipts** marks `CONFIRMED_RECEIVED` (no fake success before ACK).

### 4. Test 3 — Multi-Hop Offline Relay (Phone A -> Phone B -> Phone C)
1. Place Phone B in range of both Phone A and Phone C while Phone A and Phone C are separated out of direct Bluetooth range.
2. Send an SOS from Phone A (`hopCount = 0`, `hopCountRemaining = 5`).
3. Phone B receives (`hopCount = 0`, `hopCountRemaining = 5`), stores in Room DB, decrements `hopCountRemaining -> 4`, and relays (`hopCount = 1`) to Phone C.
4. Confirm Phone C displays the SOS and decrements `hopCountRemaining -> 3` without loops (seen-packet deduplication prevents re-broadcast loops).

### 5. Test 4 — Reconnect Cloud Sync & Conflict Reconciliation
1. Turn Cellular/Wi-Fi back ON on Phone B and Phone C.
2. Observe `Offline Sync Queue` drain automatically (`pendingSyncCount -> 0`) into Firestore `sos_alerts` and `sosCases`.
3. Verify all existing active (`PENDING`/`ACCEPTED`) and `COMPLETED` cases remain preserved across restarts and `Reset Test Metrics` / `Clear Delivered Local Logs`.
