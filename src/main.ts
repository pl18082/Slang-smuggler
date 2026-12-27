import QRCode from 'qrcode';
import {
  ALL_CARDS_BY_ID,
  calculateHandPoints,
  clearCallOut,
  createInitialGameState,
  endRoundToReveal,
  generateRoomCode,
  markPlayerConnected,
  rerollTopic,
  resetToLobby,
  resolveCallOut,
  setCardStatus,
  startRound,
  triggerCallOut,
  updateSettings,
  upsertPlayer,
} from './game/engine';
import './style.css';
import type {
  CardStatus,
  ClientMessage,
  GameMode,
  GameState,
  Player,
  SlangPackFilter,
  SlangTier,
} from './types';
import { connectToRoom, type RoomConnection } from './utils/network';
import { startGlobalPresence } from './utils/presence';
import {
  isMuted,
  playAlertSound,
  playChime,
  playRevealSound,
  playSmuggleSound,
  setMuted,
} from './utils/sound';

const PLAYER_ID_KEY = 'slang_smuggler_player_id';
const PLAYER_NAME_KEY = 'slang_smuggler_player_name';

function getOrCreatePlayerId(): string {
  let id = localStorage.getItem(PLAYER_ID_KEY);
  if (!id) {
    id = crypto.randomUUID?.() ?? `p-${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(PLAYER_ID_KEY, id);
  }
  return id;
}

const myId = getOrCreatePlayerId();
let myName = localStorage.getItem(PLAYER_NAME_KEY) ?? '';
let connection: RoomConnection | null = null;
let gameState: GameState | null = null;
let errorMsg: string | null = null;
let hideCards = false;
let lastRenderedQrRoom: string | null = null;
let lastAlertId: string | null = null;
let joinRetryTimer: number | null = null;
let connectingStartedAt: number | null = null;
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let livePlayerCount = 1;
let localMode: GameMode = 'slang';
const debugLogs: string[] = [];

function getActiveMode(): GameMode {
  return gameState?.settings.mode ?? localMode;
}

function formatTierLabel(tier: SlangTier, mode: GameMode): string {
  if (mode === 'business') {
    if (tier === 'Subtle') return 'Safe';
    if (tier === 'Spicy') return 'Bold';
    return 'Exec';
  }
  return tier;
}
const peerToPlayer = new Map<string, string>();

function addDebugLog(msg: string): void {
  const ts = new Date().toISOString().slice(11, 23);
  debugLogs.push(`[${ts}] ${msg}`);
  if (debugLogs.length > 40) debugLogs.shift();
}

window.addEventListener('error', (e) => {
  addDebugLog(`ERR: ${e.message}`);
});
window.addEventListener('unhandledrejection', (e) => {
  addDebugLog(`REJ: ${String(e.reason)}`);
});

const appEl = document.getElementById('app')!;
const rulesDialog = document.getElementById('rules-dialog') as HTMLDialogElement;
const onlineDialog = document.getElementById('online-dialog') as HTMLDialogElement;
const shareDialog = document.getElementById('share-dialog') as HTMLDialogElement;
const installGuideDialog = document.getElementById('install-guide-dialog') as HTMLDialogElement;
const installGuidePromptBtn = document.getElementById('btn-install-guide-prompt') as HTMLButtonElement | null;

const INSTALL_GUIDE_SEEN_KEY = 'slang_smuggler_install_guide_seen';
const openedViaSharedLink = new URLSearchParams(window.location.search).has('shared');
let pendingSharedInstallPrompt = openedViaSharedLink;

// Light-dismiss fallback for browsers without <dialog closedby> (per Modern Web Guidance)
if (!('closedBy' in HTMLDialogElement.prototype)) {
  for (const dialog of [rulesDialog, onlineDialog, shareDialog, installGuideDialog]) {
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const isDialogContent =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (isDialogContent) return;
      dialog.close();
    });
  }
}

installGuideDialog.addEventListener('close', () => {
  localStorage.setItem(INSTALL_GUIDE_SEEN_KEY, '1');
});

installGuidePromptBtn?.addEventListener('click', () => {
  if (!deferredInstallPrompt) return;
  const promptEvent = deferredInstallPrompt;
  deferredInstallPrompt = null;
  installGuidePromptBtn.hidden = true;
  render();
  void promptEvent.prompt();
});

// Copy button logic (per Modern Web Guidance copy-button)
const copyTimers = new WeakMap<HTMLElement, number>();
let lastCopyMessage = '';

async function handleCopy(button: HTMLElement, target: HTMLElement): Promise<void> {
  const text =
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      ? target.value
      : (target.textContent ?? '').trim();
  if (!text) return;

  try {
    await navigator.clipboard.writeText(text);
    reportCopy(button, true);
  } catch {
    reportCopy(button, false);
  }
}

function reportCopy(button: HTMLElement, ok: boolean): void {
  const tip = button.nextElementSibling as HTMLElement | null;
  if (!tip) return;
  clearTimeout(copyTimers.get(button));
  button.removeAttribute('data-copied');
  button.removeAttribute('data-failed');
  let message = ok ? 'Copied!' : 'Copy failed';
  if (message === lastCopyMessage) message += '\u00A0';
  lastCopyMessage = message;
  tip.textContent = '';
  void button.offsetWidth;
  button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
  requestAnimationFrame(() => {
    tip.textContent = message;
  });
  copyTimers.set(
    button,
    window.setTimeout(() => {
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      tip.textContent = '';
    }, 2000),
  );
}

if ('CommandEvent' in window) {
  document.addEventListener(
    'command',
    (event: Event) => {
      const cmdEvent = event as Event & {
        command?: string;
        source?: HTMLElement;
        target?: HTMLElement;
      };
      if (cmdEvent.command?.startsWith('--copy') && cmdEvent.source && cmdEvent.target) {
        void handleCopy(cmdEvent.source, cmdEvent.target);
      }
    },
    true,
  );
} else {
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented) return;
    const target = event.target as HTMLElement | null;
    const button = target?.closest('button[command^="--copy"]') as HTMLElement | null;
    if (!button) return;
    const targetId = button.getAttribute('commandfor');
    const copyTarget = targetId ? document.getElementById(targetId) : null;
    if (copyTarget) void handleCopy(button, copyTarget);
  });
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getRoomShareUrl(roomCode: string): string {
  const url = new URL(window.location.href);
  url.searchParams.set('room', roomCode);
  url.searchParams.delete('shared');
  return url.toString();
}

function getAppShareUrl(): string {
  const url = new URL(window.location.origin + window.location.pathname);
  url.searchParams.set('shared', '1');
  return url.toString();
}

function renderShareFab(): string {
  return `
    <button type="button" class="share-fab" id="fab-share" aria-label="Share Slang Smuggler" title="Share Slang Smuggler">
      <svg class="share-fab-svg" viewBox="0 0 64 60" aria-hidden="true">
        <path
          class="share-fab-heart"
          d="M32 54 C32 54 6 37 6 19 C6 10.5 12.5 4 20.5 4 C25.8 4 30.1 7 32 11.2 C33.9 7 38.2 4 43.5 4 C51.5 4 58 10.5 58 19 C58 37 32 54 32 54 Z"
        />
        <g stroke="#ffffff" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" fill="none">
          <line x1="25.5" y1="27" x2="36.5" y2="21" />
          <line x1="25.5" y1="29" x2="36.5" y2="35" />
        </g>
        <circle cx="23" cy="28" r="3.6" fill="#ffffff" />
        <circle cx="39" cy="20" r="3.6" fill="#ffffff" />
        <circle cx="39" cy="36" r="3.6" fill="#ffffff" />
      </svg>
    </button>
  `;
}

function openShareDialog(): void {
  const shareUrl = getAppShareUrl();
  const shareText = 'Come play Slang Smuggler — try to slip secret slang into chat without getting caught!';
  const fullText = `${shareText} ${shareUrl}`;

  const valueEl = document.getElementById('share-link-value');
  if (valueEl) valueEl.textContent = shareUrl;

  const gridEl = document.getElementById('share-links-grid');
  if (gridEl) {
    const encodedUrl = encodeURIComponent(shareUrl);
    const encodedText = encodeURIComponent(shareText);
    const encodedFull = encodeURIComponent(fullText);
    const canNativeShare = typeof navigator.share === 'function';

    gridEl.innerHTML = `
      ${canNativeShare ? `<button type="button" class="btn btn-primary btn-sm" id="btn-native-share" style="grid-column: 1 / -1;">📤 Share via…</button>` : ''}
      <a class="btn btn-accent btn-sm share-link-btn" href="https://wa.me/?text=${encodedFull}" target="_blank" rel="noopener noreferrer">WhatsApp</a>
      <a class="btn btn-ghost btn-sm share-link-btn" href="sms:?&body=${encodedFull}">Text / SMS</a>
      <a class="btn btn-ghost btn-sm share-link-btn" href="mailto:?subject=${encodeURIComponent('Play Slang Smuggler!')}&body=${encodedFull}">Email</a>
      <a class="btn btn-ghost btn-sm share-link-btn" href="https://twitter.com/intent/tweet?text=${encodedText}&url=${encodedUrl}" target="_blank" rel="noopener noreferrer">X / Twitter</a>
    `;

    const nativeBtn = document.getElementById('btn-native-share');
    nativeBtn?.addEventListener('click', () => {
      void navigator.share({ title: 'Slang Smuggler', text: shareText, url: shareUrl }).catch(() => {});
    });
  }

  shareDialog.showModal();
}

function detectDevicePlatform(): 'ios' | 'android' | 'other' {
  const ua = navigator.userAgent || '';
  const isIOS =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isIOS) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'other';
}

function maybeShowSharedInstallGuide(): void {
  if (!pendingSharedInstallPrompt) return;
  pendingSharedInstallPrompt = false;

  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    Boolean((navigator as unknown as { standalone?: boolean }).standalone);
  if (isStandalone || localStorage.getItem(INSTALL_GUIDE_SEEN_KEY)) return;

  const bodyEl = document.getElementById('install-guide-body');
  if (!bodyEl) return;

  const platform = detectDevicePlatform();
  if (platform === 'ios') {
    bodyEl.innerHTML = `
      <p class="muted">Someone shared <strong>Slang Smuggler</strong> with you! Add it to your iPhone or iPad Home Screen for full-screen play:</p>
      <ol class="install-steps">
        <li>Tap the <strong>Share</strong> button (square with arrow) in Safari’s toolbar.</li>
        <li>Scroll down and tap <strong>Add to Home Screen</strong>.</li>
        <li>Tap <strong>Add</strong> in the top-right corner.</li>
      </ol>
    `;
  } else if (platform === 'android') {
    bodyEl.innerHTML = `
      <p class="muted">Someone shared <strong>Slang Smuggler</strong> with you! Install it on your Android device like a real app:</p>
      <ol class="install-steps">
        <li>Tap <strong>Install App</strong> below if it appears, or open Chrome’s <strong>⋮ Menu</strong>.</li>
        <li>Tap <strong>Install app</strong> (or <strong>Add to Home screen</strong>).</li>
        <li>Confirm <strong>Install</strong> and launch it from your home screen!</li>
      </ol>
    `;
  } else {
    bodyEl.innerHTML = `
      <p class="muted">Someone shared <strong>Slang Smuggler</strong> with you! Install it for quick access:</p>
      <ol class="install-steps">
        <li>In Chrome or Edge, click the <strong>Install</strong> icon in the address bar (or open the browser menu).</li>
        <li>Click <strong>Install Slang Smuggler</strong>.</li>
      </ol>
    `;
  }

  if (installGuidePromptBtn) {
    installGuidePromptBtn.hidden = !deferredInstallPrompt;
  }
  installGuideDialog.showModal();
}

function broadcastIfHost(): void {
  if (!connection?.isHost || !gameState) return;
  connection.broadcastState({ type: 'state', state: gameState });
}

function applyHostMutation(mutator: (s: GameState) => GameState): void {
  if (!connection?.isHost || !gameState) return;
  gameState = mutator(gameState);
  broadcastIfHost();
  render();
}

function sendClientAction(msg: ClientMessage): void {
  if (!connection) return;
  if (connection.isHost && gameState) {
    handleClientMessage(msg, 'host-local');
  } else {
    connection.sendToHost(msg);
  }
}

function handleClientMessage(msg: ClientMessage, peerId: string): void {
  if (!connection?.isHost || !gameState) return;

  switch (msg.type) {
    case 'join': {
      peerToPlayer.set(peerId, msg.playerId);
      const isNew = !gameState.players[msg.playerId];
      gameState = upsertPlayer(gameState, msg.playerId, msg.name);
      if (isNew) playChime();
      broadcastIfHost();
      render();
      break;
    }
    case 'sync_request': {
      peerToPlayer.set(peerId, msg.playerId);
      connection.sendToPeer({ type: 'state', state: gameState }, peerId);
      break;
    }
    case 'set_card_status': {
      gameState = setCardStatus(gameState, msg.playerId, msg.cardId, msg.status);
      broadcastIfHost();
      render();
      break;
    }
    case 'call_out': {
      gameState = triggerCallOut(gameState, msg.playerId, msg.targetId);
      playAlertSound();
      broadcastIfHost();
      render();
      break;
    }
    case 'resolve_callout': {
      gameState = resolveCallOut(gameState, msg.callOutId, msg.outcome);
      broadcastIfHost();
      render();
      window.setTimeout(() => {
        if (gameState?.activeCallOut?.id === msg.callOutId) {
          applyHostMutation((s) => clearCallOut(s));
        }
      }, 2800);
      break;
    }
  }
}

function startHosting(name: string): void {
  myName = name.trim().slice(0, 20) || 'Host';
  localStorage.setItem(PLAYER_NAME_KEY, myName);
  errorMsg = null;

  const code = generateRoomCode();
  const url = new URL(window.location.href);
  url.searchParams.set('room', code);
  window.history.replaceState({}, '', url.toString());

  connection?.leave();
  gameState = createInitialGameState(code, myId, myName, localMode);

  connection = connectToRoom(code, true, {
    onClientMessage: handleClientMessage,
    onPeerJoin: (peerId) => {
      if (gameState) {
        connection?.sendToPeer({ type: 'state', state: gameState }, peerId);
      }
    },
    onPeerLeave: (peerId) => {
      const playerId = peerToPlayer.get(peerId);
      if (playerId && gameState) {
        gameState = markPlayerConnected(gameState, playerId, false);
        broadcastIfHost();
        render();
      }
    },
  });

  broadcastIfHost();
  playChime();
  render();
}

function joinExistingRoom(roomCode: string, name: string): void {
  const cleanCode = roomCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleanCode.length < 4) {
    errorMsg = 'Please enter a valid 4-character room code.';
    render();
    return;
  }

  myName = name.trim().slice(0, 20) || 'Player';
  localStorage.setItem(PLAYER_NAME_KEY, myName);
  errorMsg = null;

  const url = new URL(window.location.href);
  url.searchParams.set('room', cleanCode);
  window.history.replaceState({}, '', url.toString());

  connection?.leave();
  gameState = null;
  connectingStartedAt = Date.now();
  debugLogs.length = 0;
  addDebugLog(`Joining room=${cleanCode} name="${myName}" online=${navigator.onLine}`);

  connection = connectToRoom(cleanCode, false, {
    onHostMessage: (msg, peerId) => {
      addDebugLog(`HostMsg ${msg.type} from ${peerId.slice(0, 6)}`);
      if (msg.type === 'state') {
        const prevPhase = gameState?.phase;
        gameState = msg.state;
        if (gameState.activeCallOut && gameState.activeCallOut.id !== lastAlertId) {
          lastAlertId = gameState.activeCallOut.id;
          if (!gameState.activeCallOut.resolved) playAlertSound();
        }
        if (prevPhase !== 'reveal' && gameState.phase === 'reveal') {
          playRevealSound();
        }
        render();
      } else if (msg.type === 'kick') {
        errorMsg = msg.reason;
        leaveRoom();
      }
    },
    onPeerJoin: (peerId) => {
      addDebugLog(`onPeerJoin ${peerId.slice(0, 6)}`);
      connection?.sendToHost({ type: 'join', playerId: myId, name: myName });
    },
    onPeerLeave: (peerId) => {
      addDebugLog(`onPeerLeave ${peerId.slice(0, 6)}`);
    },
  });

  // Keep retrying join every 1.5s until host state arrives
  if (joinRetryTimer !== null) window.clearInterval(joinRetryTimer);
  let attempt = 0;
  const sendJoin = () => {
    if (!connection || connection.isHost || gameState) {
      if (joinRetryTimer !== null) {
        window.clearInterval(joinRetryTimer);
        joinRetryTimer = null;
      }
      return;
    }
    attempt += 1;
    addDebugLog(`sendJoin #${attempt} (peers=${connection.getPeerCount()})`);
    connection.sendToHost({ type: 'join', playerId: myId, name: myName });
    render();
  };
  window.setTimeout(sendJoin, 400);
  joinRetryTimer = window.setInterval(sendJoin, 1500);

  render();
}

function leaveRoom(): void {
  if (joinRetryTimer !== null) {
    window.clearInterval(joinRetryTimer);
    joinRetryTimer = null;
  }
  connectingStartedAt = null;
  connection?.leave();
  connection = null;
  gameState = null;
  lastRenderedQrRoom = null;
  hideCards = false;
  const url = new URL(window.location.href);
  url.searchParams.delete('room');
  window.history.replaceState({}, '', url.toString());
  render();
}

function formatRemaining(endsAt: number): { text: string; low: boolean; remainingMs: number } {
  const remainingMs = Math.max(0, endsAt - Date.now());
  const diffSec = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return {
    text: `${mins}:${secs.toString().padStart(2, '0')}`,
    low: diffSec <= 30,
    remainingMs,
  };
}

function getScreenProgressSvg(state: GameState): string {
  if (state.phase !== 'playing' || !state.roundEndsAt || state.settings.roundMinutes <= 0) {
    return '';
  }
  const totalMs = state.settings.roundMinutes * 60 * 1000;
  const { low, remainingMs } = formatRemaining(state.roundEndsAt);
  const fraction = Math.max(0, Math.min(1, remainingMs / totalMs));
  const w = Math.max(320, window.innerWidth);
  const h = Math.max(320, window.innerHeight);
  const inset = 6;
  const rw = w - inset * 2;
  const rh = h - inset * 2;
  const dashOffset = (100 * (1 - fraction)).toFixed(3);
  return `
    <svg id="screen-progress-svg" class="screen-progress-ring ${low ? 'is-low' : ''}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
      <defs>
        <pattern id="brat-pink-stripes" width="24" height="24" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="12" height="24" fill="#8ace00" />
          <rect x="12" width="12" height="24" fill="#ff2e93" />
        </pattern>
      </defs>
      <rect class="track" x="${inset}" y="${inset}" width="${rw}" height="${rh}" rx="0" ry="0" pathLength="100" />
      <rect id="screen-progress-bar" class="bar" x="${inset}" y="${inset}" width="${rw}" height="${rh}" rx="0" ry="0" pathLength="100" stroke-dasharray="100" stroke-dashoffset="${dashOffset}" />
    </svg>
  `;
}

function updateScreenProgress(): void {
  if (!gameState || gameState.phase !== 'playing' || !gameState.roundEndsAt || gameState.settings.roundMinutes <= 0) {
    return;
  }
  const svg = document.getElementById('screen-progress-svg');
  const bar = document.getElementById('screen-progress-bar');
  if (!svg || !bar) return;
  const totalMs = gameState.settings.roundMinutes * 60 * 1000;
  const { low, remainingMs } = formatRemaining(gameState.roundEndsAt);
  const fraction = Math.max(0, Math.min(1, remainingMs / totalMs));
  bar.setAttribute('stroke-dashoffset', (100 * (1 - fraction)).toFixed(3));
  svg.classList.toggle('is-low', low);
}

// Tick timer every second when round is timed
window.setInterval(() => {
  if (!gameState || gameState.phase !== 'playing' || !gameState.roundEndsAt) return;
  const timerEl = document.getElementById('round-timer');
  if (timerEl) {
    const { text, low } = formatRemaining(gameState.roundEndsAt);
    timerEl.textContent = text;
    timerEl.classList.toggle('low', low);
    if (text === '0:00' && connection?.isHost) {
      playRevealSound();
    }
  }
  updateScreenProgress();
}, 1000);

function syncScreenProgressViewport(): void {
  const svg = document.getElementById('screen-progress-svg');
  if (!svg) return;
  const bounds = svg.getBoundingClientRect();
  const w = Math.max(200, Math.round(bounds.width || window.innerWidth));
  const h = Math.max(200, Math.round(bounds.height || window.innerHeight));
  const inset = 6;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  for (const rect of svg.querySelectorAll('rect.track, rect.bar')) {
    rect.setAttribute('width', String(w - inset * 2));
    rect.setAttribute('height', String(h - inset * 2));
  }
}

window.addEventListener('resize', () => {
  if (!gameState || gameState.phase !== 'playing' || !gameState.roundEndsAt) return;
  syncScreenProgressViewport();
});

function renderTopBar(): string {
  const mode = getActiveMode();
  const isBiz = mode === 'business';
  const isPlaying = gameState?.phase === 'playing';
  const canSwitchMode = !connection || (connection.isHost && gameState?.phase === 'lobby');
  if (isPlaying) {
    return `
      <header class="topbar is-compact">
        <button type="button" class="brand-badge" id="btn-online-count" aria-label="Show live players online" title="Live players online">${isBiz ? '👔' : 'S+'}</button>
        <div class="topbar-actions">
          <button type="button" class="icon-btn" id="btn-mute" aria-label="${isMuted() ? 'Unmute sounds' : 'Mute sounds'}" title="${isMuted() ? 'Unmute' : 'Mute'}">
            ${isMuted() ? '🔇' : '🔊'}
          </button>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-rules">Rules</button>
          <button type="button" class="btn btn-danger btn-sm" id="btn-leave">Leave</button>
        </div>
      </header>
    `;
  }
  return `
    <header class="topbar">
      <div class="brand">
        <button type="button" class="brand-badge" id="btn-online-count" aria-label="Show live players online" title="Live players online">${isBiz ? '👔' : 'S+'}</button>
        <div>
          <h1 class="brand-title">${isBiz ? 'Business Mode' : 'Slang Smuggler'}</h1>
          <p class="brand-sub">${isBiz ? 'Corporate buzzword stealth game' : 'Slip secret slang into chat unnoticed'}</p>
        </div>
      </div>
      <div class="topbar-actions">
        ${canSwitchMode ? `<button type="button" class="btn btn-ghost btn-sm mode-switch-btn" id="btn-toggle-mode" title="Switch mode">${isBiz ? '🍬 Slang' : '👔 Business'}</button>` : ''}
        ${deferredInstallPrompt ? `<button type="button" class="btn btn-accent btn-sm" id="btn-install">Install</button>` : ''}
        <button type="button" class="icon-btn" id="btn-mute" aria-label="${isMuted() ? 'Unmute sounds' : 'Mute sounds'}" title="${isMuted() ? 'Unmute' : 'Mute'}">
          ${isMuted() ? '🔇' : '🔊'}
        </button>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-rules">Rules</button>
        ${connection ? `<button type="button" class="btn btn-danger btn-sm" id="btn-leave">Leave</button>` : ''}
      </div>
    </header>
    <div class="biz-collar" aria-hidden="true">
      <svg class="biz-tie-svg" viewBox="0 0 132 46" fill="none" xmlns="http://www.w3.org/2000/svg">
        <polygon points="8,0 66,18 48,4" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.5"/>
        <polygon points="124,0 66,18 84,4" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.5"/>
        <polygon points="56,4 76,4 73,16 59,16" fill="#991b1b" stroke="#450a0a" stroke-width="1.5"/>
        <polygon points="59,16 73,16 80,38 66,46 52,38" fill="#991b1b" stroke="#450a0a" stroke-width="1.5"/>
        <line x1="57" y1="24" x2="76" y2="33" stroke="#d4af37" stroke-width="3"/>
        <line x1="54" y1="33" x2="70" y2="41" stroke="#d4af37" stroke-width="3"/>
      </svg>
    </div>
  `;
}

function renderHome(): string {
  const urlRoom = new URLSearchParams(window.location.search).get('room') ?? '';
  const isBiz = getActiveMode() === 'business';
  return `
    ${renderTopBar()}
    ${errorMsg ? `<div class="error-banner" role="alert">${escapeHtml(errorMsg)}</div>` : ''}
    <section class="panel home-panel">
      <h2 class="panel-title">Join or Host a Room</h2>
      <p class="muted" style="font-size: 0.86rem;">
        ${
          isBiz
            ? 'Everyone joins on their phone and slips corporate buzzwords into chat unnoticed.'
            : 'Everyone joins on their own phone and gets secret Gen Z slang to slip into chat.'
        }
      </p>
      <div class="field">
        <label for="input-name">Your Name</label>
        <input id="input-name" class="input" type="text" maxlength="20" placeholder="e.g. Alex" value="${escapeHtml(myName)}" autocomplete="nickname" />
      </div>

      <div class="grid-2">
        <div class="panel" style="padding: 12px; background: #fff; gap: 8px;">
          <h3 class="panel-title" style="font-size: 1rem;">Start a New Room</h3>
          <p class="muted" style="font-size: 0.82rem;">Get a 4-letter code &amp; QR code.</p>
          <button type="button" class="btn btn-primary btn-block" id="btn-host">Host Room</button>
        </div>

        <div class="panel" style="padding: 12px; background: #fff; gap: 8px;">
          <h3 class="panel-title" style="font-size: 1rem;">Join a Room</h3>
          <div class="home-join-row">
            <input id="input-room" class="input" type="text" maxlength="6" placeholder="CODE" aria-label="Room Code" value="${escapeHtml(urlRoom.toUpperCase())}" style="text-transform: uppercase; letter-spacing: 0.12em; font-weight: 800;" />
            <button type="button" class="btn btn-accent" id="btn-join">Join</button>
          </div>
        </div>
      </div>
    </section>
  `;
}

function renderLobby(state: GameState): string {
  const players = Object.values(state.players);
  const isHost = connection?.isHost ?? false;
  const shareUrl = getRoomShareUrl(state.roomCode);

  return `
    ${renderTopBar()}
    <section class="panel">
      <div class="room-share">
        <div class="qr-box">
          <canvas id="room-qr" aria-label="QR code to join room ${escapeHtml(state.roomCode)}"></canvas>
        </div>
        <div class="room-meta">
          <div>
            <div class="muted" style="font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.06em;">Room Code</div>
            <div class="room-code-display">${escapeHtml(state.roomCode)}</div>
          </div>
          <div class="copy-row">
            <span id="room-link-value" class="sr-value">${escapeHtml(shareUrl)}</span>
            <span class="copy">
              <button type="button" class="copy-button" command="--copy" commandfor="room-link-value" aria-label="Copy room invite link">
                Copy Invite Link
              </button>
              <span class="tip" role="status"></span>
            </span>
          </div>
        </div>
      </div>

      <div>
        <div class="panel-header" style="margin-bottom: 8px;">
          <h2 class="panel-title">Players (${players.length})</h2>
        </div>
        <div class="player-list">
          ${players
            .map(
              (p) => `
            <span class="player-chip">
              <span class="dot ${p.connected ? '' : 'offline'}"></span>
              ${escapeHtml(p.name)}
              ${p.isHost ? '<span class="badge badge-host">Host</span>' : ''}
              ${p.id === myId ? '<span class="badge">You</span>' : ''}
            </span>
          `,
            )
            .join('')}
        </div>
      </div>

      <div class="panel" style="padding: 14px; background: #fff;">
        <h3 class="panel-title">Game Settings</h3>
        <div class="grid-2">
          <div class="field">
            <label for="set-cards">Slang Cards per Player</label>
            <select id="set-cards" class="select" ${isHost ? '' : 'disabled'}>
              ${[3, 4, 5]
                .map(
                  (n) =>
                    `<option value="${n}" ${state.settings.cardsPerPlayer === n ? 'selected' : ''}>${n} cards</option>`,
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label for="set-timer">Round Timer</label>
            <select id="set-timer" class="select" ${isHost ? '' : 'disabled'}>
              <option value="0" ${state.settings.roundMinutes === 0 ? 'selected' : ''}>Untimed (Chill)</option>
              <option value="5" ${state.settings.roundMinutes === 5 ? 'selected' : ''}>5 minutes</option>
              <option value="10" ${state.settings.roundMinutes === 10 ? 'selected' : ''}>10 minutes</option>
              <option value="15" ${state.settings.roundMinutes === 15 ? 'selected' : ''}>15 minutes</option>
            </select>
          </div>
          <div class="field">
            <label for="set-pack">${state.settings.mode === 'business' ? 'Buzzword Pack' : 'Slang Pack'}</label>
            <select id="set-pack" class="select" ${isHost ? '' : 'disabled'}>
              ${
                state.settings.mode === 'business'
                  ? `
                <option value="all" ${state.settings.packFilter === 'all' ? 'selected' : ''}>All Business Buzzwords (Default)</option>
                <option value="subtle_spicy" ${state.settings.packFilter === 'subtle_spicy' ? 'selected' : ''}>Safe &amp; Bold Only</option>
                <option value="spicy_brainrot" ${state.settings.packFilter === 'spicy_brainrot' ? 'selected' : ''}>Peak Corporate Cringe (Bold &amp; Exec)</option>
              `
                  : `
                <option value="all" ${state.settings.packFilter === 'all' ? 'selected' : ''}>All Gen Z Slang (Default)</option>
                <option value="uk_only" ${state.settings.packFilter === 'uk_only' ? 'selected' : ''}>UK Gen Z Only</option>
                <option value="top_boy" ${state.settings.packFilter === 'top_boy' ? 'selected' : ''}>London Street Slang Only</option>
                <option value="subtle_spicy" ${state.settings.packFilter === 'subtle_spicy' ? 'selected' : ''}>Subtle &amp; Spicy Only</option>
                <option value="spicy_brainrot" ${state.settings.packFilter === 'spicy_brainrot' ? 'selected' : ''}>Maximum Unc Cringe (Spicy &amp; Brainrot)</option>
              `
              }
            </select>
          </div>
          <div class="field">
            <label for="set-topic">Conversation Starter</label>
            <select id="set-topic" class="select" ${isHost ? '' : 'disabled'}>
              <option value="yes" ${state.settings.showTopic ? 'selected' : ''}>Show Topic Prompt</option>
              <option value="no" ${!state.settings.showTopic ? 'selected' : ''}>No Prompt (Free Chat)</option>
            </select>
          </div>
        </div>
      </div>

      ${
        isHost
          ? `<button type="button" class="btn btn-primary btn-block" id="btn-start">Deal Slang &amp; Start Round</button>`
          : `<p class="muted" style="text-align: center;">Waiting for host to deal the slang…</p>`
      }
    </section>
  `;
}

function renderPlaying(state: GameState): string {
  const isHost = connection?.isHost ?? false;
  const me = state.players[myId];
  const others = Object.values(state.players).filter((p) => p.id !== myId);
  const timer = state.roundEndsAt ? formatRemaining(state.roundEndsAt) : null;
  const callOut = state.activeCallOut;

  const myPoints = me ? calculateHandPoints(me.hand) : 0;

  return `
    ${renderTopBar()}
    <section class="panel">
      <div class="panel-header">
        <div class="row">
          <span class="badge badge-host">Round ${state.round}</span>
          ${
            timer
              ? `<span id="round-timer" class="timer-pill ${timer.low ? 'low' : ''}">${timer.text}</span>`
              : `<span class="badge">Untimed</span>`
          }
        </div>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-toggle-hide">
          ${hideCards ? '👁️ Show Cards' : '🙈 Hide Cards'}
        </button>
      </div>

      ${
        state.currentTopic
          ? `
        <div class="topic-box">
          <div>
            <div class="topic-label">Conversation Topic</div>
            <p class="topic-text">${escapeHtml(state.currentTopic)}</p>
          </div>
          ${
            isHost
              ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-reroll-topic">New Topic</button>`
              : ''
          }
        </div>
      `
          : ''
      }

      ${
        callOut
          ? `
        <div class="callout-banner ${callOut.resolved === 'safe' ? 'resolved-safe' : ''}" role="alert">
          <div class="panel-header">
            <strong>
              ${
                callOut.resolved === 'busted'
                  ? `🚨 BUSTED! ${escapeHtml(callOut.targetName)} got caught!`
                  : callOut.resolved === 'safe'
                    ? `✅ False alarm! ${escapeHtml(callOut.targetName)} is safe.`
                    : `🚨 ${escapeHtml(callOut.callerName)} called out ${escapeHtml(callOut.targetName)}!`
              }
            </strong>
          </div>
          ${
            !callOut.resolved && (callOut.targetId === myId || isHost)
              ? `
            <div class="row">
              <button type="button" class="btn btn-danger btn-sm" data-resolve-callout="busted" data-callout-id="${escapeHtml(callOut.id)}">
                Busted (Caught!)
              </button>
              <button type="button" class="btn btn-accent btn-sm" data-resolve-callout="safe" data-callout-id="${escapeHtml(callOut.id)}">
                False Alarm (Safe)
              </button>
            </div>
          `
              : ''
          }
        </div>
      `
          : ''
      }

      <div>
        <div class="panel-header" style="margin-bottom: 10px;">
          <h2 class="panel-title">Your Secret Slang (${myPoints} pts banked)</h2>
        </div>
        <div class="hand-grid ${hideCards ? 'is-hidden' : ''}">
          ${
            me?.hand
              .map((item) => {
                const card = ALL_CARDS_BY_ID[item.cardId];
                if (!card) return '';
                const tierLabel = formatTierLabel(card.tier, state.settings.mode);
                return `
                  <article class="slang-card status-${item.status}">
                    <div class="slang-card-body">
                      <div class="slang-top">
                        <h3 class="slang-term">“${escapeHtml(card.term)}”</h3>
                        <span class="tier-pill tier-${card.tier}">${tierLabel} · ${card.points} pt${card.points > 1 ? 's' : ''}</span>
                      </div>
                      <p class="slang-meaning">${escapeHtml(card.meaning)}</p>
                      <p class="slang-example">e.g. “${escapeHtml(card.example)}”</p>
                    </div>
                    <div class="slang-actions">
                      <button
                        type="button"
                        class="btn btn-sm btn-smuggled ${item.status === 'smuggled' ? 'active' : ''}"
                        data-card-id="${escapeHtml(card.id)}"
                        data-status="smuggled"
                      >
                        ${item.status === 'smuggled' ? '✓ Smuggled' : 'Smuggled'}
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm btn-caught ${item.status === 'caught' ? 'active' : ''}"
                        data-card-id="${escapeHtml(card.id)}"
                        data-status="caught"
                      >
                        ${item.status === 'caught' ? '✕ Caught' : 'Caught'}
                      </button>
                    </div>
                  </article>
                `;
              })
              .join('') ?? '<p class="muted">No cards dealt.</p>'
          }
        </div>
      </div>

      ${
        others.length > 0
          ? `
        <div>
          <h3 class="panel-title" style="margin-bottom: 8px;">Call Out a Suspect</h3>
          <div class="row-wrap">
            ${others
              .map((p) => {
                const doneCount = p.hand.filter((h) => h.status !== 'pending').length;
                return `
                  <button type="button" class="btn btn-ghost btn-sm" data-callout-target="${escapeHtml(p.id)}">
                    🚨 ${escapeHtml(p.name)} <span class="badge">${doneCount}/${p.hand.length}</span>
                  </button>
                `;
              })
              .join('')}
          </div>
        </div>
      `
          : ''
      }

      ${
        isHost
          ? `<button type="button" class="btn btn-primary btn-block" id="btn-end-round">End Round &amp; Reveal Slang</button>`
          : ''
      }
    </section>
  `;
}

function renderReveal(state: GameState): string {
  const isHost = connection?.isHost ?? false;
  const sorted = Object.values(state.players).sort((a: Player, b: Player) => b.score - a.score);

  return `
    ${renderTopBar()}
    <section class="panel">
      <div class="panel-header">
        <h2 class="panel-title">Round ${state.round} Reveal</h2>
        <span class="badge badge-host">Scoreboard</span>
      </div>

      <div class="leaderboard">
        ${sorted
          .map(
            (p, idx) => `
          <div class="leader-row">
            <div>
              <span class="leader-rank">#${idx + 1}</span>
              <strong>${escapeHtml(p.name)}</strong>
              ${p.id === myId ? '<span class="badge">You</span>' : ''}
            </div>
            <div>
              <span class="muted" style="margin-inline-end: 8px;">+${p.lastRoundScore} this round</span>
              <strong>${p.score} pts</strong>
            </div>
          </div>
        `,
          )
          .join('')}
      </div>

      <h3 class="panel-title">Everyone’s Secret Slang</h3>
      ${sorted
        .map(
          (p) => `
        <div class="reveal-player">
          <div class="panel-header">
            <strong>${escapeHtml(p.name)}</strong>
            <span class="muted">+${p.lastRoundScore} pts</span>
          </div>
          <div class="reveal-tags">
            ${p.hand
              .map((item) => {
                const card = ALL_CARDS_BY_ID[item.cardId];
                if (!card) return '';
                const icon = item.status === 'smuggled' ? '✓' : item.status === 'caught' ? '✕' : '•';
                return `<span class="reveal-tag ${item.status}">${icon} ${escapeHtml(card.term)} (${card.points}p)</span>`;
              })
              .join('')}
          </div>
        </div>
      `,
        )
        .join('')}

      ${
        isHost
          ? `
        <div class="grid-2">
          <button type="button" class="btn btn-primary" id="btn-next-round">Next Round (Deal Fresh Slang)</button>
          <button type="button" class="btn btn-ghost" id="btn-back-lobby">Back to Lobby</button>
        </div>
      `
          : `<p class="muted" style="text-align: center;">Waiting for host to start the next round…</p>`
      }
    </section>
  `;
}

function updateLiveCountUI(count: number): void {
  livePlayerCount = count;
  const countEl = document.getElementById('online-dialog-count');
  const labelEl = document.getElementById('online-dialog-label');
  if (countEl) countEl.textContent = String(count);
  if (labelEl) {
    labelEl.textContent = `${count === 1 ? 'player' : 'players'} online across all games`;
  }
}

function render(): void {
  document.body.dataset.mode = getActiveMode();
  if (!connection) {
    appEl.innerHTML = renderHome() + renderShareFab();
    return;
  }

  if (!gameState) {
    const peerCount = connection.getPeerCount();
    const elapsedSec = connectingStartedAt ? Math.floor((Date.now() - connectingStartedAt) / 1000) : 0;
    const showDebug = elapsedSec >= 10;
    const peerStates = showDebug ? connection.getPeerDebugInfo() : [];
    const relayStates = showDebug ? connection.getRelayDebugInfo() : [];
    const debugText = showDebug
      ? [
          `Room: ${connection.roomCode} | Elapsed: ${elapsedSec}s | Online: ${navigator.onLine}`,
          `UA: ${navigator.userAgent}`,
          `Relays: ${relayStates.length ? relayStates.join(' ; ') : 'none'}`,
          `Peers (${peerCount}): ${peerStates.length ? peerStates.join(' ; ') : 'none'}`,
          `--- Logs ---`,
          ...debugLogs,
        ].join('\n')
      : '';

    appEl.innerHTML = `
      ${renderTopBar()}
      <section class="panel">
        <h2 class="panel-title">Connecting to room ${escapeHtml(connection.roomCode)}…</h2>
        <p class="muted">
          ${
            peerCount > 0
              ? `Found ${peerCount} peer(s) in room — waiting for host state…`
              : `Connecting to host (${elapsedSec}s)…`
          }
        </p>
        <p class="muted" style="font-size: 0.82rem;">
          Tip: Make sure the host’s screen is open and neither phone is on a VPN or restrictive Wi-Fi.
        </p>
        <button type="button" class="btn btn-primary" id="btn-retry-join">Retry Connection</button>
      </section>
      ${
        showDebug
          ? `
        <section class="panel" style="background: #fff;">
          <div class="panel-header">
            <h3 class="panel-title">Connection Debug (${elapsedSec}s)</h3>
            <span class="copy">
              <button type="button" class="copy-button" command="--copy" commandfor="debug-log-text" aria-label="Copy debug logs">
                Copy Debug
              </button>
              <span class="tip" role="status"></span>
            </span>
          </div>
          <pre id="debug-log-text" style="margin: 0; font-size: 0.74rem; line-height: 1.35; white-space: pre-wrap; word-break: break-word; background: var(--bg-soft); padding: 10px; border-radius: 12px; border: 2px solid var(--border); max-block-size: 240px; overflow: auto;">${escapeHtml(debugText)}</pre>
        </section>
      `
          : ''
      }
      ${renderShareFab()}
    `;
    return;
  }

  if (gameState.phase === 'lobby') {
    appEl.innerHTML = renderLobby(gameState) + renderShareFab();
    const qrCanvas = document.getElementById('room-qr') as HTMLCanvasElement | null;
    if (qrCanvas && lastRenderedQrRoom !== gameState.roomCode) {
      lastRenderedQrRoom = gameState.roomCode;
      void QRCode.toCanvas(qrCanvas, getRoomShareUrl(gameState.roomCode), {
        width: 96,
        margin: 1,
      });
    } else if (qrCanvas) {
      void QRCode.toCanvas(qrCanvas, getRoomShareUrl(gameState.roomCode), {
        width: 96,
        margin: 1,
      });
    }
  } else if (gameState.phase === 'playing') {
    appEl.innerHTML = getScreenProgressSvg(gameState) + renderPlaying(gameState);
    syncScreenProgressViewport();
  } else {
    appEl.innerHTML = renderReveal(gameState) + renderShareFab();
  }
}

// Event delegation for the whole app
appEl.addEventListener('click', (event) => {
  const target = event.target as HTMLElement | null;
  if (!target) return;

  const btn = target.closest('button');
  if (!btn) return;

  if (btn.id === 'btn-toggle-mode') {
    const nextMode: GameMode = getActiveMode() === 'business' ? 'slang' : 'business';
    if (connection?.isHost && gameState?.phase === 'lobby') {
      applyHostMutation((s) => updateSettings(s, { mode: nextMode, packFilter: 'all' }));
    } else {
      localMode = nextMode;
      render();
    }
    return;
  }
  if (btn.id === 'btn-install' && deferredInstallPrompt) {
    const promptEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;
    render();
    void promptEvent.prompt();
    return;
  }
  if (btn.id === 'fab-share') {
    openShareDialog();
    return;
  }
  if (btn.id === 'btn-online-count') {
    updateLiveCountUI(livePlayerCount);
    onlineDialog.showModal();
    return;
  }
  if (btn.id === 'btn-rules') {
    rulesDialog.showModal();
    return;
  }
  if (btn.id === 'btn-mute') {
    setMuted(!isMuted());
    render();
    return;
  }
  if (btn.id === 'btn-leave') {
    leaveRoom();
    return;
  }
  if (btn.id === 'btn-retry-join' && connection) {
    joinExistingRoom(connection.roomCode, myName);
    return;
  }
  if (btn.id === 'btn-host') {
    const nameInput = document.getElementById('input-name') as HTMLInputElement | null;
    startHosting(nameInput?.value ?? 'Host');
    return;
  }
  if (btn.id === 'btn-join') {
    const nameInput = document.getElementById('input-name') as HTMLInputElement | null;
    const roomInput = document.getElementById('input-room') as HTMLInputElement | null;
    joinExistingRoom(roomInput?.value ?? '', nameInput?.value ?? 'Player');
    return;
  }
  if (btn.id === 'btn-start') {
    playChime();
    applyHostMutation((s) => startRound(s, false));
    return;
  }
  if (btn.id === 'btn-reroll-topic') {
    applyHostMutation((s) => rerollTopic(s));
    return;
  }
  if (btn.id === 'btn-toggle-hide') {
    hideCards = !hideCards;
    render();
    return;
  }
  if (btn.id === 'btn-end-round') {
    playRevealSound();
    applyHostMutation((s) => endRoundToReveal(s));
    return;
  }
  if (btn.id === 'btn-next-round') {
    playChime();
    applyHostMutation((s) => startRound(s, true));
    return;
  }
  if (btn.id === 'btn-back-lobby') {
    applyHostMutation((s) => resetToLobby(s));
    return;
  }

  // Card status toggle
  const cardId = btn.getAttribute('data-card-id');
  const nextStatus = btn.getAttribute('data-status') as CardStatus | null;
  if (cardId && nextStatus && gameState) {
    const me = gameState.players[myId];
    const current = me?.hand.find((h) => h.cardId === cardId)?.status;
    const resolvedStatus: CardStatus = current === nextStatus ? 'pending' : nextStatus;
    if (resolvedStatus === 'smuggled') playSmuggleSound();
    if (resolvedStatus === 'caught') playAlertSound();
    sendClientAction({
      type: 'set_card_status',
      playerId: myId,
      cardId,
      status: resolvedStatus,
    });
    return;
  }

  // Call out suspect
  const targetId = btn.getAttribute('data-callout-target');
  if (targetId) {
    playAlertSound();
    sendClientAction({ type: 'call_out', playerId: myId, targetId });
    return;
  }

  // Resolve call out
  const outcome = btn.getAttribute('data-resolve-callout') as 'busted' | 'safe' | null;
  const callOutId = btn.getAttribute('data-callout-id');
  if (outcome && callOutId) {
    sendClientAction({
      type: 'resolve_callout',
      playerId: myId,
      callOutId,
      outcome,
    });
  }
});

appEl.addEventListener('change', (event) => {
  const target = event.target as HTMLElement | null;
  if (!target || !connection?.isHost) return;

  if (target.id === 'set-cards') {
    const val = Number((target as HTMLSelectElement).value);
    applyHostMutation((s) => updateSettings(s, { cardsPerPlayer: val }));
  } else if (target.id === 'set-timer') {
    const val = Number((target as HTMLSelectElement).value);
    applyHostMutation((s) => updateSettings(s, { roundMinutes: val }));
  } else if (target.id === 'set-pack') {
    const val = (target as HTMLSelectElement).value as SlangPackFilter;
    applyHostMutation((s) => updateSettings(s, { packFilter: val }));
  } else if (target.id === 'set-topic') {
    const val = (target as HTMLSelectElement).value === 'yes';
    applyHostMutation((s) => updateSettings(s, { showTopic: val }));
  }
});

render();

// Re-sync when mobile browser wakes from sleep or switches back to tab
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !connection || connection.isHost) return;
  if (gameState) {
    connection.sendToHost({ type: 'sync_request', playerId: myId });
  } else {
    connection.sendToHost({ type: 'join', playerId: myId, name: myName });
  }
});

// Progressive Web App (PWA) installability
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredInstallPrompt = event as BeforeInstallPromptEvent;
  if (installGuidePromptBtn) installGuidePromptBtn.hidden = false;
  render();
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  render();
});

// Start real-time global player counter across all rooms
startGlobalPresence(myId, updateLiveCountUI);

// 80s Neon Sign Splash Screen loader
(() => {
  const splash = document.getElementById('splash-screen');
  const barFill = document.getElementById('splash-bar-fill');
  const statusEl = document.getElementById('splash-status');
  const pctEl = document.getElementById('splash-pct');
  const skipBtn = document.getElementById('splash-skip');
  if (!splash || !barFill || !statusEl || !pctEl) return;

  const stages: Array<{ at: number; label: string }> = [
    { at: 0, label: 'WARMING UP NEON TUBES...' },
    { at: 24, label: 'CHARGING RIZZ CAPACITOR...' },
    { at: 52, label: 'CALIBRATING VIBE CHECK...' },
    { at: 78, label: 'LOADING SECRET SLANG...' },
    { at: 96, label: 'READY TO SMUGGLE!' },
  ];

  const checkpoints = [12, 27, 41, 58, 72, 86, 89, 100];
  let stepIdx = 0;
  let dismissed = false;
  let timer: number | null = null;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    if (timer !== null) window.clearTimeout(timer);
    splash.classList.add('is-done');
    window.setTimeout(() => {
      splash.remove();
      maybeShowSharedInstallGuide();
    }, 500);
  };

  skipBtn?.addEventListener('click', dismiss);

  const advance = () => {
    if (dismissed) return;
    const pct = checkpoints[stepIdx] ?? 100;
    barFill.style.inlineSize = `${pct}%`;
    pctEl.textContent = `${pct}%`;
    for (let i = stages.length - 1; i >= 0; i--) {
      if (pct >= stages[i].at) {
        statusEl.textContent = stages[i].label;
        break;
      }
    }
    stepIdx += 1;
    if (pct >= 100) {
      timer = window.setTimeout(dismiss, 420);
      return;
    }
    // Slight dramatic pause right before 100%
    const delay = pct === 86 ? 520 : pct === 89 ? 360 : 290;
    timer = window.setTimeout(advance, delay);
  };

  timer = window.setTimeout(advance, 180);
})();
