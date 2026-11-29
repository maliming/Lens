import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Play, Copy, FolderOpen, Star, GitBranch, FileText, SlidersHorizontal, Check, Code2, Search, X, Info, RefreshCw, ChevronUp, ChevronDown, TerminalSquare } from 'lucide-react';
import { cn } from '../lib/utils';
import { cleanDisplayText, fmtBytes, fmtTime, fmtDate, fmtTokens, shortCwd, visibleMessageCount } from '../lib/format';
import { meaningfulBranch, resolveSessionTitle } from '../lib/sessionTitle';
import { useTranslation } from '../lib/I18nProvider';
import type { MessageItem, SessionMeta, SessionSubagents } from '../types';
import { Message } from './Message';
import { UnlinkedSubagents } from './SubagentTranscript';
import { TerminalPanel } from './TerminalPanel';
import {
  closeTerminals, getTerminal, isTerminalMaximized, openTerminal, refreshOrphans,
  sessionKeyOf, setTerminalMaximized, shouldWarnBeforeOpening, subscribeTerminals,
  terminalsSignature,
} from '../lib/terminals';
import { TerminalLimitModal } from './TerminalLimitModal';
import { getSource } from '../lib/sources';
import { linkSubagents, linkedFor, messageHasLinkedSubagent, linkedMatchesQuery, taskAgentMatches, workflowRunMatches } from '../lib/subagents';
import { useDisplayPrefs, type DisplayPrefs } from '../lib/displayPrefs';
import { useAppPrefs } from '../lib/appPrefs';
import { useSystemCapabilities } from '../lib/systemCapabilities';
import { showError } from '../lib/errorToast';
import { useTrailingInset } from '../lib/trailingInset';
import { Button, Surface, TextInput, useSkinClass } from '../ui';

// Initial render is sized to comfortably fill a default-sized viewport in
// one shot. The auto-fill loop below is still there as a safety net for
// tiny windows or pathologically short turns, but at this floor most
// sessions skip it entirely (so the user sees a single stable paint with
// no perceptible auto-fill bump). 16 covers a 1044px window at typical
// message density (~3-4 turns/screen × 4 screens of scroll buffer).
const INITIAL_VISIBLE = 16;

// Where the reader was, per session, for as long as the app is running.
//
// Switching sessions clears `messages` and refetches, which resets the lazy
// window to INITIAL_VISIBLE and re-pins the viewport to the newest turn. That's
// right the first time a session is opened and wrong every time after: someone
// reading halfway up a long session, who clicks another session to check
// something and comes back, lands at the bottom with the turns they were
// reading no longer even rendered.
//
// Both numbers have to be remembered, not just the offset. `scrollTop` alone
// restores nothing — the window is back to 16 turns, so the position the reader
// left is past the end of the content.
//
// Module scope rather than state or storage: it must outlive the component
// (which is why the reset happens at all) but not the process. A scroll offset
// recorded against turn counts is meaningless once the session has grown, and
// re-opening the app on a stale offset would be worse than starting fresh.
const SCROLL_MEMORY_MAX = 64;
const scrollMemory = new Map<string, { top: number; visibleCount: number }>();

function rememberScroll(key: string, top: number, visibleCount: number) {
  // Delete-then-set keeps insertion order meaningful, so the first key is
  // genuinely the least recently touched one to evict.
  scrollMemory.delete(key);
  scrollMemory.set(key, { top, visibleCount });
  if (scrollMemory.size > SCROLL_MEMORY_MAX) {
    const oldest = scrollMemory.keys().next();
    if (!oldest.done) scrollMemory.delete(oldest.value);
  }
}
// Step used by both the auto-fill loop AND the scroll-up loader.
const LOAD_STEP = 8;
// Auto-fill stops once scrollHeight ≥ clientHeight × this. Slightly above 1
// so the bottom of the last turn isn't pinned exactly to the bottom edge.
const FILL_RATIO = 1.2;
// Scroll-position threshold (px from top) that triggers the next page.
const SCROLL_TRIGGER_PX = 200;

// Cap on how many matched messages search mode renders at once. Search bypasses
// the idle lazy-load slice (we don't want matches to silently sit off-screen),
// but rendering every match in a 5000-turn session would stall reconciliation +
// TreeWalker work. 200 covers the common cases (logs / customer-support sessions
// rarely exceed ~150 matched turns); beyond that we surface an "Show all" button
// so the user opts in to the wait. Pick from the tail — newest matches are
// almost always what the user wants first.
const SEARCH_RENDER_CAP = 200;

// Main-process MAX_SESSION_FILE_SIZE mirror. Past this, `sessions:get` IPC
// hard-rejects — the renderer would show the user a "Load anyway" button
// that throws on click, so we surface a dedicated "too large" state above
// the cap instead. Duplicated here intentionally: renderer code can't
// import main-process modules. If the backend cap moves in
// electron/lib/jsonl.cjs, bump this too.
const DETAIL_HARD_CAP_BYTES = 200 * 1024 * 1024;

type Props = {
  session: SessionMeta | null;
  messages: MessageItem[] | null;
  loading: boolean;
  refreshing?: boolean;
  favorites: Set<string>;
  excluded: Set<string>;
  query: string;
  onToggleFavorite: (id: string) => void;
  onToggleExclude: (id: string) => void;
  onStatus: (m: string) => void;
  onOpenInfo: () => void;
  onRefreshMessages?: () => void;
  // Refetch without animating the toolbar's Refresh indicator. Used for
  // terminal-driven syncs, which the user did not ask for and should not be
  // told about with a spinner.
  onSyncMessages?: () => void;
  // Switch the detail pane to another session. Used by the terminal chooser:
  // with several agents running, "take me to that one" is the thing you
  // actually want, and closing is the secondary action.
  onOpenSession?: (session: SessionMeta) => void;
  // Demo sessions point at paths that do not exist, so the terminal plays a
  // canned script instead of spawning anything. Passed down rather than read
  // from demoMode.ts here: that module owns the gating rules (dev-only unless
  // DEMO_BUILD), and a second reader would drift from them.
  demoMode?: boolean;
  // When the active session's JSONL is large enough to warrant an opt-in,
  // the parent pauses auto-load and passes this. Rendering it surfaces the
  // confirm overlay; `onConfirm()` re-fires the parent's fetch effect.
  // `null` = no gating in effect; either size is fine or user already
  // accepted for this session.
  pendingLargeLoad?: { sizeBytes: number; onConfirm: () => void } | null;
  // Index of subagent / workflow transcripts spawned by this session. Wired to
  // the originating Agent / Workflow tool card for inline expand. `null` while
  // it loads or for sources without a subagent tree (Codex).
  subagents?: SessionSubagents | null;
};

export function SessionDetail({ session, messages, loading, refreshing, favorites, query, onToggleFavorite, onStatus, onOpenInfo, onRefreshMessages, onSyncMessages, onOpenSession, demoMode, pendingLargeLoad, subagents }: Props) {
  const { t, locale } = useTranslation();
  const [globalMode, setGlobalMode] = useState<'markdown' | 'raw'>('markdown');
  const [visibleCount, setVisibleCount] = useState<number>(INITIAL_VISIBLE);
  const [prefs, setPrefs] = useDisplayPrefs();
  const [appPrefs] = useAppPrefs();
  const [localSearch, setLocalSearch] = useState('');
  const [searchTrailingRef, searchTrailingInset] = useTrailingInset();
  // Total <mark> count + 0-based index of the currently focused one. We collect
  // marks by walking scrollRef in a useLayoutEffect (every time the search
  // query / visible message set / mode changes) so prev/next can step through
  // them in document order across all rendered messages.
  const [matchTotal, setMatchTotal] = useState(0);
  const [matchIdx, setMatchIdx] = useState(0);
  // When the user clicks "Show all" we lift the SEARCH_RENDER_CAP for the
  // current query. Reset on session switch + on every query change below so
  // typing a new term doesn't drag the previous "show all" decision over.
  const [searchShowAll, setSearchShowAll] = useState(false);
  const [justCopied, setJustCopied] = useState(false);
  // Hooks must run unconditionally — early return for `!session` is below, so
  // this stays at the top with the other hooks. Moving it below the guard
  // triggers React error #310 (rendered more hooks than previous render).
  const caps = useSystemCapabilities();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Scroll-position preservation while prepending older turns.
  const loadingMoreRef = useRef(false);
  const prevScrollHeightRef = useRef(0);
  // True while the viewport-aware auto-fill loop is still growing the
  // initially-rendered window. While this flag is set, every layout pass pins
  // scrollTop to the bottom so the user lands on the most recent turn even
  // as older ones get appended above. The first scroll event flips it off.
  const initialFillRef = useRef(true);
  // Armed by the session-switch effect when `scrollMemory` has an entry for the
  // session being opened. The layout effect below consumes it instead of
  // pinning to the bottom, once the restored window has actually rendered.
  const restoreTopRef = useRef<number | null>(null);
  // One-shot handshake with the reset effect below: names the load the render
  // block has already set up, so the effect stands down for that one instead of
  // resetting on top of it.
  const armedLoadKeyRef = useRef<string | null>(null);
  // Toolbar refresh button feedback. `refreshState` lives one tick longer
  // than the parent's `refreshing` prop so a "Refreshed" checkmark shows
  // briefly after the fetch returns — otherwise instant refreshes look
  // identical to no-ops and the user can't tell anything happened.
  const [refreshState, setRefreshState] = useState<'idle' | 'busy' | 'done'>('idle');
  // Terminals live outside React (see lib/terminals) so they survive session
  // switches; subscribe just to keep the toolbar button's state honest.
  // The signature, not a counter — a counter re-rendered this at the rate the
  // CLI animates its terminal title. See terminalsSignature.
  const [, setTerminalSig] = useState(terminalsSignature);
  useEffect(() => subscribeTerminals(() => setTerminalSig(terminalsSignature())), []);
  // A renderer reload leaves main holding processes this renderer knows nothing
  // about. Ask on mount so they are counted and closeable rather than invisible.
  useEffect(() => { void refreshOrphans(); }, []);
  // Set when the terminal reports activity: the next transcript update is one
  // the user just caused, so follow it to the bottom instead of leaving them
  // staring at where the conversation used to end.
  const followAfterRefreshRef = useRef(false);
  // Hide the transcript and give the pane to the terminal. Persisted because
  // it reflects how the user is working right now — reading history or driving
  // an agent — and that rarely changes between one session and the next.
  // Lives with the other terminal preferences (see lib/terminals) rather than
  // in a key of its own: it is the same kind of setting, remembered the same
  // way, and one validated record beats four loose keys.
  const terminalMaximized = isTerminalMaximized();
  const [terminalLimitOpen, setTerminalLimitOpen] = useState(false);

  // Opening is gated on the user's own threshold, not on a hard limit: the
  // ceiling in main is only a runaway backstop.
  function requestTerminal() {
    if (!session) return;
    // Re-opening a session that already has one just re-attaches, so the
    // count warning would be about something that is not about to happen.
    if (shouldWarnBeforeOpening(session)) { setTerminalLimitOpen(true); return; }
    void openTerminal(session, { demo: demoMode });
  }
  const terminalOpen = !!(session && getTerminal(sessionKeyOf(session)));
  // Maximizing only means anything while a terminal exists; without one the
  // pane would be empty.
  const hideTranscript = terminalOpen && terminalMaximized;
  const prevRefreshingRef = useRef(false);
  useEffect(() => {
    if (refreshing && !prevRefreshingRef.current) {
      setRefreshState('busy');
    } else if (!refreshing && prevRefreshingRef.current) {
      setRefreshState('done');
      const id = setTimeout(() => setRefreshState('idle'), 1200);
      prevRefreshingRef.current = refreshing ?? false;
      return () => clearTimeout(id);
    }
    prevRefreshingRef.current = refreshing ?? false;
  }, [refreshing]);
  // `prefs.toolbarLabels` decides whether the small icon buttons carry text.
  // Resume and Terminal always carry theirs: a play triangle and a terminal
  // glyph are the two things on this row that don't say what they do, and a
  // narrow pane is exactly where guessing wrong costs the most. They match the
  // other buttons' height instead, so the words cost no extra line — the fill
  // and the outline are what mark them as the primary pair, not their size.
  const toolbarRef = useRef<HTMLDivElement>(null);
  // Hide the four tool buttons' labels when the row actually wraps, rather
  // than at a width guessed in advance — the guess has to hold for every
  // locale and every combination of buttons, and the first one landed exactly
  // on the wrap point, which is the same as no threshold at all.
  //
  // Wrapping is read off the layout: in a flex-wrap row, a last child sitting
  // lower than the first child means a second line exists. The measurement is
  // taken only while labels are showing, so what it observes is always "does
  // the full-width row fit".
  //
  // Coming back is deliberately not symmetrical. Re-testing the collapsed row
  // for fit is what oscillates: it fits precisely because it collapsed, so it
  // expands, wraps, collapses again. Instead the width that wrapped is
  // remembered, and labels return only once the pane is meaningfully wider
  // than that — one direction is driven by layout, the other by a number that
  // the layout cannot influence.
  const [roomForLabels, setRoomForLabels] = useState(true);
  const roomRef = useRef(true);
  const wrappedAtRef = useRef(Infinity);
  const RELAX_PX = 48;
  useEffect(() => {
    // A manual flip of the preference is a fresh question: re-measure instead
    // of holding a verdict that was reached about the other setting.
    roomRef.current = true;
    wrappedAtRef.current = Infinity;
    setRoomForLabels(true);
  }, [prefs.toolbarLabels, locale]);
  useEffect(() => {
    const el = toolbarRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const kids = Array.from(el.children) as HTMLElement[];
      if (kids.length < 2) return;
      const width = el.getBoundingClientRect().width;
      // A hidden pane measures 0; the observer fires again when it is shown.
      if (width === 0) return;
      if (roomRef.current) {
        if (kids[kids.length - 1].offsetTop > kids[0].offsetTop) {
          wrappedAtRef.current = width;
          roomRef.current = false;
          setRoomForLabels(false);
        }
      } else if (width > wrappedAtRef.current + RELAX_PX) {
        roomRef.current = true;
        setRoomForLabels(true);
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [prefs.toolbarLabels, locale, session?.source, session?.id]);
  const showLabel = prefs.toolbarLabels && roomForLabels;

  // Reset the in-session search when switching sessions; keep it when the
  // current session is just being refreshed (parent toggles messages=null
  // briefly to mark the refetch — that's not a navigation).
  useEffect(() => {
    setLocalSearch('');
    setSearchShowAll(false);
  }, [session?.source, session?.id]);

  // Each new query starts capped — "Show all" doesn't carry over because the
  // term may match an entirely different set of turns.
  useEffect(() => {
    setSearchShowAll(false);
  }, [localSearch]);

  // Fresh-load window clamp, applied DURING render (React's derived-state-
  // on-prop-change pattern). The post-paint reset effect below runs too late
  // for the window size: by then the first frame of a newly loaded session
  // has already been built with the previous session's visibleCount — which
  // can be hundreds of rows if the user had scrolled deep into history.
  // Keying on session identity (not a null transition) also stays correct
  // when a null + populated messages pair gets batched into one render
  // (the demo path sets both in the same effect).
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const currentLoadKey = session && messages != null ? `${session.source}:${session.id}` : null;
  if (currentLoadKey !== loadedKey) {
    setLoadedKey(currentLoadKey);
    // Re-opening a session the reader has been in before starts at the window
    // they had grown, so the turns they were looking at are rendered and
    // reachable. A first visit still starts small — the clamp exists to stop
    // the previous session's window (possibly hundreds of rows) from being
    // applied to a fresh one.
    //
    // The scroll refs are armed here, during render, and not in the effect
    // below: the layout effect that consumes `restoreTopRef` runs before paint
    // of this very commit, while a passive effect runs after it. Arming late
    // means the layout effect sees a null ref, falls through to the bottom pin,
    // and never runs again — the window comes back restored and the viewport
    // still sits at the newest turn, which is the bug with an extra step.
    if (currentLoadKey != null) {
      const saved = scrollMemory.get(currentLoadKey);
      setVisibleCount(saved?.visibleCount ?? INITIAL_VISIBLE);
      restoreTopRef.current = saved ? saved.top : null;
      initialFillRef.current = !saved;
      loadingMoreRef.current = false;
      prevScrollHeightRef.current = 0;
      armedLoadKeyRef.current = currentLoadKey;
    }
  }

  // Re-initialise the lazy-load flags every time `messages` transitions
  // from null back to a populated array — that's the session-switch flow
  // (the parent clears + refetches). Refresh keeps `messages` non-null so
  // this doesn't fire there; the refresh path is handled below. The window
  // size itself is reset render-side above; this effect owns the refs.
  const prevMessagesNullRef = useRef(true);
  useEffect(() => {
    const wasNull = prevMessagesNullRef.current;
    prevMessagesNullRef.current = messages == null;
    if (wasNull && messages != null) {
      const armed = armedLoadKeyRef.current;
      armedLoadKeyRef.current = null;
      const key = session ? `${session.source}:${session.id}` : null;
      // The render block already armed this exact load; resetting here would
      // undo the restore it set up. Any other null → populated transition (a
      // forced re-read of the session already on screen) still resets.
      if (armed && key && armed === key) return;
      setVisibleCount(INITIAL_VISIBLE);
      loadingMoreRef.current = false;
      prevScrollHeightRef.current = 0;
      restoreTopRef.current = null;
      initialFillRef.current = true;
    }
  }, [messages, session?.id, session?.source]);

  // Refresh path. `messages` stays non-null and just grows in place. Extend
  // visibleCount by the raw delta so the slice(-want) still anchors to the
  // turns the user was already looking at — old DOM nodes reconcile by key
  // (which is absolute index), new turns slot in below. Then if the user
  // was effectively at the bottom, re-pin to the new bottom so they see the
  // freshly-arrived turn.
  const prevRawMsgsLenRef = useRef(0);
  const prevSessionKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const sessionKey = session ? `${session.source}:${session.id}` : null;
    const rawLen = messages?.length ?? 0;
    const prevSessionKey = prevSessionKeyRef.current;
    const prevRawLen = prevRawMsgsLenRef.current;
    prevSessionKeyRef.current = sessionKey;
    prevRawMsgsLenRef.current = rawLen;
    if (!messages || !sessionKey) return;
    // Fresh load (messages was null on the previous render): the reset effect
    // above owns that transition. The null render has already stamped
    // prevSessionKey + prevRawLen(=0), so without this guard a session switch
    // falls through to the grow path and renders the ENTIRE session in one
    // frame — a multi-second reconcile on long sessions, and the follow-up
    // scroll clamp can trip onScroll's user-takeover check and kill the
    // auto-fill loop, leaving a short window with no scrollbar (and therefore
    // no way to reach older turns).
    if (prevMessagesNullRef.current) return;
    if (sessionKey !== prevSessionKey) return;
    if (rawLen <= prevRawLen) return;
    const root = scrollRef.current;
    // Normally we only follow when the reader was already at the bottom —
    // yanking someone away from what they were reading is worse than a stale
    // viewport. A turn the user just typed into the terminal is the exception:
    // they are watching the conversation happen and expect to see it.
    const cameFromTerminal = followAfterRefreshRef.current;
    followAfterRefreshRef.current = false;
    const wasAtBottom = cameFromTerminal || (root
      ? (root.scrollHeight - root.scrollTop - root.clientHeight) < 80
      : false);
    setVisibleCount(c => c + (rawLen - prevRawLen));
    if (wasAtBottom && root) {
      requestAnimationFrame(() => {
        const r = scrollRef.current;
        if (r) r.scrollTop = r.scrollHeight;
      });
    }
  }, [messages, session?.id, session?.source]);

  const effectiveQuery = localSearch.trim() || query;

  // Tool messages (tool_use args / tool_result content) carry most of the
  // technical detail in a session — file paths, code snippets, command output.
  // Deep global search reads raw JSONL bytes so it matches inside those even
  // when the user has Tools hidden in Display prefs. We mirror that here: if
  // an in-session query hits a tool message's text, surface it so the result
  // set matches the user's mental model "this term IS in this session".
  // Without this, opening a session that the global search matched can show
  // 0 in-session matches, which reads as a bug.
  const q = localSearch.trim().toLowerCase();
  const matchesQuery = (m: MessageItem) => !!q && (m.text || '').toLowerCase().includes(q);
  // Tie subagent / workflow transcripts to the Agent / Workflow call that
  // spawned them. Recomputed only when the messages or the index change.
  const links = useMemo(() => linkSubagents(messages, subagents ?? null), [messages, subagents]);
  const filteredMessages = messages
    ? messages.filter(m => {
        const isTool = m.isToolUse || m.isToolResult;
        if (!isTool) return true;
        if (prefs.showTools) return true;
        // An Agent / Workflow card carries the only entry point to its
        // subagent transcripts — keep it visible even when tools are hidden,
        // or the feature silently disappears with the "Show tools" toggle.
        if (messageHasLinkedSubagent(m, links)) return true;
        return matchesQuery(m);
      })
    : null;

  // When localSearch is active, further restrict to messages containing the
  // query — OR whose Agent/Workflow card spawned a subagent whose index fields
  // match (lightweight: index only, no transcript read). Keeps the card in view
  // so the matched preview rendered inside it is reachable.
  const matchesMessageOrSubagent = (m: MessageItem) =>
    matchesQuery(m) || linkedMatchesQuery(linkedFor(m, links), q);
  const searchScoped = q && filteredMessages
    ? filteredMessages.filter(matchesMessageOrSubagent)
    : filteredMessages;

  const totalMsgs = searchScoped?.length || 0;
  const want = Math.min(visibleCount, totalMsgs);
  // Search mode bypasses the idle lazy-load slice (matches off-screen would
  // read as a bug). Past SEARCH_RENDER_CAP matched turns we cap to the newest
  // K — rendering every match in a 5000-turn session would stall both React
  // reconciliation and the TreeWalker pass. The omitted count gets surfaced
  // below as a "Show all" affordance so the user opts in to the wait.
  const searchCap = searchShowAll ? totalMsgs : SEARCH_RENDER_CAP;
  const searchOmitted = q && totalMsgs > searchCap ? totalMsgs - searchCap : 0;
  const visibleMessages = searchScoped && q
    ? (totalMsgs > searchCap ? searchScoped.slice(-searchCap) : searchScoped)
    : (searchScoped && totalMsgs > want ? searchScoped.slice(-want) : searchScoped);
  const hiddenCount = q ? 0 : totalMsgs - want;

  // Collect every <mark> Message components inserted via highlightDom and keep
  // matchTotal in sync. Reset matchIdx to 0 whenever the set changes (typing,
  // mode flip, lazy-load extending the visible window). Children's
  // useLayoutEffect runs before this parent one, so the marks are already in
  // the DOM by the time we query.
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || !localSearch.trim()) {
      setMatchTotal(0);
      setMatchIdx(0);
      return;
    }
    const marks = root.querySelectorAll<HTMLElement>('mark');
    setMatchTotal(marks.length);
    setMatchIdx(prev => (marks.length === 0 ? 0 : Math.min(prev, marks.length - 1)));
  }, [localSearch, visibleMessages, globalMode, prefs.showTools]);

  // Move focus on the currently-selected mark. Adds `data-current` for the
  // distinguishing color and scrolls it into the viewport center. Runs after
  // the collector above so matchTotal is settled.
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const marks = root.querySelectorAll<HTMLElement>('mark');
    marks.forEach(m => m.removeAttribute('data-current'));
    if (matchTotal === 0) return;
    const target = marks[Math.min(matchIdx, marks.length - 1)];
    if (!target) return;
    target.setAttribute('data-current', 'true');
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [matchIdx, matchTotal]);

  const gotoMatch = (delta: 1 | -1) => {
    if (matchTotal === 0) return;
    setMatchIdx(prev => (prev + delta + matchTotal) % matchTotal);
  };

  // Two distinct prepend modes — pick one based on which ref is armed.
  // - `prevScrollHeightRef > 0`: user-triggered scroll-up loader; preserve
  //   the apparent scroll position so the row they were looking at doesn't
  //   jump under them.
  // - `initialFillRef.current === true`: the auto-fill loop is still growing
  //   the initial render; pin scrollTop to the bottom so the latest turn
  //   stays in view.
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    if (prevScrollHeightRef.current > 0) {
      const delta = root.scrollHeight - prevScrollHeightRef.current;
      if (delta > 0) root.scrollTop = root.scrollTop + delta;
      prevScrollHeightRef.current = 0;
      loadingMoreRef.current = false;
    } else if (restoreTopRef.current != null) {
      // Third prepend mode: returning to a session. Clamped because the
      // restored window renders at a slightly different height than it had —
      // markdown and images don't measure identically on a second pass — and an
      // offset past the end would silently land at the bottom, which is the
      // exact behaviour this is here to prevent.
      const max = Math.max(0, root.scrollHeight - root.clientHeight);
      root.scrollTop = Math.min(restoreTopRef.current, max);
      restoreTopRef.current = null;
    } else if (initialFillRef.current) {
      root.scrollTop = root.scrollHeight;
    }
  }, [want]);

  // Re-run the auto-fill check when the scroll container is resized. The fill
  // loop's stop decision is a one-shot measurement — if the window grows
  // afterwards (or the initial measurement happened at a transient startup
  // size), the content may no longer overflow, and without overflow the
  // scroll-up loader is unreachable. A resize tick lets the effect below
  // re-evaluate (and re-arm) instead of latching off forever.
  // Both the viewport AND the message wrapper are observed: the wrapper
  // catches content getting SHORTER without the viewport changing (compact
  // toggle, MD/RAW flip, a long message collapsing) — those can also turn an
  // overflowing pane into a no-scrollbar one.
  const [viewportTick, setViewportTick] = useState(0);
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || typeof ResizeObserver === 'undefined') return;
    // Only tick while the content doesn't overflow — that's the only state
    // the fill effect needs to revisit. Ticking on every resize would
    // re-render the full message list per resize frame on long sessions.
    const ro = new ResizeObserver(() => {
      const el = scrollRef.current;
      if (el && el.scrollHeight <= el.clientHeight) setViewportTick(t => t + 1);
    });
    ro.observe(root);
    if (contentRef.current) ro.observe(contentRef.current);
    return () => ro.disconnect();
    // messages == null is in the deps so the wrapper (only mounted once
    // messages render) gets observed after a fresh load completes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.source, session?.id, messages == null]);

  // Viewport-aware auto-fill. Each time the rendered set grows, peek at the
  // scroll container: if content still doesn't overflow comfortably AND
  // there's more to reveal, schedule another step. Stops on its own once the
  // user can scroll. Loop guards on `hiddenCount` so it always terminates.
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || !messages) return;
    // Deadlock breaker: older turns exist but the content doesn't overflow,
    // so the scroll-up loader can never fire. Whatever latched the fill flag
    // off (a stop measured at a transient window size, a hidden window whose
    // rAF froze mid-fill), re-arm and keep growing — this can't fight a real
    // user scroll, because with no overflow there's nothing to scroll.
    const noOverflow = root.scrollHeight <= root.clientHeight;
    if (noOverflow && hiddenCount > 0) initialFillRef.current = true;
    if (!initialFillRef.current) return;
    if (hiddenCount <= 0) { initialFillRef.current = false; return; }
    if (root.scrollHeight >= root.clientHeight * FILL_RATIO) {
      initialFillRef.current = false;
      return;
    }
    // Defer to the next frame so layout has stabilised; otherwise short turns
    // (one-line text) measure as a few pixels before final fonts settle.
    const raf = requestAnimationFrame(() => {
      // Re-check the latch at fire time: a user scroll between scheduling and
      // this frame flips it off, and growing anyway would prepend a page with
      // no scroll-position compensation (visible jump).
      if (!initialFillRef.current) return;
      setVisibleCount(c => Math.min(c + LOAD_STEP, totalMsgs));
    });
    return () => cancelAnimationFrame(raf);
  }, [want, hiddenCount, totalMsgs, messages, viewportTick]);

  // Scroll-driven lazy loader. Once the user scrolls within SCROLL_TRIGGER_PX
  // of the top, append the next batch. No button, no banner — the act of
  // scrolling IS the trigger. Also flips off the initial-fill flag so future
  // visibleCount bumps preserve the user's scroll position instead of
  // re-pinning to the bottom.
  const onScroll = (e: React.UIEvent<HTMLElement>) => {
    const root = e.currentTarget;
    // Programmatic scroll-to-bottom inside the auto-fill loop also fires a
    // scroll event; only treat the user as having taken over when they've
    // moved meaningfully away from the bottom.
    if (initialFillRef.current) {
      const distFromBottom = root.scrollHeight - root.scrollTop - root.clientHeight;
      if (distFromBottom > 60) initialFillRef.current = false;
    }
    // Record only positions the reader actually chose.
    //
    // `initialFillRef` rules out the auto-fill loop's bottom pinning. The other
    // two guards rule out the teardown: selecting a session runs two load
    // cycles, and between them `messages` goes back to null, so the content
    // unmounts, the browser clamps scrollTop to 0 and fires a scroll event for
    // it. Storing that 0 overwrote the real position with the top of the
    // document — the restore then worked perfectly and restored nothing.
    // `messages` covers the empty phase and the overflow check covers any
    // render too short to scroll, where scrollTop is 0 by arithmetic.
    const scrollable = root.scrollHeight - root.clientHeight > 0;
    if (!initialFillRef.current && session && messages && scrollable) {
      rememberScroll(`${session.source}:${session.id}`, root.scrollTop, visibleCount);
    }
    if (loadingMoreRef.current || hiddenCount <= 0) return;
    if (root.scrollTop < SCROLL_TRIGGER_PX) {
      loadingMoreRef.current = true;
      prevScrollHeightRef.current = root.scrollHeight;
      setVisibleCount(c => Math.min(c + LOAD_STEP, totalMsgs));
    }
  };

  if (!session) {
    return (
      <Surface kind="pane" as="main" data-pane="detail" className="flex-1 min-w-0 flex flex-col items-center justify-center text-text-muted bg-surface border border-border rounded-2xl">
        <FileText className="w-12 h-12 mb-3 opacity-30" />
        <h2 className="text-base font-medium text-text">{t('detail.emptyTitle')}</h2>
        <p className="text-xs mt-1">{t('detail.emptyHint')}</p>
      </Surface>
    );
  }

  const isFav = favorites.has(`${session.source}:${session.id}`);
  const tIn = session.tokensIn || 0;
  const tOut = session.tokensOut || 0;
  const tCr = session.tokensCacheRead || 0;
  const tCc = session.tokensCacheCreate || 0;
  const totalTok = tIn + tOut + tCr + tCc;

  // Shift-click copies the bare session ID instead of the resume command.
  const handleCopy = async (e: React.MouseEvent) => {
    try {
      let cmd: string;
      if (e.shiftKey) {
        await navigator.clipboard.writeText(session.id);
        cmd = session.id;
      } else {
        cmd = await window.api.copyResumeCommand(session.id, session.filePath, session.source);
      }
      // Inline button feedback for ~1.5s. Status bar still gets the longer message
      // so users who look at the bottom strip see the exact command.
      setJustCopied(true);
      onStatus(t('status.copied', { cmd }));
      setTimeout(() => setJustCopied(false), 1500);
      setTimeout(() => onStatus(''), 2500);
    } catch (e: any) {
      showError(t('status.copyFailed', { error: e.message }));
    }
  };
  // iTerm only makes sense on macOS with iTerm actually installed.
  const itermAvailable = caps?.platform === 'darwin' && caps.terminals.iterm;
  const effectivePreferred = itermAvailable ? prefs.preferredTerminal : 'terminal';

  const handleTerminal = async () => {
    // Primary action — uses the user's preferred terminal app from Settings.
    const fn = effectivePreferred === 'iterm' ? window.api.openInITerm : window.api.openInTerminal;
    const label = effectivePreferred === 'iterm' ? 'iTerm' : 'Terminal';
    try { await fn(session.id, session.filePath, session.source); onStatus(t('status.openedIn', { target: label })); setTimeout(() => onStatus(''), 2500); }
    catch (e: any) { showError(t('status.error', { error: e.message })); }
  };
  const handleReveal = () => window.api.revealInFinder(session.filePath);
  const handleVSCode = async () => {
    try { await window.api.openInVSCode(session.id, session.filePath, session.source); onStatus(t('status.openedIn', { target: 'VS Code' })); setTimeout(() => onStatus(''), 2500); }
    catch (e: any) { showError(t('status.error', { error: e.message })); }
  };

  // Same title resolution as the list rows so the header matches what the user
  // clicked (alias → smart URL label → summary/ai-title → first message),
  // already ANSI/bidi-cleaned inside resolveSessionTitle.
  const title = resolveSessionTitle(session, { fallback: t('list.noTitle') }).primary;

  return (
    <Surface
      kind="pane"
      className="flex-1 min-h-0 bg-surface border border-border rounded-2xl overflow-hidden flex flex-col"
      // Pane needs a real minimum width so the header toolbar (Terminal, iTerm,
      // VS Code, Finder, Copy, Tools, Refresh, MD/Raw + in-session search) has
      // room to lay out on a single row. Below ~640px the buttons wrap and the
      // header doubles in height.
      style={{ minWidth: 640 }}
    >
      {/* The header sits OUTSIDE the scroll container: everything that
          scrolls is then the same surface, so the scrollbar gutter blends
          with it the way it does in the session list. Inside, the header
          painted the gutter beside it a different colour, which read as a
          band down the pane's right edge. It was `sticky top-0`, so it was
          already permanently on screen — nothing moves. */}
      {/* Compact Header (~140px) */}
      <div className={`bg-bg/95 border-b border-border-soft px-6 py-3 min-w-0 ${
        hideTranscript ? 'hidden' : ''
      }`}>
        <div className="flex items-center gap-2 mb-1.5 min-w-0">
          <h1 className="selectable text-[18px] font-bold text-text flex-1 leading-tight min-w-0 truncate" title={title}>
            {title}
          </h1>
          {totalTok > 0 && (
            <Button variant="ghost" onClick={onOpenInfo} className="text-[12px] tabular-nums text-accent font-semibold hover:bg-accent-soft px-2 py-0.5 rounded transition flex-shrink-0">
              {fmtTokens(totalTok)} {t('units.tokens')}
            </Button>
          )}
          <Button variant="icon" onClick={() => onToggleFavorite(session.id)} className="p-1 rounded hover:bg-muted flex-shrink-0">
            <Star className={cn('w-4 h-4', isFav ? 'fill-amber-400 text-amber-400' : 'text-text-muted')} />
          </Button>
          <Button variant="icon" onClick={onOpenInfo} title={t('detail.tip.sessionDetails')} className="p-1 rounded hover:bg-muted text-text-muted hover:text-accent flex-shrink-0">
            <Info className="w-4 h-4" />
          </Button>
        </div>

        {/* v8 P3 — two coherent groups: identity (where) and stats (how big / how recent).
            Separator divider between them so the row doesn't read as 5 floating chips. */}
        <div className="flex items-center gap-x-3 gap-y-1 text-[11px] text-text-muted mb-2 min-w-0 flex-wrap">
          <span className="selectable font-mono truncate" title={session.projectCwd}>{shortCwd(session.projectCwd || session.decodedCwd)}</span>
          {meaningfulBranch(session.gitBranch) && (
            <span className="flex items-center gap-1 text-amber-600 dark:text-amber-400 flex-shrink-0">
              <GitBranch className="w-3 h-3" /><span className="selectable">{meaningfulBranch(session.gitBranch)}</span>
            </span>
          )}
          <span className="w-px h-3 bg-border-soft flex-shrink-0" aria-hidden />
          <span className="inline-flex items-center gap-1.5 tabular-nums flex-shrink-0">
            <span>{visibleMessageCount(session)} {t('units.msgs')}</span>
            <span className="text-text-muted/50">·</span>
            {session.firstTs && (
              <>
                <span title={`${t('info.row.created')} ${fmtDate(session.firstTs)}`}>{t('info.row.created')} {fmtDate(session.firstTs)}</span>
                <span className="text-text-muted/50">·</span>
              </>
            )}
            <span title={t('info.row.lastActivity')}>{fmtTime(session.lastTs, t)}</span>
            <span className="text-text-muted/50">·</span>
            <span>{fmtBytes(session.fileSize)}</span>
          </span>
        </div>

        {/* Toolbar order: Resume → Copy → Refresh → Finder → VS Code → Display
            options → (right) MD/Raw. Single rhythm, no divider chips —
            buttons all share the same icon weight so the eye doesn't need
            help grouping them. Resume and Terminal go icon-only before the
            row wraps; it still wraps if that is not enough. */}
        <div ref={toolbarRef} className="flex flex-wrap items-center gap-2 min-w-0">
          {/* Resume is THE hero action — visually distinct from the rest by
             solid accent fill rather than a separator. Opens the user's
             preferred terminal (iTerm on macOS if available, otherwise
             system Terminal). */}
          <Button
            variant="primary"
            onClick={handleTerminal}
            title={effectivePreferred === 'iterm' ? t('detail.tip.openInIterm') : t('detail.tip.openInTerminal')}
            aria-label={t('detail.btn.resume')}
            className={cn(
              'h-9 px-3 bg-accent text-on-accent rounded-lg text-[12.5px] font-semibold hover:opacity-90 flex items-center justify-center gap-1.5 shadow-soft whitespace-nowrap flex-shrink-0',
            )}
          >
            <Play className="w-3.5 h-3.5" />{t('detail.btn.resume')}
          </Button>
          {/* Peer of Resume, not a toolbar icon: continuing the work inside
              Lens is the same order of action as continuing it outside. Same
              height and weight; outlined rather than filled so two solid accent
              buttons don't fight for the eye, and filled once a terminal is
              actually live so the running state is unmissable. */}
          {session && appPrefs.embeddedTerminal && getSource(session.source).terminal.supported && (
            <Button
              variant="secondary"
              active={!!getTerminal(sessionKeyOf(session))}
              onClick={requestTerminal}
              title={t('term.open')}
              aria-label={t('term.label')}
              className={cn(
                'h-9 px-3 rounded-lg text-[12.5px] font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap flex-shrink-0 transition',
                getTerminal(sessionKeyOf(session))
                  ? 'bg-accent text-on-accent hover:opacity-90 shadow-soft'
                  : 'border border-accent/50 text-accent hover:bg-accent-soft',
              )}
            >
              <TerminalSquare className="w-3.5 h-3.5" />{t('term.label')}
            </Button>
          )}
          <ToolbarBtn
            onClick={handleCopy}
            icon={justCopied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
            label={justCopied ? t('common.copied') : t('common.copy')}
            showLabel={showLabel}
            title={t('detail.tip.copyCmd')}
            active={justCopied}
          />
          {/* Re-read this session's JSONL from disk so newly-appended messages
             (e.g. Claude Code is still writing while we're looking) show up
             without restarting the app. Spinner during the refetch + brief
             green check when it finishes so the user actually sees feedback
             when the diff is empty (no new turns to render). */}
          {onRefreshMessages && (
            <ToolbarBtn
              onClick={() => { if (refreshState !== 'busy') onRefreshMessages(); }}
              icon={
                refreshState === 'done'
                  ? <Check className="w-4 h-4 text-emerald-500" />
                  : <RefreshCw className={cn('w-4 h-4', refreshState === 'busy' && 'animate-spin')} />
              }
              label={t(refreshState === 'done' ? 'detail.btn.refreshed' : 'detail.btn.refresh')}
              showLabel={showLabel}
              title={t('detail.tip.refresh')}
              active={refreshState !== 'idle'}
            />
          )}
          <ToolbarBtn onClick={handleReveal} icon={<FolderOpen className="w-4 h-4" />} label={t('detail.btn.finder')} showLabel={showLabel} title={t('detail.tip.revealJsonl')} />
          <ToolbarBtn onClick={handleVSCode} icon={<Code2 className="w-4 h-4" />} label={t('detail.btn.vscode')} showLabel={showLabel} title={t('detail.tip.openInVSCode')} />
          <DisplayMenu prefs={prefs} onChange={setPrefs} />

          {/* `ml-auto` only pushes right while the row fits on one line; once it
              wraps the margin collapses and this sits at the start of line two.
              Narrow padding because the two labels are already as short as text
              gets — the width here is nearly all padding, and it is the last
              thing standing between a one-line and a two-line toolbar. */}
          <Surface kind="segmented" className="ml-auto inline-flex p-0.5 bg-muted rounded-lg flex-shrink-0">
            <Button variant="segment" active={globalMode === 'markdown'} onClick={() => setGlobalMode('markdown')} className={cn('px-2 h-8 rounded-md text-[12px] font-semibold', globalMode === 'markdown' ? 'bg-surface shadow-soft text-text' : 'text-text-muted')}>MD</Button>
            <Button variant="segment" active={globalMode === 'raw'} onClick={() => setGlobalMode('raw')} className={cn('px-2 h-8 rounded-md text-[12px] font-semibold', globalMode === 'raw' ? 'bg-surface shadow-soft text-text' : 'text-text-muted')}>{t('detail.modeRawBtn')}</Button>
          </Surface>
        </div>

        {/* In-session search */}
        <div className="mt-3 relative min-w-0">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-text-muted pointer-events-none" />
          <TextInput
            ref={searchInputRef}
            type="search"
            value={localSearch}
            onChange={e => setLocalSearch(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') { setLocalSearch(''); return; }
              if (e.key === 'Enter') {
                e.preventDefault();
                gotoMatch(e.shiftKey ? -1 : 1);
              }
            }}
            placeholder={t('detail.searchPlaceholder')}
            style={{ paddingRight: searchTrailingInset || undefined }}
            className="w-full pl-9 pr-3 py-2 bg-surface border border-border-soft rounded-lg text-[13px] outline-none focus:border-accent focus:ring-1 focus:ring-accent placeholder:text-text-muted"
          />
          {localSearch && (
            <div ref={searchTrailingRef} className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
              <Surface kind="counter" as="span" className="text-[11px] text-text-muted tabular-nums px-1 min-w-[3.5rem] text-right">
                {matchTotal > 0
                  ? t('detail.search.matchCounter', { cur: matchIdx + 1, total: matchTotal })
                  : t('detail.search.noMatches')}
              </Surface>
              <Button
                variant="icon"
                onClick={() => gotoMatch(-1)}
                disabled={matchTotal === 0}
                title={t('detail.search.prev')}
                aria-label={t('detail.search.prev')}
                className="p-1 rounded hover:bg-muted text-text-muted disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ChevronUp className="w-3.5 h-3.5" />
              </Button>
              <Button
                variant="icon"
                onClick={() => gotoMatch(1)}
                disabled={matchTotal === 0}
                title={t('detail.search.next')}
                aria-label={t('detail.search.next')}
                className="p-1 rounded hover:bg-muted text-text-muted disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </Button>
              <Button
                variant="icon"
                onClick={() => setLocalSearch('')}
                title={t('detail.search.clear')}
                aria-label={t('detail.search.clear')}
                className="p-1 rounded hover:bg-muted text-text-muted"
              >
                <X className="w-3 h-3" />
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* overflow-anchor:none disables Chromium's native scroll anchoring.
          The scroll-up loader already restores position manually (prepend
          delta in the useLayoutEffect above); with native anchoring left on,
          the browser ALSO shifts scrollTop by the same delta, so the two
          stack and the view jumps back down toward the latest turn. */}
      <main
        data-pane="detail"
        data-transcript
        ref={scrollRef}
        onScroll={onScroll}
        className={`flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden [overflow-anchor:none] ${
          hideTranscript ? 'hidden' : ''
        }`}
      >
      {/* Messages */}
      <div className="pl-7 pr-gutter-7 py-5">
        {pendingLargeLoad && !loading && (() => {
          // Two-tier overlay: SessionsView opens this at LARGE_SESSION_
          // THRESHOLD (~50 MB), and we split the copy at DETAIL_HARD_CAP_
          // BYTES (200 MB) — the wall where the backend `sessions:get`
          // throws. Without the split, the user would see a Load button
          // that fails on click.
          const sizeMb = (pendingLargeLoad.sizeBytes / 1024 / 1024).toFixed(1);
          const beyondCap = pendingLargeLoad.sizeBytes > DETAIL_HARD_CAP_BYTES;
          return (
            <Surface kind="panel" className="max-w-md mx-auto bg-surface border border-border rounded-xl px-5 py-6 my-8 text-center">
              <div className="text-[13px] text-text mb-2 font-medium">
                {beyondCap
                  ? t('detail.tooLarge.title', { size: sizeMb })
                  : t('detail.large.title', { size: sizeMb })}
              </div>
              <div className="text-[11.5px] text-text-muted mb-4 leading-relaxed">
                {beyondCap ? t('detail.tooLarge.body') : t('detail.large.body')}
              </div>
              {!beyondCap && (
                <Button
                  variant="primary"
                  onClick={pendingLargeLoad.onConfirm}
                  className="px-4 py-2 rounded-lg bg-accent text-on-accent text-[12px] font-medium hover:bg-accent/90 transition"
                >
                  {t('detail.large.load')}
                </Button>
              )}
            </Surface>
          );
        })()}
        {loading && <div className="text-center text-text-muted text-[12px] py-10">{t('detail.loadingMessages')}</div>}
        {!loading && !pendingLargeLoad && filteredMessages && filteredMessages.length === 0 && (
          <div className="text-center text-text-muted text-[12px] py-10">{t('detail.noContent')}</div>
        )}
        {!loading && filteredMessages && visibleMessages && visibleMessages.length > 0 && (
          <>
            {messages?.some(m => m.imagesTruncated) && (
              <Surface kind="banner" className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-300 text-[11.5px] rounded-lg px-3 py-2 mb-4">
                {t('detail.imagesTruncated')}
              </Surface>
            )}
            {searchOmitted > 0 && (
              <Surface kind="banner" className="flex items-center justify-between gap-3 bg-accent/5 border border-accent/30 rounded-lg px-3 py-2 mb-4 text-[11.5px] text-text-muted">
                <span>{t('detail.search.omittedNotice', { n: searchOmitted })}</span>
                <Button
                  variant="primary"
                  onClick={() => setSearchShowAll(true)}
                  className="px-2 py-0.5 rounded bg-accent text-on-accent text-[11px] font-medium hover:bg-accent/90 transition flex-shrink-0"
                >
                  {t('detail.search.showAll')}
                </Button>
              </Surface>
            )}
            {/* Width stretches to fill the available pane on any monitor; on
               very wide screens the cap kicks in only at xl breakpoints so
               narrow / mid screens never see uneven left/right padding. */}
            <div ref={contentRef} className={cn('flex flex-col w-full', prefs.compact ? 'gap-2' : 'gap-5')}>
              {visibleMessages.map((m, i) => (
                <Message
                  // Key includes session.id so navigating to another session
                  // unmounts every Message instance — that resets per-message
                  // UI state (timestamp short/long, per-msg MD/RAW override,
                  // collapse). Refresh (SessionsView setMessages(null) → refetch)
                  // also unmounts everything; the user explicitly asked for
                  // "even reopening the same session resets" — refresh counts.
                  key={session.source + ':' + session.id + ':' + ((totalMsgs - visibleMessages.length) + i)}
                  message={m}
                  defaultMode={globalMode}
                  query={effectiveQuery}
                  prefs={prefs}
                  source={session.source}
                  linked={linkedFor(m, links)}
                />
              ))}
              {/* Orphan subagents / workflow runs we couldn't anchor to a
                 specific tool call still surface here rather than vanishing.
                 In search mode, narrow to the ones whose index fields match so
                 the region doesn't read as an unrelated block. */}
              <UnlinkedSubagents
                taskAgents={q ? links.unlinkedTaskAgents.filter(a => taskAgentMatches(a, q)) : links.unlinkedTaskAgents}
                runs={q ? links.unlinkedWorkflowRuns.filter(r => workflowRunMatches(r, q)) : links.unlinkedWorkflowRuns}
                query={effectiveQuery}
                source={session.source}
                prefs={prefs}
              />
            </div>
          </>
        )}
      </div>
      </main>
      {/* Continuation surface. Deliberately a sibling of <main> rather than
          content inside it: the terminal stays pinned while the transcript
          scrolls above it, and its height is the user's to set. */}
      <TerminalLimitModal
        open={terminalLimitOpen}
        onCancel={() => setTerminalLimitOpen(false)}
        onGoToSession={(s) => { setTerminalLimitOpen(false); onOpenSession?.(s); }}
        onConfirm={async (keys) => {
          setTerminalLimitOpen(false);
          await closeTerminals(keys);
          if (session) void openTerminal(session, { demo: demoMode });
        }}
      />
      <TerminalPanel
        session={session}
        demoMode={demoMode}
        maximized={terminalMaximized}
        onToggleMaximize={() => setTerminalMaximized(!terminalMaximized)}
        onActivity={() => {
          followAfterRefreshRef.current = true;
          onSyncMessages?.();
        }}
      />
    </Surface>
  );
}

function TokenChip({ label, value, colorClass }: { label: string; value: number; colorClass: string }) {
  return (
    <Surface kind="badge" as="span" className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-muted border border-border-soft tabular-nums">
      <span className="text-text-muted text-[10px] uppercase tracking-wide font-semibold">{label}</span>
      <span className={cn('font-semibold', colorClass)}>{fmtTokens(value)}</span>
    </Surface>
  );
}

function DisplayMenu({ prefs, onChange }: { prefs: DisplayPrefs; onChange: (patch: Partial<DisplayPrefs>) => void }) {
  const { t } = useTranslation();
  const skinClass = useSkinClass();
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button variant="secondary" title={t('detail.tip.displayOptions')} className="w-9 h-9 bg-bg border border-border-soft rounded-lg hover:bg-muted text-text-dim flex items-center justify-center">
          <SlidersHorizontal className="w-4 h-4" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={6}
          data-ui="menu"
          className={skinClass('menu', "min-w-[220px] bg-elevated border border-border rounded-lg shadow-pop py-1 z-50 animate-in")}
        >
          <CheckItem checked={prefs.showTimestamps} onChange={v => onChange({ showTimestamps: v })}>{t('display.showTimestamps')}</CheckItem>
          <CheckItem checked={prefs.showMsgTokens} onChange={v => onChange({ showMsgTokens: v })}>{t('display.showMsgTokens')}</CheckItem>
          <CheckItem checked={prefs.showAvatars} onChange={v => onChange({ showAvatars: v })}>{t('display.showAvatars')}</CheckItem>
          <DropdownMenu.Separator data-ui="menu-separator" className={skinClass('menu-separator', "my-1 h-px bg-border-soft")} />
          {/* Conversation-content toggles — what you see in the message
             stream. Off by default since tool blocks are usually noise
             when skimming a session. */}
          <CheckItem checked={prefs.showTools} onChange={v => onChange({ showTools: v })}>{t('display.showTools')}</CheckItem>
          <DropdownMenu.Separator data-ui="menu-separator" className={skinClass('menu-separator', "my-1 h-px bg-border-soft")} />
          <CheckItem checked={prefs.compact} onChange={v => onChange({ compact: v })}>{t('display.compact')}</CheckItem>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function ToolbarBtn({ onClick, icon, label, showLabel, title, active }: { onClick: (e: React.MouseEvent) => void; icon: React.ReactNode; label: string; showLabel: boolean; title: string; active?: boolean }) {
  return (
    <Button
      variant="secondary"
      active={active}
      onClick={onClick}
      title={title}
      className={cn(
        'h-9 border rounded-lg flex items-center justify-center gap-1.5 flex-shrink-0 whitespace-nowrap',
        showLabel ? 'px-2.5 text-[12.5px] font-medium' : 'w-9',
        active ? 'bg-accent-soft border-accent text-accent' : 'bg-bg border-border-soft hover:bg-muted text-text-dim'
      )}
    >
      {icon}
      {showLabel && <span>{label}</span>}
    </Button>
  );
}

function CheckItem({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: React.ReactNode }) {
  const skinClass = useSkinClass();
  return (
    <DropdownMenu.CheckboxItem
      checked={checked}
      onCheckedChange={onChange}
      onSelect={e => e.preventDefault()}
      data-ui="menu-item"
      className={skinClass('menu-item', "flex items-center gap-2 px-3 py-1.5 text-[12px] cursor-pointer outline-none data-[highlighted]:bg-accent data-[highlighted]:text-on-accent")}
    >
      <span className="w-3.5 h-3.5 flex items-center justify-center">
        {checked && <Check className="w-3 h-3" />}
      </span>
      <span className="flex-1">{children}</span>
    </DropdownMenu.CheckboxItem>
  );
}

