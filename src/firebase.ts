import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, type Auth } from 'firebase/auth';
import { getFirestore, type Firestore } from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

// Firebase browser API keys are supplied at build time and are not committed.
// This client is only for the optional dashboard mirror; server workers use WIF.
const configWithOptionalApiKey = firebaseConfig as typeof firebaseConfig & { apiKey?: string };
const apiKey =
  import.meta.env.VITE_FIREBASE_API_KEY?.trim() ||
  configWithOptionalApiKey.apiKey?.trim() ||
  '';
export const firebaseConfigured = apiKey.length > 0;

const app: FirebaseApp | null = firebaseConfigured
  ? (getApps().length > 0
      ? getApp()
      : initializeApp({ ...firebaseConfig, apiKey }))
  : null;

export const auth: Auth | null = app ? getAuth(app) : null;
export const db: Firestore | null = app
  ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
  : null;
export const firebaseProjectId = firebaseConfig.projectId;
export const firestoreDatabaseId = firebaseConfig.firestoreDatabaseId;

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });
