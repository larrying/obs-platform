// 标注队列：LLM 评估的人工复核入口（Datadog Annotation Queues 的等价物）
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Card, Empty, Kpi, NextSteps, PageWrap, Pill, Table, TimeRange, TitleRow, nf, pct, toast } from '../ui';

interface Queue { id: string; name: string; evaluator: string; owner: string; total: number; done: number; lowScore: number }
interface Sample { id: string; trace: string; service: string; question: string; answer: string; score: number; reason: string }

const QUEUES: Queue[] = [
  { id: 'q_refund', name: '退款回答复核', evaluator: 'quality', owner: 'alice', total: 120, done: 74, lowScore: 18 },
  { id: 'q_pii', name: 'PII 泄漏复核', evaluator: 'pii_leak', owner: 'bob', total: 46, done: 46, lowScore: 3 },
  { id: 'q_toolerr', name: '工具失败归因', evaluator: 'tool_failure', owner: 'carol', total: 88, done: 12, lowScore: 41 },
];

const SAMPLES: Sample[] = [
  { id: 's1', trace: '9f2c1a8b07d4', service: 'cs-agent', question: '我昨天买的能退吗？', answer: '可以，7 天内无理由退货…', score: 0.42, reason: '未核对订单状态，直接给了结论' },
  { id: 's2', trace: '3b7d90e14a22', service: 'cs-agent', question: '退款多久到账', answer: '退款会在 1-3 个工作日到账。', score: 0.88, reason: '回答准确，但缺少渠道差异说明' },
  { id: 's3', trace: 'c81e55d3f091', service: 'dev-assistant', question: '这段 SQL 有注入风险吗', answer: '存在风险：直接拼接了 user_id。', score: 0.61, reason: '指出了风险，未给修复示例' },
  { id: 's4', trace: '77a04be92cc1', service: 'sales-copilot', question: '企业版一年多少钱', answer: '企业版按席位计费，具体报价需商务确认。', score: 0.35, reason: '未给出价格区间与折扣政策' },
];

export default function Annotations() {
  const nav = useNavigate();
  const [win, setWin] = useState('24h');
  const [queue, setQueue] = useState(QUEUES[0].id);
  const q = QUEUES.find(x => x.id === queue)!;
  const rows = useMemo(() => SAMPLES.slice(0, q.lowScore > 10 ? 4 : 2), [q]);

  return (
    <PageWrap>
      <TitleRow title="标注队列" actions={<>
        <button className="btn" onClick={() => toast('示例数据：接入标注后端后开放')}>新建队列</button>
        <Pill state="plain">示例数据</Pill>
      </>} />
      <div className="queryrow"><TimeRange value={win} onChange={setWin} />
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>低分样本自动进队列，人工复核后回写评估器</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="队列" value={String(QUEUES.length)}
            foot={`${nf(QUEUES.reduce((a, x) => a + (x.total - x.done), 0))} 个待复核 / 共 ${nf(QUEUES.reduce((a, x) => a + x.total, 0))}`} actions={false} />
          <Kpi label="已完成" value={pct((QUEUES.reduce((a, x) => a + x.done, 0) / QUEUES.reduce((a, x) => a + x.total, 0)) * 100, 1)} foot="人工复核占比" actions={false} />
          <Kpi label="低分样本" value={nf(QUEUES.reduce((a, x) => a + x.lowScore, 0))} tone="warn" foot="score < 阈值" actions={false} />
          <Kpi label="平均处理时长" value="4m12s" foot="每个样本" actions={false} />
        </div>

        <Card title="队列" sub="点一行查看样本">
          <Table<Queue> dense rowTone={r => (r.done < r.total ? 'warn' : 'ok')}
            cols={[
              { key: 'name', label: '队列', render: r => <span className="row" style={{ gap: 6 }}>{r.name}{r.id === queue && <Pill state="plain">当前</Pill>}</span> },
              { key: 'evaluator', label: '评估器', render: r => <span className="mono">{r.evaluator}</span> },
              { key: 'owner', label: '负责人' },
              { key: 'done', label: '进度', right: true, render: r => `${r.done}/${r.total}` },
              { key: 'lowScore', label: '低分', right: true, render: r => (r.lowScore ? <span style={{ color: 'var(--bad)' }}>{r.lowScore}</span> : '0') },
            ]}
            rows={QUEUES} onRow={r => setQueue(r.id)} />
        </Card>

        <div style={{ height: 10 }} />
        <Card title={`待复核样本 · ${q.name}`}
          sub={`左：问题；右：模型回答与评估理由 · 示例数据（本队列共 ${q.lowScore} 条低分，这里展示 ${rows.length} 条）`}>
          {rows.length === 0 ? <Empty main="队列已清空" why="所有样本都复核完了" /> : (
            <Table<Sample> dense
              cols={[
                { key: 'id', label: '样本', render: r => <span className="mono">{r.id}</span> },
                { key: 'service', label: '服务' },
                { key: 'question', label: '问题', render: r => <span className="clamp1" style={{ maxWidth: 260 }}>{r.question}</span> },
                { key: 'answer', label: '回答', render: r => <span className="clamp1" style={{ maxWidth: 320 }}>{r.answer}</span> },
                { key: 'score', label: '得分', right: true, render: r => <Pill state={r.score >= 0.7 ? 'ok' : r.score >= 0.5 ? 'warn' : 'bad'}>{r.score.toFixed(2)}</Pill> },
                { key: 'reason', label: '评估理由', render: r => <span className="dim clamp1" style={{ maxWidth: 260 }}>{r.reason}</span> },
              ]}
              rows={rows} />
          )}
          <div className="row" style={{ gap: 8, marginTop: 8 }}>
            <button className="btn btn-primary" onClick={() => toast('示例：通过并回写评估器')}>通过</button>
            <button className="btn" onClick={() => toast('示例：判为失败并回写评估器')}>判失败</button>
            <button className="btn btn-ghost" onClick={() => toast('示例：加入评估器训练集')}>加入训练集</button>
            <span className="dim" style={{ fontSize: 11.5 }}>人工结论会作为 human 来源的评分写回链路</span>
          </div>
        </Card>
      </div>
        <NextSteps items={[['去评估中心挑低分样本', () => nav('/quality?tab=scores')], ['看 Prompt 版本', () => nav('/quality?tab=prompts')]]} />
    </PageWrap>
  );
}
