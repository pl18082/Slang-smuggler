export type SlangTier = 'Subtle' | 'Spicy' | 'Brainrot';

export type SlangOrigin = 'UK' | 'Top Boy' | 'Global';

export interface SlangCard {
  id: string;
  term: string;
  tier: SlangTier;
  points: 1 | 2 | 3;
  meaning: string;
  example: string;
  origin?: SlangOrigin;
}

export type CardStatus = 'pending' | 'smuggled' | 'caught';

export interface DealtCard {
  cardId: string;
  status: CardStatus;
}

export type GamePhase = 'lobby' | 'playing' | 'reveal';

export type GameMode = 'slang' | 'business';

export type SlangPackFilter =
  | 'uk_only'
  | 'top_boy'
  | 'all'
  | 'subtle_spicy'
  | 'spicy_brainrot';

export interface GameSettings {
  mode: GameMode;
  cardsPerPlayer: number;
  roundMinutes: number; // 0 = untimed
  packFilter: SlangPackFilter;
  showTopic: boolean;
}

export interface CallOutAlert {
  id: string;
  callerId: string;
  callerName: string;
  targetId: string;
  targetName: string;
  createdAt: number;
  resolved?: 'busted' | 'safe';
}

export interface Player {
  id: string;
  name: string;
  isHost: boolean;
  connected: boolean;
  hand: DealtCard[];
  score: number;
  lastRoundScore: number;
}

export interface GameState {
  roomCode: string;
  phase: GamePhase;
  round: number;
  settings: GameSettings;
  players: Record<string, Player>;
  usedCardIds: string[];
  currentTopic: string | null;
  roundEndsAt: number | null;
  activeCallOut: CallOutAlert | null;
  updatedAt: number;
}

export type ClientMessage =
  | { type: 'join'; playerId: string; name: string }
  | { type: 'sync_request'; playerId: string }
  | { type: 'set_card_status'; playerId: string; cardId: string; status: CardStatus }
  | { type: 'call_out'; playerId: string; targetId: string }
  | { type: 'resolve_callout'; playerId: string; callOutId: string; outcome: 'busted' | 'safe' };

export type HostMessage =
  | { type: 'state'; state: GameState }
  | { type: 'kick'; reason: string };
