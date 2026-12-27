import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  setDoc,
  Timestamp,
  type Unsubscribe,
} from 'firebase/firestore';
import type { ClientMessage, GameState, HostMessage } from '../types';
import { getDb } from './firebase';

const COLLECTION = 'slangRooms';
const ROOM_TTL_MS = 30 * 24 * 60 * 60_000; // 30 days

interface ActionDoc {
  senderId: string;
  msg: ClientMessage;
  createdAt: number;
}

interface RoomDoc {
  state: GameState;
  updatedAt: number;
  expireAt: Timestamp;
}

export interface RoomConnection {
  roomCode: string;
  isHost: boolean;
  sendToHost: (msg: ClientMessage) => void;
  broadcastState: (msg: HostMessage) => void;
  sendToPeer: (msg: HostMessage, peerId: string) => void;
  getPeerCount: () => number;
  getPeerDebugInfo: () => string[];
  getRelayDebugInfo: () => string[];
  leave: () => void;
}

export interface RoomCallbacks {
  onHostMessage?: (msg: HostMessage, peerId: string) => void;
  onClientMessage?: (msg: ClientMessage, peerId: string) => void;
  onPeerJoin?: (peerId: string) => void;
  onPeerLeave?: (peerId: string) => void;
}

export function connectToRoom(
  roomCode: string,
  isHost: boolean,
  callbacks: RoomCallbacks,
): RoomConnection {
  const db = getDb();
  const normalized = roomCode.trim().toUpperCase();
  const roomRef = doc(db, COLLECTION, normalized);
  const actionsCol = collection(db, COLLECTION, normalized, 'actions');
  const myPeerId =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 12);

  let closed = false;
  let lastStatus = 'connecting(firestore)';
  const knownPeers = new Set<string>();
  const unsubs: Unsubscribe[] = [];

  if (isHost) {
    lastStatus = 'connected(firestore-host)';
    const unsubActions = onSnapshot(
      actionsCol,
      (snapshot) => {
        if (closed) return;
        for (const change of snapshot.docChanges()) {
          if (change.type !== 'added') continue;
          const data = change.doc.data() as Partial<ActionDoc>;
          if (data.senderId && data.msg) {
            if (!knownPeers.has(data.senderId)) {
              knownPeers.add(data.senderId);
              callbacks.onPeerJoin?.(data.senderId);
            }
            callbacks.onClientMessage?.(data.msg, data.senderId);
          }
          // Clean up processed action doc so queue stays tiny
          void deleteDoc(change.doc.ref).catch(() => {});
        }
      },
      (err) => {
        lastStatus = `err(${err.code || err.message})`;
      },
    );
    unsubs.push(unsubActions);
  } else {
    const unsubRoom = onSnapshot(
      roomRef,
      (snapshot) => {
        if (closed) return;
        if (!snapshot.exists()) {
          lastStatus = 'waiting(room-not-found)';
          return;
        }
        const data = snapshot.data() as Partial<RoomDoc>;
        if (!data.state) return;
        lastStatus = 'connected(firestore)';
        if (!knownPeers.has('host')) {
          knownPeers.add('host');
          callbacks.onPeerJoin?.('host');
        }
        callbacks.onHostMessage?.({ type: 'state', state: data.state }, 'host');
      },
      (err) => {
        lastStatus = `err(${err.code || err.message})`;
      },
    );
    unsubs.push(unsubRoom);
  }

  return {
    roomCode: normalized,
    isHost,
    sendToHost: (msg) => {
      if (closed) return;
      const payload: ActionDoc = {
        senderId: myPeerId,
        msg,
        createdAt: Date.now(),
      };
      void addDoc(actionsCol, payload).catch((err) => {
        lastStatus = `send-err(${err?.code || err?.message || 'unknown'})`;
      });
    },
    broadcastState: (msg) => {
      if (closed || msg.type !== 'state') return;
      const now = Date.now();
      const payload: RoomDoc = {
        state: msg.state,
        updatedAt: now,
        expireAt: Timestamp.fromMillis(now + ROOM_TTL_MS),
      };
      void setDoc(roomRef, payload).catch((err) => {
        lastStatus = `write-err(${err?.code || err?.message || 'unknown'})`;
      });
    },
    sendToPeer: (msg, _peerId) => {
      // Room state lives authoritatively in Firestore; writing it syncs every client
      if (closed || msg.type !== 'state') return;
      const now = Date.now();
      const payload: RoomDoc = {
        state: msg.state,
        updatedAt: now,
        expireAt: Timestamp.fromMillis(now + ROOM_TTL_MS),
      };
      void setDoc(roomRef, payload).catch((err) => {
        lastStatus = `write-err(${err?.code || err?.message || 'unknown'})`;
      });
    },
    getPeerCount: () => knownPeers.size,
    getPeerDebugInfo: () => [
      `transport=firestore`,
      `role=${isHost ? 'host' : 'client'}`,
      `peers=${knownPeers.size}`,
    ],
    getRelayDebugInfo: () => [lastStatus],
    leave: () => {
      closed = true;
      for (const unsub of unsubs) unsub();
      unsubs.length = 0;
    },
  };
}
