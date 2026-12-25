// 保存 / 载入 Playground 配置（C4）：一条预设 = 模板 + 变量 + 要跑（对比）的模型行。
// 同一个路径 GET 列表 / POST 保存（不带 id 新建，带 id 覆盖那一条）。
// 名称相同就按“覆盖”处理：后端不允许重名，而这一版没有删除入口，
// 不做覆盖的话用户保存第二次就没有退路了。
import { useEffect, useState } from 'react';
import { errText } from '../../hooks';
import { toast } from '../../ui';
import { loadPlaygroundPresets, savePlaygroundPreset, type PlaygroundPreset, type PlaygroundRunIn } from './api';

export function PresetBar({ draft, onApply }: {
  draft: { prompt: string; vars: Record<string, string>; runs: PlaygroundRunIn[] };
  onApply: (p: PlaygroundPreset) => void;
}) {
  const [presets, setPresets] = useState<PlaygroundPreset[]>([]);
  const [name, setName] = useState('');
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [hint, setHint] = useState('');

  useEffect(() => {
    let alive = true;
    loadPlaygroundPresets()
      .then(list => { if (alive) setPresets(list); })
      .catch(e => { if (alive) setErr(`配置列表不可用：${errText(e)}`); });
    return () => { alive = false; };
  }, []);

  const save = async () => {
    setErr(''); setHint('');
    const n = name.trim();
    // 名称必填是后端规则（没有名字的预设在列表里无法区分），这里先拦一次少跑一趟
    if (!n) { setErr('预设名称不能为空'); return; }
    const same = presets.find(p => p.name === n);
    setBusy(true);
    try {
      const list = await savePlaygroundPreset({
        ...(same ? { id: same.id } : {}),
        name: n, prompt: draft.prompt, vars: draft.vars, runs: draft.runs,
      });
      setPresets(list);
      setName('');
      setHint(same ? `已更新「${n}」` : `已保存「${n}」`);
      toast(same ? `已更新配置「${n}」` : `已保存配置「${n}」`);
    } catch (e) {
      // 重名 / 超过 50 条 / 控制面缺失都是后端的中文原因，照原样显示
      setErr(errText(e));
    } finally { setBusy(false); }
  };

  const apply = (id: string) => {
    setPick('');
    const p = presets.find(x => x.id === id);
    if (!p) return;
    setErr(''); setHint(`已载入「${p.name}」`);
    onApply(p);
  };

  return (
    <div className="row" data-testid="pg-preset-bar" style={{ gap: 8, flexWrap: 'wrap', padding: '0 12px 8px' }}>
      <span className="dim" style={{ fontSize: 11.5 }}>保存配置</span>
      <input className="input" data-testid="pg-preset-name" style={{ width: 180 }} placeholder="配置名称（≤64 字）" aria-label="配置名称"
        value={name} onChange={e => setName(e.target.value)} />
      <button className="btn" data-testid="pg-preset-save" disabled={busy} onClick={save}
        title="把当前的 prompt / 变量 / 模型行存成一条可复用的配置">
        {busy ? '保存中…' : '保存'}
      </button>
      <select className="input" data-testid="pg-preset-load" style={{ width: 190 }} value={pick}
        title={presets.length ? '载入已保存的配置' : '还没有保存的配置'}
        onChange={e => apply(e.target.value)}>
        <option value="">{presets.length ? '载入已保存配置…' : '还没有保存的配置'}</option>
        {presets.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      {err && <span data-testid="pg-preset-err" style={{ color: 'var(--bad)', fontSize: 12 }}>{err}</span>}
      {!err && hint && <span data-testid="pg-preset-hint" style={{ color: 'var(--ok)', fontSize: 12 }}>{hint}</span>}
    </div>
  );
}
