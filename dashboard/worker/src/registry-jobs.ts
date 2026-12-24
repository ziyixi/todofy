import type { DeclaredJob } from './job-overview.ts';

/** The scheduled jobs the applications declare (app.toml `[[jobs]]`, docs/jobs.md), by application. */
// prettier-ignore
export const DECLARED_JOBS: readonly DeclaredJob[] = [
  // BEGIN service-catalog declared-jobs
  { id: 'api-backup', entry: 'api', title: '程序入口的备份', schedule: '19 7 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'books-backup', entry: 'books', title: '书架备份', schedule: '29 7 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'home-backup', entry: 'home', title: '个人控制台备份', schedule: '47 5 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'flows-backup', entry: 'flows', title: '自动化的备份', schedule: '37 7 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'kv-store-backup', entry: 'kv-store', title: 'KV 存储每日整库备份', schedule: '35 11 * * *', time_zone: 'Etc/UTC', timeout_minutes: 30, give_up_hours: 12 },
  { id: 'kv-store-flush', entry: 'kv-store', title: 'KV 存储每小时增量备份', schedule: '17 * * * *', time_zone: 'Etc/UTC', timeout_minutes: 18, give_up_hours: 2 },
  { id: 'links-backup', entry: 'links', title: '短链接备份', schedule: '25 5 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'mail-hero-backup', entry: 'mail-hero', title: '邮件 › 收件的快照备份', schedule: '17 4 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'mailsort-backup', entry: 'mailsort', title: '邮件 › 分拣的备份', schedule: '41 11 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'memory-backup', entry: 'memory', title: '记忆的备份', schedule: '37 8 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'model-router-cleanup', entry: 'model-router', title: '请求记录到期清理', schedule: '40 4 * * *', time_zone: 'Etc/UTC', timeout_minutes: 30, give_up_hours: 24 },
  { id: 'model-router-backup', entry: 'model-router', title: '请求记录备份', schedule: '47 4 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'money-backup', entry: 'money', title: '钱的流向备份', schedule: '43 6 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'newsletter-daily', entry: 'newsletter', title: '每日简报', schedule: '0 6 * * *', time_zone: 'America/Los_Angeles', timeout_minutes: 150, give_up_hours: 15 },
  { id: 'personal-mcp-backup', entry: 'personal-mcp', title: '个人助手备份', schedule: '23 5 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'piano-backup', entry: 'piano', title: '练琴备份', schedule: '11 8 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'platform-backup', entry: 'platform-runtime', title: '服务器数据库每日异地备份', schedule: '20 18 * * *', time_zone: 'Etc/UTC', timeout_minutes: 30, give_up_hours: 12 },
  { id: 'storage-backup', entry: 'storage', title: '存储备份', schedule: '13 6 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'tasks-backup', entry: 'tasks', title: '任务备份', schedule: '0 10 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'todofy-backup', entry: 'todofy', title: '邮件 › 摘要的备份', schedule: '0 10 * * *', time_zone: 'Etc/UTC', timeout_minutes: 30, give_up_hours: 24 },
  { id: 'traces-backup', entry: 'traces', title: '请求追踪备份', schedule: '17 1 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'watch-backup', entry: 'watch', title: '网页监视备份', schedule: '23 11 * * *', time_zone: 'Etc/UTC', timeout_minutes: 120, give_up_hours: 24 },
  { id: 'website-sync', entry: 'notion-publish', title: '网站内容检查', schedule: '17 10 * * *', time_zone: 'Etc/UTC', timeout_minutes: 15, give_up_hours: 22 },
  // END service-catalog declared-jobs
];
