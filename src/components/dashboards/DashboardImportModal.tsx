import { useMemo, useState, type ChangeEvent } from 'react';
import { FileJson, Upload } from 'lucide-react';
import {
  importDashboard,
  previewDashboardImport,
  type ImportPreview,
} from '../../data/dashboardsApi';
import { errText } from '../../hooks';
import { Modal, toast } from '../../ui';
import { componentLabel } from './labels';

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

export function DashboardImportModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: (uid: string) => void;
}) {
  const [raw, setRaw] = useState('');
  const [fileName, setFileName] = useState('');
  const [parsed, setParsed] = useState<Record<string, unknown> | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [conflictChoice, setConflictChoice] = useState<'' | 'overwrite' | 'clone'>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const report = preview?.report;
  const applied = useMemo(
    () => Object.entries(report?.applied ?? {}).filter(([, value]) => value > 0),
    [report],
  );

  const resetPreview = () => {
    setParsed(null);
    setPreview(null);
    setConflictChoice('');
    setError('');
  };

  const updateRaw = (value: string) => {
    setRaw(value);
    setFileName('');
    if (preview || parsed) resetPreview();
  };

  const readFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      setError('导入 JSON 不能超过 2 MiB');
      return;
    }
    try {
      updateRaw(await file.text());
      setFileName(file.name);
      setError('');
    } catch (err) {
      setError('读取文件失败：' + errText(err));
    }
  };

  const doPreview = async () => {
    setError('');
    let doc: Record<string, unknown>;
    try {
      doc = parseDashboardObject(raw);
    } catch (err) {
      setError(errText(err));
      return;
    }
    setBusy(true);
    try {
      const result = await previewDashboardImport(doc);
      // Keep the UID shown in the dry-run report. Without this, a document
      // without "uid" would get a different random UID on the final import.
      setParsed({ ...doc, uid: result.report.uid });
      setPreview(result);
      setConflictChoice('');
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmImport = async () => {
    if (!parsed || !preview) return;
    if (preview.conflict && !conflictChoice) {
      setError('请选择覆盖或创建副本');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await importDashboard(parsed, {
        onConflict: conflictChoice || 'error',
      });
      toast(result.overwritten ? '已覆盖导入仪表盘' : '已导入仪表盘');
      onImported(result.dashboard.uid);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmLabel = conflictChoice === 'overwrite'
    ? '覆盖并导入'
    : conflictChoice === 'clone'
      ? '作为副本导入'
      : '导入';

  return (
    <Modal
      title="导入 Grafana Dashboard JSON"
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>取消</button>
          {!preview ? (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="dashboard-import-preview"
              disabled={busy || raw.trim() === ''}
              onClick={() => void doPreview()}
            >
              {busy ? '校验中…' : '预览'}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => {
                  setPreview(null);
                  setParsed(null);
                  setConflictChoice('');
                  setError('');
                }}
              >
                返回
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="dashboard-import-confirm"
                disabled={busy || (preview.conflict && !conflictChoice)}
                title={preview.conflict && !conflictChoice ? '请先选择冲突处理方式' : undefined}
                onClick={() => void confirmImport()}
              >
                {busy ? '导入中…' : confirmLabel}
              </button>
            </>
          )}
        </>
      }
    >
      {!preview ? (
        <div className="dash-import-source">
          <div className="dash-import-meta">
            <label className="btn dash-file-button">
              <Upload size={14} />
              选择 JSON 文件
              <input type="file" accept=".json,.txt,application/json,text/plain" onChange={e => void readFile(e)} />
            </label>
            {fileName && <span className="dash-import-file"><FileJson size={13} />{fileName}</span>}
          </div>
          <textarea
            value={raw}
            onChange={e => updateRaw(e.target.value)}
            spellCheck={false}
            data-testid="dashboard-import-json"
            aria-label="Dashboard JSON"
            placeholder={'{"title":"...","panels":[]}'}
          />
        </div>
      ) : (
        <div className="dash-import-preview" data-testid="dashboard-import-report">
          <div className="dash-import-summary">
            <div>
              <strong>{report?.title}</strong>
              <span className="mono">{report?.uid}</span>
            </div>
            <div className="dash-tags">
              {applied.map(([key, value]) => (
                <span className="dash-tag" key={key}>{key} {value}</span>
              ))}
            </div>
          </div>

          {report?.components.length ? (
            <div className="dash-import-section">
              <div className="dash-import-section-title">关联组件</div>
              <div className="dash-tags">
                {report.components.map((item) => (
                  <span className="dash-tag" key={`${item.kind}/${item.component}`}>
                    {componentLabel(item.kind, item.component)}
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {preview.conflict ? (
            <div className="dash-import-conflict">
              <div className="dash-import-section-title">
                已有同 UID 仪表盘
                {preview.existing_version ? `（当前版本 v${preview.existing_version}）` : ''}
              </div>
              <div className="dash-conflict-options" role="radiogroup" aria-label="冲突处理">
                <label>
                  <input
                    type="radio"
                    name="dash-conflict"
                    checked={conflictChoice === 'overwrite'}
                    onChange={() => setConflictChoice('overwrite')}
                  />
                  覆盖现有版本
                </label>
                <label>
                  <input
                    type="radio"
                    name="dash-conflict"
                    checked={conflictChoice === 'clone'}
                    onChange={() => setConflictChoice('clone')}
                  />
                  创建副本
                </label>
              </div>
            </div>
          ) : null}

          {report?.blocked.length ? (
            <div className="dash-import-section is-blocked">
              <div className="dash-import-section-title">阻塞项 {report.blocked.length}</div>
              <ul>
                {report.blocked.map((item, index) => (
                  <li key={`${item.path}-${item.code}-${index}`}>
                    <span className="mono">{item.path}</span>
                    <span>{item.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {report?.warnings.length ? (
            <div className="dash-import-section is-warning">
              <div className="dash-import-section-title">警告 {report.warnings.length}</div>
              <ul>
                {report.warnings.slice(0, 12).map((item, index) => (
                  <li key={`${item.path}-${item.code}-${index}`}>
                    <span className="mono">{item.path}</span>
                    <span>{item.message}</span>
                  </li>
                ))}
              </ul>
              {report.warnings.length > 12 ? (
                <div className="dash-import-more">另有 {report.warnings.length - 12} 条警告</div>
              ) : null}
            </div>
          ) : null}
        </div>
      )}

      {error ? <div className="dash-inline-error" role="alert">{error}</div> : null}
    </Modal>
  );
}

function parseDashboardObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) throw new Error('请先粘贴或选择 Dashboard JSON');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error('不是合法 JSON：' + (err instanceof Error ? err.message : String(err)));
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Dashboard JSON 顶层必须是对象');
  }
  return parsed as Record<string, unknown>;
}
