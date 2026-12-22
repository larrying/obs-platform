import { useEffect, useMemo, useState } from 'react';
import { Save, X } from 'lucide-react';
import { toast } from '../../ui';
import type { Raw } from './model';
import {
  diffDashboardDocs,
  formatChangeValue,
  prepareSaveDoc,
  type SaveOptions,
} from './docDiff';

export interface SavePayload {
  title: string;
  description: string;
  tags: string[];
  message: string;
  options: SaveOptions;
  doc: Raw;
}

export function SaveDashboardDrawer({
  workingDoc,
  baselineDoc,
  initialTitle,
  initialDescription,
  initialTags,
  saving,
  error,
  errorCode,
  errorCauses,
  onReload,
  onOverwrite,
  onSaveCopy,
  onClose,
  onSave,
}: {
  workingDoc: Raw;
  baselineDoc: Raw;
  initialTitle: string;
  initialDescription: string;
  initialTags: string[];
  saving: boolean;
  error: string;
  errorCode?: string;
  errorCauses?: string[];
  onReload?: () => void;
  onOverwrite?: () => void;
  onSaveCopy?: () => void;
  onClose: () => void;
  onSave: (payload: SavePayload) => void;
}) {
  const [tab, setTab] = useState<'details' | 'changes'>('details');
  const [title, setTitle] = useState(initialTitle);
  const [description, setDescription] = useState(initialDescription);
  const [tags, setTags] = useState(initialTags.join(', '));
  const [message, setMessage] = useState('');
  const [options, setOptions] = useState<SaveOptions>({
    saveTimeRange: false,
    saveVariables: false,
    saveRefresh: false,
  });

  const preparedDoc = useMemo(() => {
    const base = prepareSaveDoc(workingDoc, baselineDoc, options);
    base.title = title.trim() || initialTitle;
    base.description = description.trim();
    base.tags = tags.split(',').map(item => item.trim()).filter(Boolean);
    return base;
  }, [workingDoc, baselineDoc, options, title, description, tags, initialTitle]);
  const changes = useMemo(() => diffDashboardDocs(baselineDoc, preparedDoc), [baselineDoc, preparedDoc]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const submit = () => {
    if (!title.trim()) {
      toast('仪表盘标题不能为空');
      setTab('details');
      return;
    }
    onSave({
      title: title.trim(),
      description: description.trim(),
      tags: tags.split(',').map(item => item.trim()).filter(Boolean),
      message: message.trim().slice(0, 500),
      options,
      doc: preparedDoc,
    });
  };

  return (
    <div className="dash-save-layer" role="dialog" aria-modal="true" aria-label="Save dashboard">
      <button type="button" className="dash-save-mask" onClick={onClose} aria-label="关闭保存抽屉" />
      <aside className="dash-save-drawer" data-testid="save-dashboard-drawer">
        <header className="dash-save-head">
          <div>
            <strong>Save dashboard</strong>
            <span>{initialTitle}</span>
          </div>
          <button type="button" className="explore-icon-btn" onClick={onClose} aria-label="关闭"><X size={16} /></button>
        </header>
        <nav className="dash-save-tabs" role="tablist">
          <button type="button" role="tab" className={tab === 'details' ? 'on' : ''} onClick={() => setTab('details')}>
            Details
          </button>
          <button type="button" role="tab" className={tab === 'changes' ? 'on' : ''} onClick={() => setTab('changes')}>
            Changes <span>{changes.length}</span>
          </button>
        </nav>
        <div className="dash-save-body">
          {tab === 'details' ? (
            <div className="dash-save-form">
              <label>
                <span>Title</span>
                <input value={title} onChange={e => setTitle(e.target.value)} autoFocus />
              </label>
              <label>
                <span>Description</span>
                <textarea value={description} onChange={e => setDescription(e.target.value)} />
              </label>
              <label>
                <span>Tags</span>
                <input value={tags} onChange={e => setTags(e.target.value)} placeholder="kafka, production" />
              </label>
              <label>
                <span>Commit message</span>
                <input value={message} onChange={e => setMessage(e.target.value)} placeholder="本次保存的变更说明" />
              </label>
              <fieldset>
                <legend>Optional state</legend>
                <label className="dash-save-check">
                  <input
                    type="checkbox"
                    checked={options.saveTimeRange}
                    onChange={e => setOptions(prev => ({ ...prev, saveTimeRange: e.target.checked }))}
                  />
                  <span>保存当前时间范围</span>
                </label>
                <label className="dash-save-check">
                  <input
                    type="checkbox"
                    checked={options.saveVariables}
                    onChange={e => setOptions(prev => ({ ...prev, saveVariables: e.target.checked }))}
                  />
                  <span>保存当前变量值</span>
                </label>
                <label className="dash-save-check">
                  <input
                    type="checkbox"
                    checked={options.saveRefresh}
                    onChange={e => setOptions(prev => ({ ...prev, saveRefresh: e.target.checked }))}
                  />
                  <span>保存 refresh interval</span>
                </label>
                <p>未勾选的运行时状态会恢复为上次已保存的 Dashboard 默认值。</p>
              </fieldset>
              {error ? (
                <div className="dash-save-error" role="alert" data-testid="save-dashboard-error">
                  <strong>{error}</strong>
                  {errorCode ? <code data-testid="save-error-code">{errorCode}</code> : null}
                  {errorCauses?.length ? (
                    <ul>
                      {errorCauses.map(cause => <li key={cause}>{cause}</li>)}
                    </ul>
                  ) : null}
                  {errorCode === 'version-mismatch' ? (
                    <div className="dash-save-error-actions">
                      {onReload ? <button type="button" className="btn" onClick={onReload}>重新加载最新版本</button> : null}
                      {onOverwrite ? <button type="button" className="btn btn-primary" onClick={onOverwrite}>覆盖保存最新版本</button> : null}
                      {onSaveCopy ? <button type="button" className="btn" onClick={onSaveCopy}>另存副本</button> : null}
                    </div>
                  ) : null}
                  {errorCode === 'already-exists' && onSaveCopy ? (
                    <div className="dash-save-error-actions">
                      <button type="button" className="btn" onClick={onSaveCopy}>另存副本</button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="dash-save-changes">
              <div className="dash-save-change-summary">
                {changes.length} 个可持久化字段发生变化
              </div>
              {changes.length ? (
                <>
                  {changes.length <= 15 ? (
                    <div className="dash-save-change-list">
                      {changes.map(change => (
                        <div key={change.path}>
                          <code>{change.path}</code>
                          <span title={formatChangeValue(change.before)}>{formatChangeValue(change.before)}</span>
                          <i>→</i>
                          <strong title={formatChangeValue(change.after)}>{formatChangeValue(change.after)}</strong>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  <details open={changes.length <= 15}>
                    <summary>JSON diff</summary>
                    <pre>{buildLineDiff(baselineDoc, preparedDoc)}</pre>
                  </details>
                </>
              ) : <div className="dash-save-empty">没有可保存的修改。</div>}
            </div>
          )}
        </div>
        <footer className="dash-save-foot">
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || changes.length === 0}
            onClick={submit}
            data-testid="save-dashboard-confirm"
          >
            <Save size={14} /> {saving ? '保存中…' : '保存'}
          </button>
        </footer>
      </aside>
    </div>
  );
}

function buildLineDiff(before: Raw, after: Raw): string {
  const left = JSON.stringify(before, null, 2).split('\n');
  const right = JSON.stringify(after, null, 2).split('\n');
  const max = Math.max(left.length, right.length);
  const out: string[] = [];
  for (let i = 0; i < max; i++) {
    if (left[i] === right[i]) {
      if (left[i] !== undefined) out.push(`  ${left[i]}`);
    } else {
      if (left[i] !== undefined) out.push(`- ${left[i]}`);
      if (right[i] !== undefined) out.push(`+ ${right[i]}`);
    }
  }
  return out.join('\n');
}

