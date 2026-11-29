import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, Star, GitBranch, Play, Filter, Clock, X, ChevronDown, ArrowRightLeft, Square } from 'lucide-react';
import { cn } from '../lib/utils';
import { cleanDisplayText, fmtTime, fmtDate, fmtTokens, sessionTimestamp, visibleMessageCount } from '../lib/format';
import { resolveSessionTitle, projectShortName, meaningfulBranch } from '../lib/sessionTitle';
import { useTranslation } from '../lib/I18nProvider';
import { useCurrentSource, srcKey, getSource, type SessionSource } from '../lib/sources';
import { useDisplayPrefs } from '../lib/displayPrefs';
import { useSystemCapabilities } from '../lib/systemCapabilities';
import { demoDeepSearch } from '../lib/demoData';
import { setDeepSearchInFlight } from '../lib/deepSearchState';
import { Button, Surface, TextInput } from '../ui';
import type { SessionMeta } from '../types';
import type { TKey } from '../lib/i18n';
import { showError } from '../lib/errorToast';
import { useTrailingInset } from '../lib/trailingInset';

type TimeFilter = 'all' | 'today' | '7' | '30' | 'year';
type Sort = 'relevance' | 'recent' | 'oldest' | 'tokens' | 'messages';

// Per-source so the Claude and Codex recent-query chips don't mix; queries
// against Claude's session corpus rarely make sense against Codex and vice
// versa, and showing the wrong tool's history was a real point of confusion.
const recentStorageKey = (source: string) => `search-recent-v1:${source}`;
const RECENT_MAX = 8;
const PAGE_SIZE = 50;

// Map each option to its i18n key so the labels follow the active locale.
// The actual user-visible string is resolved via t() at render time.
const TIME_KEYS: Record<TimeFilter, string> = {
  all: 'search.time.all',
  today: 'search.time.today',
  '7': 'search.time.week',
  '30': 'search.time.month',
  year: 'search.time.year',
};

const SORT_KEYS: Record<Sort, string> = {
  relevance: 'search.sort.relevance',
  recent: 'search.sort.recent',
  oldest: 'search.sort.oldest',
  tokens: 'search.sort.tokens',
  messages: 'search.sort.messages',
};

// Suggested-prompt chips shown on the empty Search page. `labelKey` carries
// the i18n key for the visible "Search by X" button; `seed` is the literal
// substring fed into the search input when clicked. Seeds stay English by
// design — most JSONL content (code, errors, repo paths) is English even
// for non-English UI users, so a localized label that seeds an English grep
// is the most useful pairing.
const SUGGESTED_PROMPTS: Array<{ labelKey: TKey; seed: string }> = [
  { labelKey: 'search.suggested.errorMessage', seed: 'error' },
  { labelKey: 'search.suggested.fileName',     seed: '.ts' },
  { labelKey: 'search.suggested.feature',      seed: 'feature' },
  { labelKey: 'search.suggested.repository',   seed: 'github.com' },
  { labelKey: 'search.suggested.branch',       seed: 'branch' },
];

type Props = {
  sessions: SessionMeta[];
  favorites: Set<string>;
  excluded: Set<string>;
  loading?: boolean;
  onSelectSession: (id: string) => void;
  onToggleFavorite: (id: string) => void;
  onStatus: (msg: string) => void;
  // App keeps every view mounted and swaps display via ViewSlot so state +
  // detail-pane fetches survive nav switches. SearchView is the only view
  // with a mount-time focus side-effect (search input), so it has to know
  // whether it's actually visible — otherwise it'd steal focus from the
  // currently visible view on first render.
  isActive?: boolean;
  // Demo mode routes deep search to the in-memory demo data instead of the
  // real `window.api.deepSearch` IPC (whose hits never match DEMO_SESSIONS).
  demoMode?: boolean;
};

type DeepSources = { user: number; assistant: number; summary: number; tool: number };

type ResultRowData = {
  session: SessionMeta;
  title: string;
  project: string;
  branch: string | null;
  tokens: number;
  msgs: number;
  snippet?: string;
  matchCount?: number;
  coverage?: number;
  sources?: DeepSources;
};

function loadRecent(source: string): string[] {
  try {
    const raw = localStorage.getItem(recentStorageKey(source));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    // Defensive — localStorage could be corrupted into a non-array shape
    // (other tab wrote, version mismatch, manual edit). Filter to strings
    // so the renderer's `.map(...)` never crashes the Search page.
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string').slice(0, RECENT_MAX);
  } catch {}
  return [];
}

export function SearchView({ sessions, favorites, excluded, loading = false, onSelectSession, onToggleFavorite, onStatus, isActive = true, demoMode = false }: Props) {
  const { t } = useTranslation();
  const [currentSource, setCurrentSource] = useCurrentSource();
  const [query, setQuery] = useState('');
  const [trailingRef, trailingInset] = useTrailingInset();
  const [submitted, setSubmitted] = useState('');
  const [project, setProject] = useState('');
  // Default to last 7 days — Search is for recall, not exhaustive browsing.
  // The chip stays editable so power users can widen the window.
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('7');
  const [sort, setSort] = useState<Sort>('relevance');
  const [favOnly, setFavOnly] = useState(false);
  const [recent, setRecent] = useState<string[]>(() => loadRecent(currentSource));
  const [deepHits, setDeepHits] = useState<Map<string, { snippet: string; matchCount: number; coverage?: number; sources?: DeepSources }>>(new Map());
  const [deepLoading, setDeepLoading] = useState(false);
  // Cross-source hint: when the current source returns 0 hits we fire a
  // background probe against the OTHER source so the user finds out their
  // content was over there. The "search broken" report was almost always
  // "wrong source selected" — the toggle is small enough that users forget
  // which side they're on. Null = not probed or current source has hits;
  // number ≥ 0 = count found in the OTHER source.
  const [crossSourceHits, setCrossSourceHits] = useState<number | null>(null);
  // Surface excluded matches: when deep search hits a session the user
  // manually excluded, filteredRows silently drops it. Without this toggle
  // the user can search for content they remember writing and find nothing,
  // not realising they hid the session months ago. Reset on every new submit
  // (different query → different excluded matches → don't carry stale state).
  const [showExcludedMatches, setShowExcludedMatches] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const inputRef = useRef<HTMLInputElement>(null);
  // Monotonic counter so the latest submitDeep wins if the user re-queries or
  // flips source mid-flight. Bumped on every submit; results check vs current
  // before writing state.
  const deepSeqRef = useRef(0);
  // Latest source / query mirrored for closure-safe comparison in the async
  // submitDeep — capturing the value at call-time would still let a slow
  // search resolve and overwrite the new state.
  const currentSourceRef = useRef(currentSource);
  useEffect(() => { currentSourceRef.current = currentSource; }, [currentSource]);
  // Latest submitted query — also mirrored to a ref so we can drop results
  // whose original query no longer matches what the user is asking about.
  const latestQueryRef = useRef('');

  // Track which source the current `recent` state actually belongs to, so a
  // source flip doesn't race: when currentSource changes, the persistence
  // effect would otherwise fire FIRST (with new source key + old recent
  // state) and clobber the new source's recents before the load effect runs.
  const recentSourceRef = useRef(currentSource);
  useEffect(() => {
    // Persist only when the in-memory recent matches the source it came from.
    if (recentSourceRef.current !== currentSource) return;
    localStorage.setItem(recentStorageKey(currentSource), JSON.stringify(recent));
  }, [recent, currentSource]);
  // Source switch: load the new source's recents synchronously and re-tag
  // the ref so the next save targets the correct source.
  useEffect(() => {
    setRecent(loadRecent(currentSource));
    recentSourceRef.current = currentSource;
  }, [currentSource]);
  // Focus search input only when Search is the active view. Without the
  // isActive guard the always-mounted SearchView would steal focus from
  // whichever view the user is actually on at startup.
  useEffect(() => { if (isActive) inputRef.current?.focus(); }, [isActive]);

  // Latest submitDeep reference — submitDeep is rebuilt on every render and
  // closes over `currentSource`/state, so the auto-submit listener has to
  // call through a ref to avoid grep'ing against a stale source after a
  // Claude↔Codex flip.
  const submitDeepRef = useRef<(q: string) => Promise<void>>(() => Promise.resolve());

  // History pane's empty-state dispatches `search:autoSubmit` so a "Search
  // content for X" click lands here with the query already running. Without
  // this the user would have to type the same query again after the view
  // swap, which is exactly the friction the jump is meant to remove.
  useEffect(() => {
    const h = (e: Event) => {
      const detail = (e as CustomEvent).detail as { q?: string };
      const q = (detail?.q || '').trim();
      if (!q) return;
      setQuery(q);
      submitDeepRef.current(q);
    };
    window.addEventListener('search:autoSubmit', h);
    return () => window.removeEventListener('search:autoSubmit', h);
  }, []);

  // Reset pagination whenever the result set could change.
  useEffect(() => { setVisibleCount(PAGE_SIZE); }, [query, project, timeFilter, sort, favOnly, deepHits]);

  // Mirrors `deepLoading` for the paths that run outside render order (the
  // source-switch effect, the clear buttons) so they can tell whether main
  // is still walking the corpus without reading a stale closure.
  const deepLoadingRef = useRef(false);
  const beginDeep = (q: string) => {
    deepLoadingRef.current = true;
    setDeepLoading(true);
    setDeepSearchInFlight(true, q);
  };
  const endDeep = () => {
    deepLoadingRef.current = false;
    setDeepLoading(false);
    setDeepSearchInFlight(false);
  };
  // Drop whatever deep search is in flight: invalidate its result on this
  // side AND tell main to stop the walk. Every path that discards the
  // current query (Stop, Esc, clear, source switch) goes through here;
  // bumping the seq alone used to leave main reading the whole corpus for
  // a result nobody would look at, and the next query queued behind it.
  const abandonDeep = () => {
    ++deepSeqRef.current;
    latestQueryRef.current = '';
    if (deepLoadingRef.current && !demoMode) window.api.cancelDeepSearch().catch(() => {});
    endDeep();
  };

  // When the cross-source hint switches `currentSource`, we want to re-run
  // the SAME query against the new source instead of dropping it. A ref
  // survives the source-flip effect's state reset, so the effect can commit
  // it back into `query` and run submitDeep — no setTimeout, no
  // visible-clear-then-refill flicker.
  const pendingCrossSourceQueryRef = useRef<string | null>(null);

  // Source switch: the user's pending query, deep hits, and project filter
  // were all against the OLD source's sessions. Wipe so the Search page
  // starts clean on the new source rather than showing stale state. EXCEPT
  // when a cross-source switch has queued a carry-over query — then restore
  // it and let submitDeep run synchronously against the new source.
  useEffect(() => {
    abandonDeep();
    const carry = pendingCrossSourceQueryRef.current;
    pendingCrossSourceQueryRef.current = null;
    if (carry) {
      // Skip the wipe — keep the query visible, drop only the prior source's
      // results so we don't briefly render mismatched hits before submitDeep
      // resolves on the new source.
      setQuery(carry);
      setSubmitted('');
      setProject('');
      setDeepHits(new Map());
      setVisibleCount(PAGE_SIZE);
      // submitDeepRef holds the latest closure (rebound every render — see
      // the assignment line near submitDeep). After React commits this
      // effect's setState calls, the next render's submitDeep will close
      // over the new `currentSource`; firing through the ref ensures we
      // call the post-commit version, not the stale one captured here.
      Promise.resolve().then(() => submitDeepRef.current(carry));
    } else {
      setQuery('');
      setSubmitted('');
      setProject('');
      setDeepHits(new Map());
      setVisibleCount(PAGE_SIZE);
    }
    // abandonDeep is rebuilt every render but only touches refs and setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSource]);

  const projectOptions = useMemo(() => {
    const m = new Map<string, { cwd: string; count: number }>();
    for (const s of sessions) {
      const dir = s.projectDir;
      if (!m.has(dir)) m.set(dir, { cwd: s.projectCwd || s.decodedCwd, count: 0 });
      m.get(dir)!.count++;
    }
    return [...m.entries()].sort((a, b) => b[1].count - a[1].count);
  }, [sessions]);

  const submitDeep = async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) {
      // Empty submit acts as cancel.
      abandonDeep();
      setSubmitted('');
      setDeepHits(new Map());
      return;
    }
    setSubmitted(trimmed);
    // Reset cross-source hint — a fresh probe runs after the main search
    // settles, but in the meantime we shouldn't keep showing stale "other
    // source had X matches" copy from a previous query.
    setCrossSourceHits(null);
    // Reset the excluded-reveal toggle so each new query starts from the
    // default "hide excluded" stance. Keeping it on across queries would mean
    // the user's excluded session appears in unrelated searches.
    setShowExcludedMatches(false);
    // Clean the query before saving to recent chips — a pasted string with
    // control / bidi chars would otherwise corrupt the visible chip later.
    const recentEntry = cleanDisplayText(trimmed).slice(0, 200);
    if (recentEntry) setRecent(prev => [recentEntry, ...prev.filter(x => x !== recentEntry)].slice(0, RECENT_MAX));
    beginDeep(trimmed);
    // Deep search reads every JSONL regardless of the active time window. If
    // the user kept the default 7-day filter, old hits would render but be
    // immediately filtered out of the list. Widen automatically so the
    // results the user just asked for are actually visible.
    if (timeFilter !== 'all') setTimeFilter('all');
    // Stale guard: tag the request with its source + query + seq, drop the
    // result if anything's changed by the time it lands. Compare against
    // refs (currentSourceRef / latestQueryRef) not closure captures, otherwise
    // a fast Claude→Codex flip or re-query lets the old result through.
    const reqSeq = ++deepSeqRef.current;
    const reqSource = currentSource;
    latestQueryRef.current = trimmed;
    try {
      const hits = demoMode ? demoDeepSearch(trimmed, reqSource) : await window.api.deepSearch(trimmed, reqSource);
      if (reqSeq !== deepSeqRef.current || reqSource !== currentSourceRef.current || trimmed !== latestQueryRef.current) return;
      // Key by `source:id` so future cross-source hits never collide on
      // identical session UUIDs (the sessions list itself already uses this
      // composite shape via srcKey()).
      const m = new Map<string, { snippet: string; matchCount: number; coverage?: number; sources?: DeepSources }>();
      for (const h of hits) m.set(`${h.source}:${h.id}`, { snippet: h.snippet, matchCount: h.matchCount, coverage: h.coverage, sources: h.sources });
      setDeepHits(m);
      // Cross-source probe — only when this side returned 0. Most "search
      // broken" reports turn out to be "wrong source selected"; surfacing the
      // other tool's hit count + a one-click swap turns a confused 0-result
      // page into a productive jump. Reuses the same stale-guard tokens so a
      // later submit (or a source flip) can still invalidate this result.
      if (hits.length === 0) {
        const otherSource: SessionSource = reqSource === 'claude' ? 'codex' : 'claude';
        try {
          const otherHits = demoMode ? demoDeepSearch(trimmed, otherSource) : await window.api.deepSearch(trimmed, otherSource);
          if (reqSeq !== deepSeqRef.current || reqSource !== currentSourceRef.current || trimmed !== latestQueryRef.current) return;
          setCrossSourceHits(otherHits.length);
        } catch {
          // Probe failure is silent — the cross-source hint is a UX nicety,
          // not a correctness requirement. If the other source's backend
          // hiccups we just don't show the hint.
        }
      }
    } catch (e: any) {
      if (reqSeq !== deepSeqRef.current || reqSource !== currentSourceRef.current) return;
      showError(t('status.searchFailed', { error: e.message }));
    } finally {
      if (reqSeq === deepSeqRef.current && reqSource === currentSourceRef.current) {
        endDeep();
      }
    }
  };

  // Stop button / Esc. Leaves the typed query in place and returns the list
  // to the shallow filter, i.e. the state before Enter was pressed; the
  // half-finished deep results are not shown because a partial walk would
  // read as "these are all the matches".
  const cancelDeep = () => {
    if (!deepLoadingRef.current) return;
    abandonDeep();
    setSubmitted('');
    setDeepHits(new Map());
    setCrossSourceHits(null);
    setShowExcludedMatches(false);
  };

  // Keep the ref in sync with the latest closure so the auto-submit listener
  // (set up once on mount with empty deps) always invokes the freshest
  // submitDeep — captures current source / state / handlers.
  submitDeepRef.current = submitDeep;

  const onSubmit = (e: React.FormEvent) => { e.preventDefault(); submitDeep(query); };

  const clearAll = () => {
    // Invalidate any in-flight deep search before we clear out hits —
    // otherwise a slow .then could re-populate.
    abandonDeep();
    setQuery(''); setSubmitted(''); setDeepHits(new Map());
    setProject(''); setTimeFilter('all'); setSort('relevance'); setFavOnly(false);
    // Both panels are query-shaped: the cross-source nudge is bound to
    // "this query had 0 hits here", and the excluded reveal is bound to
    // "this query's deepHits include excluded sessions". Clearing the
    // query without clearing them would leave either visibly applied to
    // the next, unrelated query.
    setCrossSourceHits(null);
    setShowExcludedMatches(false);
  };

  const cutoffMs = useMemo(() => {
    if (timeFilter === 'all') return null;
    const now = Date.now();
    if (timeFilter === 'today') {
      const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime();
    }
    if (timeFilter === '7') return now - 7 * 86400e3;
    if (timeFilter === '30') return now - 30 * 86400e3;
    if (timeFilter === 'year') return now - 365 * 86400e3;
    return null;
  }, [timeFilter]);

  // When the user has submitted X and is now editing the input to Y, the
  // old design pinned filterRows to X (so they could browse while drafting).
  // In practice that read as "search is broken — I typed Y and nothing
  // changes". Now: as soon as live input diverges from submitted, switch to
  // a live shallow filter against the new term (title / project / branch /
  // firstUser) and stop honoring the X-era deep hits — Enter still triggers
  // a fresh deep search on Y. Empty input keeps the submitted view (user
  // didn't ask to reset; "Clear search" button is the explicit reset).
  const liveQuery = query.trim();
  const userEditingPastSubmit = !!submitted && !!liveQuery && liveQuery !== submitted;
  const effectiveQuery = userEditingPastSubmit ? liveQuery : (submitted || liveQuery);
  const queryTerms = useMemo(() => tokenizeQuery(effectiveQuery), [effectiveQuery]);

  const filteredRows: ResultRowData[] = useMemo(() => {
    const rows: ResultRowData[] = [];
    for (const s of sessions) {
      const k = `${s.source}:${s.id}`;
      // Excluded sessions are normally invisible to search — they were hidden
      // for a reason. But the user has to be able to opt-in temporarily;
      // otherwise content they wrote (and excluded the session for unrelated
      // reasons) becomes unfindable. `showExcludedMatches` flips this.
      if (excluded.has(k) && !showExcludedMatches) continue;
      if (favOnly && !favorites.has(k)) continue;
      if (project && s.projectDir !== project) continue;
      const lastMs = sessionTimestamp(s);
      if (cutoffMs != null && lastMs < cutoffMs) continue;
      const projName = projectShortName(s.projectCwd || s.decodedCwd);
      const title = resolveSessionTitle(s, { fallback: t('list.noHumanMessage') }).primary;
      const branchName = meaningfulBranch(s.gitBranch);
      if (queryTerms.length > 0) {
        const haystack = (title + ' ' + projName + ' ' + (branchName || '') + ' ' + (s.firstUser || '')).toLowerCase();
        // Only fall back on deep hits when the live input still represents
        // the query they were submitted for — otherwise the rows would show
        // snippets / counts for a term the user has already moved on from.
        const hit = userEditingPastSubmit ? undefined : deepHits.get(`${s.source}:${s.id}`);
        const shallowHit = queryTerms.some(t => haystack.includes(t));
        if (!shallowHit && !hit) continue;
      }
      const tokens = (s.tokensIn || 0) + (s.tokensOut || 0) + (s.tokensCacheRead || 0) + (s.tokensCacheCreate || 0);
      const msgs = visibleMessageCount(s);
      const hit = userEditingPastSubmit ? undefined : deepHits.get(`${s.source}:${s.id}`);
      rows.push({ session: s, title, project: projName, branch: branchName, tokens, msgs, snippet: hit?.snippet, matchCount: hit?.matchCount, coverage: hit?.coverage, sources: hit?.sources });
    }
    rows.sort((a, b) => {
      switch (sort) {
        case 'tokens': return b.tokens - a.tokens;
        case 'messages': return b.msgs - a.msgs;
        case 'oldest': return sessionTimestamp(a.session) - sessionTimestamp(b.session);
        case 'recent':
        case 'relevance':
        default: {
          if (sort === 'relevance' && (a.matchCount || b.matchCount)) {
            // Same rule the backend used: coverage (distinct terms hit)
            // dominates raw matchCount. Without this the renderer reshuffles
            // multi-word search results and a hit on one term × N can beat
            // a hit on three terms × 1.
            const dCov = (b.coverage || 0) - (a.coverage || 0);
            if (dCov !== 0) return dCov;
            return (b.matchCount || 0) - (a.matchCount || 0);
          }
          return sessionTimestamp(b.session) - sessionTimestamp(a.session);
        }
      }
    });
    return rows;
  }, [sessions, excluded, favOnly, favorites, project, cutoffMs, queryTerms, submitted, deepHits, sort, showExcludedMatches, userEditingPastSubmit]);

  // How many of the deep hits point at excluded sessions? Drives the "N
  // excluded matched — show?" hint. Computed against the full session list
  // so we count even when the row was filtered out by the project/time
  // dimensions too.
  const excludedMatchCount = useMemo(() => {
    if (deepHits.size === 0) return 0;
    let n = 0;
    for (const s of sessions) {
      const k = `${s.source}:${s.id}`;
      if (excluded.has(k) && deepHits.has(k)) n++;
    }
    return n;
  }, [sessions, excluded, deepHits]);

  // Cross-source and excluded panels are tied to the LAST submitted query.
  // Once the user starts editing the input again, both are stale — gate
  // their visibility on "live input still equals the submitted query" so
  // they vanish mid-edit without nuking the underlying state (an actual
  // re-submit re-evaluates against the fresh query and brings them back).
  const submittedMatchesLive = !!submitted && submitted === query.trim();
  const hasFilters = !!query || !!project || timeFilter !== 'all' || sort !== 'relevance' || favOnly;
  // Loading state — sessions are still being scanned from disk. We show a
  // skeleton list rather than blanking; "blank for a moment" was the v0 bug
  // because both empty-states' conditions were unreachable while loading.
  const isLoading = loading && sessions.length === 0;
  const showHint = !hasFilters && !submitted && filteredRows.length === 0 && !isLoading;
  // Mid-grep should NOT flash "No results" — a 1-3s deep search would
  // otherwise show the empty state for the entire scan and then snap to
  // results. We still render the deep-loading overlay so the user gets
  // active feedback.
  const noResults = hasFilters && filteredRows.length === 0 && !isLoading && !deepLoading;

  const displayRows = useMemo(() => filteredRows.slice(0, visibleCount), [filteredRows, visibleCount]);
  const hasMore = filteredRows.length > visibleCount;
  const loadMore = () => setVisibleCount(c => Math.min(c + PAGE_SIZE, filteredRows.length));

  return (
    <Surface kind="pane" as="main" data-pane="detail" className="flex-1 min-w-0 min-h-0 overflow-hidden bg-surface border border-border rounded-2xl flex flex-col">
      <header className="flex-shrink-0 px-8 pt-7 pb-4 border-b border-border-soft">
        <div className="mb-3">
          <h1 className="text-[22px] font-bold text-text leading-tight">{t('search.title')}</h1>
          <p className="text-[12.5px] text-text-muted mt-0.5">{t('search.subtitle')}</p>
        </div>

        <form onSubmit={onSubmit}>
          <div className="relative">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted pointer-events-none" />
            <TextInput
              id="deep-search-input"
              ref={inputRef}
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Escape' && deepLoading) { e.preventDefault(); cancelDeep(); } }}
              placeholder={t('search.placeholder')}
              style={{ paddingRight: trailingInset || undefined }}
              className="w-full pl-10 pr-3 h-11 bg-surface border border-border rounded-xl text-[14px] outline-none focus:border-accent transition"
            />
            <div ref={trailingRef} className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
              {query && (
                <Button variant="icon" type="button" onClick={() => {
                  abandonDeep();
                  setQuery('');
                  setSubmitted('');
                  setDeepHits(new Map());
                  // Both nudges are tied to the prior query; clearing it
                  // must clear them too so the next query starts clean.
                  setCrossSourceHits(null);
                  setShowExcludedMatches(false);
                }} className="p-1 rounded text-text-muted hover:bg-muted" title={t('common.clear')}>
                  <X className="w-3.5 h-3.5" />
                </Button>
              )}
              {deepLoading ? (
                // Same slot as the submit button so the row doesn't reflow
                // when a search starts or stops. Distinct keys are required:
                // with a reused node, React flips it back to type="submit"
                // before the click's default action runs, so Stop would
                // resubmit the form and restart the search.
                <Button
                  variant="secondary"
                  key="stop"
                  type="button"
                  onClick={cancelDeep}
                  className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md text-[11.5px] font-semibold transition bg-muted text-text hover:bg-border"
                  title={t('search.stop.tooltip')}
                >
                  <Square className="w-3 h-3 fill-current" />
                  {t('search.stop')}
                  <Surface kind="kbd" as="kbd" className="text-[10px] px-1 py-0 rounded border font-mono border-border-soft text-text-muted">Esc</Surface>
                </Button>
              ) : (
                <Button
                  variant="primary"
                  key="submit"
                  type="submit"
                  disabled={!query.trim()}
                  className={cn(
                    'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md text-[11.5px] font-semibold transition disabled:opacity-40 disabled:cursor-not-allowed',
                    query.trim() ? 'bg-accent text-on-accent hover:opacity-90' : 'bg-muted text-text-muted',
                  )}
                  title={t('search.deep.tooltip')}
                >
                  <Search className="w-3 h-3" />
                  {t('search.deepSearch')}
                  <Surface kind="kbd" as="kbd" className={cn('text-[10px] px-1 py-0 rounded border font-mono', query.trim() ? 'border-on-accent/30 text-on-accent' : 'border-border-soft text-text-muted')}>↵</Surface>
                </Button>
              )}
            </div>
          </div>
          <p className="text-[10.5px] text-text-muted mt-1.5">{t('search.hint')}</p>
        </form>

        <div className="flex flex-wrap items-center gap-2 mt-3">
          <SelectChip
            icon={<Filter className="w-3 h-3" />}
            label={project ? (projectShortName(projectOptions.find(([d]) => d === project)?.[1].cwd || '') || 'Project') : t('search.allProjects')}
            value={project}
            onChange={setProject}
            options={[{ value: '', label: t('search.allProjects') }, ...projectOptions.map(([dir, info]) => ({
              value: dir,
              label: `${projectShortName(info.cwd) || cleanDisplayText(info.cwd)} (${info.count})`,
            }))]}
          />
          <SelectChip
            icon={<Clock className="w-3 h-3" />}
            label={t(TIME_KEYS[timeFilter] as any)}
            value={timeFilter}
            onChange={(v) => setTimeFilter(v as TimeFilter)}
            options={(Object.keys(TIME_KEYS) as TimeFilter[]).map(k => ({ value: k, label: t(TIME_KEYS[k] as any) }))}
          />
          <Button
            variant="chip"
            active={favOnly}
            onClick={() => setFavOnly(v => !v)}
            className={cn(
              'inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-[12px] font-medium border transition-colors',
              favOnly ? 'bg-amber-50 border-amber-200 text-amber-700 dark:bg-amber-900/30 dark:border-amber-700/40 dark:text-amber-300' : 'bg-surface border-border-soft text-text-muted hover:bg-muted'
            )}
          >
            <Star className={cn('w-3 h-3', favOnly && 'fill-amber-400 text-amber-400')} />
            {t('search.favorites')}
          </Button>
          <div className="ml-auto flex items-center gap-2">
            <SelectChip
              label={`${t('search.sortPrefix')}: ${t(SORT_KEYS[sort] as any)}`}
              value={sort}
              onChange={(v) => setSort(v as Sort)}
              options={(Object.keys(SORT_KEYS) as Sort[]).map(k => ({ value: k, label: t(SORT_KEYS[k] as any) }))}
              align="right"
            />
            {hasFilters && (
              <Button variant="link" onClick={clearAll} className="text-[11.5px] text-text-muted hover:text-text underline-offset-2 hover:underline">{t('common.clear')}</Button>
            )}
          </div>
        </div>

        {!query && recent.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <Surface kind="eyebrow" as="span" className="text-[10.5px] uppercase tracking-wider font-semibold text-text-muted mr-1">{t('search.recent')}</Surface>
            {recent.map(r => (
              <Button variant="chip" key={r} onClick={() => { setQuery(r); submitDeep(r); }} className="px-2.5 py-1 rounded-full text-[11.5px] bg-muted/60 border border-border-soft text-text-muted hover:text-text hover:border-border transition">
                {r}
              </Button>
            ))}
            <Button variant="ghost" onClick={() => setRecent([])} className="ml-1 text-[10.5px] text-text-muted hover:text-text">{t('common.clear').toLowerCase()}</Button>
          </div>
        )}
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto px-8 pt-4 pb-8">
        {isLoading ? (
          <SkeletonResults />
        ) : (
          <>
            <ResultsHeading
              count={filteredRows.length}
              shown={displayRows.length}
              deepLoading={deepLoading}
            />
            {/* Excluded-match nudge — appears whenever deep search found
                content in sessions the user previously excluded, so they can
                opt-in to see them without going to Settings → Excluded.
                Hidden while the user is editing past the submitted query
                so the count + label match what's actually being displayed. */}
            {excludedMatchCount > 0 && submittedMatchesLive && (
              <Button
                variant="chip"
                active={showExcludedMatches}
                onClick={() => setShowExcludedMatches(v => !v)}
                className={cn(
                  'mb-3 inline-flex items-center gap-2 px-3 py-1.5 rounded-md text-[11.5px] border transition',
                  showExcludedMatches
                    ? 'bg-amber-50 border-amber-200 text-amber-700 dark:bg-amber-900/30 dark:border-amber-700/40 dark:text-amber-300'
                    : 'bg-muted/40 border-border-soft text-text-muted hover:text-text hover:border-border'
                )}
              >
                <X className="w-3 h-3" />
                {showExcludedMatches
                  ? t('search.excludedHide', { n: excludedMatchCount })
                  : t('search.excludedShow', { n: excludedMatchCount })}
              </Button>
            )}
            {displayRows.length === 0 ? (
              // First-search-or-zero-prior-results path: no rows to dim, so
              // the dim-and-overlay strategy used in the populated branch
              // doesn't apply. Render the loading overlay alone over a
              // dedicated empty container so the user still sees active
              // feedback during the scan instead of a blank pane.
              deepLoading ? (
                <div className="relative min-h-[200px]">
                  <DeepLoadingOverlay />
                </div>
              ) :
              showHint ? <EmptyState onPick={(q) => { setQuery(q); inputRef.current?.focus(); }} /> :
              noResults ? <NoResults currentSource={currentSource} crossSourceHits={submittedMatchesLive ? crossSourceHits : null} query={submitted || query} onSwitchSource={(s) => {
                // Stage the query on a ref BEFORE flipping source so the
                // source-change effect sees it and commits the carry-over in
                // the same React tick — no timers, no visible clear+refill.
                const q = (submitted || query).trim();
                if (q) pendingCrossSourceQueryRef.current = q;
                setCurrentSource(s);
              }} /> : null
            ) : (
              // While a new deep search runs, dim + de-saturate the prior
              // results AND show a top progress bar over the list. Doesn't
              // block scrolling — user can still browse the old rows; the
              // visual cue prevents the "I hit Enter, nothing happened"
              // feeling that an inert list creates during a 1-3s grep.
              <div className="relative">
                <div className={cn(
                  'animate-fade-up transition-[opacity,filter] duration-200 ease-out',
                  deepLoading && 'opacity-50 saturate-50 pointer-events-none'
                )}>
                  <ResultsLayout
                    rows={displayRows}
                    query={submitted || query}
                    favorites={favorites}
                    onSelect={onSelectSession}
                    onToggleFav={onToggleFavorite}
                    onStatus={onStatus}
                  />
                  <MoreSentinel hasMore={hasMore} onLoad={loadMore} shown={displayRows.length} total={filteredRows.length} />
                </div>
                {deepLoading && <DeepLoadingOverlay />}
              </div>
            )}
          </>
        )}
      </div>
    </Surface>
  );
}

/* ============================== Result row ============================== */

// Shared resume handler — every result-row layout (list / timeline / card)
// exposes the same "open in terminal" affordance, so the platform-capability
// probe + iTerm-vs-Terminal selection + status feedback live in one hook
// rather than being duplicated three times. Returns a handler ready to wire
// to the Resume button's onClick.
function useResumeHandler(row: ResultRowData, onStatus: (msg: string) => void) {
  const { t } = useTranslation();
  const [prefs] = useDisplayPrefs();
  const caps = useSystemCapabilities();
  const useITerm = caps?.platform === 'darwin' && caps.terminals.iterm && prefs.preferredTerminal === 'iterm';
  return async (e: React.MouseEvent) => {
    e.stopPropagation();
    const fn = useITerm ? window.api.openInITerm : window.api.openInTerminal;
    const label = useITerm ? 'iTerm' : 'Terminal';
    try {
      await fn(row.session.id, row.session.filePath, row.session.source);
      onStatus(t('status.openedIn', { target: label }));
      setTimeout(() => onStatus(''), 2500);
    } catch (err: any) { showError(t('status.error', { error: err.message })); }
  };
}

/* ============================== Heading + sentinel ============================== */

function ResultsHeading({ count, shown, deepLoading }: {
  count: number;
  shown: number;
  deepLoading: boolean;
}) {
  const { t } = useTranslation();
  const showingAll = shown >= count;
  return (
    <div className="flex items-center justify-between mb-3">
      <div className="text-[11.5px] text-text-muted">
        {deepLoading ? (
          <span className="inline-flex items-center gap-1.5"><span className="w-1.5 h-1.5 rounded-full bg-accent animate-pulse" /> {t('search.searchingAll')}</span>
        ) : (
          <>
            <span className="tabular-nums font-semibold text-text">{count}</span> {count === 1 ? t('search.result') : t('search.results')}
            {!showingAll && count > 0 && <span className="text-text-muted/70"> · {t('search.showingFirst', { n: shown })}</span>}
          </>
        )}
      </div>
    </div>
  );
}

// Renders search results as a timeline: rows grouped by day with relative date
// headers ("Today" / "Yesterday"), a continuous vertical track, a per-row time
// column, and a tinted bullet dot at each anchor.
function ResultsLayout({ rows, query, favorites, onSelect, onToggleFav, onStatus }: {
  rows: ResultRowData[];
  query: string;
  favorites: Set<string>;
  onSelect: (id: string) => void;
  onToggleFav: (id: string) => void;
  onStatus: (msg: string) => void;
}) {
  const { t, locale } = useTranslation();
  // Group rows by day; render relative date headers ("Today" / "Yesterday")
  // with N results, a vertical track on the left, a time column per row, and a
  // tinted bullet dot at each row anchor.
  const groups = new Map<string, ResultRowData[]>();
  for (const r of rows) {
    const ms = sessionTimestamp(r.session);
    const ts = ms ? new Date(ms) : null;
    const key = ts
      ? `${ts.getFullYear()}-${String(ts.getMonth() + 1).padStart(2, '0')}-${String(ts.getDate()).padStart(2, '0')}`
      : 'unknown';
    const list = groups.get(key) || [];
    list.push(r);
    groups.set(key, list);
  }
  const sortedKeys = [...groups.keys()].sort((a, b) => b.localeCompare(a));
  return (
    <div className="flex flex-col gap-8">
      {sortedKeys.map(k => (
        <div key={k}>
          {/* Day header — bold relative label + count */}
          <div className="flex items-baseline gap-2 mb-4">
            <h3 className="text-[15px] font-bold text-text">{relDayLabel(k, t, locale)}</h3>
            <span className="text-[11.5px] text-text-muted">
              {groups.get(k)!.length} {groups.get(k)!.length === 1 ? t('search.result') : t('search.results')}
            </span>
          </div>
          {/* Continuous vertical track across the whole day group. */}
          <div className="relative">
            <span className="absolute top-2 bottom-2 left-[84px] w-px bg-border-soft" aria-hidden />
            <div className="flex flex-col gap-5">
              {groups.get(k)!.map(r => (
                <TimelineItem
                  key={`${r.session.source}:${r.session.id}`}
                  row={r}
                  isFav={favorites.has(`${r.session.source}:${r.session.id}`)}
                  query={query}
                  locale={locale}
                  onSelect={onSelect}
                  onToggleFav={onToggleFav}
                  onStatus={onStatus}
                />
              ))}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

// ===== Timeline helpers =====

// "2026-06-01" → "Today" / "Yesterday" / "Jun 11" etc, based on the user's
// local clock. Used for timeline group headers per the reference screenshot.
// `tr` is the i18n translator from the calling component — passed in so the
// fixed labels follow the active locale.
// Every `toLocale*String` call builds a fresh Intl formatter, and these run
// once per result row per render — the same cost that put `fmtDate` at the top
// of a nav-switch profile before it was cached in lib/format.ts. Here the
// locale is a prop (the app's i18n picker, not the host default), so the cache
// is keyed by locale as well as by shape.
const DATE_SHAPES = {
  dayFull: { month: 'short', day: 'numeric', year: 'numeric' },
  dayShort: { month: 'short', day: 'numeric' },
  weekday: { weekday: 'long' },
  timeHM: { hour: '2-digit', minute: '2-digit' },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>;

const intlCache = new Map<string, Intl.DateTimeFormat>();
function fmt(locale: string, shape: keyof typeof DATE_SHAPES): Intl.DateTimeFormat {
  const key = `${locale}|${shape}`;
  let f = intlCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, DATE_SHAPES[shape]);
    intlCache.set(key, f);
  }
  return f;
}

function relDayLabel(key: string, tr: (k: any) => string, locale: string): string {
  if (key === 'unknown') return tr('search.day.undated');
  const today = new Date();
  const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const [y, m, d] = key.split('-').map(Number);
  const day = new Date(y, m - 1, d);
  const diffDays = Math.round((t.getTime() - day.getTime()) / 86_400_000);
  if (diffDays < 0) {
    // Future date (clock skew on the writing machine, or corrupt JSONL). Don't
    // call it "Today" or a past weekday; surface the actual calendar date so
    // the user can spot the bad data.
    return fmt(locale, 'dayFull').format(day);
  }
  if (diffDays === 0) return tr('search.day.today');
  if (diffDays === 1) return tr('search.day.yesterday');
  // Pass the user's selected app locale so weekday / month names follow the
  // i18n picker instead of the OS default ("Wednesday" vs "周三").
  if (diffDays < 7) return fmt(locale, 'weekday').format(day);
  return fmt(locale, day.getFullYear() === t.getFullYear() ? 'dayShort' : 'dayFull').format(day);
}

function formatTimeHM(ts: string | null, locale: string): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  // Let the locale decide 12 vs 24-hour. zh-CN/de/fr/ru expect 24h; en
  // expects AM/PM. Forcing hour12 made the timeline look wrong outside en.
  return fmt(locale, 'timeHM').format(d);
}

function TimelineItem({ row, isFav, query, locale, onSelect, onToggleFav, onStatus }: {
  row: ResultRowData;
  isFav: boolean;
  query: string;
  locale: string;
  onSelect: (id: string) => void;
  onToggleFav: (id: string) => void;
  onStatus: (msg: string) => void;
}) {
  const { t } = useTranslation();
  const handleResume = useResumeHandler(row, onStatus);
  // Layout: [time column 76px | gutter 16px (where dot sits at left edge) | card]
  // The day-group's parent draws the continuous track at left:84px which goes
  // through the gutter; each row places its dot at the same x to land on the
  // track, vertically anchored to the title baseline.
  return (
    <Surface
      kind="row"
      role="button"
      tabIndex={0}
      onClick={() => onSelect(srcKey(row.session))}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(srcKey(row.session)); } }}
      className="group relative grid grid-cols-[76px_minmax(0,1fr)] gap-4 items-stretch cursor-pointer outline-none min-w-0"
    >
      {/* Time column — day-scoped HH:MM, top-aligned to the card's title row. */}
      <div className="pt-4 pr-2 text-right">
        <span className="text-[11.5px] tabular-nums text-text-muted">{formatTimeHM(row.session.lastTs, locale)}</span>
      </div>
      {/* Bullet dot — absolutely positioned to land on the track. Top offset
         picked to vertically center on the card's title row (~18px down inside
         the card, which has py-4). */}
      <span
        className="absolute left-[80px] top-[22px] w-2 h-2 rounded-full bg-accent ring-2 ring-surface"
        aria-hidden
      />
      {/* Card — min-w-0 lets the truncate-h3 child shrink below its natural
         width; without it, long titles push the card past the grid column. */}
      <Surface kind="card" className="rounded-xl border border-border-soft group-hover:border-border bg-surface px-4 py-4 transition ml-2 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          {isFav && <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400 flex-shrink-0" />}
          <h3 className="text-[14.5px] font-semibold text-text truncate flex-1">{highlight(row.title, query)}</h3>
          <span className="flex flex-col items-end leading-none gap-0.5 flex-shrink-0">
            <span className="text-[11.5px] text-text-muted tabular-nums">{fmtTime(row.session.lastTs, t)}</span>
            {row.session.firstTs && (
              <span className="text-[10px] text-text-muted/60 tabular-nums" title={`${t('info.row.created')} ${fmtDate(row.session.firstTs)}`}>{fmtDate(row.session.firstTs)}</span>
            )}
          </span>
          <Button variant="icon" onClick={e => { e.stopPropagation(); onToggleFav(row.session.id); }} className="p-1 rounded hover:bg-muted">
            <Star className={cn('w-3.5 h-3.5', isFav ? 'fill-amber-400 text-amber-400' : 'text-text-muted')} />
          </Button>
        </div>
        <div className="flex items-center gap-2 mt-2 text-[12px] text-text-muted">
          <span className="truncate">{row.project}</span>
          {row.branch && (
            <span className="flex items-center gap-1 text-amber-600 dark:text-amber-400 flex-shrink-0"><GitBranch className="w-3 h-3" />{row.branch}</span>
          )}
        </div>
        <MatchBlock row={row} query={query} compact />
        <div className="flex items-center gap-2 mt-2 text-[11.5px] text-text-muted tabular-nums">
          <span>{fmtTokens(row.tokens)} {t('units.tokens')}</span>
          <span className="text-text-muted/50">·</span>
          <span>{row.msgs} {t('units.msgs')}</span>
          {/* Hover-revealed Resume — same affordance as list mode, lives in
             the meta row so it never displaces the card content. */}
          <Button variant="secondary" onClick={handleResume} className="ml-auto inline-flex items-center gap-1 px-2 h-6 rounded-md bg-accent-soft text-accent text-[11px] font-semibold opacity-0 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent transition">
            <Play className="w-3 h-3" /> {t('detail.btn.resume')}
          </Button>
        </div>
      </Surface>
    </Surface>
  );
}

function MoreSentinel({ hasMore, onLoad, shown, total }: { hasMore: boolean; onLoad: () => void; shown: number; total: number }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const fired = useRef(false);
  useEffect(() => {
    if (!hasMore) return;
    const el = ref.current;
    if (!el) return;
    fired.current = false;
    const io = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting && !fired.current) {
        fired.current = true;
        onLoad();
      }
    }, { rootMargin: '300px' });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, onLoad, shown]);
  if (!hasMore) return null;
  return (
    <div ref={ref} className="flex items-center justify-center gap-2 py-6 text-[11.5px] text-text-muted">
      <span className="w-1.5 h-1.5 rounded-full bg-accent/60 animate-pulse" />
      <span>{t('search.loadingMore')} <span className="tabular-nums">{shown} / {total}</span></span>
    </div>
  );
}

/* ============================== Select chip ============================== */

type ChipOption = { value: string; label: string };
function SelectChip({ icon, label, value, onChange, options, align = 'left' }: {
  icon?: React.ReactNode;
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: ChipOption[];
  align?: 'left' | 'right';
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    if (open) document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const active = value !== '' && value !== 'all' && value !== 'relevance';
  return (
    <div ref={ref} className="relative">
      <Button
        variant="chip"
        active={active}
        onClick={() => setOpen(v => !v)}
        className={cn(
          'inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-[12px] font-medium border transition-colors whitespace-nowrap',
          active ? 'bg-accent-soft border-accent/30 text-accent' : 'bg-surface border-border-soft text-text-muted hover:bg-muted hover:text-text'
        )}
      >
        {icon}
        <span>{label}</span>
        <ChevronDown className="w-3 h-3 opacity-60" />
      </Button>
      {open && (
        <Surface kind="popover" className={cn(
          'absolute top-full mt-1 z-30 min-w-[180px] max-h-[300px] overflow-y-auto rounded-lg border border-border bg-elevated shadow-pop p-1',
          align === 'right' ? 'right-0' : 'left-0'
        )}>
          {options.map(o => (
            <Button
              variant="option"
              active={o.value === value}
              key={o.value}
              onClick={() => { onChange(o.value); setOpen(false); }}
              className={cn(
                'w-full text-left px-2.5 py-1.5 rounded text-[12.5px] hover:bg-muted',
                o.value === value && 'bg-accent-soft text-accent font-medium'
              )}
            >
              {o.label}
            </Button>
          ))}
        </Surface>
      )}
    </div>
  );
}

/* ============================== Empty + no-results + highlight ============================== */

// Skeleton list shown while sessions are still being read from disk. Six rows
// of pulse-shimmer placeholders matching the real ResultRow shape so the layout
// doesn't shift when content arrives.
// Soft cue overlaid on the prior results while a fresh deep search runs.
// Two layers: a sticky pill at the top of the scroll area (so it follows
// the user when scrolling), and a thin animated bar pinned to the top edge
// of the results region for peripheral-vision feedback. Translucent so it
// reads as "working", not "blocking".
function DeepLoadingOverlay() {
  const { t } = useTranslation();
  return (
    <>
      <span
        aria-hidden
        className="absolute top-0 left-0 right-0 h-[2px] overflow-hidden rounded-t bg-accent/10 z-10"
      >
        <span className="absolute inset-y-0 left-0 w-1/3 bg-accent/70 animate-progress-sweep" />
      </span>
      <div
        role="status"
        aria-live="polite"
        className="sticky top-2 z-10 flex justify-center pointer-events-none"
      >
        <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-elevated/90 backdrop-blur border border-border-soft shadow-soft text-[11.5px] text-text-dim">
          <span className="w-2 h-2 rounded-full bg-accent animate-pulse" />
          {t('search.searchingAll')}
        </span>
      </div>
    </>
  );
}

function SkeletonResults() {
  return (
    <div className="animate-fade-in">
      <div className="flex items-center justify-between mb-3">
        <div className="h-3 w-24 rounded bg-muted/60 animate-pulse-soft" />
      </div>
      <div className="flex flex-col gap-2">
        {Array.from({ length: 6 }).map((_, i) => (
          <SkeletonRow key={i} delayMs={i * 60} />
        ))}
      </div>
    </div>
  );
}

function SkeletonRow({ delayMs = 0 }: { delayMs?: number }) {
  return (
    <div
      className="rounded-xl border border-border-soft bg-surface px-4 py-3 flex items-start gap-3 opacity-0 animate-fade-up"
      style={{ animationDelay: `${delayMs}ms`, animationFillMode: 'forwards' }}
    >
      <div className="flex-1 min-w-0 space-y-2">
        <div className="flex items-center gap-2">
          <div className="h-3.5 rounded bg-muted/70 animate-pulse-soft" style={{ width: `${60 + (delayMs % 30)}%` }} />
          <div className="ml-auto h-3 w-10 rounded bg-muted/50 animate-pulse-soft" />
        </div>
        <div className="flex items-center gap-2">
          <div className="h-2.5 w-20 rounded bg-muted/50 animate-pulse-soft" />
          <div className="h-2.5 w-16 rounded bg-amber-200/40 dark:bg-amber-800/30 animate-pulse-soft" />
        </div>
        <div className="flex items-center gap-3">
          <div className="h-2.5 w-14 rounded bg-muted/40 animate-pulse-soft" />
          <div className="h-2.5 w-12 rounded bg-muted/40 animate-pulse-soft" />
        </div>
      </div>
    </div>
  );
}

function EmptyState({ onPick }: { onPick: (q: string) => void }) {
  const { t } = useTranslation();
  return (
    <div className="text-center mt-20 max-w-md mx-auto">
      <div className="w-14 h-14 mx-auto rounded-2xl bg-accent-soft border border-accent/20 flex items-center justify-center mb-3">
        <Search className="w-6 h-6 text-accent" />
      </div>
      <h2 className="text-[16px] font-semibold text-text">{t('search.empty.title')}</h2>
      <p className="text-[12.5px] text-text-muted mt-1.5 mb-5">{t('search.empty.hint')}</p>
      <div className="flex flex-wrap justify-center gap-1.5">
        {SUGGESTED_PROMPTS.map(p => (
          <Button variant="chip" key={p.seed} onClick={() => onPick(p.seed)} className="px-2.5 py-1 rounded-full text-[11.5px] bg-muted/40 border border-border-soft text-text-muted hover:text-text hover:border-border">
            {t(p.labelKey)}
          </Button>
        ))}
      </div>
    </div>
  );
}

function NoResults({ currentSource, crossSourceHits, query, onSwitchSource }: {
  currentSource: SessionSource;
  crossSourceHits: number | null;
  query: string;
  onSwitchSource: (s: SessionSource) => void;
}) {
  const { t } = useTranslation();
  const otherSource: SessionSource = currentSource === 'claude' ? 'codex' : 'claude';
  const otherDef = getSource(otherSource);
  const currentDef = getSource(currentSource);
  const showCross = crossSourceHits != null && crossSourceHits > 0;
  return (
    <div className="text-center mt-20 max-w-md mx-auto">
      <div className="w-14 h-14 mx-auto rounded-2xl bg-muted border border-border-soft flex items-center justify-center mb-3">
        <Search className="w-6 h-6 text-text-muted" />
      </div>
      <h2 className="text-[16px] font-semibold text-text">{t('search.noResults')}</h2>
      <p className="text-[12.5px] text-text-muted mt-1.5">
        {showCross ? t('search.noResultsHintInSource', { source: currentDef.label }) : t('search.noResultsHint')}
      </p>
      {showCross && (
        <Button
          variant="primary"
          onClick={() => onSwitchSource(otherSource)}
          className="mt-5 inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-accent text-on-accent text-[12.5px] font-semibold hover:opacity-90"
          title={t('search.switchSourceTitle', { source: otherDef.label, q: query })}
        >
          <ArrowRightLeft className="w-3.5 h-3.5" />
          {t('search.foundInOther', { n: crossSourceHits, source: otherDef.label })}
        </Button>
      )}
    </div>
  );
}

// "Matched in X" pill row + snippet — shared by list, timeline, and card
// modes so the user always sees WHY a session matched the query, not just
// that it did. Without this in timeline/card, the user saw a row with no
// hint of where the query landed — looked like noise.
function MatchBlock({ row, query, compact = false }: { row: ResultRowData; query: string; compact?: boolean }) {
  const { t } = useTranslation();
  if (!row.snippet && !hasShallowMatch(row, query)) return null;
  const sources = getMatchSources(row, query);
  return (
    <Surface kind="panel" className={cn('rounded-md bg-accent-soft/40 border border-accent/15 px-2.5 py-1.5', compact ? 'mt-2' : 'mt-2')}>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[10px] uppercase tracking-wider font-semibold text-accent/70 mb-1">
        <Search className="w-2.5 h-2.5" />
        <span>{t('search.matchedIn')}</span>
        {sources.map((src, i) => (
          <Surface kind="badge" as="span" key={i} className="inline-flex items-center gap-1 normal-case tracking-normal text-[10.5px] font-semibold bg-accent/10 text-accent rounded px-1.5 py-0.5">
            {t(src.labelKey)}
            {src.count != null && src.count > 1 && <span className="tabular-nums text-accent/70 font-normal">·{src.count}</span>}
          </Surface>
        ))}
      </div>
      {row.snippet && (
        <p className={cn('text-[12px] text-text leading-snug', compact ? 'line-clamp-2' : 'line-clamp-3')}>
          …{highlight(cleanDisplayText(row.snippet), query)}…
        </p>
      )}
    </Surface>
  );
}

// Derive "Matched in X" chips from what we know on the frontend (title / repo / branch)
// plus the per-role breakdown the backend deepSearch returns. Order = strongest signal first.
// Multi-term OR: any term hitting the field counts.
function getMatchSources(row: ResultRowData, query: string): Array<{ labelKey: TKey; count?: number }> {
  const terms = tokenizeQuery(query);
  if (terms.length === 0) return [];
  const out: Array<{ labelKey: TKey; count?: number }> = [];
  const titleLower = row.title.toLowerCase();
  const projLower = row.project.toLowerCase();
  const branchLower = row.branch?.toLowerCase() ?? '';
  if (terms.some(t => titleLower.includes(t))) out.push({ labelKey: 'search.matchSource.title' });
  if (terms.some(t => projLower.includes(t))) out.push({ labelKey: 'search.matchSource.repository' });
  if (branchLower && terms.some(t => branchLower.includes(t))) out.push({ labelKey: 'search.matchSource.branch' });
  const s = row.sources;
  if (s) {
    if (s.assistant > 0) out.push({ labelKey: 'search.matchSource.assistant', count: s.assistant });
    if (s.user > 0) out.push({ labelKey: 'search.matchSource.userPrompt', count: s.user });
    if (s.summary > 0) out.push({ labelKey: 'search.matchSource.summary', count: s.summary });
    if (s.tool > 0) out.push({ labelKey: 'search.matchSource.toolOutput', count: s.tool });
  }
  return out.slice(0, 4);
}

function hasShallowMatch(row: ResultRowData, query: string): boolean {
  const terms = tokenizeQuery(query);
  if (terms.length === 0) return false;
  const t = row.title.toLowerCase();
  const p = row.project.toLowerCase();
  const b = row.branch?.toLowerCase() ?? '';
  return terms.some(term => t.includes(term) || p.includes(term) || (b && b.includes(term)));
}

// OR-tokenizer — mirrors backend tokenizeQuery so frontend filter / highlight
// stay aligned with deepSearch semantics. Quoted "phrases" stay glued.
function tokenizeQuery(query: string): string[] {
  const out: string[] = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query)) !== null) {
    const t = (m[1] || m[2] || '').toLowerCase().trim();
    if (t.length >= 2 && !out.includes(t)) out.push(t);
  }
  return out;
}

function highlight(text: string, query: string): React.ReactNode {
  const terms = tokenizeQuery(query);
  if (terms.length === 0) return text;
  try {
    const escaped = terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    // Split with `g`; test each part with a non-global anchored regex so
    // .test()'s lastIndex doesn't stride past every other matched chunk.
    const splitRe = new RegExp(`(${escaped.join('|')})`, 'gi');
    const matchRe = new RegExp(`^(${escaped.join('|')})$`, 'i');
    const parts = text.split(splitRe);
    return parts.map((p, i) => p && matchRe.test(p) ? <mark key={i} className="bg-accent/20 text-accent rounded px-0.5">{p}</mark> : <span key={i}>{p}</span>);
  } catch { return text; }
}
