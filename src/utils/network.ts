import { getRelaySockets, joinRoom, type Room } from 'trystero/mqtt';
import type { ClientMessage, HostMessage } from '../types';

const APP_ID = 'slang-smuggler-party-v1';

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
  const normalized = roomCode.trim().toUpperCase();
  const room: Room = joinRoom(
    {
      appId: APP_ID,
      rtcConfig: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
          { urls: 'stun:stun2.l.google.com:19302' },
          { urls: 'stun:stun.cloudflare.com:3478' },
        ],
      },
    },
    `room-${normalized}`,
  );

  const [sendClientMsg, onClientMsg] = room.makeAction<string>('client_msg');
  const [sendHostMsg, onHostMsg] = room.makeAction<string>('host_msg');

  onClientMsg((raw, peerId) => {
    try {
      const data = JSON.parse(raw) as ClientMessage;
      callbacks.onClientMessage?.(data, peerId);
    } catch {
      // Ignore malformed payloads
    }
  });

  onHostMsg((raw, peerId) => {
    try {
      const data = JSON.parse(raw) as HostMessage;
      callbacks.onHostMessage?.(data, peerId);
    } catch {
      // Ignore malformed payloads
    }
  });

  room.onPeerJoin((peerId) => {
    callbacks.onPeerJoin?.(peerId);
  });

  room.onPeerLeave((peerId) => {
    callbacks.onPeerLeave?.(peerId);
  });

  return {
    roomCode: normalized,
    isHost,
    sendToHost: (msg) => {
      void sendClientMsg(JSON.stringify(msg));
    },
    broadcastState: (msg) => {
      void sendHostMsg(JSON.stringify(msg));
    },
    sendToPeer: (msg, peerId) => {
      void sendHostMsg(JSON.stringify(msg), peerId);
    },
    getPeerCount: () => Object.keys(room.getPeers()).length,
    getPeerDebugInfo: () =>
      Object.entries(room.getPeers()).map(([id, pc]) => {
        const rtc = pc as unknown as Partial<RTCPeerConnection>;
        return `${id.slice(0, 6)}: conn=${rtc.connectionState ?? '?'} ice=${rtc.iceConnectionState ?? '?'} gath=${rtc.iceGatheringState ?? '?'}`;
      }),
    getRelayDebugInfo: () => {
      const states = ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'];
      return Object.entries(getRelaySockets()).map(([url, sock]) => {
        const s = sock as unknown as { readyState?: number };
        const label = typeof s.readyState === 'number' ? (states[s.readyState] ?? String(s.readyState)) : '?';
        return `${url.replace('wss://', '')}: ${label}`;
      });
    },
    leave: () => {
      room.leave();
    },
  };
}
