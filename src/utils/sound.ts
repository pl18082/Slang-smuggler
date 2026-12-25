let audioCtx: AudioContext | null = null;
let muted = false;

function getCtx(): AudioContext | null {
  if (muted) return null;
  if (!audioCtx && typeof AudioContext !== 'undefined') {
    audioCtx = new AudioContext();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    void audioCtx.resume();
  }
  return audioCtx;
}

export function isMuted(): boolean {
  return muted;
}

export function setMuted(value: boolean): void {
  muted = value;
}

function playTone(freq: number, duration: number, type: OscillatorType = 'sine', gain = 0.08, delay = 0): void {
  const ctx = getCtx();
  if (!ctx) return;
  const now = ctx.currentTime + delay;
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  amp.gain.setValueAtTime(0.0001, now);
  amp.gain.exponentialRampToValueAtTime(gain, now + 0.015);
  amp.gain.exponentialRampToValueAtTime(0.0001, now + duration);
  osc.connect(amp);
  amp.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + duration + 0.02);
}

export function playChime(): void {
  playTone(523.25, 0.14, 'triangle', 0.07, 0);
  playTone(659.25, 0.18, 'triangle', 0.07, 0.09);
}

export function playSmuggleSound(): void {
  playTone(587.33, 0.11, 'sine', 0.07, 0);
  playTone(880, 0.18, 'sine', 0.08, 0.08);
}

export function playAlertSound(): void {
  playTone(440, 0.12, 'sawtooth', 0.05, 0);
  playTone(349.23, 0.18, 'sawtooth', 0.05, 0.11);
}

export function playRevealSound(): void {
  playTone(523.25, 0.12, 'triangle', 0.07, 0);
  playTone(659.25, 0.12, 'triangle', 0.07, 0.1);
  playTone(783.99, 0.25, 'triangle', 0.08, 0.2);
}
