import { initializeApp, type FirebaseApp } from 'firebase/app';
import { getFirestore, type Firestore } from 'firebase/firestore';

const firebaseConfig = {
  apiKey: 'AIzaSyCppK3R2fKUzCwM3DhAqD4jRRj1uZsvXo4',
  authDomain: 'pgl-party-games-8fe1a.firebaseapp.com',
  projectId: 'pgl-party-games-8fe1a',
  storageBucket: 'pgl-party-games-8fe1a.firebasestorage.app',
  messagingSenderId: '976874311286',
  appId: '1:976874311286:web:dd65d84fb9032a5720d957',
};

let app: FirebaseApp | null = null;
let db: Firestore | null = null;

export function getDb(): Firestore {
  if (!app) {
    app = initializeApp(firebaseConfig);
  }
  if (!db) {
    db = getFirestore(app);
  }
  return db;
}
