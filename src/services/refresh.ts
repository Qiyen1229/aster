import { AUTH_ENABLED } from '@/stores/auth';
import { refreshRates } from './fx';
import { refreshInbox } from './inbox';
import { syncNow, useSync } from './sync';

export interface RefreshResult {
  status: 'success' | 'partial' | 'error';
  message: string;
}

export async function refreshAsterData(baseCurrency: string): Promise<RefreshResult> {
  const jobs = [{ label: '匯率', run: () => refreshRates(baseCurrency) }];
  const syncJobs = AUTH_ENABLED ? [
    { label: '帳本', run: async () => {
      await syncNow();
      if (['error', 'offline', 'locked'].includes(useSync.getState().phase)) throw new Error('帳本未同步');
    } },
    { label: '收件匣', run: refreshInbox },
  ] : [];
  const all = [...jobs, ...syncJobs];
  const results = await Promise.allSettled(all.map((job) => job.run()));
  const failed = all.filter((_, index) => results[index].status === 'rejected').map((job) => job.label);
  if (!failed.length) return { status: 'success', message: '更新完成' };
  return {
    status: failed.length === all.length ? 'error' : 'partial',
    message: failed.length === all.length ? '更新失敗，請稍後再試' : `${failed.join('、')}未更新`,
  };
}
