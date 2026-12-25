import { BUSINESS_BY_ID, BUSINESS_DECK, BUSINESS_TOPICS } from '../data/business';
import { CONVERSATION_TOPICS, SLANG_BY_ID, SLANG_DECK } from '../data/slang';
import type {
  CardStatus,
  DealtCard,
  GameMode,
  GameSettings,
  GameState,
  Player,
  SlangCard,
  SlangPackFilter,
} from '../types';

export const ALL_CARDS_BY_ID: Record<string, SlangCard> = {
  ...SLANG_BY_ID,
  ...BUSINESS_BY_ID,
};

export function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

export function shuffle<T>(arr: readonly T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function defaultSettings(mode: GameMode = 'slang'): GameSettings {
  return {
    mode,
    cardsPerPlayer: 3,
    roundMinutes: 10,
    packFilter: 'all',
    showTopic: true,
  };
}

export function createInitialGameState(
  roomCode: string,
  hostId: string,
  hostName: string,
  mode: GameMode = 'slang',
): GameState {
  const host: Player = {
    id: hostId,
    name: hostName.trim() || 'Host',
    isHost: true,
    connected: true,
    hand: [],
    score: 0,
    lastRoundScore: 0,
  };

  return {
    roomCode,
    phase: 'lobby',
    round: 1,
    settings: defaultSettings(mode),
    players: { [hostId]: host },
    usedCardIds: [],
    currentTopic: null,
    roundEndsAt: null,
    activeCallOut: null,
    updatedAt: Date.now(),
  };
}

export function upsertPlayer(
  state: GameState,
  playerId: string,
  name: string,
): GameState {
  const existing = state.players[playerId];
  const cleanName = name.trim().slice(0, 20) || 'Player';

  if (existing) {
    return {
      ...state,
      players: {
        ...state.players,
        [playerId]: {
          ...existing,
          name: cleanName,
          connected: true,
        },
      },
      updatedAt: Date.now(),
    };
  }

  // If joining mid-round, deal them a fresh hand if phase is playing
  const player: Player = {
    id: playerId,
    name: cleanName,
    isHost: false,
    connected: true,
    hand: [],
    score: 0,
    lastRoundScore: 0,
  };

  const nextState: GameState = {
    ...state,
    players: {
      ...state.players,
      [playerId]: player,
    },
    updatedAt: Date.now(),
  };

  if (state.phase === 'playing') {
    const { dealt, usedIds } = dealHand(
      nextState.usedCardIds,
      nextState.settings.cardsPerPlayer,
      nextState.settings.packFilter,
      nextState.settings.mode,
    );
    nextState.players[playerId] = { ...player, hand: dealt };
    nextState.usedCardIds = usedIds;
  }

  return nextState;
}

export function markPlayerConnected(
  state: GameState,
  playerId: string,
  connected: boolean,
): GameState {
  const player = state.players[playerId];
  if (!player) return state;
  return {
    ...state,
    players: {
      ...state.players,
      [playerId]: { ...player, connected },
    },
    updatedAt: Date.now(),
  };
}

export function updateSettings(
  state: GameState,
  patch: Partial<GameSettings>,
): GameState {
  return {
    ...state,
    settings: { ...state.settings, ...patch },
    updatedAt: Date.now(),
  };
}

function filterDeck(packFilter: SlangPackFilter, mode: GameMode = 'slang'): SlangCard[] {
  const source = mode === 'business' ? BUSINESS_DECK : SLANG_DECK;
  if (mode === 'business') {
    if (packFilter === 'subtle_spicy') {
      return source.filter((c) => c.tier === 'Subtle' || c.tier === 'Spicy');
    }
    if (packFilter === 'spicy_brainrot') {
      return source.filter((c) => c.tier === 'Spicy' || c.tier === 'Brainrot');
    }
    return source;
  }
  if (packFilter === 'uk_only') {
    return source.filter((c) => c.origin === 'UK' || c.origin === 'Top Boy');
  }
  if (packFilter === 'top_boy') {
    return source.filter((c) => c.origin === 'Top Boy');
  }
  if (packFilter === 'subtle_spicy') {
    return source.filter((c) => c.tier === 'Subtle' || c.tier === 'Spicy');
  }
  if (packFilter === 'spicy_brainrot') {
    return source.filter((c) => c.tier === 'Spicy' || c.tier === 'Brainrot');
  }
  return source;
}

function dealHand(
  usedCardIds: string[],
  count: number,
  packFilter: SlangPackFilter,
  mode: GameMode = 'slang',
): { dealt: DealtCard[]; usedIds: string[] } {
  const pool = filterDeck(packFilter, mode);
  const usedSet = new Set(usedCardIds);
  let available = shuffle(pool.filter((c) => !usedSet.has(c.id)));

  // If we ran out of unused cards, recycle the pool
  let nextUsed = [...usedCardIds];
  if (available.length < count) {
    const freshPool = shuffle(pool);
    const neededIds = new Set(available.map((c) => c.id));
    for (const c of freshPool) {
      if (!neededIds.has(c.id)) {
        available.push(c);
      }
    }
    nextUsed = [];
  }

  const chosen = available.slice(0, count);
  for (const c of chosen) {
    nextUsed.push(c.id);
  }

  return {
    dealt: chosen.map((c) => ({ cardId: c.id, status: 'pending' as CardStatus })),
    usedIds: nextUsed,
  };
}

export function pickRandomTopic(exclude?: string | null, mode: GameMode = 'slang'): string {
  const source = mode === 'business' ? BUSINESS_TOPICS : CONVERSATION_TOPICS;
  const candidates = source.filter((t) => t !== exclude);
  const list = candidates.length > 0 ? candidates : source;
  return list[Math.floor(Math.random() * list.length)];
}

export function startRound(state: GameState, isNextRound = false): GameState {
  let usedIds = [...state.usedCardIds];
  const updatedPlayers: Record<string, Player> = {};

  for (const player of Object.values(state.players)) {
    const dealtResult = dealHand(
      usedIds,
      state.settings.cardsPerPlayer,
      state.settings.packFilter,
      state.settings.mode,
    );
    usedIds = dealtResult.usedIds;
    updatedPlayers[player.id] = {
      ...player,
      hand: dealtResult.dealt,
      lastRoundScore: 0,
    };
  }

  const roundEndsAt =
    state.settings.roundMinutes > 0
      ? Date.now() + state.settings.roundMinutes * 60 * 1000
      : null;

  return {
    ...state,
    phase: 'playing',
    round: isNextRound ? state.round + 1 : state.round,
    players: updatedPlayers,
    usedCardIds: usedIds,
    currentTopic: state.settings.showTopic
      ? pickRandomTopic(state.currentTopic, state.settings.mode)
      : null,
    roundEndsAt,
    activeCallOut: null,
    updatedAt: Date.now(),
  };
}

export function rerollTopic(state: GameState): GameState {
  return {
    ...state,
    currentTopic: pickRandomTopic(state.currentTopic, state.settings.mode),
    updatedAt: Date.now(),
  };
}

export function setCardStatus(
  state: GameState,
  playerId: string,
  cardId: string,
  status: CardStatus,
): GameState {
  if (state.phase !== 'playing') return state;
  const player = state.players[playerId];
  if (!player) return state;

  const updatedHand = player.hand.map((item) =>
    item.cardId === cardId ? { ...item, status } : item,
  );

  return {
    ...state,
    players: {
      ...state.players,
      [playerId]: {
        ...player,
        hand: updatedHand,
      },
    },
    updatedAt: Date.now(),
  };
}

export function triggerCallOut(
  state: GameState,
  callerId: string,
  targetId: string,
): GameState {
  if (state.phase !== 'playing') return state;
  const caller = state.players[callerId];
  const target = state.players[targetId];
  if (!caller || !target || callerId === targetId) return state;

  return {
    ...state,
    activeCallOut: {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      callerId,
      callerName: caller.name,
      targetId,
      targetName: target.name,
      createdAt: Date.now(),
    },
    updatedAt: Date.now(),
  };
}

export function resolveCallOut(
  state: GameState,
  callOutId: string,
  outcome: 'busted' | 'safe',
): GameState {
  if (!state.activeCallOut || state.activeCallOut.id !== callOutId) return state;
  return {
    ...state,
    activeCallOut: {
      ...state.activeCallOut,
      resolved: outcome,
    },
    updatedAt: Date.now(),
  };
}

export function clearCallOut(state: GameState): GameState {
  if (!state.activeCallOut) return state;
  return {
    ...state,
    activeCallOut: null,
    updatedAt: Date.now(),
  };
}

export function calculateHandPoints(hand: DealtCard[]): number {
  return hand.reduce((sum, item) => {
    if (item.status !== 'smuggled') return sum;
    const card = ALL_CARDS_BY_ID[item.cardId];
    return sum + (card?.points ?? 1);
  }, 0);
}

export function endRoundToReveal(state: GameState): GameState {
  if (state.phase !== 'playing') return state;
  const updatedPlayers: Record<string, Player> = {};

  for (const player of Object.values(state.players)) {
    const roundPts = calculateHandPoints(player.hand);
    updatedPlayers[player.id] = {
      ...player,
      lastRoundScore: roundPts,
      score: player.score + roundPts,
    };
  }

  return {
    ...state,
    phase: 'reveal',
    players: updatedPlayers,
    roundEndsAt: null,
    activeCallOut: null,
    updatedAt: Date.now(),
  };
}

export function resetToLobby(state: GameState): GameState {
  const updatedPlayers: Record<string, Player> = {};
  for (const player of Object.values(state.players)) {
    updatedPlayers[player.id] = {
      ...player,
      hand: [],
      score: 0,
      lastRoundScore: 0,
    };
  }

  return {
    ...state,
    phase: 'lobby',
    round: 1,
    players: updatedPlayers,
    usedCardIds: [],
    currentTopic: null,
    roundEndsAt: null,
    activeCallOut: null,
    updatedAt: Date.now(),
  };
}
