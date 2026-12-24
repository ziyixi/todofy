/**
 * What the console calls the things it shows: the apps behind the namespaces (a private app by the name Home gave its
 * switcher row, any other namespace by its own), the operations, and what a failure's code means and asks for.
 */
import type { State } from '@ziyixi/ui-charts';
import { Client_Access as Access } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { UsageCount_Operation } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import type { ShellApp } from '@ziyixi/ui-shell';

const APPS: Readonly<Record<string, string>> = {
  api: '程序入口',
  books: '书架',
  code: '代码',
  'code-backup': '代码',
  flows: '自动化',
  home: '个人控制台',
  kv: 'KV 存储',
  links: '短链接',
  'mail-hero': '邮件收取',
  mailsort: '邮件分拣',
  memory: '记忆',
  money: '钱的流向',
  newsletter: '每日简报',
  'personal-mcp': '个人 MCP',
  piano: '练琴',
  'private-backup': '私有应用',
  recall: '浏览记录',
  storage: '存储自己',
  tasks: '任务',
  todofy: '邮件摘要',
  traces: '请求追踪',
  vps: '服务器',
  watch: '网页监视',
};

const COPIES = '-copies';

/** The app of a namespace, without the `-copies` its second copy's name ends in. */
export function appName(namespace: string, extra: readonly ShellApp[]): string {
  const id = namespace.endsWith(COPIES) ? namespace.slice(0, -COPIES.length) : namespace;
  const known = APPS[id] ?? extra.find((app) => app.id === id)?.name;
  if (known !== undefined) return known;
  const owner = extra.find((app) => id.startsWith(`${app.id}-`));
  return owner === undefined ? namespace : `${owner.name} ${id.slice(owner.id.length + 1)}`;
}

/** The deployment's own machine keys, which the key list does not hold. */
export const FIXED_KEYS: Readonly<Record<string, string>> = {
  'clients/vps-backup': '服务器备份（系统密钥）',
  'clients/kv-backup': 'KV 备份（系统密钥）',
  'clients/code-backup': '代码备份（系统密钥）',
};

/** What a key may do, as the form that makes it, the lists and the failures call it. */
export const ACCESS = {
  [Access.READ_ONLY]: '只读',
  [Access.APPEND]: '读取和新建',
  [Access.READ_WRITE]: '读取和写入',
} as const;

/** What an app does at a full quota, as its setting and the failures call it. */
export const AT_QUOTA = { on: '照常写入', off: '停止写入' } as const;

const FOLDERS: Readonly<Record<string, string>> = {
  '': '不在文件夹里的',
  '.storage-cleanup': '清理清单',
  '.storage-trash': '回收站',
  backups: '备份',
  evidence: '备份引用的原件',
};

export const folderName = (folder: string): string => FOLDERS[folder] ?? folder;

export const OPERATIONS: Readonly<Partial<Record<UsageCount_Operation, string>>> = {
  [UsageCount_Operation.STAT]: '查询',
  [UsageCount_Operation.LIST]: '列表',
  [UsageCount_Operation.GET]: '读取',
  [UsageCount_Operation.HEAD]: '看信息',
  [UsageCount_Operation.PUT]: '写入',
  [UsageCount_Operation.BATCH_CREATE]: '批量写入',
};

export interface Reason {
  readonly state: State;
  readonly title: string;
  readonly hint: string;
}

const REASONS: Readonly<Record<string, readonly ['danger' | 'warn', string, string]>> = {
  INSUFFICIENT_SPACE: ['danger', 'Dropbox 空间不足', '释放 Dropbox 空间后，写入会自动恢复，不用重新连接。'],
  CONNECTION_INVALID: ['danger', 'Dropbox 授权失效', '断开后重新连接 Dropbox；应用密钥和文件不受影响。'],
  NOT_CONFIGURED: ['danger', '还没有连接 Dropbox', '连接之前，所有应用的读写都会失败。'],
  QUOTA_EXCEEDED: [
    'danger',
    '备份额度满了',
    `设成“${AT_QUOTA.off}”的应用写不进来；调高额度（最多 500 GB）或减少占用后自动恢复。`,
  ],
  UNAVAILABLE: ['warn', 'Dropbox 暂时限流或不可用', '通常会自行恢复；应用等一会儿会再试。'],
  PROVIDER_RESPONSE_INVALID: ['warn', 'Dropbox 的回答看不懂', '看“活动”里最近的失败。'],
  BAD_REQUEST: ['warn', '请求格式不对', '检查那个应用发来的参数。'],
  BATCH_INCOMPLETE: ['warn', '一批里有几个没写成', '应用会逐个确认，再继续往下写。'],
  BATCH_NOT_COMMITTED: ['warn', '一批都没写成', '没有写入任何文件，应用可以原样重发。'],
  UPLOAD_HASH_MISMATCH: ['warn', '上传的内容和清单对不上', '这一批没有写入。'],
  UPLOAD_LENGTH_MISMATCH: ['warn', '上传的长度和说好的不一样', '这一次没有写入。'],
  UPLOAD_TOO_LARGE: ['warn', '文件超过 32 MiB', '拆开后再写入。'],
  WRITE_PRECONDITION_REQUIRED: ['warn', '写入缺少条件', '写入必须说明是新建，还是改哪个版本。'],
  READ_ONLY: ['warn', '只读密钥想写入', '看看那个应用是不是用错了密钥。'],
  WRITE_MODE_NOT_ALLOWED: [
    'warn',
    `“${ACCESS[Access.APPEND]}”的密钥想改写`,
    '这种密钥只能新建，只能改写创建时列出的键。',
  ],
  CURSOR_INVALID: ['warn', '翻页失效', '从第一页重新列出。'],
  RANGE_NOT_SATISFIABLE: ['warn', '读取的范围超出文件', '检查请求的 Range。'],
  INTERNAL: ['warn', '存储服务内部出错', '看 Worker 日志。'],
  SCAN_PAGE_LIMIT: ['warn', '文件太多，没有数完', '大约一百万个文件之后停下，结果不完整。'],
};

export function reasonOf(code: string, httpStatus = 0): Reason {
  const known = REASONS[code];
  if (known === undefined) return { state: 'warn', title: `请求失败（${code}）`, hint: '' };
  const [state, title, hint] = known;
  if (code === 'UNAVAILABLE' && httpStatus > 0)
    return { state, title: httpStatus === 429 ? '被 Dropbox 限流' : 'Dropbox 暂时不可用', hint };
  return { state, title, hint };
}

/** Why a restore drill did not pass, in plain words; the code when it has none. */
const DRILL_REASONS: Readonly<Record<string, string>> = {
  no_backup: '找不到完整的备份',
  manifest_invalid: '备份的清单读不懂',
  manifest_changed: '演练途中清单变了',
  format_unsupported: '备份的格式不认识',
  too_large: '备份太大，演练装不下',
  part_missing: '少了文件',
  size_mismatch: '文件大小对不上',
  sha256_mismatch: '文件内容对不上',
  gzip_invalid: '压缩包打不开',
  rows_mismatch: '行数对不上',
  row_invalid: '有一行读不懂',
  count_mismatch: '条数对不上',
  integrity_failed: '恢复出来的数据库不完整',
  provider_error: '读 Dropbox 时出错',
  scratch_error: '试恢复用的空间出错',
};

export const drillReason = (code: string): string => DRILL_REASONS[code] ?? code;

/** Why a cleanup stopped, or could not be undone. */
const CLEANUP_REASONS: Readonly<Record<string, string>> = {
  manifest_not_found: '找不到清单',
  manifest_invalid: '清单读不懂',
  manifest_too_large: '清单太长',
  manifest_changed: '清单中途变了',
  entry_changed: '有文件后来变了，全部没动',
  entry_is_root: '清单里有要留下的备份，全部没动',
  entry_outside_copy: '清单里有这份备份以外的文件，全部没动',
  proven_root_missing: '找不到演练通过的那份备份',
  root_changed: '要留下的备份变了，全部没动',
  undo_incomplete: '有的文件没能放回原处',
  restore_incomplete: '有的文件没能移回',
  restore_conflict: '原处已有别的文件',
  run_lost: '中途断了',
};

/** A request that kept failing leaves its code, in lower case as every reason of a cleanup. */
export function cleanupReason(code: string): string {
  const request = code.toUpperCase();
  return CLEANUP_REASONS[code] ?? (request in REASONS ? reasonOf(request).title : code);
}
