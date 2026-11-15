import { ds } from '../data';
import { Card, PageWrap, Pill, Table, TitleRow, Toolbar } from '../ui';

export default function Sources() {
  const rows = ds.sources();
  return (
    <PageWrap>
      <TitleRow title="数据源" crumb="平台" actions={<button className="btn btn-primary">+ 接入</button>} />
      <Toolbar><span className="dim">平台不复制数据：指标走 PromQL、链路走 SW GraphQL、日志走 SQL/_search 下推</span></Toolbar>
      <div className="pad" style={{ overflow: 'auto' }}>
        <Card title="已接入" sub="每一条都是「查询代理」，不是「数据搬运」">
          <Table
            cols={[
              { key: 'name', label: '数据源' },
              { key: 'role', label: '职责' },
              { key: 'mode', label: '接入方式' },
              { key: 'targets', label: '对象数', right: true },
              { key: 'latency', label: 'P50 延迟', right: true, render: r => `${r.latency}ms` },
              { key: 'state', label: '状态', render: r => <Pill state={r.state === 'ok' ? 'ok' : 'warn'}>{String(r.state).toUpperCase()}</Pill> },
              { key: 'note', label: '说明' },
            ]}
            rows={rows}
          />
        </Card>
      </div>
    </PageWrap>
  );
}
