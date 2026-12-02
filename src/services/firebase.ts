import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';
import {
  getMessaging,
  getToken,
  isSupported,
  onMessage,
  type MessagePayload,
} from 'firebase/messaging';
import {
  getDownloadURL,
  getStorage,
  ref as storageRef,
  uploadBytesResumable,
} from 'firebase/storage';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

export const db = (() => {
  try {
    return initializeFirestore(
      app,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
})();

export const auth = getAuth(app);
export const storage = getStorage(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<{
  connected: boolean;
  error?: string;
}> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return { connected: true };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
      return { connected: false, error: msg };
    }
    return { connected: true };
  }
}

export async function signInWithGoogle() {
  return signInWithPopup(auth, googleProvider);
}

export async function signOutUser() {
  return signOut(auth);
}

export async function getFirebaseIdToken(): Promise<string | null> {
  if (!auth.currentUser) return null;
  try {
    return await auth.currentUser.getIdToken();
  } catch {
    return null;
  }
}

export async function registerFcmTokenIfConfigured(): Promise<{
  token: string | null;
  reason?: string;
}> {
  try {
    const rawVapid = import.meta.env.VITE_FIREBASE_VAPID_KEY;
    const vapidKey = typeof rawVapid === 'string' ? rawVapid.trim() : '';
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return { token: null, reason: 'Browser Notifications API unavailable' };
    }
    if (!window.isSecureContext) {
      return {
        token: null,
        reason: 'Web Push requires a secure HTTPS origin',
      };
    }
    if (Notification.permission === 'denied') {
      return {
        token: null,
        reason: 'Notification permission denied in browser settings',
      };
    }
    if (Notification.permission !== 'granted') {
      return {
        token: null,
        reason: 'Notification permission required (click Enable Push Notifications)',
      };
    }
    if (!vapidKey) {
      return {
        token: null,
        reason: 'VITE_FIREBASE_VAPID_KEY not configured',
      };
    }
    const supported = await isSupported();
    if (!supported) {
      return { token: null, reason: 'Firebase Messaging unsupported in this browser' };
    }

    let swRegistration: ServiceWorkerRegistration | undefined;
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.register('/firebase-messaging-sw.js', {
        scope: '/',
      });
      if (!reg.active) {
        swRegistration = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise<ServiceWorkerRegistration>((resolve) =>
            setTimeout(() => resolve(reg), 4000)
          ),
        ]);
      } else {
        swRegistration = reg;
      }
    }

    const messaging = getMessaging(app);
    const token = await getToken(messaging, {
      vapidKey,
      serviceWorkerRegistration: swRegistration,
    });
    if (!token) {
      return { token: null, reason: 'FCM did not return a device registration token' };
    }
    return { token };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn('FCM token registration skipped:', reason);
    return { token: null, reason };
  }
}

export async function subscribeForegroundFcm(
  handler: (payload: MessagePayload) => void
): Promise<(() => void) | null> {
  try {
    const supported = await isSupported();
    if (!supported) return null;
    const messaging = getMessaging(app);
    return onMessage(messaging, handler);
  } catch {
    return null;
  }
}

export async function uploadVoiceToFirebaseStorage(params: {
  sosId: string;
  audioId: string;
  blob: Blob;
  mimeType: string;
  extension: string;
  onProgress?: (pct: number) => void;
  timeoutMs?: number;
}): Promise<{ storagePath: string; downloadUrl: string }> {
  const safePath = `sos_audio/${params.sosId}/${params.audioId}.${params.extension}`;
  const fileRef = storageRef(storage, safePath);
  const task = uploadBytesResumable(fileRef, params.blob, {
    contentType: params.mimeType || 'audio/webm',
    customMetadata: {
      sosId: params.sosId,
      audioId: params.audioId,
    },
  });

  const timeoutMs = params.timeoutMs ?? 12000;

  return new Promise<{ storagePath: string; downloadUrl: string }>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        task.cancel();
      } catch {
        // Ignore cancel errors
      }
      reject(new Error('Firebase Storage upload timed out or bucket rules unavailable.'));
    }, timeoutMs);

    task.on(
      'state_changed',
      (snapshot) => {
        if (snapshot.totalBytes > 0 && params.onProgress) {
          params.onProgress(
            Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100)
          );
        }
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
      async () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          const downloadUrl = await getDownloadURL(task.snapshot.ref);
          resolve({ storagePath: safePath, downloadUrl });
        } catch (err) {
          reject(err);
        }
      }
    );
  });
}
