import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
  testFirestoreConnection,
} from '../lib/firebase.ts';

export type CloudStatusState = 'checking' | 'local-only' | 'syncing' | 'synced' | 'offline' | 'error';

interface FirebaseAuthContextValue {
  user: User | null;
  authReady: boolean;
  signingIn: boolean;
  authError: string | null;
  cloudReachable: 'checking' | 'connected' | 'offline';
  cloudStatus: CloudStatusState;
  setCloudStatus: (status: CloudStatusState) => void;
  lastCloudSyncAt: string | null;
  setLastCloudSyncAt: (iso: string | null) => void;
  signInWithGoogle: () => Promise<void>;
  signOutCloud: () => Promise<void>;
  clearAuthError: () => void;
}

const FirebaseAuthContext = createContext<FirebaseAuthContextValue | null>(null);

async function upsertPrivateProfile(user: User): Promise<void> {
  if (!user.uid || !user.email) return;
  const path = `users/${user.uid}/private/profile`;
  const ref = doc(db, 'users', user.uid, 'private', 'profile');
  const displayName = (user.displayName ?? user.email.split('@')[0] ?? 'Operator').slice(0, 120);
  const photoURL = (user.photoURL ?? '').slice(0, 512);
  const email = user.email.slice(0, 254);

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        email,
        displayName,
        photoURL,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        email,
        displayName,
        photoURL,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export const FirebaseAuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [cloudReachable, setCloudReachable] = useState<'checking' | 'connected' | 'offline'>('checking');
  const [cloudStatus, setCloudStatus] = useState<CloudStatusState>('checking');
  const [lastCloudSyncAt, setLastCloudSyncAt] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void testFirestoreConnection().then((res) => {
      if (!active) return;
      setCloudReachable(res);
      if (res === 'offline') setCloudStatus('offline');
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      if (!nextUser) {
        setCloudStatus((prev) => (prev === 'offline' ? 'offline' : 'local-only'));
      } else {
        setCloudStatus('syncing');
        void upsertPrivateProfile(nextUser).catch((err) => {
          setAuthError(err instanceof Error ? err.message : 'Unable to initialize cloud profile');
          setCloudStatus('error');
        });
      }
    });
    return () => unsubscribe();
  }, []);

  const signInWithGoogle = useCallback(async () => {
    setSigningIn(true);
    setAuthError(null);
    try {
      const credential = await signInWithPopup(auth, googleProvider);
      if (credential.user) {
        await upsertPrivateProfile(credential.user);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Google Sign-In was cancelled or failed';
      setAuthError(msg);
    } finally {
      setSigningIn(false);
    }
  }, []);

  const signOutCloud = useCallback(async () => {
    setAuthError(null);
    try {
      await signOut(auth);
      setLastCloudSyncAt(null);
      setCloudStatus('local-only');
    } catch (err: unknown) {
      setAuthError(err instanceof Error ? err.message : 'Sign-out failed');
    }
  }, []);

  const clearAuthError = useCallback(() => setAuthError(null), []);

  return (
    <FirebaseAuthContext.Provider
      value={{
        user,
        authReady,
        signingIn,
        authError,
        cloudReachable,
        cloudStatus,
        setCloudStatus,
        lastCloudSyncAt,
        setLastCloudSyncAt,
        signInWithGoogle,
        signOutCloud,
        clearAuthError,
      }}
    >
      {children}
    </FirebaseAuthContext.Provider>
  );
};

export function useFirebaseAuth(): FirebaseAuthContextValue {
  const ctx = useContext(FirebaseAuthContext);
  if (!ctx) throw new Error('useFirebaseAuth must be used inside FirebaseAuthProvider');
  return ctx;
}
