import { useState } from 'react';
import { errText } from '../../hooks';
import { Field, Modal, toast } from '../../ui';

/**
 * 数据集条目的 CSV 导出 / 导入（D3）。
 *
 * 导出走 GET /datasets/{id}/export（text/csv，列固定 input,expected,metadata），
 * 导入走 POST /datasets/{id}/import（同一套列，最多 500 行，有一行坏就整份不写）。
 * 导入用 textarea 贴 CSV：一次最多 500 行，为它引文件上传库不值得；
 * 导出用 Blob + a[download] 落盘，不把 CSV 塞进 URL（大数据集会被长度截断）。
 *
 * 注意它与数据集列表里的「导入 CSV」（/items/import）不是一个端点：那个是给
 * 别人给的宽松 CSV（表头可写 query/output、坏行跳过），这里要求本产品的三列。
 */
export function DatasetCsvButtons({ datasetId, datasetName, onImported }: {
  datasetId: string; datasetName: string; onImported: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [csv, setCsv] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [imported, setImported] = useState<number | null>(null);

  const exportCsv = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/v1/datasets/${encodeURIComponent(datasetId)}/export`);
      if (!res.ok) throw new Error((await res.text()).trim().slice(0, 200) || `HTTP ${res.status}`);
      const text = await res.text();
      const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = (datasetName || datasetId) + '.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast('已导出 CSV');
    } catch (e) { toast('导出失败：' + errText(e)); }
    finally { setBusy(false); }
  };

  const submit = async () => {
    setBusy(true); setErr(''); setImported(null);
    try {
      const res = await fetch(`/api/v1/datasets/${encodeURIComponent(datasetId)}/import`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ csv }),
      });
      if (!res.ok) throw new Error((await res.text()).trim().slice(0, 300) || `HTTP ${res.status}`);
      const j = await res.json() as { imported?: number };
      const n = Number(j.imported ?? 0);
      setImported(n);
      // 成功后清空输入框（提交按钮会跟着置灰）：不清的话再点一次会把同一批条目再导一遍
      setCsv('');
      toast(`已导入 ${n} 条`);
      // 条目数（datasets.size）由后端同步过，页面重拉条目与数据集列表
      onImported();
    } catch (e) { setErr(errText(e)); }
    finally { setBusy(false); }
  };

  return (
    <>
      <button className="btn btn-ghost" data-testid="ds-csv-export" disabled={busy} onClick={() => void exportCsv()}>
        导出 CSV
      </button>
      <button className="btn btn-ghost" data-testid="ds-csv-import" disabled={busy}
        onClick={() => { setCsv(''); setErr(''); setImported(null); setOpen(true); }}>
        导入 CSV（标准格式）
      </button>
      {open && (
        <Modal title={`导入 CSV（标准格式） · ${datasetName}`} onClose={() => setOpen(false)} footer={<>
          <button className="btn" onClick={() => setOpen(false)}>关闭</button>
          <button className="btn btn-primary" data-testid="ds-csv-import-submit"
            disabled={busy || !csv.trim()} onClick={() => void submit()}>{busy ? '导入中…' : '导入'}</button>
        </>}>
          <Field label="CSV 内容" hint="首行必须是列名 input,expected,metadata">
            <textarea className="input mono" style={{ minHeight: 160 }} value={csv} onChange={e => setCsv(e.target.value)}
              placeholder={'input,expected,metadata\n退款怎么申请,点退款按钮,"{""lang"":""zh""}"\n发票怎么开,去账单页开发票,'} />
          </Field>
          <div className="dim" style={{ fontSize: 12 }}>
            最多 500 行；metadata 是 JSON 对象（可留空）；任意一行有问题则整份都不导入，并指出是第几行。
          </div>
          {imported !== null && (
            <div style={{ fontSize: 12, marginTop: 4 }}>已导入 <b>{imported}</b> 条</div>
          )}
          {err && <div className="field-error">{err}</div>}
        </Modal>
      )}
    </>
  );
}
