import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Play, Pause, Trophy, Clock, LogOut, Users, Plus, LogIn, Copy, XCircle, BarChart3, Ban, Crown, UserCheck, Trash2, Eye, EyeOff, ShieldCheck } from 'lucide-react';
import { supabase, isSupabaseConfigured } from './lib/supabase';
import { useStore, flushPendingChunks, queuePendingChunk, pendingSecondsFor, pendingSecondsSince } from './store/useStore';
import * as T from './lib/timer';
import { connectLive, disconnectLive, scheduleDisconnect, publishMe, subscribeLive, liveExtra, isFresh, type LivePeer } from './lib/live';
import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { motion, AnimatePresence, useMotionValue, useTransform, animate } from 'framer-motion';
import { useLiquidGlass } from './lib/liquidGlass';

const fmt = (s: number) => {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  return `${h.toString().padStart(2,'0')}:${m.toString().padStart(2,'0')}:${sec.toString().padStart(2,'0')}`;
};
const fmtShort = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h} ч ${m} мин` : `${m} мин`;
};

const pageVariants = {
  initial: { opacity: 0, y: 20 },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, y: -20 }
};

type View = 'timer' | 'leaderboard' | 'stats';
const AUTOSAVE_EVERY = 300;
const POLL_MS = 20_000;
const HEARTBEAT_MS = 15_000;

type TabItem = { id: View; icon: typeof Clock; label: string };

function TabBar({ tabs, view, onChange }: { tabs: TabItem[]; view: View; onChange: (v: View) => void }) {
  const navRef = useRef<HTMLElement>(null);
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const viewRef = useRef(view);
  const restW = useRef(0);
  const first = useRef(true);
  const left = useMotionValue(0);
  const right = useMotionValue(0);
  const width = useTransform([left, right], (v: number[]) => Math.max(v[1] - v[0], 8));
  const scaleY = useTransform(width, (w: number) => Math.min(1.14, Math.max(0.72, (restW.current || w) / w)));

  const measure = (id: string) => {
    const b = btnRefs.current[id];
    return b ? { l: b.offsetLeft, r: b.offsetLeft + b.offsetWidth } : null;
  };

  useLayoutEffect(() => {
    viewRef.current = view;
    const t = measure(view);
    if (!t) return;
    restW.current = t.r - t.l;
    if (first.current) {
      first.current = false;
      left.set(t.l);
      right.set(t.r);
      return;
    }
    const goingRight = t.l > left.get();
    const lead = { type: 'spring', stiffness: 300, damping: 17, mass: 0.9 } as const;
    const lag = { type: 'spring', stiffness: 110, damping: 14, mass: 1.15 } as const;
    const a = animate(left, t.l, goingRight ? lag : lead);
    const b = animate(right, t.r, goingRight ? lead : lag);
    return () => { a.stop(); b.stop(); };
  }, [view]);

  useEffect(() => {
    if (!navRef.current) return;
    const ro = new ResizeObserver(() => {
      const t = measure(viewRef.current);
      if (!t) return;
      restW.current = t.r - t.l;
      left.set(t.l);
      right.set(t.r);
    });
    ro.observe(navRef.current);
    return () => ro.disconnect();
  }, []);

  return (
    <nav ref={navRef} data-liquid-group className="glass tabbar fixed bottom-[max(1.5rem,env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 rounded-full p-1.5 flex gap-1 z-50">
      <motion.div aria-hidden className="glass-raised absolute top-1.5 bottom-1.5 left-0 rounded-full pointer-events-none" style={{ x: left, width, scaleY }} />
      {tabs.map(tab => (
        <button key={tab.id} ref={el => { btnRefs.current[tab.id] = el; }} onClick={() => onChange(tab.id)}
          className={clsx("tabbar-btn relative z-10 flex items-center gap-2 px-5 py-3 rounded-full text-sm font-medium transition-colors", view === tab.id ? 'text-white' : 'text-white/50 hover:text-white/80')}>
          <tab.icon size={18} /> <span className="tabbar-label">{tab.label}</span>
        </button>
      ))}
    </nav>
  );
}
// Дни текущей недели (Пн–Вс), независимо от того, какой сегодня день
// Дни текущей недели (СТРОГО Пн–Вс)
function currentWeekDays(): string[] {
  const out: string[] = [];
  const now = new Date();
  
  // getDay(): 0=Вс, 1=Пн, ..., 6=Сб
  // Нам нужно найти дату ПОНЕДЕЛЬНИКА этой недели.
  // Если сегодня Вс (0), то понедельник был 6 дней назад.
  // Если сегодня Пн (1), то понедельник сегодня (0 дней назад).
  // Если сегодня Вт (2), то понедельник был 1 день назад.
  
  const day = now.getDay();
  const diffToMonday = day === 0 ? -6 : 1 - day;
  
  const monday = new Date(now);
  monday.setDate(now.getDate() + diffToMonday);
  // Обнуляем время, чтобы не было сдвигов из-за часовых поясов при формировании строки
  monday.setHours(0, 0, 0, 0);

  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    // Форматируем в YYYY-MM-DD вручную, чтобы избежать сдвига UTC в toISOString
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const dayNum = String(d.getDate()).padStart(2, '0');
    out.push(`${year}-${month}-${dayNum}`);
  }
  return out;
}

const DAY_LABELS = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];

export default function App() {
  const {
    user, token, squad, leaderboard, weekBoard, bans, stats, sessions, isLoading, isRefreshing, error, syncError, lastSyncAt,
    registerByUsername, loginByUsername, createSquad, joinSquad, leaveSquad, syncTime,
    fetchLeaderboard, fetchWeekLeaderboard, fetchStats, fetchSessions, deleteSession, fetchBans, banMember, unbanMember, signOut, logoutEverywhere
  } = useStore();

  useLiquidGlass();

  const [view, setView] = useState<View>('timer');
  const [squadTab, setSquadTab] = useState<'focus' | 'time'>('focus');
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [squadCode, setSquadCode] = useState('');
  const [newSquadName, setNewSquadName] = useState('');
  const [showCopyTooltip, setShowCopyTooltip] = useState(false);
  const [snap, setSnap] = useState<T.TimerSnapshot>(T.getSnapshot());
  const [now, setNow] = useState(() => Date.now());
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => T.subscribe(setSnap), []);

  // КАЖДУЮ СЕКУНДУ: полное время пишется в localStorage и в очередь сессий.
  useEffect(() => {
    const beat = () => {
      T.tick();
      const s = T.getSnapshot();
      const uid = useStore.getState().user?.id;
      if (uid && s.sessionKey) queuePendingChunk(uid, s.sessionKey, T.elapsedSeconds(s), false);
      setNow(Date.now());
    };
    beat();
    const id = window.setInterval(beat, 1000);
    const wake = () => beat();
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
    };
  }, []);

  const seconds = Math.floor(T.elapsedSeconds(snap));
  const isRunning = snap.isRunning;
  const isAdmin = !!(user && squad && squad.created_by === user.id);

  // Единственный источник «неподтверждённого» времени — очередь (total - sent).
  const unsynced = user ? pendingSecondsFor(user.id) : 0;
  // Старые неотправленные сессии (прошлых дней) больше не выдаются за «сегодня».
  const dayStart = (() => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); })();
  const unsyncedToday = user ? pendingSecondsSince(user.id, dayStart) : 0;
  const unsyncedWeek = user ? pendingSecondsSince(user.id, dayStart - 6 * 86_400_000) : 0;
  const shownToday = (stats?.today_seconds ?? 0) + unsyncedToday;
  const shownTotal = (stats?.total_seconds ?? 0) + unsynced;   // было max(..., localTotal) + unsynced → двойной счёт
  const shownWeek = (stats?.week_seconds ?? 0) + unsyncedWeek;

  const [peers, setPeers] = useState<Record<string, LivePeer>>({});
  useEffect(() => subscribeLive(setPeers), []);

  useEffect(() => {
    if (!user?.squad_id || !user.id) { disconnectLive(); return; }
    connectLive(user.squad_id, user.id, isSupabaseConfigured ? supabase : null);
    return () => { scheduleDisconnect(); };
  }, [user?.squad_id, user?.id]);

  // Публикуем только факт состояния (идёт / не идёт + секунды, которых ещё нет на сервере).
  // Раньше публиковали каждую секунду (из-за snap.updatedAt) — упирались в лимиты Realtime.
  const broadcast = useCallback(() => {
    if (!user) return;
    publishMe({
      userId: user.id,
      name: user.name,
      isRunning: T.getSnapshot().isRunning,
      pendingSeconds: pendingSecondsSince(user.id, (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })()),
    });
  }, [user?.id, user?.name]);

  // lastSyncAt меняется после подтверждения сервером → пиры узнают, что секунды уже в базе.
  useEffect(() => { broadcast(); }, [snap.isRunning, snap.sessionKey, lastSyncAt, broadcast]);

  // Если у пира изменилось состояние (остановился / отправил время / появился новый) — быстро обновляем сквад.
  const prevPeers = useRef<Record<string, { running: boolean; pending: number }>>({});
  const refetchTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    const prev = prevPeers.current;
    const next: Record<string, { running: boolean; pending: number }> = {};
    const known = new Set(useStore.getState().leaderboard.map((e) => e.id));
    let changed = false;
    for (const p of Object.values(peers)) {
      if (p.userId === user?.id) continue;
      next[p.userId] = { running: p.isRunning, pending: p.pendingSeconds };
      const o = prev[p.userId];
      if (!o && !known.has(p.userId)) changed = true;
      else if (o && ((o.running && !p.isRunning) || p.pendingSeconds + 2 < o.pending)) changed = true;
    }
    prevPeers.current = next;
    if (!changed) return;
    window.clearTimeout(refetchTimer.current);
    refetchTimer.current = window.setTimeout(() => {
      useStore.getState().fetchLeaderboard();
      useStore.getState().fetchWeekLeaderboard();
    }, 1500);
  }, [peers, user?.id]);
  useEffect(() => () => window.clearTimeout(refetchTimer.current), []);

  useEffect(() => {
    if (!user?.squad_id) return;
    const id = window.setInterval(() => broadcast(), HEARTBEAT_MS);
    return () => clearInterval(id);
  }, [user?.squad_id, broadcast]);

  const commitAndSend = useCallback((final = false): Promise<boolean> => {
    if (!user) return Promise.resolve(false);
    T.tick();
    const st = T.capture(final);
    if (!st) return Promise.resolve(false);
    queuePendingChunk(user.id, st.sessionKey, st.total, st.final);
    return syncTime(st.sessionKey, st.total, st.final);
  }, [user?.id, syncTime]);

  // Автосохранение: не чаще раза в минуту (раньше срабатывало КАЖДУЮ секунду при неудаче → шквал 400-х)
  const lastAutosave = useRef(0);
  useEffect(() => {
    if (!user || !isRunning || unsynced < AUTOSAVE_EVERY) return;
    if (Date.now() - lastAutosave.current < 60_000) return;
    lastAutosave.current = Date.now();
    commitAndSend(false);
  }, [unsynced, isRunning, user?.id]);

  // Таймер был остановлен автоматически (страница была мертва): закрываем сессию и объясняем почему.
  // Страница была мертва при запущенном таймере. Достоверную часть сохраняем сразу,
  // а «серую» (пока страницы не было) засчитываем только по решению пользователя — ничего не теряется и не берётся из воздуха.
  const gapPrompt = snap.autoStopped && !snap.isRunning && snap.gapSeconds >= 60
    ? { kept: Math.floor(T.elapsedSeconds(snap)), gap: snap.gapSeconds } : null;
  useEffect(() => {
    if (!snap.autoStopped || snap.isRunning || !user) return;
    const kept = Math.floor(T.elapsedSeconds(snap));
    // Пока вопрос не отвечен — ничего не отправляем: промежуточная отправка сдвигала на сервере last_chunk_at,
    // и последующие «29 минут» упирались в лимит «реальное время с последней отправки» → засчитывалась 1 минута.
    if (snap.gapSeconds >= 60) return;
    if (kept < 1) { T.discard(); return; }
    commitAndSend(true);
  }, [snap.autoStopped, snap.isRunning, user?.id]);

  useEffect(() => {
    T.touchAlive();
    const id = window.setInterval(() => T.touchAlive(), 10_000);
    const onVis = () => { if (document.visibilityState === 'visible') T.reconcile(); else T.touchAlive(true); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVis); };
  }, []);

  useEffect(() => {
    if (!user || !token) return;
    flushPendingChunks();
    if (user.squad_id) fetchLeaderboard();
    fetchStats();
  }, [user?.id, user?.squad_id, token]);

  useEffect(() => {
    if (!user) return;
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      if (view === 'leaderboard') { fetchLeaderboard(); fetchWeekLeaderboard(); if (isAdmin) fetchBans(); }
      if (view === 'stats') { fetchStats(); fetchSessions(); }
    };
    tick();
    const id = window.setInterval(tick, POLL_MS);
    const onVis = () => { if (document.visibilityState === 'visible') tick(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVis); };
  }, [view, user?.id, user?.squad_id, isAdmin, fetchLeaderboard, fetchWeekLeaderboard, fetchBans, fetchStats, fetchSessions]);

  // Уход со страницы: только локальная фиксация, без сети
  useEffect(() => {
    if (!user) return;
    const persistOnly = () => {
      T.tick();
      const s = T.getSnapshot();
      if (s.sessionKey) queuePendingChunk(user.id, s.sessionKey, T.elapsedSeconds(s), false);
    };
    const onVis = () => { if (document.visibilityState === 'hidden') persistOnly(); };
    window.addEventListener('pagehide', persistOnly);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('pagehide', persistOnly);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [user?.id]);

  // Возврат на вкладку — мгновенная досылка
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') flushPendingChunks(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  const handleToggle = () => {
    if (gapPrompt) return;   // сначала решение по «пропавшему» времени
    if (isRunning) {
      T.halt();
      commitAndSend(true);
    } else {
      T.start();
    }
    broadcast();
  };

  const handleSignOut = async () => {
    if (gapPrompt) return;   // сначала решение по «пропавшему» времени, иначе оно потеряется
    if (user && T.getSnapshot().sessionKey) {
      T.halt();
      const done = commitAndSend(true);
      await Promise.race([done, new Promise((r) => setTimeout(r, 4000))]);
    }
    signOut();
  };

  const submitAuth = () => {
    if (authMode === 'register') registerByUsername(username, displayName, password);
    else loginByUsername(username, password);
  };

  const liveBoard = useMemo(() => {
    const rows = leaderboard.map((entry) => {
      const peer = peers[entry.id];
      const fresh = !!peer && isFresh(peer, now);
      const mine = entry.id === user?.id;
      const running = mine ? isRunning : fresh && peer!.isRunning;
      const extra = mine ? unsyncedToday : fresh ? Math.floor(liveExtra(peer, now)) : 0;
      return { ...entry, live: running, shown: entry.total_seconds + extra, extra };
    });
    return rows.sort((a, b) => b.shown - a.shown);
  }, [leaderboard, peers, now, unsyncedToday, isRunning, user?.id]);

  const focusingCount = liveBoard.filter(r => r.live).length;
  const squadToday = useMemo(() => weekBoard.reduce((a, e) => a + e.today_seconds, 0), [weekBoard]);
  const squadWeek = useMemo(() => weekBoard.reduce((a, e) => a + e.week_seconds, 0), [weekBoard]);
  const dayKey = new Date(now).toDateString();
  const days7 = useMemo(() => currentWeekDays(), [dayKey]);

  if (!user || !token) {
    const canSubmit = authMode === 'register'
      ? username.trim().length >= 3 && displayName.trim().length >= 1 && password.length >= 8
      : username.trim().length >= 3 && password.length >= 1;
    return (
      <div className="app-shell min-h-dvh flex items-center justify-center p-6">
        <motion.div initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} className="glass w-full max-w-sm space-y-6 p-8 rounded-[2rem]">
          <div className="text-center space-y-2">
            <h1 className="text-2xl font-semibold">ЕГЭ Фокус</h1>
            <p className="text-white/55 text-sm flex items-center justify-center gap-1.5">
              <ShieldCheck size={14} className="text-emerald-300/80" />
              {authMode === 'register' ? 'Создай аккаунт с паролем' : 'Войди в свой аккаунт'}
            </p>
          </div>
          <div className="glass-inset rounded-full p-1 flex">
            {(['login', 'register'] as const).map(m => (
              <button key={m} onClick={() => { setAuthMode(m); }}
                className={clsx("flex-1 py-2 rounded-full text-sm font-medium transition-colors", authMode === m ? 'glass-raised text-white' : 'text-white/45 hover:text-white/70')}>
                {m === 'login' ? 'Вход' : 'Регистрация'}
              </button>
            ))}
          </div>
          <div className="space-y-3">
            <input value={username} onChange={e => setUsername(e.target.value)} placeholder="@durov" autoComplete="username" className="glass-input font-mono" />
            {authMode === 'register' && (
              <input value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder="Как тебя зовут?" autoComplete="name" className="glass-input" />
            )}
            <div className="relative">
              <input value={password} onChange={e => setPassword(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && canSubmit && !isLoading) submitAuth(); }}
                type={showPassword ? 'text' : 'password'}
                placeholder={authMode === 'register' ? 'Пароль (минимум 8 символов)' : 'Пароль'}
                autoComplete={authMode === 'register' ? 'new-password' : 'current-password'}
                className="glass-input w-full pr-11" />
              <button type="button" onClick={() => setShowPassword(v => !v)} tabIndex={-1}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-white/40 hover:text-white/70 transition-colors"
                title={showPassword ? 'Скрыть пароль' : 'Показать пароль'}>
                {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
            {authMode === 'register' && (
              <p className="text-[11px] text-white/40 leading-snug px-1">
                Пароль защищает твой ник и статистику: без него никто не сможет войти под твоим именем или испортить время. Запомни его — восстановления пока нет.
              </p>
            )}
            {error && <p className="msg-error">{error}</p>}
            <button onClick={submitAuth} disabled={isLoading || !canSubmit}
              className="btn-primary w-full py-3 rounded-2xl active:scale-[0.98] transition-transform disabled:opacity-50">
              {isLoading ? 'Секунду…' : authMode === 'register' ? 'Создать аккаунт' : 'Войти'}
            </button>
          </div>
        </motion.div>
      </div>
    );
  }

  if (!squad) {
    return (
      <div className="app-shell min-h-dvh flex items-center justify-center p-6">
        <div className="glass w-full max-w-sm space-y-5 p-6 rounded-[2rem]">
          <div className="text-center space-y-2">
            <h2 className="text-xl font-semibold">Привет, {user.name}!</h2>
            <p className="text-white/55 text-sm">Создай свой сквад или вступи в чужой</p>
          </div>
          {error && <p className="msg-error">{error}</p>}
          <div className="glass-row p-4 space-y-3">
            <label className="text-xs font-medium text-white/50">Создать новый сквад</label>
            <div className="flex gap-2">
              <input value={newSquadName} onChange={e => setNewSquadName(e.target.value)} placeholder="Название (например, 11А)" className="glass-input flex-1 !py-2 text-sm" />
              <button onClick={() => createSquad(newSquadName)} className="btn-primary p-2.5 rounded-xl"><Plus size={20} /></button>
            </div>
          </div>
          <p className="text-center text-white/30 text-xs">или</p>
          <div className="glass-row p-4 space-y-3">
            <label className="text-xs font-medium text-white/50">Вступить по коду</label>
            <div className="flex gap-2">
              <input value={squadCode} onChange={e => setSquadCode(e.target.value.toUpperCase())} placeholder="X7K9" className="glass-input flex-1 !py-2 text-sm font-mono uppercase tracking-widest" />
              <button onClick={() => joinSquad(squadCode)} className="glass-raised p-2.5 rounded-xl"><LogIn size={20} /></button>
            </div>
          </div>
          <button onClick={handleSignOut} className="w-full text-white/40 text-xs hover:text-white/70 py-1 transition-colors">Выйти из аккаунта</button>
        </div>
      </div>
    );
  }

  const tabs: TabItem[] = [
    { id: 'timer', icon: Clock, label: 'Таймер' },
    { id: 'leaderboard', icon: Trophy, label: 'Сквад' },
    { id: 'stats', icon: BarChart3, label: 'Профиль' },
  ];

  return (
    <div className="app-shell min-h-dvh text-white flex flex-col items-center p-4 sm:p-6 pb-32 selection:bg-indigo-100">
      <motion.header initial={{ y: -20, opacity: 0 }} animate={{ y: 0, opacity: 1 }} className="app-header w-full max-w-md flex justify-between items-center gap-3 pt-2 z-10">
        <div className="flex items-center gap-3 min-w-0">
          <div className={twMerge("w-10 h-10 shrink-0 rounded-full flex items-center justify-center text-sm font-bold text-stone-800 ring-1 ring-white/40", user.avatar_color)}>
            {user.name.charAt(0)}
          </div>
          <div className="flex flex-col min-w-0">
            <span className="font-semibold text-base leading-tight truncate">{user.name}</span>
            <span className="text-[11px] text-white/50 leading-tight truncate">@{user.username}</span>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {isRunning && (
            <span className="glass-raised hidden sm:flex items-center gap-2 px-3 py-1.5 rounded-full text-xs tabular-nums">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-300 shadow-[0_0_10px_rgba(110,220,170,0.9)]" />
              {fmt(seconds)}
            </span>
          )}
          <button onClick={handleSignOut} className="glass-raised p-2.5 rounded-full active:scale-90 transition-transform" title="Выйти">
            <LogOut size={18} />
          </button>
        </div>
      </motion.header>

      <div className="w-full max-w-md mt-4 mb-2 shrink-0">
        <div className="glass rounded-3xl p-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="glass-inset p-2.5 rounded-xl text-[#a9b8ff] shrink-0"><Users size={20} /></div>
            <div className="min-w-0">
              <p className="text-xs text-white/50">Твой сквад</p>
              <p className="font-semibold flex items-center gap-1 truncate">
                {squad.name}
                {isAdmin && <Crown size={14} className="text-amber-300 shrink-0" />}
              </p>
            </div>
          </div>
          <div className="flex flex-col items-end gap-1 relative shrink-0">
            <button
              onClick={() => {
                navigator.clipboard?.writeText(squad.invite_code);
                setShowCopyTooltip(true);
                setTimeout(() => setShowCopyTooltip(false), 2000);
              }}
              className="glass-raised flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-mono font-bold"
            >
              {squad.invite_code}
              <Copy size={12} />
            </button>
            {showCopyTooltip && (
              <motion.div initial={{ opacity: 0, y: 5 }} animate={{ opacity: 1, y: 0 }} className="glass-raised absolute -bottom-9 right-0 text-[11px] px-2.5 py-1 rounded-lg whitespace-nowrap z-20">
                Скопировано!
              </motion.div>
            )}
          </div>
        </div>
        <button
          onClick={() => { if (window.confirm('Ты точно хочешь покинуть этот сквад?')) leaveSquad(); }}
          className="mt-2 w-full py-2 text-xs text-rose-300/80 font-medium hover:bg-rose-400/10 rounded-xl transition-colors flex items-center justify-center gap-2"
        >
          <XCircle size={14} /> Покинуть сквад
        </button>
      </div>

      {gapPrompt && (
        <div className="msg-note w-full max-w-md mb-2 flex flex-col gap-2">
          <span>
            Таймер шёл, пока приложение было закрыто или «спало»: {fmtShort(gapPrompt.gap)}. Достоверно засчитано {fmtShort(gapPrompt.kept)}.
            Ты занимался всё это время?
          </span>
          <div className="flex gap-2">
            <button onClick={() => { T.acceptGap(); commitAndSend(true); }} className="glass-raised px-3 py-1.5 rounded-lg text-[12px]">Да, засчитать {fmtShort(gapPrompt.gap)}</button>
            <button onClick={() => { T.dismissGap(); commitAndSend(true); }} className="glass-raised px-3 py-1.5 rounded-lg text-[12px]">Нет</button>
          </div>
        </div>
      )}

      {notice && (
        <div className="msg-note w-full max-w-md mb-2 flex items-center justify-between gap-3">
          <span>{notice}</span>
          <button onClick={() => setNotice(null)} className="glass-raised px-2.5 py-1 rounded-lg text-[11px] shrink-0">ОК</button>
        </div>
      )}

      {syncError && (
        <div className="msg-note w-full max-w-md mb-2 flex items-center justify-between gap-3">
          <span>{syncError}</span>
          <button onClick={() => { flushPendingChunks(true); fetchLeaderboard(); }} className="glass-raised px-2.5 py-1 rounded-lg text-[11px] shrink-0">Повторить</button>
        </div>
      )}

      <main className="app-main w-full max-w-md flex-1 flex flex-col">
        <AnimatePresence mode="wait">
          {view === 'timer' && (
            <motion.div key="timer" variants={pageVariants} initial="initial" animate="animate" exit="exit" className="w-full flex-1 flex flex-col items-center justify-center py-4">
              <div className="glass timer-card w-full rounded-[2.5rem] px-5 sm:px-6 py-8 sm:py-10 flex flex-col items-center">
                <motion.div animate={{ scale: isRunning ? [1, 1.02, 1] : 1 }} transition={{ repeat: Infinity, duration: 2 }} className={clsx("digits timer-digits", isRunning && 'digits-live')}>
                  {fmt(seconds)}
                </motion.div>
                <p className="text-center text-white/45 mt-4 mb-8 text-sm">{isRunning ? 'Фокус активен' : 'Нажми старт'}</p>
                <div className="glass-inset rounded-full p-2 flex items-center justify-center">
                  <motion.button whileTap={{ scale: 0.92 }} onClick={handleToggle} className={clsx("p-8 rounded-full flex items-center justify-center", isRunning ? 'glass-raised' : 'btn-primary')} title={isRunning ? 'Стоп и сохранить' : 'Старт'}>
                    <AnimatePresence mode="wait">
                      <motion.div key={isRunning ? 'stop' : 'play'} initial={{ opacity: 0, scale: 0.5, rotate: -90 }} animate={{ opacity: 1, scale: 1, rotate: 0 }} exit={{ opacity: 0, scale: 0.5, rotate: 90 }} transition={{ duration: 0.2 }}>
                        {isRunning ? <Pause size={32} fill="currentColor" /> : <Play size={32} fill="currentColor" className="ml-1" />}
                      </motion.div>
                    </AnimatePresence>
                  </motion.button>
                </div>
                {focusingCount > 0 && (
                  <button onClick={() => setView('leaderboard')} className="mt-6 text-xs text-white/45 hover:text-white/75 transition-colors">
                    Сейчас в фокусе: {focusingCount}
                  </button>
                )}
              </div>
            </motion.div>
          )}

          {view === 'leaderboard' && (
            <motion.div key="leaderboard" variants={pageVariants} initial="initial" animate="animate" exit="exit" className="w-full py-4">
              <h2 className="text-lg font-semibold mb-1 px-1 flex items-center gap-2"><Trophy size={20} className="text-amber-300 shrink-0" /> <span className="truncate">Сквад: {squad.name}</span></h2>
              <p className="text-xs text-white/45 px-1 mb-4">
                {lastSyncAt ? `обновлено ${new Date(lastSyncAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}` : 'Загружаем…'}
              </p>

              <div className="glass rounded-3xl p-4 mb-3 flex items-stretch gap-3">
                <div className="flex-1 text-center min-w-0">
                  <p className="text-[11px] text-white/45 mb-1">Сквад сегодня</p>
                  <p className="text-base font-semibold tabular-nums">{fmtShort(squadToday)}</p>
                </div>
                <div className="w-px bg-white/10 shrink-0" />
                <div className="flex-1 text-center min-w-0">
                  <p className="text-[11px] text-white/45 mb-1">Сквад за 7 дней</p>
                  <p className="text-base font-semibold tabular-nums text-[#a9b8ff]">{fmtShort(squadWeek)}</p>
                </div>
              </div>

              <div className="glass-inset rounded-full p-1 flex mb-4">
                {([['focus', 'Регулярность'], ['time', 'Время сегодня']] as const).map(([id, label]) => (
                  <button key={id} onClick={() => setSquadTab(id)}
                    className={clsx("flex-1 py-2 rounded-full text-sm font-medium transition-colors", squadTab === id ? 'glass-raised text-white' : 'text-white/45 hover:text-white/70')}>
                    {label}
                  </button>
                ))}
              </div>

              {isAdmin && (
                <p className="msg-note mb-4 flex items-center gap-2">
                  <Crown size={14} className="shrink-0" /> Ты админ сквада: нажми «Бан» рядом с участником, чтобы исключить его. Разбанить можно внизу.
                </p>
              )}
              {error && <p className="msg-error mb-3">{error}</p>}

              {squadTab === 'focus' ? (
                <>
                  <p className="text-[11px] text-white/40 px-1 mb-3 leading-snug">
                    Коэффициент успеваемости (0–100) за последние 7 дней (скользящее окно): важнее заниматься понемногу каждый день, чем один раз много. День засчитывается от 20 минут.
                  </p>
                  {weekBoard.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-12 text-white/40">
                      <Users size={48} className="mb-4 opacity-30" />
                      <p className="text-sm">{isRefreshing ? 'Загружаем участников…' : 'Пока нет данных за неделю'}</p>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {weekBoard.map((entry, i) => {
                        const mine = entry.id === user.id;
                        const score = Math.max(0, Math.min(100, entry.focus_score));
                        const activeSet = new Set(entry.active_dates);
                        return (
                          <motion.div layout key={entry.id} initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: Math.min(i * 0.05, 0.3) }} className={clsx("glass-row p-4", mine && 'glass-row-me')}>
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-3 min-w-0">
                                <span className={clsx("text-sm w-5 shrink-0 tabular-nums", i < 3 ? 'text-amber-300 font-bold' : 'text-white/30')}>{i + 1}</span>
                                <div className={twMerge("w-9 h-9 rounded-full flex items-center justify-center text-xs font-bold text-stone-800 ring-1 ring-white/40 shrink-0", entry.avatar_color)}>{entry.name.charAt(0)}</div>
                                <div className="min-w-0">
                                  <span className="font-medium text-sm truncate flex items-center gap-1">
                                    {entry.name}
                                    {entry.id === squad.created_by && <Crown size={12} className="text-amber-300 shrink-0" />}
                                  </span>
                                  <span className="block text-[10px] text-white/40 tabular-nums truncate">
                                    {fmtShort(entry.week_seconds)} · ср. сессия {entry.sessions_count > 0 ? fmtShort(Math.round(entry.week_seconds / entry.sessions_count)) : '—'}
                                  </span>
                                </div>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <div className="text-right">
                                  <span className={clsx("text-lg font-bold tabular-nums block leading-none", score >= 70 ? 'text-emerald-200' : score >= 35 ? 'text-amber-200' : 'text-white/60')}>{Math.round(score)}</span>
                                  <span className="text-[9px] text-white/35 uppercase tracking-wide">КУ</span>
                                </div>
                                {isAdmin && !mine && (
                                  <button
                                    onClick={() => { if (window.confirm(`Забанить ${entry.name} в скваде?`)) banMember(entry.id); }}
                                    className="btn-danger flex items-center gap-1 px-2 py-1 text-xs font-medium rounded-lg"
                                  >
                                    <Ban size={14} /> Бан
                                  </button>
                                )}
                              </div>
                            </div>
                            {/* Неделя: 7 точек по реальным дням (пн–вс), пропуски видны */}
                            <div className="mt-3 flex items-center gap-3">
                              <div className="flex gap-1.5 shrink-0" title={`${entry.active_days} из 7 дней`}>
                                {days7.map((d) => {
  const active = activeSet.has(d);
  const isFuture = new Date(d + 'T23:59:59') > new Date(); // День еще не наступил/не закончился
  const dow = new Date(d + 'T12:00:00').getDay();
  const label = DAY_LABELS[(dow + 6) % 7];
  return (
    <div key={d} className="flex flex-col items-center gap-1" title={`${d} (${label})`}>
      <span className={clsx(
        "w-2 h-2 rounded-full transition-colors", 
        active ? 'bg-emerald-300 shadow-[0_0_6px_rgba(110,220,170,0.7)]' : 
        isFuture ? 'bg-white/5' : 'bg-white/15' // Будущие дни почти невидимы
      )} />
      <span className={clsx("text-[8px]", isFuture ? 'text-white/15' : 'text-white/30')}>{label}</span>
    </div>
  );
})}
                              </div>
                              <div className="flex-1 h-1.5 rounded-full bg-white/10 overflow-hidden">
                                <motion.div initial={{ width: 0 }} animate={{ width: `${score}%` }} transition={{ duration: 0.6, ease: 'easeOut' }}
                                  className={clsx("h-full rounded-full", score >= 70 ? 'bg-emerald-300/80' : score >= 35 ? 'bg-amber-300/70' : 'bg-white/25')} />
                              </div>
                              <span className="text-[10px] text-white/40 tabular-nums shrink-0">{entry.active_days}/7 дн.</span>
                            </div>
                          </motion.div>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : leaderboard.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-white/40">
                  <Users size={48} className="mb-4 opacity-30" />
                  <p className="text-sm">{isRefreshing ? 'Загружаем участников…' : 'В скваде пока никого нет'}</p>
                </div>
              ) : (
                <div className="space-y-3">
                  {liveBoard.map((entry, i) => (
                    <motion.div layout key={entry.id} initial={{ opacity: 0, x: -20 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: Math.min(i * 0.05, 0.3) }} className={clsx("glass-row flex items-center justify-between gap-2 p-4", entry.id === user.id && 'glass-row-me')}>
                      <div className="flex items-center gap-3 min-w-0">
                        <span className={clsx("text-sm w-5 shrink-0 tabular-nums", i < 3 ? 'text-amber-300 font-bold' : 'text-white/30')}>{i + 1}</span>
                        <div className="relative shrink-0">
                          <div className={twMerge("w-9 h-9 rounded-full flex items-center justify-center text-xs font-bold text-stone-800 ring-1 ring-white/40", entry.avatar_color)}>{entry.name.charAt(0)}</div>
                          {entry.live && <span className="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-emerald-300 ring-2 ring-black/40 shadow-[0_0_10px_rgba(110,220,170,0.9)]" />}
                        </div>
                        <div className="min-w-0">
                          <span className="font-medium text-sm truncate flex items-center gap-1">
                            {entry.name}
                            {entry.id === squad.created_by && <Crown size={12} className="text-amber-300 shrink-0" />}
                          </span>
                          {entry.live && <span className="block text-[10px] text-emerald-200/80">в фокусе сейчас</span>}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <div className="text-right">
                          <span className={clsx("text-sm font-medium tabular-nums block", entry.live ? 'text-emerald-200' : 'text-white/75')}>{fmt(entry.shown)}</span>
                          {entry.extra > 0 && <span className="block text-[10px] text-white/40 tabular-nums">+{fmt(entry.extra)} сейчас</span>}
                        </div>
                        {isAdmin && entry.id !== user.id && (
                          <button
                            onClick={() => { if (window.confirm(`Забанить ${entry.name} в скваде?`)) banMember(entry.id); }}
                            className="btn-danger flex items-center gap-1 px-2 py-1 text-xs font-medium rounded-lg"
                          >
                            <Ban size={14} /> Бан
                          </button>
                        )}
                      </div>
                    </motion.div>
                  ))}
                </div>
              )}
              {isAdmin && (
                <div className="mt-8">
                  <h3 className="text-sm font-medium text-white/50 mb-3 px-1">Забаненные</h3>
                  <div className="space-y-2">
                    {bans.length === 0 && <p className="text-xs text-white/40 px-1">Пока никого</p>}
                    {bans.map(b => (
                      <div key={b.id} className="glass-row flex items-center justify-between gap-2 p-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className={twMerge("w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold text-stone-800 shrink-0 ring-1 ring-white/40", b.avatar_color)}>{b.name.charAt(0)}</div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium truncate">{b.name}</p>
                            <p className="text-[11px] text-white/45 truncate">@{b.username}</p>
                          </div>
                        </div>
                        <button onClick={() => unbanMember(b.id)} className="btn-ok flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-lg shrink-0">
                          <UserCheck size={14} /> Разбанить
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </motion.div>
          )}

          {view === 'stats' && (
            <motion.div key="stats" variants={pageVariants} initial="initial" animate="animate" exit="exit" className="w-full py-4">
              <h2 className="text-lg font-semibold mb-1 px-1 flex items-center gap-2"><BarChart3 size={20} className="text-[#a9b8ff] shrink-0" /> Моя статистика</h2>
              <p className="text-xs text-white/45 px-1 mb-4">Не зависит от сквада: сохраняется, даже если ты выйдешь или сменишь сквад</p>
              <div className="glass rounded-3xl p-6 mb-3 text-center">
                <p className="text-sm text-white/50 mb-2">Сегодня</p>
                <p className="digits digits-live stats-digits">{fmt(shownToday)}</p>
                {isRunning && <p className="text-[11px] text-emerald-200/80 mt-2">+ текущая сессия в реальном времени</p>}
              </div>
              <div className="grid grid-cols-3 gap-2 sm:gap-3">
                {[
                  { label: 'За всё время', value: fmtShort(shownTotal) },
                  { label: '7 дней', value: fmtShort(shownWeek) },
                  { label: 'Сессий', value: String(stats?.sessions_count ?? 0) },
                ].map(c => (
                  <div key={c.label} className="glass-row p-3 sm:p-4 text-center min-w-0">
                    <p className="text-[11px] text-white/45 mb-1">{c.label}</p>
                    <p className="text-sm font-semibold break-words">{c.value}</p>
                  </div>
                ))}
              </div>
              <h3 className="text-sm font-medium text-white/50 mt-6 mb-3 px-1">Последние сессии</h3>
              {sessions.length === 0 ? (
                <p className="text-xs text-white/40 px-1">Пока нет сохранённых сессий</p>
              ) : (
                <div className="space-y-2">
                  {sessions.map(s => (
                    <div key={s.id} className="glass-row flex items-center justify-between gap-2 p-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium tabular-nums">{fmt(s.duration_seconds)}</p>
                        <p className="text-[11px] text-white/45 truncate">
                          {new Date(s.created_at).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                        </p>
                      </div>
                      <button
                        onClick={() => { if (window.confirm('Удалить эту сессию? Время вычтется из статистики.')) deleteSession(s.id); }}
                        className="p-2 shrink-0 text-white/35 hover:text-rose-300 hover:bg-rose-400/10 rounded-lg transition-colors"
                        title="Удалить сессию"
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="mt-8 glass-row p-4">
                <h3 className="text-sm font-medium text-white/60 mb-2 flex items-center gap-2">
                  <ShieldCheck size={16} className="text-emerald-300/80" /> Безопасность
                </h3>
                <p className="text-[11px] text-white/40 mb-3 leading-snug">
                  Если подозреваешь, что кто-то получил доступ к аккаунту — выйди на всех устройствах. Все сессии входа будут сброшены.
                </p>
                <button
                  onClick={() => { if (window.confirm('Выйти на всех устройствах? Потребуется войти заново.')) logoutEverywhere(); }}
                  className="btn-danger w-full py-2.5 rounded-xl text-sm font-medium"
                >
                  Выйти на всех устройствах
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      <TabBar tabs={tabs} view={view} onChange={setView} />
    </div>
  );
}