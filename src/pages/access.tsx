// 访问与审计：密钥（谁能写）+ 审计（谁改了什么）。两件事放在一起才有意义。
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useHashTab } from '../hooks';
import { agentApi, type AAudit } from '../data/agentApi';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, Kpi, NextSteps, PageWrap, Pill, SkeletonRows, Table, TabRow, TitleRow, nf, ts } from '../ui';

export default function Access() {
  const nav = useNavigate();
  const [tab, setTab] = useHashTab('audit');
  const [audit, setAudit] = useState<AAudit[]>([]);
  const [keys, setKeys] = useState<{ mode: string; note: string } | null>(null);
  const [role, setRole] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    Promise.all([agentApi.audit('168h'), agentApi.keys(), agentApi.meta()])
      .then(([a, k, m]) => {
        if (!alive) return;
        setAudit(a.audit ?? []);
        setKeys(k);
        setRole(String((m as { role?: string }).role ?? ''));
      })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [tick]);

  const view = audit.filter(a => !q || [a.user, a.action, a.target, a.ip].some(v => String(v ?? '').toLowerCase().includes(q.toLowerCase())));

  return (
    <PageWrap>
      <TitleRow title="访问与审计"
        actions={<span className="dim" style={{ fontSize: 12 }}>
          当前角色 <Pill state="plain">{role || '未启用鉴权'}</Pill>
        </span>} />
      <div className="queryrow">
        <TabRow tabs={[['audit', '审计', audit.length], ['keys', '密钥']]} value={tab} onChange={setTab} />
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {err && <Card title="加载失败"><ErrorState msg={err} onRetry={() => setTick(t => t + 1)} /></Card>}

        {tab === 'audit' && (
          <Card title="审计日志" sub="近 7 天 · 所有非 GET 的 /api/v1 写操作都会留痕"
            right={<input className="input" style={{ maxWidth: 240 }} placeholder="搜操作者 / 动作 / 对象 / IP"
              value={q} onChange={e => setQ(e.target.value)} />}>
            {loading ? <SkeletonRows n={6} /> : view.length === 0 ? (
              <Empty main={q ? '没有匹配的审计记录' : '还没有审计记录'}
                why={q ? '换个关键词试试' : '目前鉴权模式为 none，所有人按 local/admin 记录；启用鉴权后会记录真实用户、角色与 IP'}
                action={<button className="btn" onClick={() => { setQ(''); setTick(t => t + 1); }}>刷新</button>} />
            ) : (
              <Table<AAudit> dense cols={[
                { key: 'ts_ms', label: '时间', render: r => <span className="mono">{ts(r.ts_ms ?? 0)}</span> },
                { key: 'user', label: '操作者', render: r => <span className="mono">{r.user || '—'}</span> },
                { key: 'role', label: '角色', render: r => <Pill state="plain">{r.role || '—'}</Pill> },
                { key: 'action', label: '动作', render: r => <Pill state="plain">{r.action || '—'}</Pill> },
                { key: 'target', label: '对象', render: r => <span className="mono dim">{r.target || '—'}</span> },
                { key: 'ip', label: 'IP', render: r => <span className="mono dim">{r.ip || '—'}</span> },
                { key: 'detail', label: '详情', render: r => <span className="dim clamp1" style={{ maxWidth: 320 }} title={r.detail}>{r.detail || '—'}</span> },
              ]} rows={view} />
            )}
          </Card>
        )}

        {tab === 'keys' && (
          <div className="grid2">
            <Card title="鉴权状态" sub="写入与查询凭证">
              <div className="kpis" style={{ marginBottom: 10 }}>
                <Kpi label="鉴权模式" value={keys?.mode ?? 'none'}
                  tone={keys?.mode && keys.mode !== 'none' ? 'neutral' : 'warn'}
                  foot={keys?.mode === 'none' ? '未启用：所有请求按本地 admin 处理' : '已启用'} actions={false} />
                <Kpi label="可写角色" value={keys?.mode === 'none' ? '全部' : 'admin'} foot="dev 角色只读" actions={false} />
              </div>
              <div className="dim" style={{ fontSize: 12, lineHeight: 1.7 }}>
                {keys?.note || '鉴权未启用。'} <br />
                轮换密钥需要 admin 权限；轮换后旧密钥立即失效，客户端需同步更新。
              </div>
              <div className="row" style={{ gap: 8, marginTop: 10 }}>
                <button className="btn" disabled title="需要 enterprise build 与 admin 权限">+ 新建密钥</button>
                <button className="btn btn-ghost" disabled title="接入密钥后端后开放">轮换</button>
                <button className="btn btn-ghost" disabled title="接入密钥后端后开放">吊销</button>
              </div>
            </Card>
            <Card title="谁会写审计" sub="写操作留痕范围">
              <ul className="dim" style={{ fontSize: 12, lineHeight: 1.9, paddingLeft: 18, margin: 0 }}>
                <li>新建 Prompt / 数据集 / 实验</li>
                <li>修改评估器阈值与启停</li>
                <li>运行评估、校验聚合</li>
                <li>导出报表、跑接入自检</li>
                <li>密钥增删与轮换</li>
              </ul>
            </Card>
          </div>
        )}

        <NextSteps items={[
          ['看数据源接入', () => nav('/datasources')],
          ['看存储与保留', () => nav('/platform/storage')],
        ]} />
      </div>
    </PageWrap>
  );
}

void nf;
