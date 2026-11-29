import { Search, Star, GitBranch, X, Play, Copy, FolderOpen, StarOff, Filter, Plus, Pencil, Terminal, Fingerprint } from 'lucide-react';
import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import { useVirtualizer } from '@tanstack/react-virtual';
import { cn } from '../lib/utils';
import { Button, Label, Select, Surface, TextInput, useSkinClass } from '../ui';
import { cleanDisplayText, fmtTime, fmtDate, fmtTokens, kbdShortcut, projectColor, projectInitial, projectTextColor, sessionTimestamp, visibleMessageCount } from '../lib/format';
import { resolveSessionTitle, projectShortName, meaningfulBranch } from '../lib/sessionTitle';
import { groupSessions, type GroupKey } from '../lib/timelineGroup';
import { matchesExcludeRule } from '../lib/excludeRules';
import { srcKey, useCurrentSource } from '../lib/sources';
import type { SessionMeta } from '../types';
import type { Filters } from './SessionsView';
import { useTranslation } from '../lib/I18nProvider';
import { useSystemCapabilities } from '../lib/systemCapabilities';
import { useDisplayPrefs } from '../lib/displayPrefs';
import type { TKey } from '../lib/i18n';
import { hasLiveTerminal, subscribeTerminals, terminalCount, terminalsSignature } from '../lib/terminals';
import { showError } from '../lib/errorToast';
import { isDemoModeOn } from '../lib/demoMode';
import { useTrailingInset } from '../lib/trailingInset';

type Props = {
  items: SessionMeta[];
  // Same filters as `items` but without the project filter — feeds the project
  // picker dropdown so it keeps offering every project after one is selected.
  projectChoices: SessionMeta[];
  sessions: SessionMeta[];
  favorites: Set<string>;
  // `excluded` is the effective set (manual + rule); `manualExcluded` is the
  // user-toggleable raw one. We need both because the per-row Restore action
  // only flips the manual flag — for a rule-matched row, calling toggle would
  // either silently add a manual entry (without restoring) or remove one that
  // wasn't there. Splitting lets the menu show "Hidden by rule" instead.
  excluded: Set<string>;
  manualExcluded: Set<string>;
  excludeRules: string[];
  onExcludeRulesChange: (next: string[]) => void;
  activeId: string | null;
  filters: Filters;
  view: 'sessions' | 'favorites' | 'terminals' | 'excluded';
  onSelect: (id: string) => void;
  onFilters: (f: Filters) => void;
  onToggleFavorite: (id: string) => void;
  onToggleExclude: (id: string) => void;
  loading?: boolean;
  inventoryReady?: boolean;
  onStatus: (msg: string) => void;
};

const TIME_OPTIONS: Array<{ value: Filters['time']; labelKey: TKey; shortKey: TKey }> = [
  { value: 'all', labelKey: 'list.timeAll', shortKey: 'list.timeShort.all' },
  { value: '3', labelKey: 'list.time3d', shortKey: 'list.timeShort.3d' },
  { value: '7', labelKey: 'list.time7d', shortKey: 'list.timeShort.7d' },
  { value: '30', labelKey: 'list.time30d', shortKey: 'list.timeShort.30d' },
];

// Re-filtering the inventory is cheap per session and not cheap over a few
// thousand of them, and every committed keystroke also makes the virtualizer
// re-measure the whole list. Holding the commit until typing pauses turns a
// word into one pass instead of one per character. Short enough that a reader
// who types and stops never notices waiting for it.
const QUERY_DEBOUNCE_MS = 160;

const SORT_OPTIONS: Array<{ value: Filters['sort']; labelKey: TKey }> = [
  { value: 'recent', labelKey: 'list.sortNewest' },
  { value: 'tokens', labelKey: 'list.sortTokens' },
  { value: 'messages', labelKey: 'list.sortMessages' },
];

export function SessionList({ items, projectChoices, sessions, favorites, excluded, manualExcluded, excludeRules, onExcludeRulesChange, activeId, filters, view, onSelect, onFilters, onToggleFavorite, onToggleExclude, loading = false, inventoryReady = false, onStatus }: Props) {
  // Terminals live outside React (lib/terminals owns them so they survive
  // session switches), so the list has to be told when one starts or stops.
  // The signature, not a counter — a counter re-rendered this at the rate the
  // CLI animates its terminal title. See terminalsSignature.
  const [, setTerminalSig] = useState(terminalsSignature);
  useEffect(() => subscribeTerminals(() => setTerminalSig(terminalsSignature())), []);

  // The text box renders from `queryDraft` so every character appears at once;
  // `filters.query` — what actually filters — trails it by QUERY_DEBOUNCE_MS.
  const [queryDraft, setQueryDraft] = useState(filters.query);
  const [searchTrailingRef, searchTrailingInset] = useTrailingInset();
  const committedQueryRef = useRef(filters.query);
  const queryTimerRef = useRef<number | null>(null);
  // Read at commit time rather than captured, so a debounced commit that lands
  // after the user changed the project or sort doesn't write back the filters
  // as they were when the key was pressed.
  const filtersRef = useRef(filters);
  filtersRef.current = filters;

  // `filters.query` moving on its own — a view switch carrying that view's own
  // filters, or App clearing it on a jump from Search — has to reach the box.
  // Comparing against the last value committed from here is what tells an
  // outside change apart from this component's own echo.
  useEffect(() => {
    if (filters.query !== committedQueryRef.current) {
      committedQueryRef.current = filters.query;
      if (queryTimerRef.current != null) { clearTimeout(queryTimerRef.current); queryTimerRef.current = null; }
      setQueryDraft(filters.query);
    }
  }, [filters.query]);

  useEffect(() => () => { if (queryTimerRef.current != null) clearTimeout(queryTimerRef.current); }, []);

  const commitQuery = (value: string) => {
    committedQueryRef.current = value;
    onFilters({ ...filtersRef.current, query: value });
  };
  // Typing debounces; clearing and picking a suggestion are deliberate single
  // actions, so those apply straight away — waiting on an empty box would read
  // as the clear button not working.
  const setQuery = (value: string, immediate = false) => {
    setQueryDraft(value);
    if (queryTimerRef.current != null) { clearTimeout(queryTimerRef.current); queryTimerRef.current = null; }
    if (immediate) commitQuery(value);
    else queryTimerRef.current = window.setTimeout(() => { queryTimerRef.current = null; commitQuery(value); }, QUERY_DEBOUNCE_MS);
  };
  const { t } = useTranslation();
  const [currentSource] = useCurrentSource();
  // Signature of everything that changes the list's length/contents/order.
  // Feeds VirtualList's `key` so a wholesale swap (source flip, sort, project,
  // time window, or filter query) remounts the virtualizer instead of reusing
  // it with a stale scroll offset + measurement cache — the reuse left ghost
  // rows from the previous source/filter stranded at old positions. Background
  // SWR refreshes replace `sessions` WITHOUT changing this signature, so a
  // silent refresh keeps the user's scroll position (the virtualizer handles
  // incremental item changes fine — only wholesale swaps need the reset).
  const listKey = `${view}:${currentSource}:${filters.sort}:${filters.project}:${filters.time}:${filters.query}`;
  // Build the project dropdown from `projectChoices` — the same slice as
  // `items` but BEFORE the project filter applies. Using `items` collapses the
  // dropdown to just the current project after one selection, so the user can
  // never switch to a different project without clearing first.
  const projects = useMemo(() => {
    const m = new Map<string, { count: number; cwd: string }>();
    for (const s of projectChoices) {
      const cur = m.get(s.projectDir);
      if (cur) cur.count++;
      else m.set(s.projectDir, { count: 1, cwd: s.decodedCwd });
    }
    return [...m.entries()].sort((a, b) => b[1].count - a[1].count);
  }, [projectChoices]);

  const showGroups = filters.sort === 'recent';
  const groups = useMemo(
    () => showGroups ? groupSessions(items) : [{ key: null as unknown as GroupKey, items }],
    [items, showGroups]
  );

  return (
    <Surface
      kind="pane"
      data-pane="list"
      style={{ width: 'var(--list-width, 420px)' }}
      className="flex-shrink-0 border border-border rounded-2xl flex flex-col bg-surface min-w-0 min-h-0 overflow-hidden"
    >
      {view === 'excluded' && (
        <ExcludeRulesBar rules={excludeRules} onChange={onExcludeRulesChange} allSessions={sessions} />
      )}

      {/* Top toolbar — input is metadata-only filter over the visible list.
          Full-text deep search across JSONL content lives in the dedicated
          Search view (⌘K); running it from a history pane silently hid rows
          users could still see in the list and looked like a bug. */}
      <div className="px-4 pt-3 pb-2">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-text-muted pointer-events-none" />
          <TextInput
            id="history-search-input"
            type="search"
            value={queryDraft}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') setQuery('', true);
            }}
            placeholder={t('list.searchPlaceholder')}
            style={{ paddingRight: searchTrailingInset || undefined }}
            className="w-full pl-9 pr-3 h-10 bg-surface border border-border-soft rounded-[11px] text-[13px] outline-none focus:border-accent focus:ring-1 focus:ring-accent placeholder:text-text-muted"
          />
          {queryDraft ? (
            <Button
              ref={searchTrailingRef}
              variant="icon"
              onClick={() => setQuery('', true)}
              title={t('common.clear')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-md hover:bg-muted text-text-muted hover:text-text flex items-center justify-center"
            >
              <X className="w-3.5 h-3.5" />
            </Button>
          ) : (
            <Surface ref={searchTrailingRef} kind="kbd" as="kbd" className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] px-1.5 py-0.5 rounded bg-muted border border-border-soft text-text-muted font-mono">{kbdShortcut('K')}</Surface>
          )}
        </div>

        {/* Filter rows: project + time on row 1, sort on row 2. Two fixed rows
            so the layout stays predictable when the list pane is narrowed. */}
        {/* Responsive filter layout:
            - Wide (project + time fit ≥ basis sum): 2 rows · project+time / sort
            - Narrow:                                  3 rows · project / time / sort
            Sort always lives on its own row thanks to basis-full. */}
        <div className="mt-3 flex flex-wrap gap-2 min-w-0">
          <Select
            value={filters.project}
            onChange={e => onFilters({ ...filters, project: e.target.value })}
            className="flex-1 basis-[140px] min-w-0 px-2.5 h-8 bg-surface border border-border-soft rounded-[9px] text-[12.5px] outline-none cursor-pointer hover:bg-muted text-text-dim"
          >
            <option value="">{t('list.project.all')}</option>
            {projects.map(([dir, info]) => (
              <option key={dir} value={dir}>{projectShortName(info.cwd) || cleanDisplayText(info.cwd)} ({info.count})</option>
            ))}
          </Select>

          <Surface kind="segmented" as="span" className="flex flex-1 basis-[170px] rounded-[9px] overflow-hidden border border-border-soft text-[12.5px]">
            {TIME_OPTIONS.map(opt => (
              <Button
                key={opt.value}
                variant="segment"
                active={filters.time === opt.value}
                onClick={() => onFilters({ ...filters, time: opt.value })}
                title={t(opt.labelKey)}
                className={cn(
                  'flex-1 h-8 transition font-medium',
                  filters.time === opt.value ? 'bg-accent-soft text-accent' : 'text-text-dim hover:bg-muted'
                )}
              >
                {t(opt.shortKey)}
              </Button>
            ))}
          </Surface>

          <Surface kind="segmented" as="span" className="flex basis-full rounded-[9px] overflow-hidden border border-border-soft text-[12.5px]">
            {SORT_OPTIONS.map(opt => (
              <Button
                key={opt.value}
                variant="segment"
                active={filters.sort === opt.value}
                onClick={() => onFilters({ ...filters, sort: opt.value })}
                title={t(opt.labelKey)}
                className={cn(
                  'flex-1 h-8 transition font-medium',
                  filters.sort === opt.value ? 'bg-accent-soft text-accent' : 'text-text-dim hover:bg-muted'
                )}
              >
                {t(opt.labelKey)}
              </Button>
            ))}
          </Surface>
        </div>

      </div>

      {/* List — virtualized so 670+ sessions don't blow up the DOM.
          Keyed by `listKey` (view + source + sort + project + time + query) so
          each distinct list gets its own virtualizer instance — a list that
          differs in length and contents shouldn't inherit the previous one's
          scroll offset or measurement cache. Reusing it stranded ghost rows
          from the old source/filter at their stale positions. */}
      <VirtualList
        key={listKey}
        groups={groups}
        items={items}
        view={view}
        query={filters.query}
        loading={loading}
        inventoryReady={inventoryReady}
        sessions={sessions}
        activeId={activeId}
        favorites={favorites}
        excluded={excluded}
        manualExcluded={manualExcluded}
        onSelect={onSelect}
        onToggleFavorite={onToggleFavorite}
        onToggleExclude={onToggleExclude}
        onStatus={onStatus}
        onPickSuggestion={q => setQuery(q, true)}
      />

      {/* Footer — visible inside the list pane, lightweight summary */}
      {items.length > 0 && (
        <div className="border-t border-border-soft px-4 py-2 text-[11px] text-text-muted flex items-center gap-x-2 tabular-nums">
          <span>{t('list.sessions', { n: items.length })}</span>
          <span className="text-text-muted/50">·</span>
          <span>{t('list.tokensAllTime', { tokens: fmtTokens(totalListTokens(items)) })}</span>
        </div>
      )}
    </Surface>
  );
}

// Map the literal English group keys produced by timelineGroup.ts to their
// translation keys. timelineGroup stays language-agnostic; localization lives
// here in the render layer.
const GROUP_KEY_MAP: Record<GroupKey, string> = {
  'Today': 'group.today',
  'Yesterday': 'group.yesterday',
  'This week': 'group.thisWeek',
  'This month': 'group.thisMonth',
  'Earlier': 'group.earlier',
};
function groupHeaderLabel(k: GroupKey | null, t: (k: any) => string): string {
  if (!k) return '';
  return t(GROUP_KEY_MAP[k] as any);
}

function totalListTokens(items: SessionMeta[]): number {
  let n = 0;
  for (const s of items) n += (s.tokensIn || 0) + (s.tokensOut || 0) + (s.tokensCacheRead || 0) + (s.tokensCacheCreate || 0);
  return n;
}

type Row =
  | { kind: 'header'; key: string; height: number }
  | { kind: 'item'; session: SessionMeta; isFirst: boolean; isLast: boolean; height: number };

function VirtualList({
  groups, items, view, query, activeId, favorites, excluded, manualExcluded,
  loading, inventoryReady, sessions,
  onSelect, onToggleFavorite, onToggleExclude, onStatus, onPickSuggestion,
}: {
  groups: Array<{ key: GroupKey | null; items: SessionMeta[] }>;
  items: SessionMeta[];
  view: 'sessions' | 'favorites' | 'terminals' | 'excluded';
  query: string;
  loading: boolean;
  inventoryReady: boolean;
  sessions: SessionMeta[];
  activeId: string | null;
  favorites: Set<string>;
  excluded: Set<string>;
  manualExcluded: Set<string>;
  onSelect: (id: string) => void;
  onToggleFavorite: (id: string) => void;
  onToggleExclude: (id: string) => void;
  onStatus: (msg: string) => void;
  onPickSuggestion: (q: string) => void;
}) {
  const { t } = useTranslation();
  const parentRef = useRef<HTMLDivElement>(null);

  // Flatten groups → linear row list. Group headers become rows too so the
  // virtualizer can lay everything out in a single sequential index.
  const rows = useMemo<Row[]>(() => {
    const r: Row[] = [];
    for (const g of groups) {
      if (g.key) r.push({ kind: 'header', key: g.key, height: 38 });
      g.items.forEach((s, idx) => {
        // Rows carry a second line either from an alias (original title shown
        // underneath) or from a smart-title sub (abp.io / GitHub / Taskever
        // ref). Fold both into the estimate so the virtualizer doesn't visibly
        // resnap on first paint — matters more now that the list remounts on
        // every filter change and re-measures from the estimate each time.
        const hasSecondLine = s.alias ? true : !!resolveSessionTitle(s).sub;
        const base = 80 + (hasSecondLine ? 16 : 0);
        r.push({ kind: 'item', session: s, isFirst: idx === 0, isLast: idx === g.items.length - 1, height: base });
      });
    }
    return r;
  }, [groups]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (i) => rows[i].height,
    overscan: 8,
    // Use composite source:id for item keys so two sessions with the same UUID
    // across Claude and Codex never share a virtualizer slot.
    getItemKey: (i) => rows[i].kind === 'header' ? `h:${(rows[i] as Extract<Row, { kind: 'header' }>).key}` : srcKey((rows[i] as Extract<Row, { kind: 'item' }>).session),
  });

  // Auto-scroll to the active row only when the row isn't already in the
  // virtualizer's rendered range. This way clicking a visible row inside the
  // list doesn't yank scroll — but jumping from Search → History with an
  // off-screen target still lands the row in view.
  useEffect(() => {
    if (!activeId || rows.length === 0) return;
    const idx = rows.findIndex(r => r.kind === 'item' && srcKey(r.session) === activeId);
    if (idx < 0) return;
    if (virtualizer.getVirtualItems().some(v => v.index === idx)) return;
    requestAnimationFrame(() => {
      try { virtualizer.scrollToIndex(idx, { align: 'center', behavior: 'auto' }); } catch {}
    });
  }, [activeId, rows, virtualizer]);

  if (items.length === 0) {
    // Still scanning ~/.claude/projects/ — show pulse skeletons so the pane
    // doesn't read as "no sessions". Falls through to the real EmptyState only
    // once the scan has reported, at which point zero really means zero.
    //
    // Keyed on the scan, not on `loading`: listSessions answers from cache the
    // moment it is called, so `loading` clears while the walk that produces
    // the rows is still running. Gating on it showed an empty state for the
    // second or two before the first push — the exact wait this covers.
    //
    // Except in the terminals view, where emptiness has nothing to do with the
    // scan: whether anything is running is known here and now. With no
    // terminals there is nothing the scan could add, and waiting for it left a
    // skeleton pulsing over a view whose answer was already "none".
    // ...and only while nothing has loaded at all. An empty *filtered* result
    // is an answer the scan cannot change: with 500 sessions in hand and no
    // favorites, Favorites means "none", not "still looking". Gating on the
    // scan alone pulsed skeletons over it — and over an empty Filters view, and
    // over a query with no matches — for as long as the walk took.
    const waitingOnScan = view === 'terminals'
      ? terminalCount() > 0 && !inventoryReady
      : !inventoryReady && sessions.length === 0;
    if (waitingOnScan) {
      return (
        <div className="flex-1 overflow-y-auto overflow-x-hidden min-w-0 scroll-px-3 pt-2 pb-2 animate-fade-in">
          <div className="flex flex-col gap-2">
            {Array.from({ length: 8 }).map((_, i) => (
              <div
                key={i}
                className="rounded-[13px] border border-border-soft bg-surface/70 px-4 py-3 min-h-[80px] opacity-0 animate-fade-up"
                style={{ animationDelay: `${i * 50}ms`, animationFillMode: 'forwards' }}
              >
                <div className="flex items-center gap-2 mb-2">
                  <div className="w-2 h-2 rounded-full bg-muted/60 animate-pulse-soft" />
                  <div className="h-3 rounded bg-muted/70 animate-pulse-soft" style={{ width: `${55 + (i * 5) % 30}%` }} />
                  <div className="ml-auto h-2.5 w-10 rounded bg-muted/40 animate-pulse-soft" />
                </div>
                <div className="flex items-center gap-2">
                  <div className="h-2.5 w-20 rounded bg-muted/50 animate-pulse-soft" />
                  <div className="h-2.5 w-16 rounded bg-amber-200/40 dark:bg-amber-800/30 animate-pulse-soft" />
                </div>
              </div>
            ))}
          </div>
        </div>
      );
    }
    return (
      <div className="flex-1 overflow-y-auto overflow-x-hidden min-w-0 scroll-px-3 pt-2 pb-2 animate-fade-in">
        <EmptyState view={view} query={query} onPickSuggestion={onPickSuggestion} />
      </div>
    );
  }

  return (
    <div ref={parentRef} className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden min-w-0 scroll-px-3 pt-2 pb-2">
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
        {virtualizer.getVirtualItems().map(v => {
          const row = rows[v.index];
          return (
            <div
              key={v.key}
              data-index={v.index}
              ref={virtualizer.measureElement}
              style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${v.start}px)` }}
            >
              {row.kind === 'header' ? (
                <Surface kind="eyebrow" className="px-1 pt-2 pb-2 text-[10.5px] uppercase tracking-wider font-semibold text-text-muted">
                  {groupHeaderLabel(row.key as GroupKey, t)}
                </Surface>
              ) : (
                <SessionListItem
                  s={row.session}
                  active={srcKey(row.session) === activeId}
                  isFav={favorites.has(srcKey(row.session))}
                  isEx={excluded.has(srcKey(row.session))}
                  isManualEx={manualExcluded.has(srcKey(row.session))}
                  onSelect={() => onSelect(srcKey(row.session))}
                  onToggleFav={() => onToggleFavorite(row.session.id)}
                  onToggleEx={() => onToggleExclude(row.session.id)}
                  onStatus={onStatus}
                  query={query}
                  isFirst={row.isFirst}
                  isLast={row.isLast}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

type ItemProps = {
  s: SessionMeta;
  active: boolean;
  isFav: boolean;
  isEx: boolean;
  // `isManualEx`: this row is in the manual exclude set (i.e. the user
  // right-clicked → Exclude). The context-menu Restore action only toggles
  // this. A row with isEx=true but isManualEx=false is hidden purely by a
  // rule; restoring it requires editing the rules.
  isManualEx: boolean;
  query: string;
  onSelect: () => void;
  onToggleFav: () => void;
  onToggleEx: () => void;
  onStatus: (msg: string) => void;
  isFirst: boolean;
  isLast: boolean;
};

function SessionListItem({ s, active, isFav, isEx, isManualEx, query, onSelect, onToggleFav, onToggleEx, onStatus, isFirst, isLast }: ItemProps) {
  const { t } = useTranslation();
  const caps = useSystemCapabilities();
  const [prefs] = useDisplayPrefs();
  const skinClass = useSkinClass();
  // Match SessionDetail's Resume button: one action that respects the user's
  // preferred terminal preference. iTerm is only the actual target when it's
  // both installed (caps) and chosen in settings; otherwise fall back to the
  // system Terminal.
  const itermAvailable = caps?.platform === 'darwin' && caps.terminals.iterm;
  const useITerm = itermAvailable && prefs.preferredTerminal === 'iterm';
  const [renameOpen, setRenameOpen] = useState(false);
  // Title precedence + ANSI/bidi cleaning all live in resolveSessionTitle;
  // `title.full` is the untruncated source for the row's hover tooltip.
  const title = resolveSessionTitle(s, { fallback: t('list.noHumanMessage') });
  const tokens = (s.tokensIn || 0) + (s.tokensOut || 0) + (s.tokensCacheRead || 0) + (s.tokensCacheCreate || 0);
  const msgs = visibleMessageCount(s);
  const projName = projectShortName(s.projectCwd || s.decodedCwd);
  const branch = meaningfulBranch(s.gitBranch);
  const term = hasLiveTerminal(s);

  const handleCopy = async () => {
    const cmd = await window.api.copyResumeCommand(s.id, s.filePath, s.source);
    onStatus(t('status.copied', { cmd }));
    setTimeout(() => onStatus(''), 2500);
  };
  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(s.id);
      onStatus(t('status.copied', { cmd: s.id }));
      setTimeout(() => onStatus(''), 2500);
    } catch (e: any) {
      showError(t('status.copyFailed', { error: e.message }));
    }
  };
  const handleResume = async () => {
    const fn = useITerm ? window.api.openInITerm : window.api.openInTerminal;
    const label = useITerm ? 'iTerm' : 'Terminal';
    try { await fn(s.id, s.filePath, s.source); onStatus(t('status.openedIn', { target: label })); setTimeout(() => onStatus(''), 2500); }
    catch (e: any) { showError(t('status.error', { error: e.message })); }
  };

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <Surface
          kind="row"
          data-active={active ? '' : undefined}
          onClick={onSelect}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); } }}
          role="button"
          tabIndex={0}
          title={title.full}
          className={cn(
            // v8 P2 — smoother transition (200ms ease-out), stronger hover feedback,
            // more intentional active state. No animations beyond bg/border fade.
            'group relative overflow-hidden w-full px-4 py-3 min-h-[80px] cursor-pointer outline-none min-w-0 select-none border border-border-soft flex flex-col justify-center gap-1 transition-[background-color,border-color] duration-200 ease-out',
            isFirst && 'rounded-t-[13px]',
            isLast && 'rounded-b-[13px]',
            !isLast && '-mb-px',
            // Favorited but not active → subtle amber tint so favorites pop in
            // the list without being obnoxious. Active wins over favorite styling.
            active && 'bg-accent-soft/70 border-accent/25 z-[2]',
            !active && isFav && 'bg-amber-50/40 dark:bg-amber-950/15 hover:bg-amber-50/70 dark:hover:bg-amber-950/25',
            !active && !isFav && 'bg-surface/70 hover:bg-muted/80'
          )}
        >
          {active && <span className="absolute left-0 top-0 bottom-0 w-[4px] bg-accent rounded-r-sm" />}

          {/* Row 1: activity dot + star + title + time.
              Dot = info-driven identity per v3 brief: green=today, amber=this week, gray=older. */}
          <div className="flex items-center gap-1.5 min-w-0">
            <ActivityDot ts={sessionTimestamp(s)} active={active} />
            {isFav && <Star className="w-4 h-4 fill-amber-400 text-amber-400 flex-shrink-0" />}
            {s.alias && <Pencil className={cn('w-3 h-3 flex-shrink-0', active ? 'text-accent/70' : 'text-text-muted')} />}
            {s.tooLarge && (
              <Surface kind="badge" as="span" className="text-[9.5px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300 flex-shrink-0" title={t('list.tooLarge.tooltip')}>
                {t('list.tooLarge')}
              </Surface>
            )}
            <h3 className={cn('text-[14px] font-semibold truncate leading-snug flex-1 min-w-0', active ? 'text-accent' : 'text-text')}>
              {highlight(title.primary, query)}
            </h3>
            {/* A terminal keeps running when you navigate away, so without a
                marker here the only way back to it is memory.

                The prompt glyph rather than a boxed badge: every other mark in
                this row is a bare icon, and anything with a border read as a
                foreign object dropped into the list. Motion carries the busy
                state. */}
            {term.live && (
              <span
                title={term.busy ? t('list.terminalWorking') : t('list.terminalRunning')}
                aria-label={term.busy ? t('list.terminalWorking') : t('list.terminalRunning')}
                className="flex items-center gap-[2px] flex-shrink-0 mr-1.5"
              >
                <Terminal className={cn('w-4 h-4', term.busy ? 'text-accent' : 'text-accent/70')} />
                {/* Always blinking: a still mark reads as decoration, and the
                    point of this one is that something is alive over there.
                    Busy vs idle is carried by colour weight instead. */}
                <span
                  className={cn(
                    'w-[4px] h-[11px] rounded-[1px] term-cursor',
                    term.busy ? 'bg-accent' : 'bg-accent/50',
                  )}
                />
              </span>
            )}
            <div className="flex flex-col items-end flex-shrink-0 leading-none gap-0.5">
              <span className={cn('text-[11px] tabular-nums', active ? 'text-accent/70' : 'text-text-muted')}>
                {fmtTime(s.lastTs || (s.mtime ? new Date(s.mtime).toISOString() : null))}
              </span>
              {s.firstTs && (
                <span
                  className={cn('text-[10px] tabular-nums', active ? 'text-accent/50' : 'text-text-muted/60')}
                  title={`${t('info.row.created')} ${fmtDate(s.firstTs)}`}
                >
                  {fmtDate(s.firstTs)}
                </span>
              )}
            </div>
          </div>

          {/* Smart-title sub-line: question title / path tail derived from a leading URL.
              Only present for URL-lead sessions; aliased rows resolve to no sub. */}
          {!s.alias && title.sub && (
            <div className={cn('text-[12px] font-medium truncate min-w-0', active ? 'text-accent/80' : 'text-text-dim')}>
              {title.sub}
            </div>
          )}

          {/* Aliased rows: surface the auto-derived original so users still see what the session originally was. */}
          {s.alias && (
            <div className={cn('text-[11px] italic truncate min-w-0', active ? 'text-accent/60' : 'text-text-muted')} title={t('list.aliasedOriginal', { title: resolveSessionTitle(s, { includeAlias: false }).primary })}>
              {resolveSessionTitle(s, { includeAlias: false }).primary}
            </div>
          )}

          {/* Row 2: project (with initial badge) + branch on left, stats right.
              Project + branch share a flex-1 min-w-0 group so when BOTH are long
              they shrink/truncate against each other (proportionally to length —
              a short "main" stays intact while a long project name truncates)
              instead of pushing the stats off the right edge into the card's
              overflow clip. Stats + fav stay flex-shrink-0 → always visible. */}
          <div className="flex items-center gap-x-2 mt-1.5 text-[11px] min-w-0">
            <div className="flex items-center gap-x-2 min-w-0 flex-1">
              {projName && (
                <span className="flex items-center gap-1.5 min-w-0 truncate">
                  <span className={cn(
                    'w-3.5 h-3.5 rounded-[3px] flex items-center justify-center text-white text-[8.5px] font-bold flex-shrink-0',
                    projectColor(s.projectCwd || s.projectDir).bg
                  )}>
                    {projectInitial(s.projectCwd || s.projectDir)}
                  </span>
                  <span className={cn('font-semibold truncate min-w-0 text-[11.5px]', active ? 'text-accent/90' : projectTextColor(s.projectCwd || s.projectDir))}>
                    {projName}
                  </span>
                </span>
              )}
              {branch && (
                <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400 truncate flex items-center gap-0.5 min-w-0">
                  <GitBranch className="w-3 h-3 flex-shrink-0" />
                  <span className="truncate min-w-0">{branch}</span>
                </span>
              )}
            </div>
            {/* Stats + quick-add star share the same right-aligned slot: stats
                stay flush to the edge (so they align with the row-1 time column),
                and on hover of a non-favorited row the stats cross-fade out while
                the star fades in over the same spot — nothing shifts, no reserved
                gutter. Favorited rows keep stats visible (no quick-add star). */}
            <div className="relative flex-shrink-0 flex items-center">
              <span className={cn(
                'flex items-center gap-2 text-[10.5px] tabular-nums text-text-muted/80 transition-opacity',
                !isFav && 'group-hover:opacity-0'
              )}>
                {tokens > 0 && (
                  <span className={cn(active && 'text-accent/70', !active && tokens >= 5_000_000 && 'text-text-dim font-medium')}>
                    {fmtTokens(tokens)}
                  </span>
                )}
                <span>{msgs} {t('units.msgs')}</span>
              </span>
              {!isFav && (
                <Button
                  variant="icon"
                  onClick={e => { e.stopPropagation(); onToggleFav(); }}
                  className="absolute right-0 top-1/2 -translate-y-1/2 p-0.5 rounded opacity-0 group-hover:opacity-100 transition-opacity"
                  title={t('ctx.addFav')}
                >
                  <Star className="w-4 h-4 text-text-muted hover:text-amber-400" />
                </Button>
              )}
            </div>
          </div>

        </Surface>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content data-ui="menu" className={skinClass('menu', 'min-w-[220px] bg-elevated border border-border rounded-lg shadow-pop py-1 z-50 animate-in')}>
          <CtxItem onSelect={handleResume} icon={<Play className="w-3.5 h-3.5" />}>{t('detail.btn.resume')}</CtxItem>
          <CtxItem onSelect={handleCopy} icon={<Copy className="w-3.5 h-3.5" />}>{t('ctx.copyCmd')}</CtxItem>
          <CtxItem onSelect={handleCopyId} icon={<Fingerprint className="w-3.5 h-3.5" />}>{t('ctx.copySessionId')}</CtxItem>
          <CtxItem onSelect={() => window.api.revealInFinder(s.filePath)} icon={<FolderOpen className="w-3.5 h-3.5" />}>{t('ctx.reveal')}</CtxItem>
          <ContextMenu.Separator data-ui="menu-separator" className={skinClass('menu-separator', 'my-1 h-px bg-border-soft')} />
          <CtxItem onSelect={() => setRenameOpen(true)} icon={<Pencil className="w-3.5 h-3.5" />}>
            {s.alias ? t('ctx.editAlias') : t('ctx.rename')}
          </CtxItem>
          <CtxItem onSelect={onToggleFav} icon={isFav ? <StarOff className="w-3.5 h-3.5" /> : <Star className="w-3.5 h-3.5" />}>
            {isFav ? t('ctx.removeFav') : t('ctx.addFav')}
          </CtxItem>
          {/* Three branches: not excluded → Exclude. Manually excluded →
             Restore (flips the manual set). Rule-excluded only → disabled
             "Hidden by rule" so the action doesn't silently add a manual
             entry on top without unhiding the row. */}
          {!isEx ? (
            <CtxItem onSelect={onToggleEx} icon={<X className="w-3.5 h-3.5" />}>
              {t('ctx.exclude')}
            </CtxItem>
          ) : isManualEx ? (
            <CtxItem onSelect={onToggleEx} icon={<X className="w-3.5 h-3.5" />}>
              {t('ctx.restore')}
            </CtxItem>
          ) : (
            <ContextMenu.Item
              disabled
              data-ui="menu-item"
              className={skinClass('menu-item', 'flex items-center gap-2.5 px-3 py-1.5 text-[12px] text-text-muted cursor-not-allowed')}
              title={t('ctx.hiddenByRule.tooltip')}
            >
              <Filter className="w-3.5 h-3.5" />
              <span className="flex-1">{t('ctx.hiddenByRule')}</span>
            </ContextMenu.Item>
          )}
        </ContextMenu.Content>
      </ContextMenu.Portal>
      <RenameAliasDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        session={s}
        onSaved={(alias) => { onStatus(alias ? t('status.renamed') : t('status.aliasRemoved')); setTimeout(() => onStatus(''), 1800); }}
      />
    </ContextMenu.Root>
  );
}

const SUGGESTIONS = ['OpenIddict', 'authentication', 'deployment', 'support question', 'GitHub review', 'rate limit', 'migration', 'docker'];

function EmptyState({ view, query, onPickSuggestion }: { view: 'sessions' | 'favorites' | 'terminals' | 'excluded'; query: string; onPickSuggestion: (q: string) => void }) {
  const { t } = useTranslation();
  const copy = (() => {
    if (query) return { title: t('empty.search.title'), sub: t('empty.search.sub') };
    if (view === 'favorites') return { title: t('empty.favorites.title'), sub: t('empty.favorites.sub') };
    if (view === 'excluded') return { title: t('empty.excluded.title'), sub: t('empty.excluded.sub') };
    if (view === 'terminals') return { title: t('empty.terminals.title'), sub: t('empty.terminals.sub') };
    return { title: t('empty.history.title'), sub: t('empty.history.sub') };
  })();
  const showSuggestions = !query && view === 'sessions';
  // When the history filter returns zero, surface a one-click jump to the
  // dedicated Search view with the same query — that's where AI replies / tool
  // output get grep'd. Without this nudge the user thinks search is broken.
  const goSearchWithQuery = (q: string) => {
    window.dispatchEvent(new CustomEvent('nav:contentSearch', { detail: { q } }));
  };
  return (
    <div className="text-center px-6 py-14 text-text-muted">
      <div className="text-[15px] font-semibold text-text mb-1">{copy.title}</div>
      <div className="text-[12px] mb-5">{copy.sub}</div>
      {query && (
        <Button
          variant="primary"
          onClick={() => goSearchWithQuery(query)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-accent text-on-accent text-[12px] font-semibold hover:opacity-90 mb-4"
        >
          <Search className="w-3 h-3" />
          {t('empty.search.toSearchView', { q: query })}
        </Button>
      )}
      {showSuggestions && (
        <>
          <Surface kind="eyebrow" className="text-[10.5px] uppercase tracking-wider text-text-muted mb-2.5 font-semibold">{t('empty.try')}</Surface>
          <div className="flex flex-wrap gap-1.5 justify-center max-w-[260px] mx-auto">
            {SUGGESTIONS.map(s => (
              <Button key={s} variant="chip" onClick={() => onPickSuggestion(s)} className="px-2.5 py-1 rounded-full text-[11.5px] bg-muted hover:bg-accent-soft hover:text-accent text-text-dim border border-border-soft transition">
                {s}
              </Button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function CtxItem({ children, icon, onSelect }: { children: React.ReactNode; icon?: React.ReactNode; onSelect: () => void }) {
  const skinClass = useSkinClass();
  return (
    <ContextMenu.Item
      onSelect={onSelect}
      data-ui="menu-item"
      className={skinClass('menu-item', 'flex items-center gap-2.5 px-3 py-1.5 text-[12px] cursor-pointer outline-none data-[highlighted]:bg-accent data-[highlighted]:text-on-accent')}
    >
      {icon && <span className="text-text-muted group-data-[highlighted]:text-on-accent">{icon}</span>}
      <span className="flex-1">{children}</span>
    </ContextMenu.Item>
  );
}

const EXCLUDE_EXAMPLES = ['draft', 'spike', 'experiment', 'wip', 'test'];

function ExcludeRulesBar({ rules, onChange, allSessions }: { rules: string[]; onChange: (next: string[]) => void; allSessions: SessionMeta[] }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState('');

  // Per-rule + total match counts so users see what each filter actually hides.
  const ruleCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rules) m.set(r, allSessions.filter(s => matchesExcludeRule(s, r)).length);
    return m;
  }, [rules, allSessions]);
  const totalExcluded = useMemo(
    () => allSessions.filter(s => rules.some(r => matchesExcludeRule(s, r))).length,
    [rules, allSessions]
  );
  // Live preview of the current draft so users see impact before clicking Add.
  const draftMatchCount = useMemo(
    () => draft.trim() ? allSessions.filter(s => matchesExcludeRule(s, draft.trim())).length : 0,
    [draft, allSessions]
  );

  const add = (v: string) => {
    const trimmed = v.trim();
    if (!trimmed) return;
    if (rules.includes(trimmed)) { setDraft(''); return; }
    onChange([...rules, trimmed]);
    setDraft('');
  };
  const remove = (r: string) => onChange(rules.filter(x => x !== r));

  return (
    <Surface kind="panel" className="px-4 pt-3 pb-3 border-b border-border-soft/60 bg-muted/15 space-y-2">
      <div>
        <div className="flex items-center justify-between gap-2">
          <Surface kind="eyebrow" className="flex items-center gap-1.5 text-[10.5px] uppercase tracking-wider font-semibold text-text-muted">
            <Filter className="w-3 h-3" />
            <span>{t('search.filters')}</span>
          </Surface>
          <span className="text-[10.5px] tabular-nums text-text-muted">
            {t('exclude.count', { rules: rules.length, hidden: totalExcluded })}
          </span>
        </div>
      </div>

      {rules.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {rules.map(r => (
            <Surface key={r} kind="badge" as="span" className="inline-flex items-center gap-1.5 pl-2 pr-1 py-0.5 bg-surface border border-border-soft rounded-md text-[11px]" title={t('exclude.matchesSessions', { n: ruleCounts.get(r) || 0 })}>
              <span className="text-text font-mono">{r}</span>
              <span className="text-text-muted tabular-nums text-[10px]">{ruleCounts.get(r) || 0}</span>
              <Button variant="icon" onClick={() => remove(r)} className="text-text-muted hover:text-text rounded p-0.5" aria-label={t('common.remove')}>
                <X className="w-2.5 h-2.5" />
              </Button>
            </Surface>
          ))}
        </div>
      ) : (
        <div className="text-[10.5px] text-text-muted leading-snug">
          {t('exclude.emptyHint')}
        </div>
      )}

      <div className="flex gap-1">
        <TextInput
          type="text"
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add(draft); } }}
          placeholder={t('excluded.rules.placeholder')}
          className="flex-1 px-2 py-1 bg-surface border border-border-soft rounded-md text-[11.5px] outline-none focus:border-accent placeholder:text-text-muted"
        />
        <Button
          variant="primary"
          onClick={() => add(draft)}
          disabled={!draft.trim()}
          className="px-2 py-1 bg-accent text-on-accent rounded-md text-[11.5px] font-medium hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1"
        >
          <Plus className="w-3 h-3" /> {t('excluded.rules.add')}
        </Button>
      </div>

      {/* Live impact preview as user types */}
      {draft.trim() && (
        <div className="text-[10.5px] text-text-muted">
          {t('exclude.wouldHide', { n: draftMatchCount })}
        </div>
      )}

      {/* Example chips when there are no rules yet */}
      {rules.length === 0 && !draft.trim() && (
        <div className="flex items-center gap-1.5 flex-wrap">
          <Surface kind="eyebrow" as="span" className="text-[10px] uppercase tracking-wider font-semibold text-text-muted">{t('search.suggestion.try')}</Surface>
          {EXCLUDE_EXAMPLES.map(ex => (
            <Button
              key={ex}
              variant="secondary"
              onClick={() => add(ex)}
              className="px-2 py-0.5 text-[11px] font-mono text-text-dim bg-surface border border-border-soft rounded-md hover:border-accent hover:text-accent transition"
            >
              {ex}
            </Button>
          ))}
        </div>
      )}
    </Surface>
  );
}

function ActivityDot({ ts, active }: { ts: number; active: boolean }) {
  const { t } = useTranslation();
  // ts is already normalised to ms epoch via sessionTimestamp (handles
  // Invalid Date and future clamps centrally). 0 means "no usable timestamp"
  // → Infinity here so the dot reads as "older".
  const ms = ts > 0 ? Date.now() - ts : Infinity;
  const DAY = 86400000;
  const cls = active
    ? 'bg-accent/70'
    : ms < DAY
    ? 'bg-emerald-500'
    : ms < 7 * DAY
    ? 'bg-amber-400'
    : 'bg-text-muted/40';
  const tooltip = ms < DAY
    ? t('list.activity.today')
    : ms < 7 * DAY
    ? t('list.activity.thisWeek')
    : t('list.activity.older');
  return <span className={cn('w-1.5 h-1.5 rounded-full flex-shrink-0', cls)} title={tooltip} />;
}

function highlight(text: string, query: string) {
  if (!query) return text;
  const q = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!q) return text;
  try {
    // Split needs the global flag; per-part match needs the SAME regex re-
    // instantiated WITHOUT `g` so .test() doesn't carry lastIndex across calls
    // (that would skip alternate match parts and leave them un-highlighted).
    const splitRe = new RegExp('(' + q + ')', 'gi');
    const matchRe = new RegExp('^(' + q + ')$', 'i');
    const parts = text.split(splitRe);
    return parts.map((p, i) => matchRe.test(p) ? <mark key={i}>{p}</mark> : p);
  } catch { return text; }
}

function RenameAliasDialog({ open, onOpenChange, session, onSaved }: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  session: SessionMeta;
  onSaved: (alias: string | null) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(session.alias || '');
  const [saving, setSaving] = useState(false);
  const skinClass = useSkinClass();

  // Sync draft when dialog opens for a different session. Was useMemo (render-
  // phase side effect — React StrictMode warns) → useEffect runs after commit.
  useEffect(() => { if (open) setDraft(session.alias || ''); }, [open, session.id, session.alias]);

  const inferredTitle = resolveSessionTitle(session, { includeAlias: false }).primary;

  // Demo mode: don't write demo session ids into the user's real aliases.json
  // on disk. App.tsx routes the patchAlias event to an in-memory demo overlay.
  const isDemoMode = isDemoModeOn();

  const save = async () => {
    if (saving) return;
    setSaving(true);
    const next = draft.trim() || null;
    try {
      if (!isDemoMode) await window.api.setAlias(session.source, session.id, next);
      window.dispatchEvent(new CustomEvent('sessions:patchAlias', { detail: { source: session.source, id: session.id, alias: next } }));
      onSaved(next);
      onOpenChange(false);
    } catch (e) {
      console.error('alias save failed', e);
    } finally {
      setSaving(false);
    }
  };
  const clear = async () => {
    setSaving(true);
    try {
      if (!isDemoMode) await window.api.setAlias(session.source, session.id, null);
      window.dispatchEvent(new CustomEvent('sessions:patchAlias', { detail: { source: session.source, id: session.id, alias: null } }));
      onSaved(null);
      onOpenChange(false);
    } finally { setSaving(false); }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay data-ui="dialog-overlay" className={skinClass('dialog-overlay', 'fixed inset-0 bg-black/30 z-50 animate-fade-in')} />
        <Dialog.Content data-ui="dialog" className={skinClass('dialog', 'fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[440px] max-w-[92vw] bg-surface border border-border rounded-2xl shadow-pop z-50 overflow-hidden animate-modal-in')}>
          <Surface kind="dialog-header" className="px-5 py-4 border-b border-border-soft">
            <Dialog.Title data-ui="dialog-title" className={skinClass('dialog-title', 'text-[14px] font-semibold text-text')}>{t('rename.title')}</Dialog.Title>
            <div className="text-[11px] text-text-muted mt-0.5 truncate">{inferredTitle}</div>
          </Surface>
          <div className="px-5 py-4">
            <Label className="text-[11px] uppercase tracking-wider font-semibold text-text-muted block mb-2">{t('rename.label')}</Label>
            <TextInput
              autoFocus
              type="text"
              value={draft}
              onChange={e => setDraft(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') onOpenChange(false); }}
              placeholder={t('rename.placeholder')}
              maxLength={120}
              className="w-full px-3 py-2 bg-bg border border-border-soft rounded-lg text-[13px] outline-none focus:border-accent focus:ring-1 focus:ring-accent placeholder:text-text-muted"
            />
            <div className="text-[10.5px] text-text-muted mt-1.5">{t('rename.hint')}</div>
          </div>
          <Surface kind="dialog-footer" className="px-5 py-3 border-t border-border-soft flex items-center justify-between gap-2 bg-muted/30">
            {session.alias ? (
              <Button variant="danger" onClick={clear} disabled={saving} className="px-2.5 py-1.5 text-[12px] rounded-md text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-50">
                {t('rename.clear')}
              </Button>
            ) : <span />}
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => onOpenChange(false)} className="px-3 py-1.5 text-[12.5px] rounded-md text-text-dim hover:bg-muted">{t('common.cancel')}</Button>
              <Button variant="primary" onClick={save} disabled={saving} className="px-3 py-1.5 text-[12.5px] font-medium rounded-md bg-accent text-on-accent hover:opacity-90 disabled:opacity-50">
                {saving ? t('common.saving') : t('common.save')}
              </Button>
            </div>
          </Surface>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
