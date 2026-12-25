import mqtt, { type MqttClient } from 'mqtt';

const PRESENCE_PREFIX = 'slang-smuggler-v1/presence';
const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];
const HEARTBEAT_MS = 45_000;
const STALE_MS = 120_000;

export function startGlobalPresence(
  playerId: string,
  onCountChange: (count: number) => void,
): () => void {
  const myTopic = `${PRESENCE_PREFIX}/${playerId}`;
  const wildcardTopic = `${PRESENCE_PREFIX}/+`;
  const active = new Map<string, number>();

  let client: MqttClient | null = null;
  let closed = false;
  let heartbeatTimer: number | null = null;
  let pruneTimer: number | null = null;
  let fallbackTimer: number | null = null;

  function emitCount(): void {
    const now = Date.now();
    for (const [id, ts] of active.entries()) {
      if (now - ts > STALE_MS) active.delete(id);
    }
    // Always count at least self once started
    onCountChange(Math.max(1, active.size));
  }

  function publishAlive(): void {
    if (!client?.connected || closed) return;
    const now = Date.now();
    active.set(playerId, now);
    client.publish(myTopic, JSON.stringify({ ts: now }), { retain: true });
    emitCount();
  }

  function publishOffline(): void {
    if (!client?.connected) return;
    client.publish(myTopic, '', { retain: true });
  }

  function connectBroker(idx: number): void {
    if (closed) return;
    const url = BROKERS[idx % BROKERS.length];
    const c = mqtt.connect(url, {
      reconnectPeriod: 3000,
      connectTimeout: 5000,
      clean: true,
      will: {
        topic: myTopic,
        payload: '',
        qos: 0,
        retain: true,
      },
    });
    client = c;

    if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
    fallbackTimer = window.setTimeout(() => {
      if (!closed && !c.connected) {
        c.end(true);
        connectBroker((idx + 1) % BROKERS.length);
      }
    }, 5000);

    c.on('connect', () => {
      if (closed) return;
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      c.subscribe(wildcardTopic);
      publishAlive();
    });

    c.on('message', (topic, payload) => {
      if (closed || !topic.startsWith(`${PRESENCE_PREFIX}/`)) return;
      const id = topic.slice(PRESENCE_PREFIX.length + 1);
      if (!id) return;

      const raw = payload.toString().trim();
      if (!raw) {
        active.delete(id);
        emitCount();
        return;
      }

      try {
        const data = JSON.parse(raw) as { ts?: number };
        const ts = typeof data.ts === 'number' ? data.ts : Date.now();
        if (Date.now() - ts <= STALE_MS) {
          active.set(id, ts);
        } else {
          active.delete(id);
          // Clean up stale retained entry
          c.publish(topic, '', { retain: true });
        }
        emitCount();
      } catch {
        // Ignore malformed presence payload
      }
    });
  }

  connectBroker(0);
  heartbeatTimer = window.setInterval(publishAlive, HEARTBEAT_MS);
  pruneTimer = window.setInterval(emitCount, 20_000);

  const handleUnload = () => {
    publishOffline();
  };
  window.addEventListener('pagehide', handleUnload);
  window.addEventListener('beforeunload', handleUnload);

  return () => {
    closed = true;
    window.removeEventListener('pagehide', handleUnload);
    window.removeEventListener('beforeunload', handleUnload);
    if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer);
    if (pruneTimer !== null) window.clearInterval(pruneTimer);
    if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
    publishOffline();
    client?.end(true);
    client = null;
  };
}
