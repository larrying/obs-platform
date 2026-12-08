// AI 可观测 › 话题规则：话题聚类（话题聚类页）用这张表把用户问题归到「话题 / 子话题」。
// PII 规则放在同一页：聚类与分析要吃原文，脱敏必须先于它们生效，两件事一起配才不会漏。
import { useEffect, useState } from 'react';
import { agentApi, apiMissing, type APiiPattern, type ATopicRule } from '../data/agentApi';
import { errText } from '../hooks';
import { SemanticFlow } from '../components/SemanticFlow';
import { Card, Empty, ErrorState, Input, PageWrap, Pill, SkeletonRows, Table, TitleRow, toast } from '../ui';

// words 在接口里是数组，在界面上按「逗号分隔」编辑：手改一行数组不如直接打字快
interface RuleDraft { id: number; topic: string; sub: string; words: string }
interface PiiDraft { id: number; name: string; regex: string }

// 只用于表格行的本地 key：接口没有 id，删除/编辑必须能定位到具体一行
let draftId = 1;
const nextId = () => draftId++;

const toDrafts = (rules: ATopicRule[]): RuleDraft[] =>
  rules.map(r => ({ id: nextId(), topic: r.topic ?? '', sub: r.sub ?? '', words: (r.words ?? []).join(', ') }));

const splitWords = (s: string) => s.split(/[,，]/).map(w => w.trim()).filter(Boolean);

const toPayload = (rows: RuleDraft[]): ATopicRule[] =>
  rows.map(r => ({ topic: r.topic.trim(), sub: r.sub.trim(), words: splitWords(r.words) }));

/**
 * 正则非法就不要提交：后端拿它去编译，坏一条整份 PII 配置都可能不生效，
 * 而「脱敏没生效」是最不该靠运气的事。
 */
function regexError(pattern: string): string {
  if (!pattern.trim()) return '不能为空';
  try { new RegExp(pattern); return ''; } catch (e) { return '无法编译：' + (e instanceof Error ? e.message : '正则无效'); }
}

export default function TopicRules() {
  const [rules, setRules] = useState<RuleDraft[]>([]);
  const [patterns, setPatterns] = useState<PiiDraft[]>([]);
  const [piiEnabled, setPiiEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [topicErr, setTopicErr] = useState('');
  const [piiErr, setPiiErr] = useState('');
  const [topicMissing, setTopicMissing] = useState(false);
  const [piiMissing, setPiiMissing] = useState(false);
  const [rulesDirty, setRulesDirty] = useState(false);
  const [piiDirty, setPiiDirty] = useState(false);
  const [savingRules, setSavingRules] = useState(false);
  const [savingPii, setSavingPii] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    // 两个接口各自成败：各自渲染自己的空态/错误态，加载完成也要两边都落地才算完成
    // （否则先返回的那个会让另一个卡片闪一下「还没有规则」）
    let pending = 2;
    const done = () => { if (--pending === 0 && alive) setLoading(false); };
    setLoading(true); setTopicErr(''); setPiiErr(''); setTopicMissing(false); setPiiMissing(false);
    setRulesDirty(false); setPiiDirty(false);
    agentApi.topicRules()
      .then(r => { if (alive) setRules(toDrafts(r.rules ?? [])); })
      .catch(e => {
        if (!alive) return;
        if (apiMissing(e)) setTopicMissing(true); else setTopicErr(errText(e));
      })
      .finally(done);
    agentApi.piiRules()
      .then(r => {
        if (!alive) return;
        setPatterns((r.patterns ?? []).map(p => ({ id: nextId(), name: p.name ?? '', regex: p.regex ?? '' })));
        setPiiEnabled(!!r.enabled);
      })
      .catch(e => {
        if (!alive) return;
        if (apiMissing(e)) setPiiMissing(true); else setPiiErr(errText(e));
      })
      .finally(done);
    return () => { alive = false; };
  }, [tick]);

  const editRule = (id: number, patch: Partial<RuleDraft>) => {
    setRules(rs => rs.map(r => (r.id === id ? { ...r, ...patch } : r)));
    setRulesDirty(true);
  };

  const saveRules = async () => {
    // 整行空的行是“点了添加又没填”，保存时直接丢掉，不当错误
    const rows = rules.filter(r => r.topic.trim() || r.sub.trim() || r.words.trim());
    // 与后端 normalizeTopicRules 同一套校验：先拦住，省一轮 400
    if (rows.length === 0) { toast('至少保留一条规则：后端不接受空列表'); return; }
    const badTopic = rows.findIndex(r => !r.topic.trim());
    if (badTopic >= 0) { toast(`第 ${badTopic + 1} 行缺少「话题」`); return; }
    const badSub = rows.findIndex(r => !r.sub.trim());
    if (badSub >= 0) { toast(`第 ${badSub + 1} 行缺少「子话题」`); return; }
    const noWords = rows.findIndex(r => splitWords(r.words).length === 0);
    if (noWords >= 0) { toast(`第 ${noWords + 1} 行至少需要一个关键词`); return; }
    setSavingRules(true);
    try {
      // 回包形状不可靠，保存后统一重读：以后端归一后的值为准
      await agentApi.saveTopicRules(toPayload(rows));
      setTick(t => t + 1);
      toast(`已保存 ${rows.length} 条话题规则`);
    } catch (e) {
      toast('保存失败：' + errText(e));
    } finally {
      setSavingRules(false);
    }
  };

  const editPattern = (id: number, patch: Partial<PiiDraft>) => {
    setPatterns(ps => ps.map(p => (p.id === id ? { ...p, ...patch } : p)));
    setPiiDirty(true);
  };

  const savePii = async () => {
    const rows = patterns.filter(p => p.name.trim() || p.regex.trim());
    const noName = rows.findIndex(p => !p.name.trim());
    if (noName >= 0) { toast(`第 ${noName + 1} 条规则缺少名称`); return; }
    const dupName = rows.findIndex((p, i) => rows.findIndex(q => q.name.trim() === p.name.trim()) !== i);
    if (dupName >= 0) { toast(`规则名重名：${rows[dupName].name.trim()}（后端要求唯一）`); return; }
    const badRegex = rows.findIndex(p => regexError(p.regex));
    if (badRegex >= 0) { toast(`第 ${badRegex + 1} 条正则有问题：${regexError(rows[badRegex].regex)}`); return; }
    if (piiEnabled && rows.length === 0) { toast('启用脱敏至少要保留一条规则'); return; }
    setSavingPii(true);
    try {
      const body: APiiPattern[] = rows.map(p => ({ name: p.name.trim(), regex: p.regex }));
      await agentApi.savePiiRules({ patterns: body, enabled: piiEnabled });
      setTick(t => t + 1);
      toast(`已保存 ${body.length} 条 PII 规则（${piiEnabled ? '已启用' : '未启用'}）`);
    } catch (e) {
      toast('保存失败：' + errText(e));
    } finally {
      setSavingPii(false);
    }
  };

  return (
    <PageWrap>
      <TitleRow title="话题规则" actions={
        <span className="dim" style={{ fontSize: 12 }}>改了规则后，已有链路要等下一次聚类才会按新规则归类</span>
      } />
      <SemanticFlow current="rules" />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="stack">
          <Card title="话题 / 子话题" sub="关键词任一命中即归到该话题；顺序即优先级，先匹配到的为准"
            right={<>
              <button className="btn btn-ghost" onClick={() => { setRules(rs => [...rs, { id: nextId(), topic: '', sub: '', words: '' }]); setRulesDirty(true); }}>+ 添加规则</button>
              <button className="btn btn-primary" onClick={saveRules} disabled={savingRules || !rulesDirty}>
                {savingRules ? '保存中…' : '保存规则'}
              </button>
            </>}>
            {topicErr ? <ErrorState msg={topicErr} onRetry={() => setTick(t => t + 1)} />
              : topicMissing ? <Empty main="后端还没有话题规则接口" why="当前版本未提供 /api/v1/topic-rules（404/405）。接口就绪后点下面的重试即可。" action={<button className="btn" onClick={() => setTick(t => t + 1)}>重试</button>} />
                : loading ? <SkeletonRows n={4} />
                  : rules.length === 0 ? (
                    <Empty main="还没有话题规则" why="没有规则时聚类不会归并话题，每条问题各自成一类"
                      action={<button className="btn" onClick={() => { setRules([{ id: nextId(), topic: '', sub: '', words: '' }]); setRulesDirty(true); }}>添加第一条</button>} />
                  ) : (
                    <Table<RuleDraft> dense
                      cols={[
                        { key: 'topic', label: '话题', cls: 'col-topic', render: r => <Input value={r.topic} placeholder="如：退款 / 订单查询" onChange={v => editRule(r.id, { topic: v })} /> },
                        { key: 'sub', label: '子话题', cls: 'col-sub', render: r => <Input value={r.sub} placeholder="如：退款申请" onChange={v => editRule(r.id, { sub: v })} /> },
                        { key: 'words', label: '关键词（逗号分隔）', cls: 'col-words', render: r => <Input value={r.words} placeholder="退款, 退货, refund" mono onChange={v => editRule(r.id, { words: v })} /> },
                        { key: 'n', label: '词数', right: true, render: r => <span className="dim">{splitWords(r.words).length}</span> },
                      ]}
                      rowActions={r => <button onClick={() => { setRules(rs => rs.filter(x => x.id !== r.id)); setRulesDirty(true); }}>删除</button>}
                      rows={rules} />
                  )}
            <ul className="notelist">
              <li>关键词按逗号分隔（中文逗号也认）；保存时统一转小写并去重（classify 匹配的是小写文本）。</li>
              <li>话题、子话题、关键词都要填：任一项为空会拦下整次保存。</li>
              <li>整行空白的规则会被丢弃，不会提交。</li>
            </ul>
          </Card>

          <Card title="PII 规则" sub="命中正则的片段在写入前被脱敏，聚类与 LLM 分析拿到的是替换后的文本"
            right={<>
              <Pill state={piiEnabled ? 'ok' : 'plain'}>{piiEnabled ? '已启用' : '未启用'}</Pill>
              <button className="btn btn-ghost" onClick={() => { setPatterns(ps => [...ps, { id: nextId(), name: '', regex: '' }]); setPiiDirty(true); }}>+ 添加规则</button>
              <button className="btn btn-primary" onClick={savePii} disabled={savingPii || !piiDirty}>
                {savingPii ? '保存中…' : '保存规则'}
              </button>
            </>}>
            {piiErr ? <ErrorState msg={piiErr} onRetry={() => setTick(t => t + 1)} />
              : piiMissing ? <Empty main="后端还没有 PII 规则接口" why="当前版本未提供 /api/v1/pii-rules（404/405）。接口就绪后点下面的重试即可。" action={<button className="btn" onClick={() => setTick(t => t + 1)}>重试</button>} />
                : loading ? <SkeletonRows n={3} />
                  : (
                    <>
                      <label className="row" style={{ gap: 8, fontSize: 13, marginBottom: 8 }}>
                        <input type="checkbox" checked={piiEnabled}
                          onChange={e => { setPiiEnabled(e.target.checked); setPiiDirty(true); }} />
                        <span>启用脱敏</span>
                        <span className="dim" style={{ fontSize: 11.5 }}>关掉后不再做任何脱敏（含内置的邮箱 / 密钥 / JWT）</span>
                      </label>
                      {patterns.length === 0 ? (
                        <Empty main="还没有 PII 规则" why="没有规则时不会做任何脱敏"
                          action={<button className="btn" onClick={() => { setPatterns([{ id: nextId(), name: '', regex: '' }]); setPiiDirty(true); }}>添加第一条</button>} />
                      ) : (
                        <Table<PiiDraft> dense
                          cols={[
                            { key: 'name', label: '名称', cls: 'col-name', render: r => <Input value={r.name} placeholder="如：手机号" onChange={v => editPattern(r.id, { name: v })} /> },
                            { key: 'regex', label: '正则', cls: 'col-regex', render: r => <Input value={r.regex} placeholder="\b1[3-9]\d{9}\b" mono onChange={v => editPattern(r.id, { regex: v })} /> },
                            {
                              key: 'check', label: '校验', render: r => {
                                // 空行（刚添加还没填）不报错，免得一按“添加”就满屏红字
                                if (!r.name.trim() && !r.regex.trim()) return <span className="dim">待填写</span>;
                                const err = regexError(r.regex);
                                return err
                                  ? <span className="mono" style={{ color: 'var(--bad)', fontSize: 11.5 }}>{err}</span>
                                  : <span className="dim" style={{ fontSize: 11.5 }}>可编译</span>;
                              },
                            },
                          ]}
                          rowActions={r => <button onClick={() => { setPatterns(ps => ps.filter(x => x.id !== r.id)); setPiiDirty(true); }}>删除</button>}
                          rows={patterns} />
                      )}
                      <ul className="notelist">
                        <li>正则非法或名称重名都会拦下整次保存：先修好再存，避免「以为脱了其实没脱」。</li>
                        <li>启用时内置的邮箱 / API Key / JWT / Bearer 规则仍在生效，本表规则与它们并存。</li>
                        <li>用非捕获组与限定量词（如 <code className="mono">{'(?:\\d{4}[ -]?){3}\\d{4}'}</code>），避免回溯爆炸拖慢写入。</li>
                      </ul>
                    </>
                  )}
          </Card>
        </div>
      </div>
    </PageWrap>
  );
}
