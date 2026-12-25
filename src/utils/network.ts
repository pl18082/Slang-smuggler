import mqtt, { type MqttClient } from 'mqtt';
import type { ClientMessage, HostMessage } from '../types';

const TOPIC_PREFIX = 'slang-smuggler-v1';
const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

interface ClientEnvelope {
  senderId: string;
  msg: ClientMessage;
}

interface HostEnvelope {
  targetId?: string;
  msg: HostMessage;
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
  const normalized = roomCode.trim().toUpperCase();
  const baseTopic = `${TOPIC_PREFIX}/room-${normalized}`;
  const toHostTopic = `${baseTopic}/to-host`;
  const toClientsTopic = `${baseTopic}/to-clients`;
  const myPeerId = Math.random().toString(36).slice(2, 10);

  let brokerIndex = 0;
  let closed = false;
  let client: MqttClient | null = null;
  let fallbackTimer: number | null = null;
  const knownPeers = new Set<string>();
  let lastStatus = 'connecting';

  function connectBroker(idx: number): void {
    if (closed) return;
    brokerIndex = idx;
    const url = BROKERS[idx % BROKERS.length];
    lastStatus = `connecting(${url.replace('wss://', '')})`;

    const c = mqtt.connect(url, {
      reconnectPeriod: 2500,
      connectTimeout: 5000,
      clean: true,
    });
    client = c;

    if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
    fallbackTimer = window.setTimeout(() => {
      if (!closed && !c.connected) {
        c.end(true);
        connectBroker((idx + 1) % BROKERS.length);
      }
    }, 4500);

    c.on('connect', () => {
      if (closed) return;
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      lastStatus = `connected(${url.replace('wss://', '')})`;
      if (isHost) {
        c.subscribe(toHostTopic);
      } else {
        c.subscribe(toClientsTopic);
        callbacks.onPeerJoin?.('host');
      }
    });

    c.on('message', (topic, payload) => {
      if (closed) return;
      try {
        const raw = payload.toString();
        if (isHost && topic === toHostTopic) {
          const env = JSON.parse(raw) as ClientEnvelope;
          if (!knownPeers.has(env.senderId)) {
            knownPeers.add(env.senderId);
            callbacks.onPeerJoin?.(env.senderId);
          }
          callbacks.onClientMessage?.(env.msg, env.senderId);
        } else if (!isHost && topic === toClientsTopic) {
          const env = JSON.parse(raw) as HostEnvelope;
          if (env.targetId && env.targetId !== myPeerId) return;
          knownPeers.add('host');
          callbacks.onHostMessage?.(env.msg, 'host');
        }
      } catch {
        // Ignore malformed payloads
      }
    });

    c.on('error', (err) => {
      lastStatus = `err(${err.message})`;
    });

    c.on('close', () => {
      if (!closed && !c.connected) {
        lastStatus = `closed(${url.replace('wss://', '')})`;
      }
    });
  }

  connectBroker(0);

  return {
    roomCode: normalized,
    isHost,
    sendToHost: (msg) => {
      if (!client?.connected) return;
      const env: ClientEnvelope = { senderId: myPeerId, msg };
      client.publish(toHostTopic, JSON.stringify(env));
    },
    broadcastState: (msg) => {
      if (!client?.connected) return;
      const env: HostEnvelope = { msg };
      client.publish(toClientsTopic, JSON.stringify(env));
    },
    sendToPeer: (msg, peerId) => {
      if (!client?.connected) return;
      const env: HostEnvelope = { targetId: peerId, msg };
      client.publish(toClientsTopic, JSON.stringify(env));
    },
    getPeerCount: () => knownPeers.size,
    getPeerDebugInfo: () => [
      `transport=mqtt-ws`,
      `brokerIdx=${brokerIndex}`,
      `connected=${Boolean(client?.connected)}`,
    ],
    getRelayDebugInfo: () => [lastStatus],
    leave: () => {
      closed = true;
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      client?.end(true);
      client = null;
    },
  };
}
