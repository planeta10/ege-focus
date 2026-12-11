// Presence участников сквада («в фокусе» в реальном времени).
//
// Что изменилось по сравнению со старой версией:
//  • Свежесть пира считается по ЛОКАЛЬНОМУ времени получения (receivedAt), а не по часам отправителя:
//    при расхождении часов даже в минуту пир считался «протухшим» и плашка не загоралась.
//  • Публикуем не «секунды всей сессии», а pendingSeconds — секунды, которых ещё НЕТ на сервере.
//    Раньше к серверной сумме прибавлялась вся сессия целиком → двойной счёт после автосохранения.
//  • Канал удаляется через removeChannel(): иначе supabase-js возвращал старый, уже закрытый канал
//    с тем же топиком, и повторное подключение к скваду молча ломалось.
//  • Подключение/отключение сериализовано, ключ presence передаётся явно (userId).

export interface LivePresence {
  userId: string;
  name?: string;
  isRunning: boolean;
  /** Секунды, ещё не подтверждённые сервером (включая идущую сессию) на момент публикации. */
  pendingSeconds: number;
  /** Время публикации по часам отправителя — только как тай-брейк, для сравнения НЕ используется. */
  at: number;
}

export interface LivePeer extends LivePresence {
  /** Когда МЫ последний раз получили новое состояние этого пира (локальные часы). */
  receivedAt: number;
  local?: boolean;
}

type Listener = (peers: Record<string, LivePeer>) => void;

/** Если от пира нет обновлений дольше — считаем его «неактуальным» (heartbeat раз в 15 с). */
const STALE_PEER_MS = 90_000;
const LOCAL_TTL_MS = 45_000;

const listeners = new Set<Listener>();
let peers: Record<string, LivePeer> = {};
let me: LivePresence | null = null;

let channel: any = null;
let clientRef: any = null;
let joined = false;
let currentKey: string | null = null;
let generation = 0;
let teardownTail: Promise<void> = Promise.resolve();
let disconnectTimer: ReturnType<typeof setTimeout> | null = null;

let bc: BroadcastChannel | null = null;
try {
  if (typeof BroadcastChannel !== 'undefined') bc = new BroadcastChannel('ege-focus-live');
} catch { bc = null; }

const emit = () => listeners.forEach((l) => l({ ...peers }));

export function subscribeLive(fn: Listener): () => void {
  listeners.add(fn);
  fn({ ...peers });
  return () => { listeners.delete(fn); };
}

export const getPeers = (): Record<string, LivePeer> => ({ ...peers });

function pickMeta(arr: any[]): LivePresence | null {
  let best: LivePresence | null = null;
  for (const m of arr ?? []) {
    if (!m?.userId) continue;
    if (
      !best ||
      (m.isRunning && !best.isRunning) ||
      (!!m.isRunning === !!best.isRunning && (m.at || 0) > (best.at || 0))
    ) best = m as LivePresence;
  }
  return best;
}

function onSync() {
  const ch = channel;
  if (!ch) return;
  const st = ch.presenceState();
  const t = Date.now();
  const next: Record<string, LivePeer> = {};
  for (const key of Object.keys(st)) {
    const m = pickMeta(st[key] as any[]);
    if (!m) continue;
    const prev = peers[m.userId];
    const receivedAt = prev && !prev.local && prev.at === m.at ? prev.receivedAt : t;
    next[m.userId] = {
      userId: m.userId,
      name: m.name,
      isRunning: !!m.isRunning,
      pendingSeconds: Math.max(0, Number((m as any).pendingSeconds) || 0),
      at: Number(m.at) || 0,
      receivedAt,
    };
  }
  for (const [k, v] of Object.entries(peers)) {
    if (v.local && !next[k] && t - v.receivedAt < LOCAL_TTL_MS) next[k] = v;
  }
  peers = next;
  emit();
}

function teardown(): Promise<void> {
  const ch = channel;
  const client = clientRef;
  channel = null;
  joined = false;
  currentKey = null;
  peers = {};
  emit();
  if (!ch) return teardownTail;
  teardownTail = teardownTail.then(async () => {
    try { await ch.untrack(); } catch {}
    try {
      if (client?.removeChannel) await client.removeChannel(ch);
      else ch.unsubscribe();
    } catch {}
  }).catch(() => {});
  return teardownTail;
}

export async function connectLive(squadId: string, userId: string, client: any | null): Promise<void> {
  const key = `${squadId}:${userId}`;
  if (disconnectTimer) { clearTimeout(disconnectTimer); disconnectTimer = null; }
  if (currentKey === key && (channel || !client)) return;
  const gen = ++generation;
  await teardown();
  await teardownTail;
  if (gen !== generation) return;

  currentKey = key;
  clientRef = client;
  if (!client) return;

  try {
    const ch = client.channel(`squad-live-${squadId}`, { config: { presence: { key: userId } } });
    channel = ch;
    ch.on('presence', { event: 'sync' }, onSync).subscribe((status: string) => {
      if (channel !== ch || gen !== generation) return;
      if (status === 'SUBSCRIBED') {
        joined = true;
        if (me) { try { Promise.resolve(ch.track(me)).catch(() => {}); } catch {} }
      } else {
        joined = false; // supabase-js сам переподключится и снова вызовет колбэк с SUBSCRIBED
      }
    });
  } catch {
    channel = null;
    joined = false;
  }
}

export async function disconnectLive(): Promise<void> {
  if (disconnectTimer) { clearTimeout(disconnectTimer); disconnectTimer = null; }
  generation++;
  await teardown();
}

/**
 * Отложенное отключение для cleanup React-эффекта. Если за 600 мс приходит connectLive с тем же
 * сквадом (StrictMode, быстрый ре-рендер), соединение не рвётся — нет ошибки
 * «WebSocket is closed before the connection is established».
 */
export function scheduleDisconnect(delayMs = 600): void {
  if (disconnectTimer) clearTimeout(disconnectTimer);
  disconnectTimer = setTimeout(() => { disconnectTimer = null; void disconnectLive(); }, delayMs);
}

export function publishMe(next: Omit<LivePresence, 'at'>) {
  me = { ...next, at: Date.now() };
  if (channel && joined) { try { Promise.resolve(channel.track(me)).catch(() => {}); } catch {} }
  if (bc) { try { bc.postMessage({ type: 'presence', payload: me }); } catch {} }
}

if (bc) {
  bc.onmessage = (ev) => {
    const m = ev.data;
    if (m?.type === 'presence' && m.payload?.userId) {
      const pl = m.payload as LivePresence;
      peers = {
        ...peers,
        [pl.userId]: {
          userId: pl.userId,
          name: pl.name,
          isRunning: !!pl.isRunning,
          pendingSeconds: Math.max(0, Number(pl.pendingSeconds) || 0),
          at: Number(pl.at) || 0,
          receivedAt: Date.now(),
          local: true,
        },
      };
      emit();
    }
    if (m?.type === 'bye' && m.userId) {
      if (!peers[m.userId]?.local) return;
      const rest = { ...peers };
      delete rest[m.userId];
      peers = rest;
      emit();
    }
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    if (bc && me) { try { bc.postMessage({ type: 'bye', userId: me.userId }); } catch {} }
  });
}

/** Сколько секунд пир «добавил» поверх серверной суммы прямо сейчас. */
export function liveExtra(p: LivePeer | undefined, now: number): number {
  if (!p) return 0;
  const run = p.isRunning ? Math.max(0, now - p.receivedAt) / 1000 : 0;
  return Math.max(0, p.pendingSeconds + run);
}

export const isFresh = (p: LivePeer, now: number): boolean =>
  now - p.receivedAt < (p.local ? LOCAL_TTL_MS : STALE_PEER_MS);