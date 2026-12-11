// ЕДИНЫЙ источник правды о времени.
// totalSeconds монотонно растёт. После capture(final=true) таймер обнуляется.
// capture возвращает АБСОЛЮТНЫЙ total — прирост считает стор.

export interface TimerSnapshot {
  sessionKey: string | null;
  isRunning: boolean;
  startedAt: number | null;
  baseSeconds: number;
  totalSeconds: number;
  updatedAt: number;
  /** true, если таймер был остановлен автоматически (страница «умерла» при запущенном таймере). */
  autoStopped: boolean;
  /** Секунды, прошедшие по часам, пока страница была мертва. НЕ засчитаны, пока пользователь не подтвердит. */
  gapSeconds: number;
}

const KEY = 'ege-focus-timer-v5';
const LEGACY_KEYS = ['ege-focus-timer-v4', 'ege-focus-timer-v3', 'ege-focus-timer-v2'];
const MAX_SESSION_SECONDS = 24 * 3600;
/**
 * Если страница не «тикала» дольше этого срока (вкладку закрыли, телефон уснул, ноутбук закрыли),
 * время ПОСЛЕ последнего тика не засчитывается. Раньше таймер считал по часам стену,
 * и на следующий день «появлялись» часы, которых не было.
 */
const STALE_MS = 10 * 60_000;

type Listener = (s: TimerSnapshot) => void;
const listeners = new Set<Listener>();
const nowMs = () => Date.now();

function fresh(): TimerSnapshot {
  return { sessionKey: null, isRunning: false, startedAt: null, baseSeconds: 0, totalSeconds: 0, updatedAt: nowMs(), autoStopped: false, gapSeconds: 0 };
}

let state: TimerSnapshot = fresh();

function persist(s: TimerSnapshot) {
  state = s;
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {}
}
function emit() { listeners.forEach((l) => l({ ...state })); }
function save(s: TimerSnapshot) { persist(s); emit(); }

function clamp(v: unknown): number {
  return Math.min(MAX_SESSION_SECONDS, Math.max(0, Math.floor(Number(v) || 0)));
}

function sanitize(p: any): TimerSnapshot {
  const s = fresh();
  s.sessionKey = typeof p.sessionKey === 'string' && p.sessionKey.length >= 8 ? p.sessionKey : null;
  s.isRunning = !!p.isRunning;
  s.startedAt = typeof p.startedAt === 'number' && p.startedAt > 0 && p.startedAt <= nowMs() + 60_000 ? p.startedAt : null;
  s.baseSeconds = clamp(p.baseSeconds ?? p.accumulated ?? p.seconds ?? 0);
  s.totalSeconds = Math.max(clamp(p.totalSeconds ?? 0), s.baseSeconds);
  s.baseSeconds = Math.min(s.baseSeconds, s.totalSeconds);
  if (s.isRunning && s.startedAt == null) s.isRunning = false;
  if (!s.isRunning) s.startedAt = null;
  s.updatedAt = Number(p.updatedAt) || nowMs();
  s.autoStopped = !!p.autoStopped && !s.isRunning;
  s.gapSeconds = s.autoStopped ? clamp(p.gapSeconds) : 0;
  return s;
}

function readRaw(): TimerSnapshot {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return sanitize(JSON.parse(raw));
    for (const k of LEGACY_KEYS) {
      const old = localStorage.getItem(k);
      if (!old) continue;
      try { const s = sanitize(JSON.parse(old)); persist(s); return s; } catch {}
    }
  } catch {}
  return fresh();
}

if (typeof localStorage !== 'undefined') { state = readRaw(); clipIfStale(); }

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  fn({ ...state });
  return () => { listeners.delete(fn); };
}
export function getSnapshot(): TimerSnapshot { return { ...state }; }

/** Секунды текущего «бега». Если страница давно не тикала — считаем только до последнего тика. */
function runSeconds(s: TimerSnapshot): number {
  if (!s.isRunning || s.startedAt == null) return 0;
  const t = nowMs();
  const end = t - s.updatedAt > STALE_MS ? Math.max(s.updatedAt, s.startedAt) : t;
  return Math.max(0, (end - s.startedAt) / 1000);
}

export function elapsedSeconds(s: TimerSnapshot = state): number {
  return Math.min(MAX_SESSION_SECONDS, Math.max(s.totalSeconds, Math.floor(s.baseSeconds + runSeconds(s))));
}

/** Останавливает «зависший» таймер, не засчитывая время, пока страница была мертва. */
function clipIfStale(): boolean {
  const s = state;
  if (!s.isRunning || s.startedAt == null) return false;
  if (nowMs() - s.updatedAt <= STALE_MS) return false;
  const total = elapsedSeconds(s);
  const wall = Math.min(MAX_SESSION_SECONDS, Math.max(s.totalSeconds, Math.floor(s.baseSeconds + (nowMs() - s.startedAt) / 1000)));
  const gap = Math.max(0, wall - total);
  save({ ...s, totalSeconds: total, baseSeconds: total, isRunning: false, startedAt: null, updatedAt: nowMs(), autoStopped: true, gapSeconds: gap });
  return true;
}

function newKey(): string {
  const rnd = globalThis.crypto?.randomUUID?.() ?? `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  return `s-${nowMs().toString(36)}-${rnd}`.slice(0, 64);
}

export function start(): void {
  const s = { ...state };
  if (s.isRunning) return;
  if (!s.sessionKey) s.sessionKey = newKey();
  s.baseSeconds = Math.max(s.baseSeconds, s.totalSeconds);
  s.isRunning = true;
  s.autoStopped = false;
  s.gapSeconds = 0;
  s.startedAt = nowMs();
  s.updatedAt = nowMs();
  save(s);
}

/** Раз в секунду из UI: фиксируем полное время в localStorage. */
export function tick(): void {
  if (clipIfStale()) return;
  const total = elapsedSeconds();
  const s = { ...state };
  if (total !== s.totalSeconds) {
    s.totalSeconds = total;
    s.updatedAt = nowMs();
    save(s);
  } else if (s.isRunning && nowMs() - s.updatedAt > 5000) {
    s.updatedAt = nowMs();
    save(s);
  }
}

export function touchAlive(_force = false): void { tick(); }
export function reconcile(): void { tick(); }

export interface SessionState { sessionKey: string; total: number; final: boolean; }

/**
 * Зафиксировать состояние сессии для отправки.
 * Возвращает АБСОЛЮТНЫЙ total — стор сам вычтет подтверждённое.
 */
export function capture(final = false): SessionState | null {
  const s = { ...state };
  const total = elapsedSeconds(s);
  if (!s.sessionKey) {
    if (total < 1) return null;
    s.sessionKey = newKey();
  }
  const key = s.sessionKey!;

  if (final) {
    persist(fresh());
    emit();
    return { sessionKey: key, total, final: true };
  }

  // Перезапускаем отрезок, иначе время посчитается дважды при reload
  s.totalSeconds = total;
  s.baseSeconds = total;
  if (s.isRunning) s.startedAt = nowMs();
  s.updatedAt = nowMs();
  save(s);
  return { sessionKey: key, total, final: false };
}

/** Остановить бег, ничего не отправляя (перед capture(true)). */
export function halt(): void {
  const s = { ...state };
  const total = elapsedSeconds(s);
  s.totalSeconds = total;
  s.baseSeconds = total;
  s.isRunning = false;
  s.startedAt = null;
  s.updatedAt = nowMs();
  save(s);
}

/** Пользователь подтвердил: время «вне приложения» тоже было занятием — засчитываем. */
export function acceptGap(): void {
  const s = { ...state };
  if (s.gapSeconds > 0) {
    const t = Math.min(MAX_SESSION_SECONDS, s.totalSeconds + s.gapSeconds);
    s.totalSeconds = t; s.baseSeconds = t; s.gapSeconds = 0; s.updatedAt = nowMs();
    save(s);
  }
}
export function dismissGap(): void { save({ ...state, gapSeconds: 0, updatedAt: nowMs() }); }

export function discard(): void { save(fresh()); }

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY || !e.newValue) return;
    try {
      const incoming = sanitize(JSON.parse(e.newValue));
      if (incoming.updatedAt >= state.updatedAt) { state = incoming; emit(); }
    } catch {}
  });
}