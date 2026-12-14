import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { supabase, friendlyNetworkError, withTimeout, retryResult } from '../lib/supabase';
import * as T from '../lib/timer';

interface Profile { id: string; username: string; name: string; avatar_color: string; squad_id: string | null; }
interface Squad { id: string; name: string; invite_code: string; created_by: string; }
interface LeaderboardEntry extends Profile { total_seconds: number; }
export interface WeekLeaderboardEntry extends Profile {
  week_seconds: number; today_seconds: number;
  active_days: number; sessions_count: number; focus_score: number;
  active_dates: string[];   // ← реальные даты 'YYYY-MM-DD'
}
interface BannedUser { id: string; name: string; username: string; avatar_color: string; }
interface UserStats { total_seconds: number; today_seconds: number; week_seconds: number; sessions_count: number; }
interface SessionRow { id: string; duration_seconds: number; created_at: string; }

interface StoreState {
  user: Profile | null;
  token: string | null;
  squad: Squad | null;
  leaderboard: LeaderboardEntry[];
  weekBoard: WeekLeaderboardEntry[];
  bans: BannedUser[];
  stats: UserStats | null;
  sessions: SessionRow[];
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  syncError: string | null;
  lastSyncAt: number | null;
  registerByUsername: (username: string, name: string, password: string) => Promise<void>;
  loginByUsername: (username: string, password: string) => Promise<void>;
  createSquad: (name: string) => Promise<void>;
  joinSquad: (code: string) => Promise<void>;
  leaveSquad: () => Promise<void>;
  syncTime: (sessionKey: string, totalSeconds: number, final?: boolean) => Promise<boolean>;
  fetchLeaderboard: () => Promise<void>;
  fetchWeekLeaderboard: () => Promise<void>;
  fetchStats: () => Promise<void>;
  fetchSessions: () => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  fetchBans: () => Promise<void>;
  banMember: (targetId: string) => Promise<void>;
  unbanMember: (targetId: string) => Promise<void>;
  signOut: () => void;
  logoutEverywhere: () => Promise<void>;
}

const num = (v: unknown) => Number(v) || 0;
const MAX_SECONDS = 86400;

const inflight = new Map<string, Promise<void>>();
const rerun = new Set<string>();
/**
 * Склейка одинаковых запросов. Если запрос пришёл, пока предыдущий ещё летит, — после его завершения
 * выполняем ещё один раз. Раньше второй вызов получал СТАРЫЙ промис, и после sync статистика
 * оставалась без только что отправленных секунд («время пропало и вернулось»).
 */
function dedupe(key: string, fn: () => Promise<void>): Promise<void> {
  const existing = inflight.get(key);
  if (existing) { rerun.add(key); return existing; }
  const p = (async () => {
    try {
      do { rerun.delete(key); await fn(); } while (rerun.has(key));
    } finally { inflight.delete(key); rerun.delete(key); }
  })();
  inflight.set(key, p);
  return p;
}

// ============================================================
// ОЧЕРЕДЬ: АБСОЛЮТНЫЙ total + подтверждённый sent.
// delta = total - sent → повтор одного и того же total даёт 0.
// Запись удаляется ТОЛЬКО когда final && sent >= total.
// ============================================================
const PENDING_KEY = 'ege-focus-sessions-v5';
export type PendingItem = {
  userId: string; sessionKey: string;
  total: number; sent: number; final: boolean; at: number;
  /** не пытаться слать раньше этого времени (бэкофф после отказа сервера) */
  retryAt?: number;
  /** подряд «жёстких» отказов сервера (не сеть, не авторизация) */
  fails?: number;
};

function readPending(): PendingItem[] {
  try {
    const raw = localStorage.getItem(PENDING_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return (Array.isArray(arr) ? arr : [])
      .filter((p) => p && typeof p.userId === 'string' && typeof p.sessionKey === 'string')
      .map((p) => ({
        userId: p.userId,
        sessionKey: p.sessionKey,
        total: Math.min(MAX_SECONDS, Math.max(0, Math.floor(Number(p.total) || 0))),
        sent: Math.min(MAX_SECONDS, Math.max(0, Math.floor(Number(p.sent) || 0))),
        final: !!p.final,
        at: Number(p.at) || Date.now(),
        retryAt: Number(p.retryAt) || undefined,
        fails: Number(p.fails) || 0,
      }))
      .map((p) => ({ ...p, sent: Math.min(p.sent, p.total) }));
  } catch { return []; }
}
function writePending(items: PendingItem[]) {
  try {
    if (items.length === 0) localStorage.removeItem(PENDING_KEY);
    else localStorage.setItem(PENDING_KEY, JSON.stringify(items.slice(-100)));
  } catch {}
}

export function queuePendingChunk(userId: string, sessionKey: string, totalSeconds: number, final: boolean) {
  if (!userId || !sessionKey) return;
  const items = readPending();
  const total = Math.min(MAX_SECONDS, Math.max(0, Math.floor(totalSeconds)));
  const ex = items.find((p) => p.userId === userId && p.sessionKey === sessionKey);
  if (ex) {
    ex.total = Math.max(ex.total, total);
    ex.final = ex.final || final;
    ex.at = Date.now();
  } else {
    items.push({ userId, sessionKey, total, sent: 0, final, at: Date.now() });
  }
  writePending(items);
}

export function getPendingFor(userId: string): PendingItem[] {
  return readPending().filter((p) => p.userId === userId);
}

export function pendingSecondsFor(userId: string): number {
  return getPendingFor(userId).reduce((a, p) => a + Math.max(0, p.total - p.sent), 0);
}

/** Время старта сессии берём из ключа (s-<base36 времени>-...): поле `at` перезаписывается при каждой попытке отправки. */
export function sessionStartMs(p: PendingItem): number {
  const m = /^s-([0-9a-z]+)-/.exec(p.sessionKey);
  const t = m ? parseInt(m[1], 36) : NaN;
  return Number.isFinite(t) && t > 1_500_000_000_000 && t < 4_000_000_000_000 ? t : p.at;
}

/** Неотправленные секунды только тех сессий, что начались не раньше sinceMs («сегодня», «7 дней»). */
export function pendingSecondsSince(userId: string, sinceMs: number): number {
  return getPendingFor(userId)
    .filter((p) => sessionStartMs(p) >= sinceMs)
    .reduce((a, p) => a + Math.max(0, p.total - p.sent), 0);
}

export function localTotalFor(userId: string): number {
  return getPendingFor(userId).reduce((a, p) => a + p.total, 0);
}

function markSent(userId: string, sessionKey: string, newSent: number, final: boolean) {
  const items = readPending();
  const ex = items.find((p) => p.userId === userId && p.sessionKey === sessionKey);
  if (!ex) return;
  ex.sent = Math.max(ex.sent, Math.min(ex.total, Math.floor(newSent)));
  ex.final = ex.final || final;
  ex.fails = 0;
  ex.retryAt = undefined;
  if (ex.final && ex.sent >= ex.total) {
    writePending(items.filter((p) => !(p.userId === userId && p.sessionKey === sessionKey)));
  } else {
    writePending(items);
  }
}

function patchPending(userId: string, sessionKey: string, patch: Partial<PendingItem>) {
  const items = readPending();
  const ex = items.find((p) => p.userId === userId && p.sessionKey === sessionKey);
  if (!ex) return;
  Object.assign(ex, patch);
  writePending(items);
}

/**
 * Брошенные сессии: ключ не совпадает с ключом текущего таймера, а final ещё не стоит.
 * Такая сессия никогда не будет завершена сама и вечно «висит» открытой на сервере —
 * отсюда TOO_MANY_SESSIONS. Помечаем их финальными, чтобы flush закрыл их на сервере.
 */
function reapAbandoned(userId: string, activeKey: string | null) {
  const items = readPending();
  let changed = false;
  for (const p of items) {
    if (p.userId === userId && !p.final && p.sessionKey !== activeKey) { p.final = true; changed = true; }
  }
  if (changed) writePending(items);
}

function dropSessionByKey(userId: string, sessionKey: string) {
  writePending(readPending().filter((p) => !(p.userId === userId && p.sessionKey === sessionKey)));
}

// ---------- Токен: sessionStorage ----------
const TOKEN_KEY = 'ege-focus-token';
function readToken(): string | null {
  try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}
function writeToken(t: string | null) {
  try {
    if (t) sessionStorage.setItem(TOKEN_KEY, t);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {}
}

const syncingKeys = new Set<string>();
let lastSquadFetch = 0;
const AUTH_RE = /AUTH_REQUIRED/i;
let supportsStartedAt = true;
/** Информационное сообщение, которое само исчезает (не висит вечно, как раньше). */
function flashNotice(set: (p: any) => void, get: () => any, msg: string, ms = 12_000) {
  set({ syncError: msg });
  setTimeout(() => { if (get().syncError === msg) set({ syncError: null }); }, ms);
}
let lastFailure: 'auth' | 'network' | 'rejected' | 'busy' | null = null;
const isNetworkish = (m: string) => /медленное|нет связи|abort|timeout|fetch|network|load failed|502|503|504/i.test(m);

export const useStore = create<StoreState>()(
  persist(
    (set, get) => ({
      user: null, token: readToken(), squad: null, leaderboard: [], weekBoard: [], bans: [], stats: null, sessions: [],
      isLoading: false, isRefreshing: false, error: null, syncError: null, lastSyncAt: null,

      registerByUsername: async (username, name, password) => {
        set({ isLoading: true, error: null });
        const cleanUsername = username.replace(/[@\s]/g, '').toLowerCase();
        try {
          const { data, error } = await retryResult(() =>
            supabase.rpc('register_user', { input_username: cleanUsername, input_name: name.trim(), p_password: password }),
          );
          if (error) throw new Error(error.message);
          if (!data?.token || !data?.profile) throw new Error('Сервер не вернул профиль');
          writeToken(data.token as string);
          set({ user: data.profile as Profile, token: data.token as string, squad: null, isLoading: false });
          get().fetchStats();
        } catch (e) {
          const msg = friendlyNetworkError(e);
          set({ isLoading: false, error: /USERNAME_TAKEN/i.test(msg) ? 'Этот ник уже занят — перейди на вкладку «Вход»' : msg.replace(/^.*?:\s*/, '') });
        }
      },

      loginByUsername: async (username, password) => {
        set({ isLoading: true, error: null });
        const cleanUsername = username.replace(/[@\s]/g, '').toLowerCase();
        try {
          const { data, error } = await retryResult(() =>
            supabase.rpc('login_with_password', { input_username: cleanUsername, p_password: password }),
          );
          if (error) throw new Error(error.message);
          if (!data?.token || !data?.profile) throw new Error('Сервер не вернул профиль');
          const profile = data.profile as Profile;
          writeToken(data.token as string);
          set({ user: profile, token: data.token as string, isLoading: false });
          if (profile.squad_id) get().fetchLeaderboard();
          get().fetchStats();
          flushPendingChunks();
        } catch (e) {
          const msg = friendlyNetworkError(e);
          set({
            isLoading: false,
            error: /RATE_LIMITED/i.test(msg) ? 'Слишком много попыток входа. Подожди 15 минут.'
              : /INVALID_LOGIN/i.test(msg) ? 'Неверный ник или пароль'
              : msg.replace(/^.*?:\s*/, ''),
          });
        }
      },

      createSquad: async (name) => {
        const { user, token } = get();
        if (!user || !token || !name.trim()) return;
        set({ error: null });
        try {
          const { data: squad, error } = await withTimeout(
            supabase.rpc('create_squad', { p_token: token, p_name: name.trim() }),
          );
          if (error || !squad) throw new Error(error?.message || 'Не удалось создать сквад');
          set({ squad: squad as Squad, user: { ...user, squad_id: (squad as Squad).id } });
          get().fetchLeaderboard();
        } catch (e) { set({ error: friendlyNetworkError(e) }); }
      },

      joinSquad: async (code) => {
        const { user, token } = get();
        if (!user || !token || !code.trim()) return;
        set({ error: null });
        try {
          const { data: squad, error } = await withTimeout(
            supabase.rpc('join_squad', { p_token: token, p_code: code.trim().toUpperCase() }),
          );
          if (error || !squad) {
            const msg = error?.message ?? '';
            throw new Error(msg.includes('BANNED') ? 'Админ сквада заблокировал тебя в этом скваде'
              : /RATE_LIMITED/i.test(msg) ? 'Слишком много попыток. Подожди 10 минут.'
              : /SQUAD_FULL/i.test(msg) ? 'В скваде уже 30 участников'
              : msg || 'Сквад с таким кодом не найден');
          }
          const s = squad as Squad;
          set({ squad: s, user: { ...user, squad_id: s.id } });
          get().fetchLeaderboard();
        } catch (e) { set({ error: friendlyNetworkError(e) }); }
      },

      leaveSquad: async () => {
        const { user, token } = get();
        if (!user || !token) return;
        try {
          const { error } = await withTimeout(supabase.rpc('leave_squad', { p_token: token }));
          if (error) throw new Error(error.message);
        } catch (e) { set({ error: friendlyNetworkError(e) }); return; }
        set({ squad: null, user: { ...user, squad_id: null }, leaderboard: [], weekBoard: [], bans: [] });
      },

      syncTime: async (sessionKey, totalSeconds, final = false) => {
        const { user, token } = get();
        if (!user || !token || !sessionKey) return false;
        const total = Math.min(MAX_SECONDS, Math.max(0, Math.floor(totalSeconds)));
        const lockKey = `${user.id}:${sessionKey}`;
        // Кладём в очередь ДО проверки блокировки: иначе «стоп» во время автосохранения терял флаг final.
        queuePendingChunk(user.id, sessionKey, total, final);
        if (syncingKeys.has(lockKey)) { lastFailure = 'busy'; return false; }
        syncingKeys.add(lockKey);
        try {
          const item = getPendingFor(user.id).find((p) => p.sessionKey === sessionKey);
          if (!item) return true;
          // БАГ был здесь: во flush приходил устаревший final=false, хотя в очереди уже стоял final=true,
          // и сервер получал p_final=false → сессия оставалась открытой навсегда.
          const effFinal = final || item.final;
          const delta = Math.max(0, item.total - item.sent);
          if (delta < 1 && !effFinal) return true;
          if (effFinal && item.total < 1 && item.sent < 1) {   // пустая сессия — на сервере её нет
            dropSessionByKey(user.id, sessionKey);
            return true;
          }
          // delta=0 при final тоже отправляем: иначе сессия остаётся открытой на сервере.
          const callRpc = (withStart: boolean) => retryResult(() =>
            supabase.rpc('sync_study_time', {
              p_token: token, p_session_key: sessionKey, p_delta_seconds: delta, p_final: effFinal,
              // Реальное время старта сессии (из ключа): позволяет серверу принять накопленные офлайн сессии
              ...(withStart ? { p_started_at: new Date(sessionStartMs(item)).toISOString() } : {}),
            }),
          );
          // Старая серверная функция режет приращение до ~10 секунд и ЗАКРЫВАЕТ сессию — остаток пропадает.
          // Поэтому «старые» сессии (старше 30 минут) без p_started_at не отправляем вообще, а держим в очереди.
          const isOld = Date.now() - sessionStartMs(item) > 30 * 60_000;
          const oldServerMsg = 'Сервер ещё не обновлён (нужна миграция sync_study_time) — накопленное время сохранено на устройстве и отправится после обновления.';
          if (!supportsStartedAt && isOld) {
            lastFailure = 'rejected';
            patchPending(user.id, sessionKey, { retryAt: Date.now() + 5 * 60_000 });
            set({ syncError: oldServerMsg });
            return false;
          }
          let res = await callRpc(supportsStartedAt);
          if (res.error && supportsStartedAt && /could not find the function|PGRST202/i.test(`${res.error.message} ${res.error.code ?? ''}`)) {
            supportsStartedAt = false;
            if (isOld) {
              lastFailure = 'rejected';
              patchPending(user.id, sessionKey, { retryAt: Date.now() + 5 * 60_000 });
              set({ syncError: oldServerMsg });
              return false;
            }
            res = await callRpc(false);
          }
          if (res.error) throw new Error(res.error.message ?? String(res.error));

          // Сервер сам режет приращение по реальному времени → верим его `accepted`, а не своему delta.
          const r = (res.data ?? {}) as any;
          const accepted = Number.isFinite(Number(r.accepted)) ? Math.max(0, Math.min(delta, Math.floor(Number(r.accepted)))) : delta;
          if (r.finalized === true) dropSessionByKey(user.id, sessionKey);   // закрыто на сервере — расти уже не может
          else markSent(user.id, sessionKey, item.sent + accepted, effFinal);
          const lost = delta - accepted;
          lastFailure = null;
          // Оптимистично двигаем цифры, пока не придёт свежий ответ сервера (убирает «провал» после sync)
          if (accepted > 0) {
            const st = get().stats;
            set({
              syncError: null,
              stats: st ? {
                ...st,
                total_seconds: st.total_seconds + accepted,
                today_seconds: st.today_seconds + accepted,
                week_seconds: st.week_seconds + accepted,
              } : st,
              leaderboard: get().leaderboard.map((e) => e.id === user.id ? { ...e, total_seconds: e.total_seconds + accepted } : e),
            });
            if (lost >= 60) flashNotice(set, get, `Сервер засчитал ${Math.round(accepted / 60)} мин из ${Math.round(delta / 60)} мин последней сессии.`);
          } else {
            // accepted = 0 и сессия закрыта — это повторная доставка уже закрытой сессии: не ошибка, молчим.
            set({ syncError: null });
          }
          get().fetchStats();
          get().fetchLeaderboard();
          return true;
        } catch (e) {
          const msg = friendlyNetworkError(e);
          if (AUTH_RE.test(msg)) {
            lastFailure = 'auth';
            writeToken(null);
            set({
              token: null,
              error: 'Сессия входа истекла — войди заново. Время сохранено на устройстве и отправится после входа.',
              syncError: null,
            });
          } else if (/TOO_MANY_SESSIONS/i.test(msg)) {
            lastFailure = 'rejected';
            patchPending(user.id, sessionKey, { retryAt: Date.now() + 60_000 });
            set({ syncError: 'Сервер держит слишком много незавершённых сессий. Время сохранено на устройстве и отправится автоматически, как только место освободится.' });
          } else if (isNetworkish(msg)) {
            lastFailure = 'network';
            set({ syncError: 'Время пока не отправилось — оно сохранено на устройстве и уйдёт автоматически.' });
          } else {
            // Сервер отклонил запрос (400 и т.п.). Не долбим его вечно: бэкофф, а после 5 отказов — убираем запись.
            lastFailure = 'rejected';
            // Записи НИКОГДА не выбрасываем сами (раньше после 5 отказов удаляли — можно было потерять время
            // из-за непонятной ошибки). Только растущий бэкофф до 10 минут.
            const cur = getPendingFor(user.id).find((p) => p.sessionKey === sessionKey);
            const fails = (cur?.fails ?? 0) + 1;
            patchPending(user.id, sessionKey, { fails, retryAt: Date.now() + Math.min(600_000, 30_000 * fails) });
            set({ syncError: `Сервер отклонил отправку (${msg.slice(0, 80)}). Время сохранено на устройстве, повторим позже.` });
          }
          return false;
        } finally {
          syncingKeys.delete(lockKey);
        }
      },

      fetchLeaderboard: () => dedupe('leaderboard', async () => {
        const { user, token } = get();
        if (!user?.squad_id || !token) { set({ leaderboard: [] }); return; }
        set({ isRefreshing: true });
        if (Date.now() - lastSquadFetch > 60_000) {
          lastSquadFetch = Date.now();
          Promise.resolve(supabase.rpc('get_my_squad', { p_token: token }))
            .then(({ data }) => {
              const sq = Array.isArray(data) ? data[0] : data;
              if (sq) set({ squad: sq as Squad });
            })
            .catch(() => { lastSquadFetch = 0; });
        }
        try {
          const { data, error } = await retryResult(() =>
            supabase.rpc('get_squad_leaderboard', { p_token: token }),
          );
          if (error) throw new Error(error.message);
          const cleanData: LeaderboardEntry[] = (data ?? []).map((i: any) => ({ ...i, total_seconds: num(i.total_seconds) }));
          if (!cleanData.some((e) => e.id === user.id)) {
            set({ squad: null, user: { ...user, squad_id: null }, leaderboard: [], weekBoard: [], bans: [], isRefreshing: false });
            return;
          }
          set({ leaderboard: cleanData, isRefreshing: false, lastSyncAt: Date.now() });
        } catch (e) {
          set({ isRefreshing: false, syncError: friendlyNetworkError(e) });
        }
      }),

      fetchWeekLeaderboard: () => dedupe('weekBoard', async () => {
        const { user, token } = get();
        if (!user?.squad_id || !token) { set({ weekBoard: [] }); return; }
        try {
          const { data, error } = await retryResult(() =>
            supabase.rpc('get_squad_week_leaderboard', { p_token: token }),
          );
          if (error) throw new Error(error.message);
          set({ weekBoard: (data ?? []).map((i: any): WeekLeaderboardEntry => ({
            ...i,
            week_seconds: num(i.week_seconds), today_seconds: num(i.today_seconds),
            active_days: num(i.active_days), sessions_count: num(i.sessions_count),
            focus_score: num(i.focus_score),
            active_dates: Array.isArray(i.active_dates) ? i.active_dates.map(String) : [],
          })) });
        } catch (e) { set({ syncError: friendlyNetworkError(e) }); }
      }),

      fetchStats: () => dedupe('stats', async () => {
        const { user, token } = get();
        if (!user || !token) return;
        try {
          const { data, error } = await retryResult(() => supabase.rpc('get_user_stats', { p_token: token }));
          if (error) throw new Error(error.message);
          const row = Array.isArray(data) ? data[0] : data;
          if (row) set({ stats: {
            total_seconds: num(row.total_seconds), today_seconds: num(row.today_seconds),
            week_seconds: num(row.week_seconds), sessions_count: num(row.sessions_count),
          }});
        } catch (e) { set({ syncError: friendlyNetworkError(e) }); }
      }),

      fetchBans: () => dedupe('bans', async () => {
        const { user, squad, token } = get();
        if (!user || !squad || !token || squad.created_by !== user.id) { set({ bans: [] }); return; }
        try {
          const { data, error } = await withTimeout(supabase.rpc('get_squad_bans', { p_token: token }));
          if (error) throw new Error(error.message);
          set({ bans: (data ?? []) as BannedUser[] });
        } catch (e) { set({ syncError: friendlyNetworkError(e) }); }
      }),

      banMember: async (targetId) => {
        const { token } = get();
        if (!token) return;
        set({ error: null });
        try {
          const { error } = await withTimeout(supabase.rpc('ban_squad_member', { p_token: token, p_target_id: targetId }));
          if (error) throw new Error(error.message);
          await Promise.all([get().fetchLeaderboard(), get().fetchWeekLeaderboard(), get().fetchBans()]);
        } catch (e) { set({ error: friendlyNetworkError(e) }); }
      },

      unbanMember: async (targetId) => {
        const { token } = get();
        if (!token) return;
        set({ error: null });
        try {
          const { error } = await withTimeout(supabase.rpc('unban_squad_member', { p_token: token, p_target_id: targetId }));
          if (error) throw new Error(error.message);
          await get().fetchBans();
        } catch (e) { set({ error: friendlyNetworkError(e) }); }
      },

      fetchSessions: () => dedupe('sessions', async () => {
        const { user, token } = get();
        if (!user || !token) return;
        try {
          const { data, error } = await retryResult(() => supabase.rpc('get_user_sessions', { p_token: token, p_limit: 30 }));
          if (error) throw new Error(error.message);
          set({ sessions: (data ?? []).map((s: any) => ({ ...s, duration_seconds: num(s.duration_seconds) })) });
        } catch (e) { set({ syncError: friendlyNetworkError(e) }); }
      }),

      deleteSession: async (sessionId) => {
        const { user, token } = get();
        if (!user || !token) return;
        const prev = get().sessions;
        const removed = prev.find((s) => s.id === sessionId);
        set({ sessions: prev.filter((s) => s.id !== sessionId) });
        try {
          const { error } = await withTimeout(supabase.rpc('delete_study_session', { p_token: token, p_session_id: sessionId }));
          if (error) throw new Error(error.message);
          const ck = (removed as any)?.client_key;
          if (ck) dropSessionByKey(user.id, ck);
          await Promise.all([get().fetchSessions(), get().fetchStats(), get().fetchLeaderboard(), get().fetchWeekLeaderboard()]);
        } catch (e) { set({ sessions: prev, syncError: friendlyNetworkError(e) }); }
      },

      logoutEverywhere: async () => {
        const { token } = get();
        if (token) {
          try { await withTimeout(supabase.rpc('logout_all_devices', { p_token: token })); } catch {}
        }
        get().signOut();
      },

      signOut: () => {
        const { token } = get();
        if (token) { Promise.resolve(supabase.rpc('logout_user', { p_token: token })).catch(() => {}); } // билдер ленивый: без then запрос НЕ уходил
        writeToken(null);
        set({
          user: null, token: null, squad: null, leaderboard: [], weekBoard: [], bans: [], stats: null, sessions: [],
          error: null, syncError: null, lastSyncAt: null,
        });
      },
    }),
    {
      name: 'ege-focus-storage-v2',
      partialize: (s) => ({ user: s.user, squad: s.squad, leaderboard: s.leaderboard, weekBoard: s.weekBoard, stats: s.stats, sessions: s.sessions }),
    },
  ),
);

let flushing = false;
/** Активную (идущую) сессию шлём пачками не меньше этого размера; остальное — сразу. */
const ACTIVE_MIN_DELTA = 60;

export async function flushPendingChunks(force = false): Promise<void> {
  if (flushing) return;
  const { user, token, syncTime } = useStore.getState();
  if (!user || !token) return;
  const tSnap = T.getSnapshot();
  const activeKey = tSnap.sessionKey;
  const holdKey = tSnap.gapSeconds > 0 ? tSnap.sessionKey : null;   // ждём решения пользователя про «серое» время
  reapAbandoned(user.id, activeKey);
  const now = Date.now();
  // Сначала финальные: они закрывают сессии на сервере и освобождают лимит.
  const mine = getPendingFor(user.id)
    .filter((p) => p.sessionKey !== holdKey)
    .filter((p) => force || !p.retryAt || p.retryAt <= now)
    .filter((p) => p.final || p.sessionKey !== activeKey || p.total - p.sent >= ACTIVE_MIN_DELTA || force)
    .sort((a, b) => Number(b.final) - Number(a.final) || a.at - b.at);
  if (mine.length === 0) return;
  flushing = true;
  try {
    for (const p of mine) {
      const ok = await syncTime(p.sessionKey, p.total, p.final);
      // Один «застрявший» элемент больше не блокирует остальные; стоп только при проблемах сети/авторизации.
      if (!ok && (lastFailure === 'network' || lastFailure === 'auth')) break;
    }
  } finally { flushing = false; }
}

if (typeof window !== 'undefined') {
  const kick = () => { if (document.visibilityState === 'visible') flushPendingChunks(); };
  setInterval(kick, 20_000);
  window.addEventListener('online', kick);
  document.addEventListener('visibilitychange', kick);
}