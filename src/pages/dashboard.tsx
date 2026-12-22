import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Link,
  useBlocker,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import {
  ArrowLeft,
  ChevronLeft,
  Download,
  History,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Settings2,
  Share2,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { isApiError } from '@obs/data';
import { Badge } from '@obs/ui';
import {
  createDashboard,
  deleteDashboard,
  getDashboard,
  saveDashboard,
  setDashboardStar,
  type DashboardComponentLink,
  type DashboardRecord,
} from '../data/dashboardsApi';
import { errText, useControlPermissions, useGlobalWin } from '../hooks';
import { Modal, toast, winLabel, winToRange } from '../ui';
import { DashboardPanelCard, type PanelActionHandlers } from '../components/dashboards/PanelRenderer';
import { DashboardVariableBar } from '../components/dashboards/DashboardVariableBar';
import { DashboardGrid } from '../components/dashboards/DashboardGrid';
import { DashboardInspectDrawer } from '../components/dashboards/InspectDrawer';
import { PanelEditor } from '../components/dashboards/PanelEditor';
import { PanelTimeRangeDrawer } from '../components/dashboards/PanelTimeRangeDrawer';
import { SaveDashboardDrawer, type SavePayload } from '../components/dashboards/SaveDashboardDrawer';
import { VersionHistory } from '../components/dashboards/VersionHistory';
import { DashboardSettingsDrawer } from '../components/dashboards/DashboardSettingsDrawer';
import { downloadDashboardJSON } from '../components/dashboards/download';
import { componentLabel } from '../components/dashboards/labels';
import {
  addPanelToDoc,
  deletePanelFromDoc,
  duplicatePanelInDoc,
  findSpaceForNewPanel,
  nextPanelId,
  patchPanelInDoc,
  updatePanelGrid,
} from '../components/dashboards/layout';
import {
  asArray,
  asBool,
  asNumber,
  asRecord,
  asString,
  interpolateDashboardText,
  panelQueryTarget,
  readPanels,
  type DashboardPanel,
  type GridPos,
  type Raw,
} from '../components/dashboards/model';
import { diffDashboardDocs } from '../components/dashboards/docDiff';
import { isSafeLink } from '../components/dashboards/fieldConfig';
import {
  useDashboardResults,
  useDashboardVariables,
} from '../components/dashboards/useDashboardData';

const PANEL_CLIPBOARD_KEY = 'obs:dashboard:panel-clipboard';
const PANEL_STYLE_KEY = 'obs:dashboard:panel-style';
const MAX_HISTORY = 50;
const DRAFT_LIMIT_BYTES = 200 * 1024;

interface LoadFailure {
  status: number;
  message: string;
}

interface DraftCandidate {
  doc: Raw;
  savedAt: number;
  version: number;
}

export default function DashboardPage() {
  const { uid = '' } = useParams();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const permissions = useControlPermissions();
  const canWrite = permissions.can('dashboard:write');
  const canExport = permissions.can('dashboard:export');
  const [win] = useGlobalWin('6h');
  const [record, setRecord] = useState<DashboardRecord | null>(null);
  const [baselineDoc, setBaselineDoc] = useState<Raw>({});
  const [doc, setDoc] = useState<Raw>({});
  const [links, setLinks] = useState<DashboardComponentLink[]>([]);
  const [starred, setStarred] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadFailure | null>(null);
  const [loadTick, setLoadTick] = useState(0);
  const [rangeTick, setRangeTick] = useState(0);
  const [undoStack, setUndoStack] = useState<Raw[]>([]);
  const [redoStack, setRedoStack] = useState<Raw[]>([]);
  const [lastAction, setLastAction] = useState('');
  const [selectedPath, setSelectedPath] = useState('');
  const [collapsedRows, setCollapsedRows] = useState<Set<string>>(() => new Set());
  const [legendHidden, setLegendHidden] = useState<Set<string>>(() => new Set());
  const [draftCandidate, setDraftCandidate] = useState<DraftCandidate | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saveErrorMeta, setSaveErrorMeta] = useState<{ code: string; causes: string[]; currentVersion?: number } | null>(null);
  const [styleClipboard, setStyleClipboard] = useState<Raw | null>(() => {
    try {
      const raw = localStorage.getItem(PANEL_STYLE_KEY);
      return raw ? JSON.parse(raw) as Raw : null;
    } catch { return null; }
  });
  const [saving, setSaving] = useState(false);
  const [versionOpen, setVersionOpen] = useState(false);
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false);
  const [exitAfterSave, setExitAfterSave] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DashboardPanel | null>(null);
  const [mobileViewport, setMobileViewport] = useState(false);
  const [editPanelId, setEditPanelId] = useState<number | null>(null);
  const [panelSnapshot, setPanelSnapshot] = useState<Raw | null>(null);
  const [timePanelPath, setTimePanelPath] = useState('');
  const [exporting, setExporting] = useState(false);
  const [addPanelOpen, setAddPanelOpen] = useState(false);
  const panelsRef = useRef<DashboardPanel[]>([]);
  const closingEditPanelRef = useRef('');
  const lastActionRef = useRef(lastAction);
  useEffect(() => { lastActionRef.current = lastAction; }, [lastAction]);

  const editMode = sp.get('edit') === '1';
  const editPanelParam = sp.get('editPanel') ?? '';
  const viewPanelParam = sp.get('viewPanel') ?? '';
  const inspectPath = sp.get('inspect') ?? '';
  const inspectTab = sp.get('inspectTab') ?? 'data';
  const editView = sp.get('editview') ?? '';
  const autoFitPanels = sp.get('autofitpanels') === 'true';
  const fromParam = parseTimestamp(sp.get('from'));
  const toParam = parseTimestamp(sp.get('to'));
  const absolute = fromParam !== null && toParam !== null && toParam > fromParam;
  const range = useMemo(
    () => absolute ? { from: fromParam!, to: toParam! } : winToRange(win),
    [absolute, fromParam, toParam, win, rangeTick],
  );

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const sync = () => setMobileViewport(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (!uid) {
      setError({ status: 404, message: '缺少仪表盘 UID' });
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    setError(null);
    getDashboard(uid, ctrl.signal)
      .then((res) => {
        if (!alive) return;
        const loaded = cloneRaw(res.dashboard.doc);
        setRecord(res.dashboard);
        setBaselineDoc(loaded);
        setDoc(cloneRaw(loaded));
        setLinks(res.links ?? []);
        setStarred(Boolean(res.starred));
        setUndoStack([]);
        setRedoStack([]);
        setDraftCandidate(readDraft(uid, res.dashboard.version));
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!alive || isAbort(err)) return;
        setError(isApiError(err)
          ? { status: err.status, message: err.message }
          : { status: 0, message: errText(err) });
        setLoading(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [uid, loadTick]);

  const panels = useMemo(() => readPanels(doc), [doc]);
  useEffect(() => { panelsRef.current = panels; }, [panels]);
  const currentEditorPanel = editPanelId == null
    ? (editPanelParam && closingEditPanelRef.current !== editPanelParam
      ? panels.find(panel => panel.pathId === editPanelParam) ?? null
      : null)
    : panels.find(panel => panel.id === editPanelId) ?? null;
  const currentViewPanel = panels.find(panel => panel.pathId === viewPanelParam) ?? null;
  const inspectPanel = panels.find(panel => panel.pathId === inspectPath) ?? null;
  const timePanel = panels.find(panel => panel.pathId === timePanelPath) ?? null;
  const selectedPanel = panels.find(panel => panel.pathId === selectedPath) ?? null;

  const dirtyChanges = useMemo(
    () => record ? diffDashboardDocs(baselineDoc, doc) : [],
    [baselineDoc, doc, record],
  );
  const dirty = dirtyChanges.length > 0;
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty && currentLocation.pathname !== nextLocation.pathname,
  );

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirty) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const variables = useDashboardVariables(doc, sp, setSp, range);
  const results = useDashboardResults(doc, range, variables.backendVars, !variables.ready, !absolute);
  const variableMap = useMemo(
    () => Object.fromEntries(Object.entries(variables.values).map(([key, values]) => [key, values])),
    [variables.values],
  );

  const refreshMs = parseRefreshMs(asString(doc.refresh));
  useEffect(() => {
    if (!refreshMs || refreshMs <= 0) return;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!document.hidden) results.retry();
        schedule();
      }, refreshMs);
    };
    const onVisibility = () => {
      if (document.hidden) {
        window.clearTimeout(timer);
      } else {
        results.retry();
        schedule();
      }
    };
    if (!document.hidden) schedule();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refreshMs, results.retry]);

  const dashboardLinks = useMemo(() => {
    return asArray(doc.links).map(asRecord).map((link) => {
      const type = asString(link.type) || 'link';
      const title = interpolateDashboardText(asString(link.title) || 'Link', variableMap, range);
      if (type === 'dashboards') {
        const tags = asArray(link.tags).map(asString).filter(Boolean);
        const query = tags.length ? `?tag=${encodeURIComponent(tags[0])}` : '';
        return { title, href: `#/platform/dashboards${query}`, targetBlank: false, tooltip: '' };
      }
      let href = interpolateDashboardText(asString(link.url), variableMap, range);
      if (asBool(link.keepTime)) {
        href += `${href.includes('?') ? '&' : '?'}from=${range.from}&to=${range.to}`;
      }
      if (asBool(link.includeVars) && Object.keys(variableMap).length) {
        const params = Object.entries(variableMap).map(([k, v]) => `var-${encodeURIComponent(k)}=${encodeURIComponent(Array.isArray(v) ? v.join(',') : v)}`).join('&');
        href += `${href.includes('?') ? '&' : '?'}${params}`;
      }
      if (!href || !isSafeLink(href)) return null;
      return {
        title,
        href,
        targetBlank: asBool(link.targetBlank),
        tooltip: interpolateDashboardText(asString(link.tooltip), variableMap, range),
      };
    }).filter((item): item is { title: string; href: string; targetBlank: boolean; tooltip: string } => Boolean(item));
  }, [doc.links, variableMap, range]);

  const commitDoc = useCallback((next: Raw, description: string) => {
    if (!record || !next || sameDoc(doc, next)) return;
    setUndoStack(stack => [...stack.slice(-(MAX_HISTORY - 1)), cloneRaw(doc)]);
    setRedoStack([]);
    setDoc(next);
    setLastAction(description);
  }, [doc, record]);

  const applyPanelTime = (panel: DashboardPanel, patch: Raw) => {
    const next = patchPanelInDoc(doc, panel.pathId, patch);
    commitDoc(next, `Update ${panel.pathId} time settings`);
    setTimePanelPath('');
  };

  const undo = useCallback(() => {
    if (!undoStack.length) return;
    const previous = undoStack[undoStack.length - 1];
    setUndoStack(stack => stack.slice(0, -1));
    setRedoStack(stack => [cloneRaw(doc), ...stack].slice(0, MAX_HISTORY));
    setDoc(previous);
    setLastAction('Undo');
  }, [doc, undoStack]);

  const redo = useCallback(() => {
    if (!redoStack.length) return;
    const next = redoStack[0];
    setRedoStack(stack => stack.slice(1));
    setUndoStack(stack => [...stack.slice(-(MAX_HISTORY - 1)), cloneRaw(doc)]);
    setDoc(next);
    setLastAction('Redo');
  }, [doc, redoStack]);

  // Persist a small local working draft. It never replaces the saved baseline automatically.
  useEffect(() => {
    if (!uid || !record) return;
    const timer = window.setTimeout(() => {
      try {
        const key = draftKey(uid);
        if (!dirty) {
          localStorage.removeItem(key);
          return;
        }
        const raw = JSON.stringify({ doc, version: record.version, savedAt: Date.now() });
        if (raw.length <= DRAFT_LIMIT_BYTES) localStorage.setItem(key, raw);
      } catch { /* ignore storage failures */ }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [uid, record, doc, dirty]);

  // URL parameter validity and canonical mutual exclusion.
  useEffect(() => {
    if (loading || !record) return;
    const next = new URLSearchParams(sp);
    let changed = false;
    let removedInvalid = false;
    for (const key of [...next.keys()]) {
      if (!isCanonicalDashboardParam(key)) {
        next.delete(key);
        changed = true;
        removedInvalid = true;
      }
    }
    if (removedInvalid) toast('链接包含无效参数，已移除');
    if (editPanelParam && !panels.some(panel => panel.pathId === editPanelParam) && !editPanelId) {
      next.delete('editPanel');
      changed = true;
    }
    if (viewPanelParam && !panels.some(panel => panel.pathId === viewPanelParam)) {
      next.delete('viewPanel');
      changed = true;
    }
    if (inspectPath && !panels.some(panel => panel.pathId === inspectPath)) {
      next.delete('inspect');
      next.delete('inspectTab');
      changed = true;
      toast('检查目标已不存在，已清理无效 URL 参数');
    }
    if (editPanelParam && viewPanelParam) {
      next.delete('viewPanel');
      changed = true;
    }
    if (viewPanelParam && editPanelParam) {
      next.delete('editPanel');
      changed = true;
    }
    if (changed) setSp(next, { replace: true });
  }, [loading, record, panels, sp, setSp, editPanelParam, viewPanelParam, inspectPath, inspectTab, editPanelId]);

  useEffect(() => {
    if (editPanelId == null) return;
    const panel = panels.find(item => item.id === editPanelId);
    if (panel && panel.pathId !== editPanelParam) {
      const next = new URLSearchParams(sp);
      next.set('editPanel', panel.pathId);
      setSp(next, { replace: true });
    }
  }, [editPanelId, panels, editPanelParam, sp, setSp]);

  useEffect(() => {
    if (!editPanelParam) closingEditPanelRef.current = '';
  }, [editPanelParam]);

  // Snapshot the panel when entering the editor, so Discard panel changes has
  // an exact boundary without a second "Apply" save.
  useEffect(() => {
    if (!currentEditorPanel) {
      if (!editPanelParam) {
        setEditPanelId(null);
        setPanelSnapshot(null);
      }
      return;
    }
    if (editPanelId !== currentEditorPanel.id) {
      setEditPanelId(currentEditorPanel.id);
      setPanelSnapshot(cloneRaw(currentEditorPanel.raw));
    }
  }, [currentEditorPanel, editPanelId, editPanelParam]);

  const patchParam = (patch: Record<string, string | null>, replace = true) => {
    const next = new URLSearchParams(sp);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    setSp(next, { replace });
  };

  const refresh = () => {
    setRangeTick(v => v + 1);
    results.retry();
  };

  const enterEdit = () => {
    if (!record?.doc || doc.editable === false) return;
    if (!canWrite) {
      toast('当前角色没有 dashboard:write 权限');
      return;
    }
    if (mobileViewport) {
      toast('请在桌面端编辑布局');
      return;
    }
    patchParam({ edit: '1', viewPanel: null });
  };

  const exitEditRequest = () => {
    if (dirty) {
      setExitConfirmOpen(true);
      return;
    }
    patchParam({ edit: null, editPanel: null, editview: null, autofitpanels: null });
  };

  const discardAllAndExit = () => {
    setDoc(cloneRaw(baselineDoc));
    setUndoStack([]);
    setRedoStack([]);
    setExitConfirmOpen(false);
    setSaveOpen(false);
    patchParam({ edit: null, editPanel: null, editview: null, autofitpanels: null });
    try { localStorage.removeItem(draftKey(uid)); } catch { /* ignore */ }
  };

  const discardDraftCandidate = () => {
    setDraftCandidate(null);
    try { localStorage.removeItem(draftKey(uid)); } catch { /* ignore */ }
  };

  const restoreDraftCandidate = () => {
    if (!draftCandidate) return;
    setDoc(cloneRaw(draftCandidate.doc));
    setUndoStack([]);
    setRedoStack([]);
    setDraftCandidate(null);
    patchParam({ edit: '1' });
    toast('已恢复本地草稿，尚未保存到控制面');
  };

  const selectPanel = (pathId: string) => setSelectedPath(pathId);

  const openPanelEditor = (panel: DashboardPanel) => {
    if (!canWrite) {
      toast('当前角色没有 dashboard:write 权限');
      return;
    }
    if (!editMode) enterEdit();
    if (mobileViewport) {
      toast('请在桌面端编辑面板');
      return;
    }
    setEditPanelId(panel.id);
    setPanelSnapshot(cloneRaw(panel.raw));
    setSelectedPath(panel.pathId);
    patchParam({ edit: '1', editPanel: panel.pathId, viewPanel: null });
  };

  const closePanelEditor = () => {
    closingEditPanelRef.current = editPanelParam;
    patchParam({ editPanel: null });
    setEditPanelId(null);
    setPanelSnapshot(null);
  };

  const discardPanelChanges = () => {
    if (!currentEditorPanel || !panelSnapshot) return;
    const next = replacePanelById(doc, currentEditorPanel.id, cloneRaw(panelSnapshot));
    commitDoc(next, 'Discard Panel Changes');
    setPanelSnapshot(cloneRaw(currentEditorPanel.raw));
    toast('已恢复到打开 Panel Editor 前的状态');
  };

  const inspectPanelAt = (panel: DashboardPanel, tab = 'data') => {
    patchParam({ inspect: panel.pathId, inspectTab: tab });
  };

  const openExploreForPanel = (panel: DashboardPanel) => {
    const targets = panelQueryTarget(panel);
    if (!targets.length) {
      toast('该面板没有可查询的 Prometheus target');
      return;
    }
    const params = new URLSearchParams();
    params.set('queries', JSON.stringify(targets));
    if (absolute) {
      params.set('from', String(range.from));
      params.set('to', String(range.to));
    } else {
      params.set('win', win);
    }
    nav(`/explore?${params.toString()}`);
  };

  const copyPanel = (panel: DashboardPanel) => {
    const payload = JSON.stringify(panel.raw);
    try { localStorage.setItem(PANEL_CLIPBOARD_KEY, payload); } catch { /* ignore */ }
    void navigator.clipboard?.writeText(payload);
    toast('面板已复制');
  };

  const copyPanelStyle = (panel: DashboardPanel) => {
    const style = {
      fieldConfig: cloneRaw(asRecord(panel.raw.fieldConfig)),
      options: cloneRaw(asRecord(panel.raw.options)),
    };
    setStyleClipboard(style);
    try { localStorage.setItem(PANEL_STYLE_KEY, JSON.stringify(style)); } catch { /* ignore */ }
    toast('面板样式已复制');
  };

  const pastePanelStyle = (panel: DashboardPanel) => {
    if (!styleClipboard) {
      toast('剪贴板中没有面板样式');
      return;
    }
    const next = replacePanelById(doc, panel.id, {
      ...panel.raw,
      fieldConfig: cloneRaw(asRecord(styleClipboard.fieldConfig)),
      options: cloneRaw(asRecord(styleClipboard.options)),
    });
    commitDoc(next, 'Paste panel style');
    toast('已粘贴面板样式');
  };

  const duplicatePanel = (panel: DashboardPanel) => {
    if (!editMode || mobileViewport || !canWrite) {
      toast('请在桌面端编辑布局');
      return;
    }
    const result = duplicatePanelInDoc(doc, panel.pathId);
    if (!result) return;
    commitDoc(result.doc, 'Duplicate panel');
    setSelectedPath(result.pathIdHint);
  };

  const pastePanel = () => {
    if (!canWrite) {
      toast('当前角色没有 dashboard:write 权限');
      return;
    }
    let raw: Raw | null = null;
    try {
      const stored = localStorage.getItem(PANEL_CLIPBOARD_KEY);
      if (stored) raw = JSON.parse(stored) as Raw;
    } catch { raw = null; }
    if (!raw) {
      toast('剪贴板中没有可粘贴的面板');
      return;
    }
    const copy = cloneRaw(raw);
    const id = nextPanelId(doc);
    copy.id = id;
    const pastedSize = asRecord(copy.gridPos);
    const pastedWidth = pastedSize.w ? asNumber(pastedSize.w, 12) : 12;
    const pastedHeight = pastedSize.h ? asNumber(pastedSize.h, 8) : 8;
    copy.gridPos = findSpaceForNewPanel(
      doc,
      pastedWidth,
      pastedHeight,
      pastedWidth,
      pastedHeight,
    );
    const next = cloneRaw(doc);
    next.panels = [...asArray(doc.panels), copy];
    commitDoc(next, 'Paste panel');
    const created = readPanels(next).find(panel => panel.id === id);
    if (created) setSelectedPath(created.pathId);
  };

  const requestDeletePanel = (panel: DashboardPanel) => {
    if (!editMode || mobileViewport) {
      toast('请在桌面端编辑布局');
      return;
    }
    if (panel.type === 'row') {
      setDeleteTarget(panel);
      return;
    }
    if (!window.confirm(`删除面板「${panel.title || panel.type}」？`)) return;
    const next = deletePanelFromDoc(doc, panel.pathId, true);
    commitDoc(next, 'Delete panel');
    if (selectedPath === panel.pathId) setSelectedPath('');
    if (currentEditorPanel?.pathId === panel.pathId) closePanelEditor();
    if (inspectPath === panel.pathId) patchParam({ inspect: null, inspectTab: null });
  };

  const confirmDeleteRow = (deleteChildren: boolean) => {
    if (!deleteTarget) return;
    const next = deletePanelFromDoc(doc, deleteTarget.pathId, deleteChildren);
    commitDoc(next, deleteChildren ? 'Delete row and panels' : 'Delete row');
    setSelectedPath('');
    setDeleteTarget(null);
  };

  const toggleRow = (pathId: string) => {
    setCollapsedRows((prev) => {
      const next = new Set(prev);
      if (next.has(pathId)) next.delete(pathId); else next.add(pathId);
      try {
        localStorage.setItem(`obs:dashboard:rows:${uid}`, JSON.stringify([...next]));
      } catch { /* ignore */ }
      return next;
    });
  };

  useEffect(() => {
    if (!record) return;
    try {
      const raw = localStorage.getItem(`obs:dashboard:rows:${uid}`);
      const rows = raw ? JSON.parse(raw) as unknown : [];
      if (Array.isArray(rows)) setCollapsedRows(new Set(rows.filter((item): item is string => typeof item === 'string')));
    } catch { /* ignore */ }
  }, [uid, record]);

  const toggleLegend = (pathId: string) => {
    setLegendHidden((prev) => {
      const next = new Set(prev);
      if (next.has(pathId)) next.delete(pathId); else next.add(pathId);
      return next;
    });
  };

  const panelActions: PanelActionHandlers = {
    editable: editMode && !mobileViewport && canWrite,
    parentIsRelative: !absolute,
    onView: panel => patchParam({ viewPanel: panel.pathId, editPanel: null }),
    onEdit: panel => openPanelEditor(panel),
    onExplore: panel => openExploreForPanel(panel),
    onInspect: (panel, tab) => inspectPanelAt(panel, tab || 'data'),
    onTimeRange: canWrite ? panel => setTimePanelPath(panel.pathId) : undefined,
    onCopy: copyPanel,
    onDuplicate: duplicatePanel,
    onDelete: requestDeletePanel,
    onSelect: panel => selectPanel(panel.pathId),
    legendVisible: panel => !legendHidden.has(panel.pathId),
    onToggleLegend: panel => toggleLegend(panel.pathId),
    onCopyStyle: panel => copyPanelStyle(panel),
    onPasteStyle: panel => pastePanelStyle(panel),
    hasCopiedStyle: Boolean(styleClipboard),
    onPastePanel: pastePanel,
  };

  const addPanel = (type: string) => {
    if (!editMode || mobileViewport || !canWrite) {
      toast('请在桌面端编辑布局');
      return;
    }
    const result = addPanelToDoc(doc, type);
    const nextPanel = readPanels(result.doc).find(panel => panel.id === result.panelId) ?? null;
    commitDoc(result.doc, `Add ${type} panel`);
    setAddPanelOpen(false);
    if (nextPanel) {
      setSelectedPath(nextPanel.pathId);
      if (type !== 'row') {
        setEditPanelId(nextPanel.id);
        setPanelSnapshot(cloneRaw(nextPanel.raw));
        patchParam({ editPanel: nextPanel.pathId });
      }
    }
  };

  const updateSelectedPanelLayout = (pathId: string, pos: GridPos) => {
    const next = updatePanelGrid(doc, pathId, pos);
    commitDoc(next, `Move/resize ${pathId}`);
    setSelectedPath(pathId);
  };

  const updateEditorPanel = (patch: Raw) => {
    if (!currentEditorPanel) return;
    const nextRaw = { ...currentEditorPanel.raw, ...patch };
    const next = replacePanelById(doc, currentEditorPanel.id, nextRaw);
    commitDoc(next, `Edit ${currentEditorPanel.pathId}`);
  };

  const openSave = () => {
    if (!canWrite) {
      toast('当前角色没有 dashboard:write 权限');
      return;
    }
    setSaveError('');
    setSaveErrorMeta(null);
    setSaveOpen(true);
  };

  const liveSaveDoc = useMemo(() => {
    if (!record) return doc;
    const copy = cloneRaw(doc);
    copy.time = absolute
      ? { from: String(range.from), to: String(range.to) }
      : { from: `now-${win}`, to: 'now' };
    const templating = asRecord(copy.templating);
    const list = asArray(templating.list).map((raw) => {
      const variable = asRecord(raw);
      const name = asString(variable.name);
      const selected = variables.values[name] ?? [];
      const value = selected.includes('__all__')
        ? '$__all'
        : (variable.multi ? selected : selected[0] ?? '');
      const text = selected.includes('__all__')
        ? 'All'
        : (variable.multi ? selected : selected[0] ?? '');
      return { ...variable, current: { selected: selected.includes('__all__'), text, value } };
    });
    copy.templating = { ...templating, list };
    return copy;
  }, [doc, record, absolute, range, win, variables.values]);

  const submitSave = async (payload: SavePayload) => {
    if (!record) return;
    setSaving(true);
    setSaveError('');
    const docAtSave = cloneRaw(payload.doc);
    try {
      const res = await saveDashboard(uid, payload.doc, record.version, payload.message);
      const savedDoc = cloneRaw(res.dashboard.doc);
      setRecord(res.dashboard);
      setBaselineDoc(savedDoc);
      if (sameDoc(doc, docAtSave)) {
        setDoc(cloneRaw(savedDoc));
        setUndoStack([]);
        setRedoStack([]);
      }
      setSaveOpen(false);
      setSaving(false);
      setSaveError('');
      setSaveErrorMeta(null);
      try { localStorage.removeItem(draftKey(uid)); } catch { /* ignore */ }
      toast('仪表盘已保存');
      if (exitAfterSave) {
        setExitAfterSave(false);
        patchParam({ edit: null, editPanel: null, editview: null, autofitpanels: null });
      }
      if (blocker.state === 'blocked') blocker.proceed();
    } catch (err) {
      setSaving(false);
      const detail = isApiError(err) && typeof err.detail === 'object' && err.detail !== null
        ? err.detail as Record<string, unknown>
        : {};
      const code = typeof detail.code === 'string'
        ? detail.code
        : isApiError(err) && err.status === 409 ? 'version-mismatch'
          : isApiError(err) && err.status === 403 ? 'forbidden'
            : isApiError(err) && err.status === 400 ? 'invalid' : 'unknown';
      const causes = Array.isArray(detail.causes) ? detail.causes.map(String) : [];
      const currentVersion = typeof detail.current_version === 'number' ? detail.current_version : undefined;
      setSaveErrorMeta({ code, causes, currentVersion });
      if (code === 'version-mismatch') {
        setSaveError(`保存冲突（version-mismatch）：仪表盘已被其他会话修改${currentVersion ? `（当前 v${currentVersion}）` : ''}。请重新加载最新版本、覆盖保存或另存副本。`);
      } else if (code === 'already-exists') {
        setSaveError('保存失败（already-exists）：仪表盘 UID 已存在，请另存副本。');
      } else if (code === 'forbidden') {
        setSaveError('当前角色没有 dashboard:write 权限（forbidden）。');
      } else if (code === 'invalid') {
        setSaveError(`保存失败（invalid）：${causes.length ? causes.join('；') : errText(err)}`);
      } else {
        setSaveError(errText(err));
      }
    }
  };

  const reloadLatestDashboard = async () => {
    try {
      const latest = await getDashboard(uid);
      const loaded = cloneRaw(latest.dashboard.doc);
      setRecord(latest.dashboard);
      setBaselineDoc(loaded);
      setDoc(cloneRaw(loaded));
      setUndoStack([]);
      setRedoStack([]);
      setSaveOpen(false);
      setSaveError('');
      setSaveErrorMeta(null);
      try { localStorage.removeItem(draftKey(uid)); } catch { /* ignore */ }
      toast(`已重新加载最新版本 v${latest.dashboard.version}`);
    } catch (err) {
      toast('重新加载失败：' + errText(err));
    }
  };

  const overwriteLatestDashboard = async () => {
    if (!record) return;
    setSaving(true);
    try {
      const latest = await getDashboard(uid);
      const res = await saveDashboard(uid, cloneRaw(liveSaveDoc), latest.dashboard.version, '覆盖保存最新版本');
      setRecord(res.dashboard);
      const savedDoc = cloneRaw(res.dashboard.doc);
      setBaselineDoc(savedDoc);
      setDoc(cloneRaw(savedDoc));
      setUndoStack([]);
      setRedoStack([]);
      setSaveOpen(false);
      setSaveError('');
      setSaveErrorMeta(null);
      try { localStorage.removeItem(draftKey(uid)); } catch { /* ignore */ }
      toast('已覆盖保存为最新版本');
    } catch (err) {
      setSaveError(errText(err));
    } finally {
      setSaving(false);
    }
  };

  const saveAsCopy = async () => {
    if (!record) return;
    setSaving(true);
    try {
      const nextDoc = cloneRaw(liveSaveDoc);
      const nextUid = `dash_${Date.now().toString(36)}`;
      nextDoc.uid = nextUid;
      const res = await createDashboard({
        title: `${asString(doc.title) || record.title}（副本）`,
        description: asString(doc.description),
        tags: asArray(doc.tags).map(asString),
        doc: nextDoc,
      });
      setSaveOpen(false);
      setSaveError('');
      setSaveErrorMeta(null);
      toast('已另存为新仪表盘');
      nav(`/platform/dashboards/${encodeURIComponent(res.dashboard.uid)}`);
    } catch (err) {
      setSaveError('另存副本失败：' + errText(err));
    } finally {
      setSaving(false);
    }
  };

  const restoreVersion = (restored: DashboardRecord) => {
    const loaded = cloneRaw(restored.doc);
    setRecord(restored);
    setBaselineDoc(loaded);
    setDoc(cloneRaw(loaded));
    setUndoStack([]);
    setRedoStack([]);
    setVersionOpen(false);
    try { localStorage.removeItem(draftKey(uid)); } catch { /* ignore */ }
    toast(`已恢复为 v${restored.version}`);
  };

  const exportJSON = async () => {
    if (!record) return;
    setExporting(true);
    try {
      const filename = await downloadDashboardJSON(record.uid, asString(doc.title) || record.title);
      toast(`已导出 ${filename}`);
    } catch (err) {
      toast('导出失败：' + errText(err));
    } finally {
      setExporting(false);
    }
  };

  const toggleStar = async () => {
    try {
      const res = await setDashboardStar(uid, !starred);
      setStarred(res.starred);
    } catch (err) {
      toast('更新收藏失败：' + errText(err));
    }
  };

  const deleteDashboardNow = async () => {
    if (!window.confirm(`删除仪表盘「${record?.title || uid}」？此操作不可恢复。`)) return;
    try {
      await deleteDashboard(uid);
      toast('仪表盘已删除');
      nav('/platform/dashboards');
    } catch (err) {
      toast('删除失败：' + errText(err));
    }
  };

  const copyShareLink = () => {
    const params = new URLSearchParams();
    params.set('viewPanel', '');
    void navigator.clipboard?.writeText(window.location.href);
    toast('已复制当前 Dashboard 链接');
  };

  const adjustRange = (factor: number) => {
    const center = Math.round((range.from + range.to) / 2);
    const half = Math.max(30_000, Math.round((range.to - range.from) * factor / 2));
    patchParam({
      win: null,
      from: String(center - half),
      to: String(center + half),
    });
  };

  const shiftRange = (direction: -1 | 1) => {
    const span = range.to - range.from;
    const shift = direction * Math.round(span / 2);
    patchParam({
      win: null,
      from: String(range.from + shift),
      to: String(range.to + shift),
    });
  };

  const makeRangeAbsolute = () => {
    patchParam({ win: null, from: String(range.from), to: String(range.to) });
  };

  // Keyboard shortcuts follow the Grafana action map. Single-key shortcuts are
  // ignored while an input, textarea, select or contenteditable has focus.
  const prefixRef = useRef<{ key: string; at: number } | null>(null);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!record) return;
      const target = event.target as HTMLElement | null;
      const typing = Boolean(target?.matches('input, textarea, select, [contenteditable="true"]'));
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (!editMode) enterEdit();
        openSave();
        return;
      }
      if (typing) return;
      if (mod && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo(); else undo();
        return;
      }
      const now = Date.now();
      const prefix = prefixRef.current && now - prefixRef.current.at < 1200 ? prefixRef.current.key : '';
      prefixRef.current = null;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (prefix) {
        if (prefix === 'p') {
          if (key === 'x' && selectedPanel) { event.preventDefault(); openExploreForPanel(selectedPanel); return; }
          if (key === 'c' && selectedPanel) { event.preventDefault(); copyPanel(selectedPanel); return; }
          if (key === 'd' && selectedPanel) { event.preventDefault(); duplicatePanel(selectedPanel); return; }
          if (key === 'r' && selectedPanel) { event.preventDefault(); requestDeletePanel(selectedPanel); return; }
          if (key === 'l' && selectedPanel) { event.preventDefault(); toggleLegend(selectedPanel.pathId); return; }
          if (key === 'v') { event.preventDefault(); pastePanel(); return; }
        }
        if (prefix === 'd') {
          if (key === 'r') { event.preventDefault(); refresh(); return; }
          if (key === 's') { event.preventDefault(); patchParam({ edit: '1', editview: 'settings' }); return; }
          if (key === 'C' || key === 'c') {
            event.preventDefault();
            const rows = panels.filter(panel => panel.type === 'row').map(panel => panel.pathId);
            setCollapsedRows(new Set(rows));
            return;
          }
          if (key === 'E' || key === 'e') {
            event.preventDefault();
            setCollapsedRows(new Set());
            return;
          }
        }
        if (prefix === 't') {
          if (key === '+' || key === '=') { event.preventDefault(); adjustRange(0.5); return; }
          if (key === '-') { event.preventDefault(); adjustRange(2); return; }
          if (key === 'a') { event.preventDefault(); makeRangeAbsolute(); return; }
          if (key === 'ArrowLeft') { event.preventDefault(); shiftRange(-1); return; }
          if (key === 'ArrowRight') { event.preventDefault(); shiftRange(1); return; }
        }
      }
      if (key === 'p' || key === 'd' || key === 't') {
        prefixRef.current = { key, at: now };
        return;
      }
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
      if (!selectedPanel) return;
      if (key === 'v') { event.preventDefault(); patchParam({ viewPanel: selectedPanel.pathId, editPanel: null }); }
      else if (key === 'e') { event.preventDefault(); openPanelEditor(selectedPanel); }
      else if (key === 'i') { event.preventDefault(); inspectPanelAt(selectedPanel, 'data'); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    record, editMode, selectedPanel, panels, doc, undoStack, redoStack, range, absolute,
    dirty, win, inspectPanel, editPanelParam, editView, viewPanelParam, legendHidden,
    variables.values, results,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if ((editPanelParam || editView || editMode) && mobileViewport) {
      if (editPanelParam || editView) {
        toast('移动端只读；编辑按钮已禁用');
      }
    }
  }, [mobileViewport, editPanelParam, editView, editMode]);

  useEffect(() => {
    if (permissions.loaded && !canWrite && (editMode || editPanelParam || editView)) {
      patchParam({ edit: null, editPanel: null, editview: null, autofitpanels: null });
      toast('当前角色只读，已退出 Dashboard 编辑态');
    }
  }, [permissions.loaded, canWrite, editMode, editPanelParam, editView]);

  const back = fromComponentsParam(sp.get('from'), win);
  const effectiveEditPanel = currentEditorPanel;
  const busy = loading || variables.loading || results.loading;
  const sortedPanels = panels;

  if (effectiveEditPanel && editMode) {
    const panelResult = results.results[effectiveEditPanel.pathId];
    return (
      <div className="dash-studio-shell" data-testid="dashboard-page">
        <PanelEditor
          panel={effectiveEditPanel}
          result={panelResult}
          loading={results.loading || variables.loading}
          slow={results.slow}
          range={range}
          variables={variableMap}
          parentIsRelative={!absolute}
          onChange={updateEditorPanel}
          onClose={closePanelEditor}
          onDiscard={discardPanelChanges}
          onInspect={() => inspectPanelAt(effectiveEditPanel, 'data')}
        />
        {inspectPanel ? (
          <DashboardInspectDrawer
            panel={inspectPanel}
            result={results.results[inspectPanel.pathId]}
            range={range}
            initialTab={inspectTab}
            onClose={() => patchParam({ inspect: null, inspectTab: null })}
          />
        ) : null}
        <ExitConfirmModal
          open={exitConfirmOpen}
          onClose={() => setExitConfirmOpen(false)}
          onDiscard={discardAllAndExit}
          onSave={() => {
            setExitConfirmOpen(false);
            setExitAfterSave(true);
            openSave();
          }}
        />
        {saveOpen ? (
          <SaveDashboardDrawer
            workingDoc={liveSaveDoc}
            baselineDoc={baselineDoc}
            initialTitle={asString(doc.title) || record?.title || ''}
            initialDescription={asString(doc.description)}
            initialTags={asArray(doc.tags).map(asString)}
            saving={saving}
            error={saveError}
            errorCode={saveErrorMeta?.code}
            errorCauses={saveErrorMeta?.causes}
            onReload={() => void reloadLatestDashboard()}
            onOverwrite={() => void overwriteLatestDashboard()}
            onSaveCopy={() => void saveAsCopy()}
            onClose={() => {
              setSaveOpen(false);
              setExitAfterSave(false);
              setSaveError('');
              setSaveErrorMeta(null);
            }}
            onSave={submitSave}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div className="dash-studio-shell" data-testid="dashboard-page">
      <header className="dash-studio-head">
        <Link className="dash-studio-back" to="/platform/dashboards" title="返回仪表盘列表">
          <ChevronLeft size={16} />
        </Link>
        <div className="dash-studio-title">
          <span>{editMode ? 'Editing dashboard' : 'Dashboard'}</span>
          <h1 title={asString(doc.title) || record?.title}>
            {asString(doc.title) || record?.title || (loading ? '加载中…' : '仪表盘')}
          </h1>
        </div>
        {record ? <Badge variant="muted">v{record.version}</Badge> : null}
        {dirty ? <Badge variant="warn">Unsaved</Badge> : null}
        {record && isImported(doc) ? <Badge variant="muted">Grafana 导入</Badge> : null}
        {links.slice(0, 2).map(link => (
          <span className="dash-tag" key={`${link.kind}/${link.component}`}>{componentLabel(link.kind, link.component)}</span>
        ))}
        <span className="dash-studio-spacer" />
        {editMode ? (
          <>
            <button type="button" className="dash-tool-btn" disabled={!undoStack.length} onClick={undo} title={lastAction ? `Undo ${lastAction}` : 'Undo'}>
              <RotateCcw size={14} />
            </button>
            <button type="button" className="dash-tool-btn" disabled={!redoStack.length} onClick={redo} title="Redo">
              <RotateCcw size={14} className="flip-x" />
            </button>
            <div className="dash-add-panel">
              <button type="button" className="btn" onClick={() => setAddPanelOpen(v => !v)} data-testid="dashboard-add-panel">
                <Plus size={14} /> Add panel
              </button>
              {addPanelOpen ? (
                <div className="dash-add-menu" role="menu">
                  {[
                    ['timeseries', 'Time series'], ['stat', 'Stat'], ['table', 'Table'], ['text', 'Text'],
                    ['gauge', 'Gauge'], ['bargauge', 'Bar gauge'], ['piechart', 'Pie chart'],
                    ['barchart', 'Bar chart'], ['histogram', 'Histogram'], ['heatmap', 'Heatmap'], ['row', 'Row'],
                  ].map(([type, label]) => (
                    <button type="button" key={type} onClick={() => addPanel(type)}>{label}</button>
                  ))}
                  <span className="dash-add-menu-sep" />
                  <button type="button" onClick={pastePanel}>Paste panel</button>
                </div>
              ) : null}
            </div>
          </>
        ) : null}
        <button
          type="button"
          className={'dash-tool-btn' + (starred ? ' is-starred' : '')}
          title={starred ? '取消收藏' : '收藏仪表盘'}
          onClick={() => void toggleStar()}
        >
          <Star size={15} fill={starred ? 'currentColor' : 'none'} />
        </button>
        <button type="button" className="dash-tool-btn" title="版本历史" onClick={() => setVersionOpen(true)}>
          <History size={15} />
        </button>
        <button
          type="button"
          className="dash-tool-btn"
          title={canWrite ? 'Dashboard settings (d s)' : '缺少 dashboard:write 权限'}
          disabled={!canWrite}
          onClick={() => patchParam({ editview: 'settings', edit: '1' })}
        >
          <Settings2 size={15} />
        </button>
        <button type="button" className="dash-tool-btn" title="刷新查询 (d r)" onClick={refresh} disabled={!record || busy}>
          <RefreshCw size={14} className={busy ? 'is-spinning' : ''} />
        </button>
        <button type="button" className="dash-tool-btn" title="复制分享链接" onClick={copyShareLink}>
          <Share2 size={14} />
        </button>
        <button type="button" className="dash-tool-btn" title={canExport ? '导出 Grafana JSON' : '缺少 dashboard:export 权限'} onClick={() => void exportJSON()} disabled={exporting || !canExport}>
          <Download size={14} />
        </button>
        {editMode ? (
          <>
            <button type="button" className="btn btn-primary" onClick={openSave} disabled={!dirty || !canWrite} data-testid="dashboard-save">
              <Save size={14} /> Save
            </button>
            <button type="button" className="btn" onClick={exitEditRequest}>Exit edit</button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            onClick={enterEdit}
            disabled={mobileViewport || !canWrite}
            title={!canWrite ? '缺少 dashboard:write 权限' : mobileViewport ? '请在桌面端编辑布局' : '编辑 Dashboard'}
          >
            <Pencil size={14} /> Edit
          </button>
        )}
        <details className="dash-studio-more">
          <summary title="更多"><MoreHorizontal size={16} /></summary>
          <div>
            <button type="button" disabled={!canExport} onClick={() => void exportJSON()}><Download size={13} /> 导出 JSON</button>
            <button type="button" onClick={() => nav('/platform/dashboards')}><ArrowLeft size={13} /> 返回列表</button>
            <span />
            <button type="button" className="danger" disabled={!canWrite} onClick={() => void deleteDashboardNow()}><Trash2 size={13} /> 删除仪表盘</button>
          </div>
        </details>
      </header>

      {draftCandidate ? (
        <div className="dash-draft-banner" role="status">
          <Save size={14} />
          <span>发现 {new Date(draftCandidate.savedAt).toLocaleString('zh-CN', { hour12: false })} 的未保存本地草稿。</span>
          <button type="button" onClick={restoreDraftCandidate}>恢复草稿</button>
          <button type="button" onClick={discardDraftCandidate}>丢弃</button>
        </div>
      ) : null}

      <div className="dash-studio-toolbar">
        {back ? (
          <Link className="btn btn-ghost btn-sm" to={back.href} data-testid="dashboard-back-to-infra">
            <ArrowLeft size={13} /> 返回 {back.label}
          </Link>
        ) : null}
        <button type="button" className="dash-tool-btn" title="缩小时间窗 (t +)" onClick={() => adjustRange(0.5)}>
          <Plus size={13} />
        </button>
        <span className="dash-time-range" title={rangeTitle(range)}>
          {absolute ? formatRange(range) : winLabel(win)}
        </span>
        <button type="button" className="dash-tool-btn" title="扩大时间窗 (t -)" onClick={() => adjustRange(2)}>
          <Trash2 size={12} className="dash-icon-hidden" />
          <span aria-hidden>-</span>
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={makeRangeAbsolute} title="相对时间转绝对时间 (t a)">
          Absolute
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => shiftRange(-1)} title="时间窗左移 (t left)">←</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => shiftRange(1)} title="时间窗右移 (t right)">→</button>
        {dashboardLinks.length ? (
          <span className="dash-links" data-testid="dashboard-links">
            {dashboardLinks.map((link, index) => (
              <a
                key={`${link.title}-${index}`}
                className="btn btn-ghost btn-sm dash-link"
                href={link.href}
                target={link.targetBlank ? '_blank' : undefined}
                rel={link.targetBlank ? 'noopener noreferrer' : undefined}
                title={link.tooltip || link.title}
                data-testid={`dash-link-${index}`}
              >
                {link.title}
              </a>
            ))}
          </span>
        ) : null}
        <span className="dash-studio-spacer" />
        {editMode ? (
          <>
            <span className="dash-grid-label">24-column grid · 30px rows · 8px gap</span>
            <button type="button" className="dash-tool-btn" onClick={() => patchParam({ autofitpanels: autoFitPanels ? null : 'true' })} title="自动适配面板高度">
              {autoFitPanels ? 'Fit on' : 'Fit off'}
            </button>
          </>
        ) : null}
        {refreshMs ? <span className="dash-studio-status" data-testid="dash-auto-refresh" title={`自动刷新 ${asString(doc.refresh)}`}>自动刷新 {asString(doc.refresh)}</span> : null}
        {variables.loading ? <span className="dash-studio-status">变量加载中…</span> : null}
        {results.loading ? <span className="dash-studio-status">查询中…</span> : null}
        {record ? <span className="dash-studio-status" title={formatTime(record.updated_ms)}>更新于 {formatTime(record.updated_ms)}</span> : null}
      </div>

      {record ? <DashboardVariableBar state={variables} /> : null}

      <main className="dash-studio-canvas">
        {error ? (
          <div className="dash-studio-error" role="alert">
            <strong>仪表盘读取失败 {error.status ? `HTTP ${error.status}` : ''}</strong>
            <span>{error.message}</span>
            <button type="button" className="btn" onClick={() => setLoadTick(v => v + 1)}>重试</button>
          </div>
        ) : null}
        {!record && !error ? <div className="dash-studio-empty">加载仪表盘…</div> : null}
        {record && results.error && Object.keys(results.results).length === 0 ? (
          <div className="dash-studio-error" role="alert">
            <strong>仪表盘查询失败 {results.error.status ? `HTTP ${results.error.status}` : ''}</strong>
            <span>{results.error.message}</span>
            <button type="button" className="btn" onClick={results.retry}>重试</button>
          </div>
        ) : null}
        {record && !sortedPanels.length ? (
          <div className="dash-studio-empty">
            <strong>此仪表盘没有面板</strong>
            <span>{editMode ? '从 Add panel 添加第一个可视化。' : '进入编辑模式后添加面板。'}</span>
            {!editMode ? <button type="button" className="btn btn-primary" onClick={enterEdit}>编辑仪表盘</button> : null}
          </div>
        ) : null}
        {record && sortedPanels.length ? (
          <DashboardGrid
            panels={sortedPanels}
            results={results.results}
            loading={results.loading || variables.loading}
            slow={results.slow}
            timeRange={range}
            variables={variableMap}
            editable={editMode}
            selectedPath={selectedPath}
            collapsedRows={collapsedRows}
            onSelect={selectPanel}
            onToggleRow={toggleRow}
            onLayout={updateSelectedPanelLayout}
            actions={panelActions}
          />
        ) : null}
      </main>

      {inspectPanel ? (
        <DashboardInspectDrawer
          panel={inspectPanel}
          result={results.results[inspectPanel.pathId]}
          range={range}
          initialTab={inspectTab}
          onClose={() => patchParam({ inspect: null, inspectTab: null })}
        />
      ) : null}

      {timePanel ? (
        <PanelTimeRangeDrawer
          panel={timePanel}
          parentRange={range}
          parentRelative={!absolute}
          onApply={patch => applyPanelTime(timePanel, patch)}
          onClose={() => setTimePanelPath('')}
        />
      ) : null}

      {currentViewPanel ? (
        <div className="dash-fullscreen-layer" role="dialog" aria-modal="true" aria-label="Panel fullscreen">
          <button type="button" className="dash-fullscreen-mask" onClick={() => patchParam({ viewPanel: null })} aria-label="关闭大图" />
          <section className="dash-fullscreen-panel">
            <header>
              <strong>{currentViewPanel.title}</strong>
              <span className="spacer" />
              <button type="button" className="btn btn-ghost" onClick={() => {
                inspectPanelAt(currentViewPanel, 'data');
                patchParam({ viewPanel: null });
              }}>Inspect</button>
              <button type="button" className="btn btn-ghost" onClick={() => openExploreForPanel(currentViewPanel)}>Open Explore</button>
              <button type="button" className="explore-icon-btn" onClick={() => patchParam({ viewPanel: null })} aria-label="关闭大图"><X size={16} /></button>
            </header>
            <div>
              <DashboardPanelCard
                panel={currentViewPanel}
                result={results.results[currentViewPanel.pathId]}
                loading={results.loading}
                slow={results.slow}
                timeRange={range}
                variables={variableMap}
                actions={panelActions}
              />
            </div>
          </section>
        </div>
      ) : null}

      {editView === 'settings' || editView === 'variables' ? (
        <DashboardSettingsDrawer
          doc={doc}
          initialTab={editView === 'variables' ? 'variables' : 'general'}
          onChange={next => commitDoc(next, 'Edit dashboard settings')}
          onClose={() => patchParam({ editview: null })}
        />
      ) : null}

      {versionOpen ? (
        <VersionHistory
          uid={uid}
          currentVersion={record?.version ?? 1}
          readOnly={!canWrite}
          onClose={() => setVersionOpen(false)}
          onRestored={restoreVersion}
        />
      ) : null}

      {saveOpen ? (
        <SaveDashboardDrawer
          workingDoc={liveSaveDoc}
          baselineDoc={baselineDoc}
          initialTitle={asString(doc.title) || record?.title || ''}
          initialDescription={asString(doc.description)}
          initialTags={asArray(doc.tags).map(asString)}
          saving={saving}
          error={saveError}
          errorCode={saveErrorMeta?.code}
          errorCauses={saveErrorMeta?.causes}
          onReload={() => void reloadLatestDashboard()}
          onOverwrite={() => void overwriteLatestDashboard()}
          onSaveCopy={() => void saveAsCopy()}
          onClose={() => {
            setSaveOpen(false);
            setExitAfterSave(false);
            setSaveError('');
            setSaveErrorMeta(null);
          }}
          onSave={submitSave}
        />
      ) : null}

      {deleteTarget ? (
        <Modal
          title="删除 Row"
          onClose={() => setDeleteTarget(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setDeleteTarget(null)}>取消</button>
              <button type="button" className="btn" onClick={() => confirmDeleteRow(false)}>仅删除 Row</button>
              <button type="button" className="btn btn-danger" onClick={() => confirmDeleteRow(true)}>连同子面板删除</button>
            </>
          }
        >
          <p>删除 Row「{deleteTarget.title || '分组'}」时，请选择是否连同其中 {(asArray(deleteTarget.raw.panels)).length} 个 panels 一起删除。</p>
        </Modal>
      ) : null}

      <ExitConfirmModal
        open={exitConfirmOpen}
        onClose={() => setExitConfirmOpen(false)}
        onDiscard={discardAllAndExit}
        onSave={() => {
          setExitConfirmOpen(false);
          setExitAfterSave(true);
          openSave();
        }}
      />

      {blocker.state === 'blocked' ? (
        <Modal
          title="离开未保存的 Dashboard？"
          onClose={() => blocker.reset()}
          footer={
            <>
              <button type="button" className="btn" onClick={() => blocker.reset()}>继续编辑</button>
              <button type="button" className="btn" onClick={() => {
                blocker.reset();
                setSaveOpen(true);
              }}>先保存</button>
              <button type="button" className="btn btn-danger" onClick={() => {
                try { localStorage.removeItem(draftKey(uid)); } catch { /* ignore */ }
                blocker.proceed();
              }}>放弃并离开</button>
            </>
          }
        >
          <p>当前 Dashboard 有 {dirtyChanges.length} 个未保存修改。保存后才能保留这些修改。</p>
        </Modal>
      ) : null}
    </div>
  );
}

function ExitConfirmModal({
  open,
  onClose,
  onSave,
  onDiscard,
}: {
  open: boolean;
  onClose: () => void;
  onSave: () => void;
  onDiscard: () => void;
}) {
  if (!open) return null;
  return (
    <Modal
      title="退出编辑模式"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>继续编辑</button>
          <button type="button" className="btn" onClick={onDiscard}>放弃修改</button>
          <button type="button" className="btn btn-primary" onClick={onSave}>保存</button>
        </>
      }
    >
      <p>当前 Dashboard 有未保存修改，请选择保存、放弃或继续编辑。</p>
    </Modal>
  );
}

function replacePanelById(doc: Raw, id: number, nextRaw: Raw): Raw {
  const copy = cloneRaw(doc);
  const visit = (items: unknown[]): unknown[] => items.map((item) => {
    const panel = asRecord(item);
    if (!panel || !Object.keys(panel).length) return item;
    if (Math.trunc(asNumber(panel.id, -1)) === id) return cloneRaw(nextRaw);
    if (Array.isArray(panel.panels)) panel.panels = visit(panel.panels);
    return panel;
  });
  copy.panels = visit(asArray(copy.panels));
  return copy;
}

function sameDoc(a: Raw, b: Raw): boolean {
  return JSON.stringify(normalizeDoc(a)) === JSON.stringify(normalizeDoc(b));
}

function parseRefreshMs(raw: string): number {
  const value = raw.trim().toLowerCase();
  if (!value) return 0;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value);
  if (!match) return 0;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2]];
  return unit ? Math.round(amount * unit) : 0;
}

function isCanonicalDashboardParam(key: string): boolean {
  if (key.startsWith('var-')) return true;
  return new Set([
    'win', 'from', 'to', 'edit', 'editview', 'editPanel', 'viewPanel',
    'autofitpanels', 'inspect', 'inspectTab',
  ]).has(key);
}

function normalizeDoc(doc: Raw): Raw {
  const copy = cloneRaw(doc);
  delete copy.version;
  return copy;
}

function cloneRaw<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function draftKey(uid: string): string {
  return `obs:dashboard:draft:${uid}`;
}

function readDraft(uid: string, version: number): DraftCandidate | null {
  try {
    const raw = localStorage.getItem(draftKey(uid));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraftCandidate>;
    if (!parsed.doc || typeof parsed.doc !== 'object' || Array.isArray(parsed.doc)) return null;
    if (typeof parsed.version === 'number' && parsed.version > version) return null;
    return {
      doc: parsed.doc as Raw,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(),
      version: typeof parsed.version === 'number' ? parsed.version : version,
    };
  } catch {
    return null;
  }
}

function parseTimestamp(value: string | null): number | null {
  if (!value || !/^\d{10,16}$/.test(value)) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function formatRange(range: { from: number; to: number }): string {
  const fmt = (ms: number) => new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return `${fmt(range.from)} → ${fmt(range.to)}`;
}

function rangeTitle(range: { from: number; to: number }): string {
  return `${new Date(range.from).toLocaleString('zh-CN', { hour12: false })} → ${new Date(range.to).toLocaleString('zh-CN', { hour12: false })}`;
}

function isImported(doc: Raw): boolean {
  const meta = asRecord(doc.x_obs);
  return Boolean(asString(meta.importedFrom));
}

function fromComponentsParam(from: string | null, win: string): { href: string; label: string } | null {
  if (!from) return null;
  const m = /^components\/(host|container|db|middleware)\/([a-z0-9_-]+)$/i.exec(from);
  if (!m) return null;
  const kind = m[1].toLowerCase() as DashboardComponentLink['kind'];
  const component = m[2].toLowerCase();
  const q = new URLSearchParams();
  if (win) q.set('win', win);
  if (kind === 'db' || kind === 'middleware') q.set('component', component);
  const path = kind === 'host' ? '/hosts' : kind === 'container' ? '/containers' : kind === 'db' ? '/databases' : '/middleware';
  return {
    href: `${path}${q.toString() ? `?${q.toString()}` : ''}`,
    label: componentLabel(kind, component),
  };
}

function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

