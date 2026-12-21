import { exportDashboard } from '../../data/dashboardsApi';

export async function downloadDashboardJSON(uid: string, title: string): Promise<string> {
  const doc = await exportDashboard(uid);
  const json = JSON.stringify(doc, null, 2) + '\n';
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const safe = title.trim().replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || uid;
  const filename = safe.toLowerCase().endsWith('.json') ? safe : `${safe}.json`;
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 100);
  return filename;
}
