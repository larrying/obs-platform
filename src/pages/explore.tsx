import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Braces,
  Clock,
  Columns2,
  LayoutList,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Square,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { isApiError } from '@obs/data';
import {
  createSavedView,
  fetchMetricMetadata,
  fetchSavedView,
  queryPrometheusBatch,
  type MetricLabel,
  type PromQuery,
  type QueryError,
  type SavedView,
} from '../data/metricPromApi';
import {
  metricFromExpr,
  newExploreQuery,
  refIdForIndex,
} from '../lib/promQuery';
import { metricMetadataCache } from '../lib/resourceCache';
import { errText, useControlPermissions, useGlobalWin } from '../hooks';
import { toast, winToRange, absRange, makeAbsWin } from '../ui';
import { createDashboard } from '../data/dashboardsApi';
import { SignalExplorer } from '../components/explore/SignalExplorer';
import { PromQueryRow } from '../components/explore/PromQueryRow';
import { QuickFilters } from '../components/explore/QuickFilters';
import { ExploreResults } from '../components/explore/ExploreResult';
import { QueryInspector } from '../components/explore/QueryInspector';
import { HistoryPanel } from '../components/explore/HistoryPanel';
import { SavedViewsPanel } from '../components/explore/SavedViewsPanel';
import { TimeRangePicker } from '../components/TimeRangePicker';
import type { HistoryRun, ResultCell } from '../components/explore/types';

type PaneId = 'left' | 'right';
interface QueryTab { id: string; name: string; queries: PromQuery[]; }
type SideTab = 'metrics' | 'history' | 'views';

const HISTORY_KEY = 'obs:explore:history:v1';
const OUTLINE_KEY = 'obs:explore:outline';
const PANE_NAME_KEY = 'obs:explore:pane-names';
const HISTORY_TTL = 14 * 86400_000;
const HISTORY_LIMIT = 100;

export default function ExplorePage() {
  const [sp, setSp] = useSearchParams();
  const nav = useNavigate();
  const permissions = useControlPermissions();
  const canCreateDashboard = permissions.can('dashboard:write');
  const [win] = useGlobalWin('6h');
  const [restoreTick, setRestoreTick] = useState(0);
  const [cacheGeneration, setCacheGeneration] = useState(0);
  const initial = useMemo(() => readInitialState(sp), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [leftTabs, setLeftTabs] = useState<QueryTab[]>(initial.leftTabs);
  const [rightTabs, setRightTabs] = useState<QueryTab[]>(initial.rightTabs);
  const [activeLeftTab, setActiveLeftTab] = useState(initial.activeLeftTab);
  const [activeRightTab, setActiveRightTab] = useState(initial.activeRightTab);
  const initialLeftQueries = initial.leftTabs.find(tab => tab.id === initial.activeLeftTab)?.queries ?? [];
  const initialRightQueries = initial.rightTabs.find(tab => tab.id === initial.activeRightTab)?.queries ?? [];
  const leftQueries = useMemo(
    () => leftTabs.find(tab => tab.id === activeLeftTab)?.queries ?? [],
    [leftTabs, activeLeftTab],
  );
  const rightQueries = useMemo(
    () => rightTabs.find(tab => tab.id === activeRightTab)?.queries ?? [],
    [rightTabs, activeRightTab],
  );
  const [split, setSplit] = useState(initialRightQueries.length > 0);
  const [activePane, setActivePane] = useState<PaneId>(initial.activePane);
  const [activeRefs, setActiveRefs] = useState<Record<PaneId, string>>({
    left: initialLeftQueries[0]?.refId ?? 'A',
    right: initialRightQueries[0]?.refId ?? 'A',
  });
  const activeTabIdsRef = useRef<Record<PaneId, string>>({
    left: initial.activeLeftTab,
    right: initial.activeRightTab,
  });
  activeTabIdsRef.current = { left: activeLeftTab, right: activeRightTab };
  const [activeViewId, setActiveViewId] = useState('');
  const [sideTab, setSideTab] = useState<SideTab>(initial.sideTab);
  const [showOutline, setShowOutline] = useState(readBool(OUTLINE_KEY, true));
  const [paneNames, setPaneNames] = useState<Record<PaneId, string>>(readPaneNames);
  const [cells, setCells] = useState<Record<string, ResultCell>>({});
  const [history, setHistory] = useState<HistoryRun[]>(readHistory);
  const [metricTypes, setMetricTypes] = useState<Record<string, string>>({});
  const [activeLabels, setActiveLabels] = useState<MetricLabel[]>([]);
  const [slow, setSlow] = useState(false);
  const [renamingPane, setRenamingPane] = useState<PaneId | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const controllers = useRef<Record<string, AbortController>>({});
  const generations = useRef<Record<string, number>>({});
  const cellsRef = useRef(cells);
  useEffect(() => { cellsRef.current = cells; }, [cells]);

  const absFrom = parseTimestamp(sp.get('from'));
  const absTo = parseTimestamp(sp.get('to'));
  const absolute = absFrom !== null && absTo !== null && absTo > absFrom;
  const range = useMemo(
    () => absolute ? { from: absFrom!, to: absTo! } : winToRange(win),
    [absolute, absFrom, absTo, win],
  );

  useEffect(() => {
    const next = new URLSearchParams(sp);
    let removed = false;
    for (const key of [...next.keys()]) {
      if (!isCanonicalExploreParam(key)) {
        next.delete(key);
        removed = true;
      }
    }
    if (removed) {
      setSp(next, { replace: true });
      toast('链接包含无效参数，已移除');
    }
  }, [sp, setSp]);

  const paneQueries = useCallback((pane: PaneId) => pane === 'left' ? leftQueries : rightQueries,
    [leftQueries, rightQueries]);
  const setLeftQueries = useCallback((updater: PromQuery[] | ((prev: PromQuery[]) => PromQuery[])) => {
    setLeftTabs(tabs => tabs.map(tab => tab.id === activeLeftTab
      ? { ...tab, queries: typeof updater === 'function' ? updater(tab.queries) : updater }
      : tab));
  }, [activeLeftTab]);
  const setRightQueries = useCallback((updater: PromQuery[] | ((prev: PromQuery[]) => PromQuery[])) => {
    setRightTabs(tabs => tabs.map(tab => tab.id === activeRightTab
      ? { ...tab, queries: typeof updater === 'function' ? updater(tab.queries) : updater }
      : tab));
  }, [activeRightTab]);
  const updatePaneQueries = useCallback((
    pane: PaneId,
    updater: (queries: PromQuery[]) => PromQuery[],
  ) => {
    if (pane === 'left') setLeftQueries(updater);
    else setRightQueries(updater);
  }, [setLeftQueries, setRightQueries]);

  const activeQueries = paneQueries(activePane);
  const activeRef = activeQueries.some(q => q.refId === activeRefs[activePane])
    ? activeRefs[activePane]
    : activeQueries[0]?.refId ?? '';
  const activeQuery = activeQueries.find(q => q.refId === activeRef);
  const activeCell = activeQuery ? cells[cellKey(activePane, activeQuery.refId, activeTabIdsRef.current[activePane])] : undefined;
  const activeMetric = activeQuery ? metricFromExpr(activeQuery.expr) : '';

  const recordHistory = useCallback((
    query: PromQuery,
    rangeSnapshot: { from: number; to: number },
    durationMs: number,
    seriesCount: number,
    ranAt: number,
  ) => {
    setHistory((prev) => {
      const dedupeKey = historyKey(query, rangeSnapshot);
      const existing = prev.find(entry =>
        entry.queries.length === 1 && historyKey(entry.queries[0], entry) === dedupeKey,
      );
      const nextEntry: HistoryRun = {
        id: existing?.id ?? `h_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        queries: [{ ...query }],
        from: rangeSnapshot.from,
        to: rangeSnapshot.to,
        win: absolute ? undefined : win,
        ranAt,
        durationMs,
        seriesCount,
        starred: existing?.starred ?? false,
        comment: existing?.comment,
      };
      let list = [nextEntry, ...prev.filter(entry => entry.id !== nextEntry.id)];
      const now = Date.now();
      list = list.filter(entry => entry.starred || now - entry.ranAt <= HISTORY_TTL);
      const starred = list.filter(entry => entry.starred);
      const ordinary = list.filter(entry => !entry.starred).slice(0, HISTORY_LIMIT);
      const merged = [...starred, ...ordinary].sort((a, b) => b.ranAt - a.ranAt);
      try { localStorage.setItem(HISTORY_KEY, JSON.stringify(merged)); } catch { /* ignore */ }
      return merged;
    });
  }, [absolute, win]);

  const setCell = useCallback((key: string, next: ResultCell | ((prev: ResultCell) => ResultCell)) => {
    setCells((prev) => {
      const current = prev[key] ?? {
        loading: false, refreshing: false, cancelled: false, startedAt: Date.now(),
      };
      return { ...prev, [key]: typeof next === 'function' ? next(current) : next };
    });
  }, []);

  const runTarget = useCallback(async (
    pane: PaneId,
    query: PromQuery,
    rangeSnapshot: { from: number; to: number } = range,
    record = true,
  ): Promise<void> => {
    if (query.disabled) return;
    if (!query.expr.trim() && !query.expression?.trim()) return;
    const key = cellKey(pane, query.refId, activeTabIdsRef.current[pane]);
    controllers.current[key]?.abort();
    const ctrl = new AbortController();
    controllers.current[key] = ctrl;
    const generation = (generations.current[key] = (generations.current[key] ?? 0) + 1);
    const startedAt = Date.now();
  const requestTargets = query.datasource?.type === '__expr__'
    ? expressionBatch(query, paneQueries(pane))
    : [{ ...query }];
    setCell(key, prev => ({
      ...prev,
      loading: true,
      refreshing: Boolean(prev.last),
      cancelled: false,
      error: null,
      startedAt,
      request: { query: { ...query }, ...rangeSnapshot },
    }));
    try {
      const response = await queryPrometheusBatch({
        requestId: `${pane}-${query.refId}-${startedAt}`,
        from: rangeSnapshot.from,
        to: rangeSnapshot.to,
        maxDataPoints: query.maxDataPoints ?? 500,
        targets: requestTargets,
      }, ctrl.signal);
      if (generations.current[key] !== generation) return;
      const result = response.results[query.refId];
      if (!result) {
        const error = { status: 502, message: '查询响应缺少该 refId 的结果' };
        setCell(key, prev => ({ ...prev, loading: false, refreshing: false, error, durationMs: Date.now() - startedAt }));
        return;
      }
      const durationMs = result.meta?.durationMs || Date.now() - startedAt;
      if (result.state === 'error') {
        const error = result.error ?? { status: 500, message: '查询失败' };
        setCell(key, prev => ({
          ...prev, current: result, error, loading: false, refreshing: false,
          cancelled: false, durationMs,
        }));
        return;
      }
      setCell(key, prev => ({
        ...prev, last: result, current: result, error: null,
        loading: false, refreshing: false, cancelled: false, durationMs,
      }));
      if (record) {
        recordHistory(query, rangeSnapshot, durationMs, result.series?.length ?? 0, Date.now());
      }
    } catch (err) {
      if (generations.current[key] !== generation) return;
      if (isAbort(err)) {
        setCell(key, prev => ({
          ...prev, loading: false, refreshing: false, cancelled: true,
        }));
        return;
      }
      const error: QueryError = isApiError(err)
        ? { status: err.status, message: err.message }
        : { status: 0, message: errText(err) };
      setCell(key, prev => ({
        ...prev, loading: false, refreshing: false, cancelled: false,
        error, durationMs: Date.now() - startedAt,
      }));
    } finally {
      if (controllers.current[key] === ctrl) delete controllers.current[key];
    }
  }, [range, recordHistory, setCell, paneQueries]);

  const cancelTarget = useCallback((pane: PaneId, query: PromQuery) => {
    const key = cellKey(pane, query.refId, activeTabIdsRef.current[pane]);
    controllers.current[key]?.abort();
    setCell(key, prev => ({
      ...prev, loading: false, refreshing: false, cancelled: true,
    }));
  }, [setCell]);

  const cancelPane = useCallback((pane: PaneId) => {
    for (const [key, ctrl] of Object.entries(controllers.current)) {
      if (key.startsWith(`${pane}:`)) {
        ctrl.abort();
        setCell(key, prev => ({ ...prev, loading: false, refreshing: false, cancelled: true }));
      }
    }
  }, [setCell]);

  type RunGroup = { pane: PaneId; tabId: string; queries: PromQuery[] };
  const runBatch = useCallback((groups: RunGroup[], rangeSnapshot: { from: number; to: number } = range) => {
    for (const group of groups) cancelPane(group.pane);
    const ctrl = new AbortController();
    const startedAt = Date.now();
    const entries: Array<{ query: PromQuery; key: string; generation: number; batchRefId: string }> = [];
    const targetMap = new Map<string, PromQuery>();
    const usedRefIds = new Set<string>();
    let maxDataPoints = 50;

    for (const group of groups) {
      const runnable = group.queries.filter(query => !query.disabled && hasQueryInput(query));
      if (!runnable.length) continue;
      const refMap = new Map<string, string>();
      for (const query of group.queries) {
        let mapped = query.refId;
        if (usedRefIds.has(mapped)) {
          const prefix = group.pane === 'right' ? 'R' : 'L';
          let n = 1;
          do {
            mapped = `${prefix}${query.refId}${n === 1 ? '' : n}`;
            n++;
          } while (usedRefIds.has(mapped));
        }
        usedRefIds.add(mapped);
        if (!refMap.has(query.refId)) refMap.set(query.refId, mapped);
      }
      for (const query of runnable) {
        const batchRefId = refMap.get(query.refId) ?? query.refId;
        const key = cellKey(group.pane, query.refId, group.tabId);
        controllers.current[key] = ctrl;
        const generation = (generations.current[key] = (generations.current[key] ?? 0) + 1);
        setCell(key, prev => ({
          ...prev,
          loading: true,
          refreshing: Boolean(prev.last),
          cancelled: false,
          error: null,
          startedAt,
          request: { query: { ...query }, ...rangeSnapshot },
        }));
        entries.push({ query, key, generation, batchRefId });
        maxDataPoints = Math.max(maxDataPoints, query.maxDataPoints ?? 500);
        for (const target of expressionBatch(query, group.queries)) {
          const mapped = remapPromQuery(target, refMap);
          if (!targetMap.has(mapped.refId)) targetMap.set(mapped.refId, mapped);
        }
      }
    }
    if (!entries.length) return;
    const targets = [...targetMap.values()];

    queryPrometheusBatch({
      requestId: `batch-${startedAt}`,
      from: rangeSnapshot.from,
      to: rangeSnapshot.to,
      maxDataPoints,
      targets,
    }, ctrl.signal)
      .then((response) => {
        for (const entry of entries) {
          if (generations.current[entry.key] !== entry.generation) continue;
          const result = response.results[entry.batchRefId];
          if (!result) {
            const error = { status: 502, message: '查询响应缺少该 refId 的结果' };
            setCell(entry.key, prev => ({
              ...prev, loading: false, refreshing: false, error, durationMs: Date.now() - startedAt,
            }));
            continue;
          }
          if (result.state === 'error') {
            const error = result.error ?? { status: 500, message: '查询失败' };
            setCell(entry.key, prev => ({
              ...prev, error, loading: false, refreshing: false,
              cancelled: false, durationMs: result.meta?.durationMs || Date.now() - startedAt,
            }));
            continue;
          }
          const durationMs = result.meta?.durationMs || Date.now() - startedAt;
          setCell(entry.key, prev => ({
            ...prev, last: result, current: result, error: null,
            loading: false, refreshing: false, cancelled: false, durationMs,
          }));
          recordHistory(
            entry.query,
            rangeSnapshot,
            durationMs,
            result.series?.length ?? 0,
            Date.now(),
          );
        }
      })
      .catch((err: unknown) => {
        const active = entries.filter(entry => generations.current[entry.key] === entry.generation);
        if (!active.length) return;
        if (isAbort(err)) {
          for (const entry of active) {
            setCell(entry.key, prev => ({
              ...prev, loading: false, refreshing: false, cancelled: true,
            }));
          }
          return;
        }
        const error: QueryError = isApiError(err)
          ? { status: err.status, message: err.message }
          : { status: 0, message: errText(err) };
        for (const entry of active) {
          setCell(entry.key, prev => ({
            ...prev, loading: false, refreshing: false, cancelled: false,
            error, durationMs: Date.now() - startedAt,
          }));
        }
      })
      .finally(() => {
        for (const entry of entries) {
          if (controllers.current[entry.key] === ctrl) delete controllers.current[entry.key];
        }
      });
  }, [cancelPane, range, recordHistory, setCell]);

  const runPane = useCallback((
    pane: PaneId,
    queries = paneQueries(pane),
    rangeSnapshot: { from: number; to: number } = range,
  ) => {
    runBatch([{ pane, tabId: activeTabIdsRef.current[pane], queries }], rangeSnapshot);
  }, [paneQueries, range, runBatch]);

  const runAll = useCallback((rangeSnapshot: { from: number; to: number } = range) => {
    runBatch([
      { pane: 'left', tabId: activeTabIdsRef.current.left, queries: leftQueries },
      ...(split ? [{ pane: 'right' as PaneId, tabId: activeTabIdsRef.current.right, queries: rightQueries }] : []),
    ], rangeSnapshot);
  }, [leftQueries, range, rightQueries, runBatch, split]);

  const cancelAll = useCallback(() => {
    cancelPane('left');
    cancelPane('right');
  }, [cancelPane]);

  const anyLoading = Object.values(cells).some(cell => cell.loading || cell.refreshing);
  useEffect(() => {
    if (!anyLoading) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), 800);
    return () => window.clearTimeout(timer);
  }, [anyLoading]);

  // Restore History / Saved View / back-forward URL state.
  useEffect(() => {
    const onPop = () => {
      const parsed = readInitialState(new URLSearchParams(window.location.hash.split('?')[1] ?? ''));
      setLeftTabs(parsed.leftTabs);
      setRightTabs(parsed.rightTabs);
      setActiveLeftTab(parsed.activeLeftTab);
      setActiveRightTab(parsed.activeRightTab);
      const rightQueriesNow = parsed.rightTabs.find(tab => tab.id === parsed.activeRightTab)?.queries ?? [];
      setSplit(rightQueriesNow.length > 0);
      setActivePane(parsed.activePane);
      setSideTab(parsed.sideTab);
      setRestoreTick(v => v + 1);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    if (restoreTick === 0) return;
    const timer = window.setTimeout(() => runAll(), 0);
    return () => window.clearTimeout(timer);
  }, [restoreTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // Initial run for linked Explore URLs.
  const initializedRun = useRef(false);
  useEffect(() => {
    if (initializedRun.current) return;
    initializedRun.current = true;
    if (leftQueries.some(hasQueryInput) || rightQueries.some(hasQueryInput)) {
      const timer = window.setTimeout(() => runAll(), 0);
      return () => window.clearTimeout(timer);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Changing the absolute range cancels old work, bumps resource generation
  // and re-runs queries at the new range (Grafana Explore behavior).
  const lastRange = useRef('');
  useEffect(() => {
    const key = `${range.from}:${range.to}`;
    const first = lastRange.current === '';
    const changed = !first && lastRange.current !== key;
    lastRange.current = key;
    if (!changed) return;
    setCacheGeneration(v => v + 1);
    cancelAll();
    const timer = window.setTimeout(() => runAll(range), 0);
    return () => window.clearTimeout(timer);
  }, [range.from, range.to]); // eslint-disable-line react-hooks/exhaustive-deps

  // Persist canonical query state to the URL after a short debounce.
  const inspectKey = validInspect(sp.get('inspect'), leftQueries, rightQueries)
    ? sp.get('inspect') ?? ''
    : '';
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSp((prev) => {
        const next = new URLSearchParams(prev);
        next.set('queries', JSON.stringify(compactQueries(leftQueries)));
        if (split && rightQueries.length) next.set('split', JSON.stringify(compactQueries(rightQueries)));
        else next.delete('split');
        next.set('ltabs', JSON.stringify(leftTabs.map(tab => ({ id: tab.id, name: tab.name, queries: compactQueries(tab.queries) }))));
        next.set('ltab', activeLeftTab);
        if (rightTabs.some(tab => tab.queries.length)) {
          next.set('rtabs', JSON.stringify(rightTabs.map(tab => ({ id: tab.id, name: tab.name, queries: compactQueries(tab.queries) }))));
          next.set('rtab', activeRightTab);
        } else {
          next.delete('rtabs');
          next.delete('rtab');
        }
        if (activePane === 'right') next.set('pane', 'right'); else next.delete('pane');
        if (absolute) {
          next.delete('win');
          next.set('from', String(range.from));
          next.set('to', String(range.to));
        } else {
          next.delete('from');
          next.delete('to');
          if (win) next.set('win', win);
        }
        if (sideTab === 'metrics') next.delete('side');
        else next.set('side', sideTab);
        if (sideTab === 'history') next.set('history', '1'); else next.delete('history');
        if (inspectKey) next.set('inspect', inspectKey); else next.delete('inspect');
        return next;
      }, { replace: true });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [leftQueries, rightQueries, leftTabs, rightTabs, activeLeftTab, activeRightTab, split, activePane, sideTab, inspectKey, setSp, win, absolute, range.from, range.to]);

  useEffect(() => {
    if (sp.get('inspect') && !inspectKey) {
      const next = new URLSearchParams(sp);
      next.delete('inspect');
      setSp(next, { replace: true });
    }
  }, [sp, inspectKey, setSp]);

  useEffect(() => {
    if (!activeMetric || activeQuery?.datasource?.type === '__expr__') {
      setActiveLabels([]);
      return;
    }
    let alive = true;
    metricMetadataCache.load(`metadata:${activeMetric}`, () => fetchMetricMetadata(activeMetric))
      .then(meta => {
        if (!alive) return;
        setActiveLabels(meta.labels ?? []);
        setMetricTypes(prev => prev[activeMetric] ? prev : { ...prev, [activeMetric]: meta.type });
      })
      .catch(() => { if (alive) setActiveLabels([]); });
    return () => { alive = false; };
  }, [activeMetric, activeQuery?.datasource?.type]);

  const patchQuery = useCallback((pane: PaneId, refId: string, patch: Partial<PromQuery>) => {
    updatePaneQueries(pane, queries => queries.map(q => q.refId === refId ? { ...q, ...patch } : q));
  }, [updatePaneQueries]);

  const addBaseQuery = (pane: PaneId) => {
    const current = paneQueries(pane);
    const baseCount = current.filter(q => q.datasource?.type !== '__expr__').length;
    if (baseCount >= 8) {
      toast('最多 8 条 PromQL 查询');
      return;
    }
    const refId = nextBaseRefId(current);
    const query = { ...newExploreQuery(current.length), refId };
    updatePaneQueries(pane, queries => [...queries, query]);
    setActivePane(pane);
    setActiveRefs(prev => ({ ...prev, [pane]: refId }));
  };

  const addFormula = (pane: PaneId) => {
    const current = paneQueries(pane);
    const formulas = current.filter(q => q.datasource?.type === '__expr__');
    if (formulas.length >= 8) {
      toast('最多 8 条表达式');
      return;
    }
    const refId = nextFormulaRefId(current);
    const baseRef = current.find(q => q.datasource?.type !== '__expr__')?.refId ?? 'A';
    const query: PromQuery = {
      refId,
      datasource: { type: '__expr__', uid: '__expr__' },
      expr: '',
      type: 'math',
      expression: `$${baseRef}`,
      editorMode: 'code',
    };
    updatePaneQueries(pane, queries => [...queries, query]);
    setActivePane(pane);
    setActiveRefs(prev => ({ ...prev, [pane]: refId }));
  };

  const duplicateQuery = (pane: PaneId, query: PromQuery) => {
    const current = paneQueries(pane);
    const isExpr = query.datasource?.type === '__expr__';
    const nextRef = isExpr ? nextFormulaRefId(current) : nextBaseRefId(current);
    const copy = compactQuery({ ...query, refId: nextRef });
    updatePaneQueries(pane, queries => [...queries, copy]);
    setActiveRefs(prev => ({ ...prev, [pane]: nextRef }));
  };

  const deleteQuery = (pane: PaneId, query: PromQuery) => {
    const key = cellKey(pane, query.refId, activeTabIdsRef.current[pane]);
    controllers.current[key]?.abort();
    const current = paneQueries(pane);
    const remaining = current.filter(q => q.refId !== query.refId);
    updatePaneQueries(pane, () => remaining);
    setCells(prev => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    if (remaining[0]) {
      setActiveRefs(prev => ({ ...prev, [pane]: remaining[0].refId }));
      if (remaining.some(hasQueryInput)) {
        window.setTimeout(() => runPane(pane, remaining.filter(hasQueryInput)), 0);
      }
    }
  };

  const moveQuery = (pane: PaneId, refId: string, delta: -1 | 1) => {
    updatePaneQueries(pane, (queries) => {
      const index = queries.findIndex(q => q.refId === refId);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= queries.length) return queries;
      const next = [...queries];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const switchTab = (pane: PaneId, tabId: string) => {
    const tabs = pane === 'left' ? leftTabs : rightTabs;
    const target = tabs.find(tab => tab.id === tabId);
    if (!target) return;
    if (pane === 'left') setActiveLeftTab(tabId); else setActiveRightTab(tabId);
    setActivePane(pane);
    setActiveRefs(prev => ({ ...prev, [pane]: target.queries[0]?.refId ?? 'A' }));
  };

  const addTab = (pane: PaneId) => {
    const tabs = pane === 'left' ? leftTabs : rightTabs;
    if (tabs.length >= 8) {
      toast('每个面板最多 8 个查询页签');
      return;
    }
    const id = `${pane}-tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const tab: QueryTab = { id, name: `Tab ${tabs.length + 1}`, queries: [newExploreQuery(0)] };
    if (pane === 'left') setLeftTabs(prev => [...prev, tab]); else setRightTabs(prev => [...prev, tab]);
    setActivePane(pane);
    if (pane === 'left') setActiveLeftTab(id); else setActiveRightTab(id);
    setActiveRefs(prev => ({ ...prev, [pane]: 'A' }));
  };

  const closeTab = (pane: PaneId, tabId: string) => {
    const tabs = pane === 'left' ? leftTabs : rightTabs;
    if (tabs.length <= 1) return;
    const prefix = `${pane}:${tabId}:`;
    for (const [key, ctrl] of Object.entries(controllers.current)) {
      if (key.startsWith(prefix)) {
        ctrl.abort();
        delete controllers.current[key];
      }
    }
    setCells(prev => {
      const next = { ...prev };
      for (const key of Object.keys(next)) if (key.startsWith(prefix)) delete next[key];
      return next;
    });
    const index = tabs.findIndex(tab => tab.id === tabId);
    const remaining = tabs.filter(tab => tab.id !== tabId);
    if (pane === 'left') setLeftTabs(remaining); else setRightTabs(remaining);
    if ((pane === 'left' ? activeLeftTab : activeRightTab) === tabId) {
      const nextTab = remaining[Math.min(index, remaining.length - 1)] ?? remaining[0];
      if (pane === 'left') setActiveLeftTab(nextTab.id); else setActiveRightTab(nextTab.id);
      setActiveRefs(prev => ({ ...prev, [pane]: nextTab.queries[0]?.refId ?? 'A' }));
    }
  };

  const renameTab = (pane: PaneId, tabId: string, name: string) => {
    const nextName = name.trim();
    if (!nextName) return;
    const update = (tabs: QueryTab[]) => tabs.map(tab => tab.id === tabId ? { ...tab, name: nextName } : tab);
    if (pane === 'left') setLeftTabs(update); else setRightTabs(update);
  };

  const changeExpr = useCallback((pane: PaneId, refId: string, expr: string) => {
    patchQuery(pane, refId, { expr });
  }, [patchQuery]);

  const openInspector = (pane: PaneId, refId: string) => {
    const next = new URLSearchParams(sp);
    next.set('inspect', `${pane}:${refId}`);
    setSp(next, { replace: true });
  };

  const closeInspector = () => {
    const next = new URLSearchParams(sp);
    next.delete('inspect');
    setSp(next, { replace: true });
  };

  const inspector = parseInspect(inspectKey);
  const inspectorQuery = inspector
    ? paneQueries(inspector.pane).find(q => q.refId === inspector.refId)
    : undefined;

  const selectMetric = useCallback((metric: { name: string; type: string }) => {
    setMetricTypes(prev => ({ ...prev, [metric.name]: metric.type }));
  }, []);

  const applySavedView = (view: SavedView, markUrl: boolean) => {
    const rawQueries = view.query_payload?.queries;
    const queries = normalizeQueries(rawQueries);
    if (!queries.length) {
      toast('这个 Saved View 没有查询');
      return false;
    }
    updatePaneQueries(activePane, () => queries);
    setActiveRefs(prev => ({ ...prev, [activePane]: queries[0].refId }));
    const time = view.time_settings ?? {};
    const next = new URLSearchParams(sp);
    next.delete('win');
    next.delete('from');
    next.delete('to');
    if (typeof time.win === 'string' && time.win) next.set('win', time.win);
    if (typeof time.from === 'number' && typeof time.to === 'number' && time.to > time.from) {
      next.delete('win');
      next.set('from', String(time.from));
      next.set('to', String(time.to));
    }
    if (markUrl) {
      next.set('view', view.id);
      setActiveViewId(view.id);
    }
    setSp(next, { replace: true });
    window.setTimeout(() => runPane(activePane, queries), 0);
    return true;
  };

  const openSavedView = (view: SavedView) => {
    applySavedView(view, true);
  };

  const viewParam = sp.get('view') ?? '';
  useEffect(() => {
    if (!viewParam) {
      setActiveViewId('');
      return;
    }
    if (viewParam === activeViewId) return;
    const ctrl = new AbortController();
    let alive = true;
    fetchSavedView(viewParam, ctrl.signal)
      .then(({ view }) => {
        if (!alive) return;
        setActiveViewId(view.id);
        applySavedView(view, false);
      })
      .catch((err: unknown) => {
        if (!alive || isAbort(err)) return;
        toast('打开 Saved View 失败：' + errText(err));
        const next = new URLSearchParams(sp);
        next.delete('view');
        setSp(next, { replace: true });
      });
    return () => { alive = false; ctrl.abort(); };
  }, [viewParam]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveHistoryAsView = async (entry: HistoryRun, name: string, visibility: 'private' | 'shared') => {
    if (!permissions.can('saved_view:write')) {
      toast('当前角色没有 saved_view:write 权限');
      return;
    }
    try {
      const time = entry.win ? { win: entry.win } : { from: entry.from, to: entry.to };
      const view = await createSavedView({
        name,
        source: 'metrics',
        visibility: visibility === 'shared' && permissions.can('saved_view:share') ? 'shared' : 'private',
        query_payload: { queries: entry.queries },
        time_settings: time,
        tags: ['history'],
      }).then(res => res.view);
      toast(`已保存为 Saved View「${view.name}」`);
    } catch (err) {
      toast('保存为 Saved View 失败：' + errText(err));
    }
  };

  const rerunHistory = (entry: HistoryRun) => {
    updatePaneQueries(activePane, () => entry.queries.map(q => ({ ...q })));
    setActiveRefs(prev => ({ ...prev, [activePane]: entry.queries[0]?.refId ?? 'A' }));
    const next = new URLSearchParams(sp);
    next.delete('win');
    next.set('from', String(entry.from));
    next.set('to', String(entry.to));
    setSp(next, { replace: true });
    window.setTimeout(() => runPane(activePane, entry.queries, { from: entry.from, to: entry.to }), 0);
  };

  const addHistoryToDashboard = async (entry: HistoryRun) => {
    if (!canCreateDashboard) {
      toast('当前角色没有 dashboard:write 权限');
      return;
    }
    try {
      const created = await createDashboard({
        title: `Explore ${new Date(entry.ranAt).toLocaleString('zh-CN', { hour12: false })}`,
        description: 'Created from Explore Rich History',
        tags: ['explore'],
        doc: {
          schemaVersion: 42,
          editable: true,
          time: { from: 'now-6h', to: 'now' },
          templating: { list: [] },
          panels: [{
            id: 1,
            type: 'timeseries',
            title: 'Explore query',
            gridPos: { x: 0, y: 0, w: 24, h: 10 },
            datasource: { type: 'prometheus', uid: 'prometheus' },
            targets: entry.queries,
            fieldConfig: { defaults: {}, overrides: [] },
            options: {},
          }],
        },
      });
      toast('已从历史查询创建仪表盘');
      nav(`/platform/dashboards/${encodeURIComponent(created.dashboard.uid)}?edit=1&editPanel=timeseries-1-0`);
    } catch (err) {
      toast('加入仪表盘失败：' + errText(err));
    }
  };

  const copyHistoryLink = (entry: HistoryRun) => {
    const params = new URLSearchParams();
    params.set('queries', JSON.stringify(entry.queries));
    params.set('from', String(entry.from));
    params.set('to', String(entry.to));
    const url = `${window.location.origin}${window.location.pathname}#/explore?${params.toString()}`;
    void navigator.clipboard?.writeText(url);
    toast('已复制可复现链接');
  };

  const zoomRange = (factor: number) => {
    const center = Math.floor((range.from + range.to) / 2);
    const half = Math.max(30_000, Math.floor((range.to - range.from) * factor / 2));
    const next = new URLSearchParams(sp);
    next.delete('win');
    next.set('from', String(center - half));
    next.set('to', String(center + half));
    setSp(next, { replace: true });
  };

  const handleTimeChange = (value: string) => {
    const next = new URLSearchParams(sp);
    const abs = absRange(value);
    if (abs) {
      next.delete('win');
      next.set('from', String(abs.from));
      next.set('to', String(abs.to));
    } else {
      next.delete('from');
      next.delete('to');
      next.set('win', value);
    }
    setSp(next, { replace: true });
  };

  const toggleSplit = () => {
    if (split) {
      cancelPane('right');
      setSplit(false);
      if (activePane === 'right') setActivePane('left');
      return;
    }
    if (!rightQueries.length) {
      const query = newExploreQuery(0);
      setRightQueries([query]);
      setActiveRefs(prev => ({ ...prev, right: query.refId }));
    }
    setSplit(true);
    setActivePane('right');
  };

  const closeRightPane = () => {
    cancelPane('right');
    setSplit(false);
    setActivePane('left');
  };

  const toggleOutline = () => {
    setShowOutline((value) => {
      const next = !value;
      try { localStorage.setItem(OUTLINE_KEY, next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  };

  const startRename = (pane: PaneId) => {
    setRenamingPane(pane);
    setRenameDraft(paneNames[pane]);
  };

  const submitRename = () => {
    if (!renamingPane) return;
    const next = { ...paneNames, [renamingPane]: renameDraft.trim() || paneNames[renamingPane] };
    setPaneNames(next);
    try { localStorage.setItem(PANE_NAME_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    setRenamingPane(null);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        runPane(activePane);
        return;
      }
      if (event.key === 'Escape') {
        if (anyLoading) {
          event.preventDefault();
          cancelAll();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activePane, anyLoading, cancelAll, runPane]);

  const currentTime = absolute
    ? { from: range.from, to: range.to }
    : { win };

  return (
    <div className="explore-page" data-testid="explore-page">
      <header className="explore-toolbar">
        <button
          type="button"
          className={'explore-tool-btn' + (showOutline ? ' on' : '')}
          title="显示或隐藏 Content Outline"
          onClick={toggleOutline}
          data-testid="explore-outline-toggle"
        >
          <LayoutList size={16} />
        </button>
        <div className="explore-title-block">
          <strong>Explore</strong>
          <span>Prometheus</span>
        </div>
        <div className="explore-pane-tabs" role="tablist" aria-label="Explore 查询页签">
          <PaneTab
            pane="left"
            name={paneNames.left}
            active={activePane === 'left'}
            renaming={renamingPane === 'left'}
            draft={renameDraft}
            onDraft={setRenameDraft}
            onSelect={() => setActivePane('left')}
            onRename={() => startRename('left')}
            onSubmitRename={submitRename}
          />
          {split ? (
            <PaneTab
              pane="right"
              name={paneNames.right}
              active={activePane === 'right'}
              closable
              renaming={renamingPane === 'right'}
              draft={renameDraft}
              onDraft={setRenameDraft}
              onSelect={() => setActivePane('right')}
              onRename={() => startRename('right')}
              onSubmitRename={submitRename}
              onClose={closeRightPane}
            />
          ) : null}
          {!split ? (
            <button type="button" className="explore-add-pane" onClick={toggleSplit} title="添加左右分屏">
              <Plus size={14} />
            </button>
          ) : null}
        </div>
        <span className="explore-toolbar-spacer" />
        <select
          className="explore-datasource-select"
          value="prometheus"
          onChange={() => { /* 目前只有 Prometheus；结构保留给未来 Mixed */ }}
          aria-label="数据源"
          data-testid="explore-datasource"
          title="数据源（当前只有 Prometheus；Mixed 等更多数据源接入后启用）"
        >
          <option value="prometheus">Prometheus</option>
          <option value="mixed" disabled>Mixed（暂无其它数据源）</option>
        </select>
        <div className="explore-timebox">
          <button type="button" title="缩小时间窗（t +）" onClick={() => zoomRange(0.5)}><ZoomIn size={14} /></button>
          <TimeRangePicker value={absolute ? makeAbsWin(range.from, range.to) : win} onChange={handleTimeChange} />
          <button type="button" title="扩大时间窗（t -）" onClick={() => zoomRange(2)}><ZoomOut size={14} /></button>
        </div>
        <button
          type="button"
          className="explore-tool-btn primary"
          onClick={() => runPane(activePane)}
          data-testid="explore-run-all"
          title="运行当前面板（Cmd/Ctrl+Enter）"
        >
          <Play size={13} fill="currentColor" /> Run
        </button>
        <button
          type="button"
          className="explore-tool-btn"
          onClick={cancelAll}
          disabled={!anyLoading}
          data-testid="explore-cancel-all"
          title="取消全部运行（Esc）"
        >
          <Square size={12} /> Cancel
        </button>
        <button
          type="button"
          className="explore-tool-btn"
          onClick={() => { setCacheGeneration(v => v + 1); runAll(); }}
          title="刷新数据"
        >
          <RefreshCw size={14} className={anyLoading ? 'is-spinning' : ''} />
        </button>
        <button
          type="button"
          className={'explore-tool-btn' + (split ? ' on' : '')}
          onClick={toggleSplit}
          title="左右分屏"
          data-testid="explore-split-toggle"
        >
          <Columns2 size={15} />
        </button>
        <button
          type="button"
          className="explore-tool-btn"
          onClick={() => setSideTab('views')}
          title="保存或打开视图"
        >
          <Save size={14} />
        </button>
      </header>

      <div className="explore-workspace">
        {showOutline ? (
          <ContentOutline
            activePane={activePane}
            leftTab={activeLeftTab}
            rightTab={activeRightTab}
            setActivePane={setActivePane}
            leftQueries={leftQueries}
            rightQueries={rightQueries}
            split={split}
            cells={cells}
            onJump={(pane, refId) => {
              setActivePane(pane);
              setActiveRefs(prev => ({ ...prev, [pane]: refId }));
              document.querySelector(`[data-testid="explore-query-row-${refId}"]`)?.scrollIntoView({ block: 'nearest' });
            }}
          />
        ) : null}
        <aside className="explore-sidebar">
          <div className="explore-side-tabs" role="tablist">
            <button type="button" className={sideTab === 'metrics' ? 'on' : ''} onClick={() => setSideTab('metrics')}>
              <Search size={13} /> 指标
            </button>
            <button type="button" className={sideTab === 'history' ? 'on' : ''} onClick={() => setSideTab('history')}>
              <Clock size={13} /> 历史
            </button>
            <button type="button" className={sideTab === 'views' ? 'on' : ''} onClick={() => setSideTab('views')}>
              <Save size={13} /> 视图
            </button>
          </div>
          <div className="explore-side-body">
            {sideTab === 'metrics' ? (
              <>
                <SignalExplorer
                  query={activeQuery ?? newExploreQuery(0)}
                  generation={cacheGeneration}
                  search={sp.get('sxq') ?? ''}
                  onSearchChange={value => {
                    const next = new URLSearchParams(sp);
                    if (value.trim()) next.set('sxq', value.trim()); else next.delete('sxq');
                    setSp(next, { replace: true });
                  }}
                  onSelectMetric={selectMetric}
                  onChangeExpr={expr => activeQuery && changeExpr(activePane, activeQuery.refId, expr)}
                />
                <QuickFilters
                  query={activeQuery ?? newExploreQuery(0)}
                  result={activeCell?.current ?? activeCell?.last}
                  refreshing={Boolean(activeCell?.loading || activeCell?.refreshing)}
                  onExprChange={expr => activeQuery && changeExpr(activePane, activeQuery.refId, expr)}
                />
              </>
            ) : null}
            {sideTab === 'history' ? (
              <HistoryPanel
                entries={history}
                onRerun={rerunHistory}
                onStar={(id, starred) => {
                  setHistory((prev) => {
                    const next = prev.map(entry => entry.id === id ? { ...entry, starred } : entry);
                    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(next)); } catch { /* ignore */ }
                    return next.sort((a, b) => b.ranAt - a.ranAt);
                  });
                }}
                onDelete={(id) => {
                  setHistory((prev) => {
                    const next = prev.filter(entry => entry.id !== id);
                    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(next)); } catch { /* ignore */ }
                    return next;
                  });
                }}
                onCopyLink={copyHistoryLink}
                onAddToDashboard={entry => void addHistoryToDashboard(entry)}
                onSaveAsView={saveHistoryAsView}
                canAddToDashboard={canCreateDashboard}
                canSaveAsView={permissions.can('saved_view:write')}
                onComment={(id, comment) => {
                  setHistory((prev) => {
                    const next = prev.map(entry => entry.id === id ? { ...entry, comment } : entry);
                    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(next)); } catch { /* ignore */ }
                    return next;
                  });
                }}
              />
            ) : null}
            {sideTab === 'views' ? (
              <SavedViewsPanel
                currentQueries={compactQueries(activePane === 'left' ? leftQueries : rightQueries)}
                currentTime={currentTime}
                activeViewId={activeViewId}
                onOpen={openSavedView}
              />
            ) : null}
          </div>
        </aside>

        <main className={'explore-main' + (split ? ' is-split' : '')}>
          <ExplorePane
            pane="left"
            name={paneNames.left}
            tabs={leftTabs}
            activeTab={activeLeftTab}
            onSelectTab={tabId => switchTab('left', tabId)}
            onAddTab={() => addTab('left')}
            onRenameTab={(tabId, name) => renameTab('left', tabId, name)}
            onCloseTab={tabId => closeTab('left', tabId)}
            queries={leftQueries}
            cells={cells}
            activeRef={activeRefs.left}
            active={activePane === 'left'}
            range={range}
            slow={slow}
            split={split}
            metricTypes={metricTypes}
            activeLabels={activeLabels}
            onFocus={() => setActivePane('left')}
            onActive={(refId) => setActiveRefs(prev => ({ ...prev, left: refId }))}
            onChange={(refId, patch) => patchQuery('left', refId, patch)}
            onResultExprChange={(refId, expr) => changeExpr('left', refId, expr)}
            onRun={(query) => void runTarget('left', query)}
            onCancel={(query) => cancelTarget('left', query)}
            onRunPane={() => runPane('left')}
            onCancelPane={() => cancelPane('left')}
            onAddQuery={() => addBaseQuery('left')}
            onAddFormula={() => addFormula('left')}
            onDuplicate={(query) => duplicateQuery('left', query)}
            onDelete={(query) => deleteQuery('left', query)}
            onMove={(refId, delta) => moveQuery('left', refId, delta)}
            onInspect={(query) => openInspector('left', query.refId)}
            onMetricType={selectMetric}
          />
          {split ? (
            <ExplorePane
              pane="right"
              name={paneNames.right}
              tabs={rightTabs}
              activeTab={activeRightTab}
              onSelectTab={tabId => switchTab('right', tabId)}
              onAddTab={() => addTab('right')}
              onRenameTab={(tabId, name) => renameTab('right', tabId, name)}
              onCloseTab={tabId => closeTab('right', tabId)}
              queries={rightQueries}
              cells={cells}
              activeRef={activeRefs.right}
              active={activePane === 'right'}
              range={range}
              slow={slow}
              split
              metricTypes={metricTypes}
              activeLabels={activeLabels}
              onFocus={() => setActivePane('right')}
              onActive={(refId) => setActiveRefs(prev => ({ ...prev, right: refId }))}
              onChange={(refId, patch) => patchQuery('right', refId, patch)}
              onResultExprChange={(refId, expr) => changeExpr('right', refId, expr)}
              onRun={(query) => void runTarget('right', query)}
              onCancel={(query) => cancelTarget('right', query)}
              onRunPane={() => runPane('right')}
              onCancelPane={() => cancelPane('right')}
              onAddQuery={() => addBaseQuery('right')}
              onAddFormula={() => addFormula('right')}
              onDuplicate={(query) => duplicateQuery('right', query)}
              onDelete={(query) => deleteQuery('right', query)}
              onMove={(refId, delta) => moveQuery('right', refId, delta)}
              onInspect={(query) => openInspector('right', query.refId)}
              onMetricType={selectMetric}
            />
          ) : null}
        </main>

        {inspector && inspectorQuery ? (
          <QueryInspector
            query={inspectorQuery}
            cell={cells[cellKey(inspector.pane, inspector.refId, activeTabIdsRef.current[inspector.pane])]}
            from={range.from}
            to={range.to}
            onClose={closeInspector}
          />
        ) : null}
      </div>
    </div>
  );
}

function ExplorePane({
  pane,
  name,
  tabs,
  activeTab,
  onSelectTab,
  onAddTab,
  onRenameTab,
  onCloseTab,
  queries,
  cells,
  activeRef,
  active,
  range,
  slow,
  split,
  metricTypes,
  activeLabels,
  onFocus,
  onActive,
  onChange,
  onResultExprChange,
  onRun,
  onCancel,
  onRunPane,
  onCancelPane,
  onAddQuery,
  onAddFormula,
  onDuplicate,
  onDelete,
  onMove,
  onInspect,
  onMetricType,
}: {
  pane: PaneId;
  name: string;
  tabs: QueryTab[];
  activeTab: string;
  onSelectTab: (tabId: string) => void;
  onAddTab: () => void;
  onRenameTab: (tabId: string, name: string) => void;
  onCloseTab: (tabId: string) => void;
  queries: PromQuery[];
  cells: Record<string, ResultCell>;
  activeRef: string;
  active: boolean;
  range: { from: number; to: number };
  slow: boolean;
  split: boolean;
  metricTypes: Record<string, string>;
  activeLabels: MetricLabel[];
  onFocus: () => void;
  onActive: (refId: string) => void;
  onChange: (refId: string, patch: Partial<PromQuery>) => void;
  onResultExprChange: (refId: string, expr: string) => void;
  onRun: (query: PromQuery) => void;
  onCancel: (query: PromQuery) => void;
  onRunPane: () => void;
  onCancelPane: () => void;
  onAddQuery: () => void;
  onAddFormula: () => void;
  onDuplicate: (query: PromQuery) => void;
  onDelete: (query: PromQuery) => void;
  onMove: (refId: string, delta: -1 | 1) => void;
  onInspect: (query: PromQuery) => void;
  onMetricType: (metric: { name: string; type: string }) => void;
}) {
  const visibleCells = Object.fromEntries(
    queries.map(q => [q.refId, cells[cellKey(pane, q.refId, activeTab)] ?? {
      loading: false, refreshing: false, cancelled: false, startedAt: 0,
    }]),
  );
  const paneLoading = Object.values(visibleCells).some(cell => cell.loading || cell.refreshing);
  return (
    <section
      className={'explore-pane' + (active ? ' is-active' : '')}
      data-testid={`explore-pane-${pane}`}
      onMouseDown={onFocus}
      onFocus={onFocus}
    >
      {split ? (
        <div className="explore-pane-label">
          <span>{name}</span>
          <span className="spacer" />
          <button type="button" onClick={onRunPane}><Play size={12} /> 运行</button>
          <button type="button" onClick={onCancelPane} disabled={!paneLoading}><Square size={11} /> 取消</button>
        </div>
      ) : null}
      <QueryTabBar
        pane={pane}
        tabs={tabs}
        activeTab={activeTab}
        onSelect={onSelectTab}
        onAdd={onAddTab}
        onRename={onRenameTab}
        onClose={onCloseTab}
      />
      <div className="explore-query-list">
        {queries.map((query, index) => {
          const cell = cells[cellKey(pane, query.refId, activeTab)];
          const metric = metricFromExpr(query.expr);
          return (
            <PromQueryRow
              key={query.refId}
              query={query}
              index={index}
              active={activeRef === query.refId}
              loading={Boolean(cell?.loading || cell?.refreshing)}
              refreshing={Boolean(cell?.refreshing)}
              cancelled={Boolean(cell?.cancelled)}
              error={cell?.error?.message}
              labels={activeRef === query.refId ? activeLabels : []}
              metricType={metricTypes[metric] ?? ''}
              onActivate={() => onActive(query.refId)}
              onChange={patch => onChange(query.refId, patch)}
              onRun={() => onRun(query)}
              onCancel={() => onCancel(query)}
              onDuplicate={() => onDuplicate(query)}
              onDelete={() => onDelete(query)}
              onMove={delta => onMove(query.refId, delta)}
              onInspect={() => onInspect(query)}
              onMetricType={(name, type) => onMetricType({ name, type })}
            />
          );
        })}
        <div className="explore-add-query-row">
          <button type="button" onClick={onAddQuery} data-testid="explore-add-query">
            <Plus size={13} /> 查询
          </button>
          <button type="button" onClick={onAddFormula} data-testid="explore-add-formula">
            <Braces size={13} /> 表达式
          </button>
        </div>
      </div>
      <div className="explore-result-area">
        <ExploreResults
          paneId={pane}
          queries={queries}
          cells={visibleCells}
          range={range}
          slow={slow}
          onRetry={query => {
            onActive(query.refId);
            onRun(query);
          }}
          onInspect={onInspect}
          onTimeRangeSelect={(from, to) => {
            const center = Math.floor((range.from + range.to) / 2);
            const currentSpan = range.to - range.from;
            const selectedSpan = to - from;
            if (selectedSpan >= Math.max(60_000, currentSpan / 2)) return;
            const params = new URLSearchParams(window.location.hash.split('?')[1] ?? '');
            params.delete('win');
            params.set('from', String(Math.max(0, Math.floor(from))));
            params.set('to', String(Math.max(Math.floor(from) + 60_000, Math.ceil(to))));
            const nextHash = `#/explore?${params.toString()}`;
            if (window.location.hash !== nextHash) {
              window.history.pushState(null, '', nextHash);
              window.dispatchEvent(new PopStateEvent('popstate'));
            }
            void center;
          }}
        />
      </div>
    </section>
  );
}

function ContentOutline({
  activePane,
  leftTab,
  rightTab,
  setActivePane,
  leftQueries,
  rightQueries,
  split,
  cells,
  onJump,
}: {
  activePane: PaneId;
  leftTab: string;
  rightTab: string;
  setActivePane: (pane: PaneId) => void;
  leftQueries: PromQuery[];
  rightQueries: PromQuery[];
  split: boolean;
  cells: Record<string, ResultCell>;
  onJump: (pane: PaneId, refId: string) => void;
}) {
  return (
    <aside className="explore-outline" data-testid="explore-outline">
      <header>Content Outline</header>
      <section>
        <h4>Queries</h4>
        {(['left', ...(split ? ['right'] : [])] as PaneId[]).map(pane => (
          <div className="outline-pane" key={pane}>
            <button
              type="button"
              className={activePane === pane ? 'on' : ''}
              onClick={() => setActivePane(pane)}
            >
              {pane === 'left' ? '查询 1' : '查询 2'}
            </button>
            {(pane === 'left' ? leftQueries : rightQueries).map(query => {
              const cell = cells[cellKey(pane, query.refId, pane === 'left' ? leftTab : rightTab)];
              const result = cell?.current ?? cell?.last;
              return (
                <button
                  type="button"
                  className="outline-query"
                  key={query.refId}
                  onClick={() => onJump(pane, query.refId)}
                >
                  <span>{query.refId}</span>
                  <code title={query.expr || query.expression}>{query.expr || query.expression || '未填写'}</code>
                  <i className={
                    cell?.loading || cell?.refreshing ? 'live'
                      : cell?.error ? 'bad'
                        : result ? 'ok'
                          : ''
                  } />
                </button>
              );
            })}
          </div>
        ))}
      </section>
    </aside>
  );
}

function QueryTabBar({
  pane,
  tabs,
  activeTab,
  onSelect,
  onAdd,
  onRename,
  onClose,
}: {
  pane: PaneId;
  tabs: QueryTab[];
  activeTab: string;
  onSelect: (tabId: string) => void;
  onAdd: () => void;
  onRename: (tabId: string, name: string) => void;
  onClose: (tabId: string) => void;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const submit = () => {
    if (editingId) onRename(editingId, draft);
    setEditingId(null);
  };
  return (
    <div className="explore-query-tabs" role="tablist" aria-label={`${pane} 查询页签`} data-testid={`explore-query-tabs-${pane}`}>
      {tabs.map(tab => (
        <div className={'explore-query-tab' + (activeTab === tab.id ? ' on' : '')} key={tab.id}>
          {editingId === tab.id ? (
            <input
              autoFocus
              value={draft}
              onChange={e => setDraft(e.target.value)}
              onBlur={submit}
              onKeyDown={e => {
                if (e.key === 'Enter') submit();
                if (e.key === 'Escape') setEditingId(null);
              }}
              aria-label="查询页签名称"
            />
          ) : (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              onClick={() => onSelect(tab.id)}
              onDoubleClick={() => { setEditingId(tab.id); setDraft(tab.name); }}
              title="双击重命名"
            >
              {tab.name}
            </button>
          )}
          {tabs.length > 1 ? (
            <button
              type="button"
              className="query-tab-close"
              aria-label={`关闭 ${tab.name}`}
              onClick={() => onClose(tab.id)}
            >
              <X size={10} />
            </button>
          ) : null}
        </div>
      ))}
      <button type="button" className="explore-add-query-tab" onClick={onAdd} title="新建查询页签" data-testid={`explore-add-query-tab-${pane}`}>
        <Plus size={12} />
      </button>
    </div>
  );
}

function PaneTab({
  pane,
  name,
  active,
  closable,
  renaming,
  draft,
  onDraft,
  onSelect,
  onRename,
  onSubmitRename,
  onClose,
}: {
  pane: PaneId;
  name: string;
  active: boolean;
  closable?: boolean;
  renaming: boolean;
  draft: string;
  onDraft: (value: string) => void;
  onSelect: () => void;
  onRename: () => void;
  onSubmitRename: () => void;
  onClose?: () => void;
}) {
  return (
    <div className={'explore-pane-tab' + (active ? ' on' : '')} data-pane={pane}>
      {renaming ? (
        <input
          autoFocus
          value={draft}
          onChange={e => onDraft(e.target.value)}
          onBlur={onSubmitRename}
          onKeyDown={e => {
            if (e.key === 'Enter') onSubmitRename();
            if (e.key === 'Escape') onSubmitRename();
          }}
          aria-label="查询页签名称"
        />
      ) : (
        <button type="button" onClick={onSelect} onDoubleClick={onRename} title="双击重命名">
          {name}
        </button>
      )}
      {closable ? (
        <button type="button" className="pane-tab-close" onClick={onClose} aria-label="关闭右侧查询">
          <X size={11} />
        </button>
      ) : null}
    </div>
  );
}

function readInitialState(sp: URLSearchParams): {
  leftTabs: QueryTab[];
  rightTabs: QueryTab[];
  activeLeftTab: string;
  activeRightTab: string;
  activePane: PaneId;
  sideTab: SideTab;
} {
  const parsedLeft = normalizeQueries(safeJSON(sp.get('queries')));
  const parsedRight = normalizeQueries(safeJSON(sp.get('split')));
  const leftFallback = parsedLeft.length ? parsedLeft : [newExploreQuery(0)];
  const leftTabs = normalizeTabs(safeJSON(sp.get('ltabs')), leftFallback, 'left');
  const rightTabs = normalizeTabs(safeJSON(sp.get('rtabs')), parsedRight, 'right');
  const activeLeftTab = leftTabs.some(tab => tab.id === sp.get('ltab')) ? sp.get('ltab')! : leftTabs[0].id;
  const activeRightTab = rightTabs.some(tab => tab.id === sp.get('rtab')) ? sp.get('rtab')! : rightTabs[0].id;
  const side = sp.get('side');
  const sideTab: SideTab = side === 'history' || sp.get('history') === '1'
    ? 'history'
    : side === 'views'
      ? 'views'
      : 'metrics';
  return {
    leftTabs,
    rightTabs,
    activeLeftTab,
    activeRightTab,
    activePane: sp.get('pane') === 'right' ? 'right' : 'left',
    sideTab,
  };
}

function normalizeTabs(raw: unknown, fallbackQueries: PromQuery[], prefix: PaneId): QueryTab[] {
  if (Array.isArray(raw)) {
    const tabs: QueryTab[] = [];
    const seen = new Set<string>();
    raw.slice(0, 8).forEach((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return;
      const record = item as Record<string, unknown>;
      let id = typeof record.id === 'string' && record.id ? record.id : `${prefix}-tab-${index + 1}`;
      while (seen.has(id)) id = `${id}-${index + 1}`;
      seen.add(id);
      const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : `Tab ${index + 1}`;
      tabs.push({ id, name, queries: normalizeQueries(record.queries) });
    });
    if (tabs.length) return tabs;
  }
  return [{ id: `${prefix}-1`, name: 'Tab 1', queries: fallbackQueries }];
}

function normalizeQueries(raw: unknown): PromQuery[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PromQuery[] = [];
  for (let i = 0; i < raw.length && out.length < 16; i++) {
    const q = raw[i];
    if (!q || typeof q !== 'object' || Array.isArray(q)) continue;
    const r = q as Record<string, unknown>;
    const refId = typeof r.refId === 'string' && r.refId ? r.refId : refIdForIndex(i);
    if (seen.has(refId)) continue;
    seen.add(refId);
    out.push(compactQuery(r as Partial<PromQuery>));
  }
  return out;
}

function compactQuery(q: Partial<PromQuery>): PromQuery {
  const raw = q as Record<string, unknown>;
  const out: PromQuery = {
    refId: String(q.refId || 'A'),
    datasource: q.datasource && typeof q.datasource === 'object'
      ? {
        type: typeof raw.datasource === 'object' && raw.datasource !== null
          && typeof (raw.datasource as Record<string, unknown>).type === 'string'
          ? String((raw.datasource as Record<string, unknown>).type) : 'prometheus',
        uid: typeof raw.datasource === 'object' && raw.datasource !== null
          && typeof (raw.datasource as Record<string, unknown>).uid === 'string'
          ? String((raw.datasource as Record<string, unknown>).uid) : 'prometheus',
      }
      : { type: 'prometheus', uid: 'prometheus' },
    expr: typeof q.expr === 'string' ? q.expr : '',
  };
  if (q.editorMode === 'builder' || q.editorMode === 'code') out.editorMode = q.editorMode;
  else if (out.expr) out.editorMode = 'code';
  if (typeof q.legendFormat === 'string') out.legendFormat = q.legendFormat;
  if (typeof q.interval === 'string') out.interval = q.interval;
  if (typeof q.intervalMs === 'number') out.intervalMs = q.intervalMs;
  if (typeof q.maxDataPoints === 'number') out.maxDataPoints = q.maxDataPoints;
  if (q.range === true) out.range = true;
  if (q.instant === true) out.instant = true;
  if (q.rangeAndInstant === true) out.rangeAndInstant = true;
  if (q.hide === true) out.hide = true;
  if (q.disabled === true) out.disabled = true;
  if (typeof q.type === 'string') out.type = q.type;
  if (typeof q.expression === 'string') out.expression = q.expression;
  if (raw.datasource && (raw.datasource as Record<string, unknown>).type === '__expr__') {
    out.expr = '';
    out.datasource = { type: '__expr__', uid: '__expr__' };
  }
  return out;
}

function compactQueries(queries: PromQuery[]): PromQuery[] {
  return queries.map(q => compactQuery(q));
}

function safeJSON(raw: string | null): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function cellKey(pane: PaneId, refId: string, tabId?: string): string {
  return tabId ? `${pane}:${tabId}:${refId}` : `${pane}:${refId}`;
}

function hasQueryInput(query: PromQuery): boolean {
  return Boolean(query.expr.trim() || query.expression?.trim());
}

function nextBaseRefId(queries: PromQuery[]): string {
  const used = new Set(queries.filter(q => q.datasource?.type !== '__expr__').map(q => q.refId));
  for (let i = 0; i < 26; i++) {
    const ref = refIdForIndex(i);
    if (!used.has(ref)) return ref;
  }
  return `Q${queries.length + 1}`;
}

function nextFormulaRefId(queries: PromQuery[]): string {
  const used = new Set(queries.map(q => q.refId));
  for (let i = 1; i <= 9; i++) {
    const ref = `F${i}`;
    if (!used.has(ref)) return ref;
  }
  return `F${queries.length + 1}`;
}

function remapPromQuery(query: PromQuery, refMap: Map<string, string>): PromQuery {
  const mappedRef = refMap.get(query.refId) ?? query.refId;
  const mapped: PromQuery = { ...query, refId: mappedRef };
  if (mapped.expression) {
    mapped.expression = mapped.expression.replace(/\$([A-Za-z][A-Za-z0-9]*)/g, (all, ref: string) => {
      const next = refMap.get(ref);
      return next ? `$${next}` : all;
    });
  }
  return mapped;
}

function expressionBatch(query: PromQuery, queries: PromQuery[]): PromQuery[] {
  const out: PromQuery[] = [];
  const seen = new Set<string>();
  const visit = (current: PromQuery) => {
    if (seen.has(current.refId)) return;
    seen.add(current.refId);
    if (current.datasource?.type === '__expr__') {
      for (const match of (current.expression ?? '').matchAll(/\$([A-Z][A-Z0-9]*)/g)) {
        const dependency = queries.find(item => item.refId === match[1]);
        if (dependency) visit(dependency);
      }
    }
    out.push({ ...current });
  };
  visit(query);
  return out;
}

function parseInspect(raw: string | null): { pane: PaneId; refId: string } | null {
  if (!raw) return null;
  const m = /^(left|right):(.+)$/.exec(raw);
  return m ? { pane: m[1] as PaneId, refId: m[2] } : null;
}

function isCanonicalExploreParam(key: string): boolean {
  return new Set([
    'queries', 'split', 'pane', 'side', 'history', 'inspect',
    'from', 'to', 'win', 'sxq', 'view', 'ltabs', 'rtabs', 'ltab', 'rtab',
  ]).has(key);
}

function validInspect(raw: string | null, left: PromQuery[], right: PromQuery[]): boolean {
  const parsed = parseInspect(raw);
  if (!parsed) return false;
  return (parsed.pane === 'left' ? left : right).some(q => q.refId === parsed.refId);
}

function historyKey(query: PromQuery, range: { from: number; to: number }): string {
  return `${query.datasource?.type ?? 'prometheus'}|${query.expr}|${query.expression ?? ''}|${Math.floor(range.from / 1000)}|${Math.floor(range.to / 1000)}`;
}

function readHistory(): HistoryRun[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed
      .filter((entry): entry is HistoryRun => Boolean(entry && typeof entry === 'object'))
      .filter(entry => entry.starred || now - entry.ranAt <= HISTORY_TTL)
      .slice().sort((a, b) => b.ranAt - a.ranAt);
  } catch {
    return [];
  }
}

function readBool(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key);
    return value == null ? fallback : value === '1';
  } catch {
    return fallback;
  }
}

function readPaneNames(): Record<PaneId, string> {
  try {
    const raw = localStorage.getItem(PANE_NAME_KEY);
    if (raw) {
      const data = JSON.parse(raw) as Partial<Record<PaneId, string>>;
      return {
        left: data.left || '查询 1',
        right: data.right || '查询 2',
      };
    }
  } catch { /* ignore */ }
  return { left: '查询 1', right: '查询 2' };
}

function parseTimestamp(value: string | null): number | null {
  if (!value || !/^\d{10,16}$/.test(value)) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}



function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

