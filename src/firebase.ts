import { getApp, getApps, initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, type Auth } from 'firebase/auth';
import { getFirestore, type Firestore } from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const embeddedApiKey = (firebaseConfig as typeof firebaseConfig & { apiKey?: string }).apiKey?.trim() || '';
const apiKey = import.meta.env.VITE_FIREBASE_API_KEY?.trim() || embeddedApiKey;
export const firebaseConfigured = Boolean(apiKey);

const app = firebaseConfigured
  ? getApps().length
    ? getApp()
    : initializeApp({ ...firebaseConfig, apiKey })
  : null;

export const db: Firestore | null = app
  ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
  : null;
export const auth: Auth | null = app ? getAuth(app) : null;
export const googleProvider = new GoogleAuthProvider();
export const firebaseProjectId = firebaseConfig.projectId;
export const firestoreDatabaseId = firebaseConfig.firestoreDatabaseId;

export function getFirestoreDb(): Firestore {
  if (!db) {
    throw new Error('Browser Firestore sync is not configured. Set VITE_FIREBASE_API_KEY in the app environment.');
  }
  return db;
}

export function getFirebaseAuth(): Auth | null {
  return auth;
}
