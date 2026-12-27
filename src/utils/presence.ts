import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  setDoc,
  Timestamp,
} from 'firebase/firestore';
import { getDb } from './firebase';

const PRESENCE_COL = 'slangPresence';
const HEARTBEAT_MS = 10 * 60_000; // 10 minutes
const STALE_MS = 15 * 60_000; // 15 minutes
const TTL_MS = 24 * 60 * 60_000; // Auto-delete after 24h via Firestore TTL

export function startGlobalPresence(
  playerId: string,
  onCountChange: (count: number) => void,
): () => void {
  const db = getDb();
  const safeId = playerId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'anon_player';
  const myRef = doc(db, PRESENCE_COL, safeId);
  const colRef = collection(db, PRESENCE_COL);
  const active = new Map<string, number>();

  let closed = false;
  let heartbeatTimer: number | null = null;
  let pruneTimer: number | null = null;

  function emitCount(): void {
    const now = Date.now();
    for (const [id, ts] of active.entries()) {
      if (now - ts > STALE_MS) active.delete(id);
    }
    onCountChange(Math.max(1, active.size));
  }

  function publishAlive(): void {
    if (closed) return;
    const now = Date.now();
    active.set(safeId, now);
    void setDoc(myRef, {
      ts: now,
      expireAt: Timestamp.fromMillis(now + TTL_MS),
    }).catch(() => {});
    emitCount();
  }

  function publishOffline(): void {
    void deleteDoc(myRef).catch(() => {});
  }

  // Real-time listener strictly required for live global online count
  const unsub = onSnapshot(
    colRef,
    (snapshot) => {
      if (closed) return;
      const now = Date.now();
      for (const change of snapshot.docChanges()) {
        const id = change.doc.id;
        if (change.type === 'removed') {
          active.delete(id);
          continue;
        }
        const data = change.doc.data() as { ts?: number };
        const ts = typeof data.ts === 'number' ? data.ts : now;
        if (now - ts <= STALE_MS) {
          active.set(id, ts);
        } else {
          active.delete(id);
          void deleteDoc(change.doc.ref).catch(() => {});
        }
      }
      emitCount();
    },
    () => {
      // Silently keep last known count on transient network hiccups
    },
  );

  publishAlive();
  heartbeatTimer = window.setInterval(publishAlive, HEARTBEAT_MS);
  pruneTimer = window.setInterval(emitCount, 2 * 60_000);

  const handleUnload = () => publishOffline();
  window.addEventListener('pagehide', handleUnload);
  window.addEventListener('beforeunload', handleUnload);

  return () => {
    closed = true;
    window.removeEventListener('pagehide', handleUnload);
    window.removeEventListener('beforeunload', handleUnload);
    if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer);
    if (pruneTimer !== null) window.clearInterval(pruneTimer);
    unsub();
    publishOffline();
  };
}
