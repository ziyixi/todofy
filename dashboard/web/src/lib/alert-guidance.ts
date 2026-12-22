export interface AlertGuidance {
  explanation: string;
  next: string;
}

/** One code's guidance: what the facts show, then the useful next step. */
const guide = (explanation: string, next: string): AlertGuidance => ({ explanation, next });

/** A workflow on main whose last automatic run failed. */
const ACTIONS_RUN_FAILED = guide(
  '这个工作流在 main 上最近一次自动触发、有结论的运行失败（失败、超时或未能启动），之后还没有成功的运行；手动触发的运行不计入。',
  '在 GitHub Actions 打开它在 main 上失败的那次运行，查看失败的作业；修复后重新运行它或推送修复，成功后自动恢复。',
);

/** The website's last content sync without a complete success. */
const WEBSITE_SYNC_FAILED = guide(
  '最近一次网站内容同步没有得到完整成功结果。上次验证发布保持不变。',
  '先在 Actions 里看具体原因；账本被挡时立即同步无效。处理具体错误后再立即同步；可以关闭本次提醒。',
);

/** A host without a fresh observation. */
const HOST_UNSEEN = guide(
  '主机没有新鲜的观测回执，页面无法确认当前服务状态。',
  '打开服务器看最后报告与系统服务状态，核对观察器和网络连接。',
);

/** A release not yet verified running. */
const RELEASE_UNVERIFIED = guide(
  '目标版本还没有完成实际运行核验，发布进行中不代表部署成功。',
  '打开服务器对比目标和实际版本，再查看本次 GitHub Actions；长期未完成时处理对应发布错误。',
);

/** A release that failed or is held. */
const RELEASE_STOPPED = guide(
  '发布已经失败或暂停，正常升级尚未完成。',
  '打开服务器查看发布请求和阶段，修复错误后继续原发布操作。',
);

/** No new complete backup. */
const BACKUP_MISSING = guide(
  '没有新的完整成功备份记录，部署成功不能替代数据备份。',
  '查看应用的备份状态和安全错误码，修复后请求一次备份；成功记录同步后该问题会恢复。',
);

/** The latest backup not copied to the second copy in time. */
const SECOND_COPY_LATE = guide(
  'R2 里最新的完整备份没有按时复制到 Dropbox 的第二副本，或最近一次复制失败；R2 里的备份不受影响。',
  '按提醒里的结果码查看（caller_not_allowed：Storage 还没有发布允许名单；quota_exceeded：Dropbox 配额已满；copy_conflict：Dropbox 里同名对象内容不同，不会覆盖；storage_not_connected、storage_restoring、list_failed：新账户的应用在等 Storage 恢复完、连接 Dropbox 后取回旧副本，每小时自己再试），失败的复制一小时后从停下处重试（每份备份最多 3 次），之后等下一份备份；复制完成后该问题恢复。',
);

/** The code repositories' backup or its drill overdue. */
const CODE_BACKUP_LATE = guide(
  '代码仓库的每日备份（GitHub Actions 的 code-backup 工作流，两个仓库写进 Storage 的 Dropbox 命名空间 code-copies）超过 36 小时没有完成，或超过 8 天没有一次从 Dropbox 读回恢复成功的演练。',
  '在 GitHub Actions 打开 code-backup 在 main 上最近的运行，按失败行的结果码处理（tools/code-backup/README.md）；修好后手动运行一次，备份和演练写进 Storage 后自动恢复。',
);

/** No passing monthly restore drill. */
const RESTORE_DRILL_MISSING = guide(
  '每月的恢复演练把最新的完整备份恢复进一个临时对象、逐行读回核对，然后清空它；最近一次没有通过，或 35 天没有通过的演练。备份校验通过不等于能恢复。',
  '按提醒里的结果码查看（backup_not_found：没有完整备份；分片或核对不符：备份与清单不一致；演练超时：6 小时没恢复完）；修复后演练一天后自动重试，通过后该问题恢复。',
);

/** Mail processing or delivery records that need handling. */
const MAIL_RECORDS_FAILED = guide(
  '邮件处理或目标投递出现了需要处理的记录。',
  '打开邮件 › 收件查看具体邮件和尝试记录，修复解析或目标配置后重试对应事件。',
);

/** The guidance of each code that has its own, whatever its source (a code of one source is checked first). */
const BY_CODE: Readonly<Record<string, AlertGuidance>> = {
  actions_ci_failed: ACTIONS_RUN_FAILED,
  actions_reconcile_failed: ACTIONS_RUN_FAILED,
  actions_content_config_failed: ACTIONS_RUN_FAILED,
  actions_vps_drill_failed: ACTIONS_RUN_FAILED,
  actions_account_drill_failed: ACTIONS_RUN_FAILED,
  actions_code_backup_failed: ACTIONS_RUN_FAILED,
  actions_infra_auto_apply_failed: ACTIONS_RUN_FAILED,
  actions_deploy_state_failed: ACTIONS_RUN_FAILED,
  actions_secrets_sync_failed: ACTIONS_RUN_FAILED,
  actions_settings_failed: ACTIONS_RUN_FAILED,
  actions_deploy_failed: ACTIONS_RUN_FAILED,
  actions_private_ops_failed: ACTIONS_RUN_FAILED,
  actions_dependency_audit_failed: ACTIONS_RUN_FAILED,
  actions_branch_cleanup_failed: ACTIONS_RUN_FAILED,
  actions_tasks_mac_failed: ACTIONS_RUN_FAILED,
  actions_schedule_missed: guide(
    'config/github-workflows.toml 登记的定时工作流里，有的超过登记的间隔没有一次由 GitHub 自己启动的运行（手动运行不算）。GitHub 的定时触发会晚到几个小时、偶尔整次丢掉；超过间隔仍没有运行，靠它的备份、同步、核对或演练就停了。',
    '指标里每个工作流后的数字是距它上次自己启动的小时数。运维修复运行会读它的定时配置与最近运行，修不了的交给项目处理；它再次由 GitHub 自己启动后自动恢复。',
  ),
  actions_workflow_disabled: guide(
    'config/github-workflows.toml 里在 main 上自己运行的工作流（CI、发布、核对、私有发布与运维、演练、备份、审计、同步等）有一个在 GitHub 上被停用（手动或因长期不活跃），或已不在列表中；它不再自动运行。',
    '在 GitHub Actions 的工作流列表里找到它并重新启用；Home 下一次读取工作流状态时自动恢复。',
  ),
  actions_unavailable: guide(
    'Home 连续读取 GitHub Actions 失败，main 上工作流的结论暂时无法确认；失败越多，下一次读取等得越久。',
    '看「被限流」：为 1 是限流，会按 GitHub 要求的时间自动重试；401，或「被限流」为 0 的 403，多半是只读令牌过期、被撤销或缺少 Actions 读权限，换新令牌后重新发布 Home；其余（5xx、超时）会自动退避重试。',
  ),
  newsletter_config_failed: guide(
    '最近一次内容配置检查失败，当前生效版本需要核对。每日投递结果仍按原有记录判断。',
    '打开服务器查看配置错误码与生效版本，处理配置同步后等待下一次检查；可以关闭本次提醒。',
  ),
  newsletter_config_stale: guide(
    '超过 30 分钟没有内容配置检查记录。主机报告及时不能替代配置同步检查。',
    '打开服务器核对最近配置检查时间和配置同步进程，恢复检查后刷新状态；可以关闭本次提醒。',
  ),
  model_execution_unknown: guide(
    '有推理请求超过 15 分钟没有留下最终结果。',
    '先在模型路由查看对应请求的时间与结果，核对后再发起新请求。',
  ),
  budget_premise_broken: guide(
    '模型路由本月有调用的估算超过了它调用方在 budget.json 的单次上限，或近 7 天有私有批量结算时超过了预留。月度预算的上限证明依赖这两条前提，这时每个调用方的月末上限不再有保证；调用不受影响。',
    '在模型路由按调用方查看本月最贵的请求：上限确实偏低就在 budget.json 调高 per_call_usd（预算检查会核对总和），发布后该问题恢复；批量超过预留则修正批量的预留估算，7 天内不再超过后恢复。',
  ),
  website_sync_stale: guide(
    '超过 26 小时没有完整的 Notion 内容检查记录。网站可访问不能证明内容同步正常。',
    '先在 Actions 里看具体原因；账本被挡时立即同步无效。处理后点击立即同步并刷新状态。',
  ),
  website_sync_failed: WEBSITE_SYNC_FAILED,
  website_sync_blocked: WEBSITE_SYNC_FAILED,
  website_sync_unconfirmed: WEBSITE_SYNC_FAILED,
  website_sync_provider_unavailable: guide(
    'GitHub 同步记录当前不可读取，页面无法确认最新状态。',
    '查看 Actions 和发布凭据，恢复读取后刷新状态。',
  ),
  runtime_drift: guide(
    'VPS 的运行配置与已接受的发布有差异。',
    '打开服务器查看具体资源；在 GitHub 的 Personal cloud reconcile 运行 repair，核对修复结果。',
  ),
  runtime_repair_manual: guide(
    'VPS 配置有差异，但暂停状态或字段归属阻止自动修复。',
    '打开服务器查看原因，处理对应配置或明确继续原发布；可以关闭本次提醒。',
  ),
  ops_channel_invalid: guide(
    '部署守护进程启动时拒绝了运维通道的设置，运维通道已关闭；发布和状态接口照常工作。',
    '核对 platform-settings 里运维通道的设置（见部署 README 的启用说明），修正后重启 platform-runtime。',
  ),
  workload_unready: guide(
    '服务器上有带标签的常驻服务超过 10 分钟没有就绪，计数是未就绪的个数。',
    '打开服务器的工作负载表，按应用找到未就绪的那一行，再看它的发布和重启次数。',
  ),
  workload_job_failed: guide(
    '服务器上有带标签的定时任务，最近一次按计划运行没有成功，计数是失败的任务数。',
    '打开服务器的工作负载表，按应用找到失败的任务；下一次成功运行后提醒自动消失。',
  ),
  host_component_outdated: guide(
    '服务器上的 k3s 比仓库 platform/versions.json 钉住的版本旧。',
    '新版本合并后由集群里的 k3s 官方升级任务自动换上，发布流程会等它完成；一直没换上时，在 GitHub 查看最近一次发布里 k3s 那一步的结果。观察器下一轮报告会清掉这条提示。',
  ),
  host_converge_locked: guide(
    'VPS 主机收敛代理进入锁定或宿主配置无效状态，后续收敛请求都会被拒绝。',
    '打开服务器页面查看宿主组件与收敛区域的锁定码，核查后再通过 Private administration 的 host-arm 恢复；无需登录 VPS。',
  ),
  host_converge_failed: guide(
    'VPS 主机收敛最近一次执行回滚或被拒绝，主机组件未收敛到目标状态。',
    '打开服务器页面查看宿主组件与收敛区域的状态码与详情，并检查 GitHub Actions 的 VPS host converge 日志。',
  ),
  host_converge_blocked: guide(
    'VPS 主机收敛因可重试原因连续受阻至少 3 次。',
    '打开服务器页面查看宿主组件与收敛区域的状态码与连续重试次数，并检查 GitHub Actions 的 VPS host converge 日志。',
  ),
  host_arm_refused: guide(
    'Private administration 的 host-arm 启用检查被拒绝，主机收敛代理尚未到位。',
    '打开服务器页面查看启用被拒的代码与文件类别，核查后修正基线或配置再重新派发 host-arm。',
  ),
  workload_image_pull_failed: guide(
    '服务器上有带标签的服务或定时任务超过 10 分钟拉不到镜像（ErrImagePull 或 ImagePullBackOff），它们不会启动。',
    '打开服务器的工作负载表，按应用找到等待镜像的那一行，再按该应用的恢复手册重新发布一次。',
  ),
  runtime_comparison_unavailable: guide(
    'daemon 没有完成配置检查，当前无法确认 VPS 与代码一致。',
    '打开服务器核对 daemon、集群和 Tunnel；入口不可达时按重建手册恢复，再运行检查。',
  ),
  newsletter_side_effect_unknown: guide(
    '一些发信、采编或 Notion 备份写入记录缺少最终结果，邮件或 Notion 副本可能已经产生。计数可能重叠；它不等于失败邮件数。',
    '先在每日简报核对相关期刊的投递记录与 Notion 备份状态，再核对实际邮件，避免重复发送；不打算核对这批记录时，可以关闭本次提醒，出现新记录会再次提醒。',
  ),
  newsletter_unknown: guide(
    '一些操作记录缺少最终完成结果。计数可能包含中断活动、采编步骤、Notion 备份写入或发信记录，也可能重叠；它不等于失败邮件数。当前是否运行、是否有在途任务见下方计数。',
    '可能已产生邮件或 Notion 副本的记录会单独提醒；需要重跑时，先在每日简报核对运行与投递记录，再核对实际邮件。',
  ),
  newsletter_delivery_overdue: guide(
    '每日 06:00（洛杉矶）开始的投递没有按时留下记录：09:30 后当天仍没有接管记录、结果未确认超过 2.5 小时，或还没有投递记录。',
    '打开每日简报的运行页，查看最近一次运行停在哪个节点及原因；需要补发时先核对实际邮件，避免重复发送。',
  ),
  newsletter_delivery_rejected: guide(
    '最近一条投递记录显示邮件服务拒绝发送。后台进程健康并不代表这次投递成功。',
    '打开每日简报，在这一期的投递记录中查看错误码并处理发信配置；需要重发时先核对该邮件的结果，避免重复发送。',
  ),
  newsletter_delivery_accepted: guide('最近一次邮件已被邮件服务接管。', '无需操作。'),
  newsletter_paused: guide(
    'Newsletter 正在排空或已冻结，新任务暂时不会开始。',
    '打开服务器查看发布阶段；确认发布完成或处理暂停原因后，通过对应发布操作恢复。',
  ),
  newsletter_unavailable: guide(
    '最新观测未确认 Newsletter 进程可用。',
    '打开服务器核对 Pod、进程和当前发布；恢复服务后刷新状态。',
  ),
  host_never_seen: HOST_UNSEEN,
  host_stale: HOST_UNSEEN,
  host_missing: HOST_UNSEEN,
  deployment_pending: RELEASE_UNVERIFIED,
  release_in_progress: RELEASE_UNVERIFIED,
  release_failed: RELEASE_STOPPED,
  release_held: RELEASE_STOPPED,
  backup_stale: BACKUP_MISSING,
  setting_refused: guide(
    '应用读到了最新推上来的配置，但它自己的检查没通过，所以继续用上一份好的配置，功能照常。',
    '事项的证据里有配置名、原因和对应的提交；改正仓库里的那份配置再合并，几分钟后自动恢复。要靠新代码才认得的配置，等该应用发布后自动恢复。',
  ),
  backup_failed: BACKUP_MISSING,
  second_copy_failed: SECOND_COPY_LATE,
  second_copy_stale: SECOND_COPY_LATE,
  second_copy_missing: guide(
    '核对上一份完整第二副本时，Dropbox 里有文件不见了或大小变了；R2 里的备份不受影响。',
    '在 Dropbox 的已删除文件里还原；下次核对通过后恢复。',
  ),
  ingest_not_configured: guide(
    '请求追踪没有接收令牌，各服务发来的数据都被拒收；各服务自己不受影响。',
    '重新发布请求追踪：发布会从现有密钥算出令牌并写入。',
  ),
  ingest_silent: guide(
    '请求追踪三小时没有收到任何服务的数据。各服务自己不受影响，只是这段时间没有记录。',
    '核对 Cloudflare 账户的追踪导出目标是否还在；重新发布请求追踪会重新登记它。',
  ),
  archive_late: guide(
    '有一天的追踪两天后还没写进归档；它仍留在库里，没有丢。',
    '查看请求追踪的错误记录；写入恢复后会自动补上。',
  ),
  mac_app_behind: guide(
    'Mac 版 Tasks 每半小时把在用的版本报给 Tasks，Tasks 每小时读一次更新源里的最新发布：在用版本已累计落后最新发布 6 小时以上（Mac 睡眠或应用关着的时间不算）。应用每小时自己检查更新，下载后在没人用时（在后台，或 10 分钟没有操作且没开着任务详情）安装并重启，落后这么久说明它没有装上。',
    '由运维修复运行按 Tasks 的 mac_app 记录和应用的更新代码处理；应用报告的版本赶上最新发布（或更新到更新的版本）后自动恢复，一周没有报告则不再提示。',
  ),
  machine_auth_refused: guide(
    '一天内很多请求带着不在用的 Storage 密钥，都在进入存储对象前被拒绝。',
    '把仍用已撤销密钥的应用换成新密钥；拒绝不会触达数据。',
  ),
  second_copy_retention_held: guide(
    'Dropbox 第二副本里有比当前快照更早的另一条快照链（迁到新账户，或邮件协调器丢了状态），可能是那些邮件仅存的一份；滚动保留为此暂停 60 天，不退役它们。',
    '需要旧邮件就在「暂停还剩」的天数内按 Mail Hero 原生备份文档从第二副本下载并恢复；不需要就等暂停结束，之后照常退役（先进回收站 14 天）。无法核对快照来源时先查 Storage 是否已发布读取接口。',
  ),
  vault_copy_stale: guide(
    '这个应用在用的凭据里，有的在 owner 的离线副本里没有当前值（换过密钥或重新授权后没有更新副本，或从没存进去）；换账户或服务器重建时拿不到它。只比较指纹，不读取任何值。',
    '按私有仓库里离线副本的说明，把当前值存进副本并刷新 Home 的指纹；指纹一致后自动恢复。',
  ),
  vault_copy_unchecked: guide(
    'Home 没有离线副本的指纹（或读不出来），无法核对各应用在用的凭据是否都有离线副本。',
    '按私有仓库里离线副本的说明刷新 Home 的指纹；之后每次检查自动核对。',
  ),
  capability_unreported: guide(
    '应用在 app.toml 声明了这项能力，但它的状态过了期限（备份 26 小时、第二副本 3 天、恢复演练 35 天）仍没有对应记录：没接上，或从没成功运行过。',
    '按指标里的能力查看应用（或 Storage）的状态和运行记录，修好后第一次上报即恢复；不再需要就在 app.toml 写明豁免。',
  ),
  code_backup_stale: CODE_BACKUP_LATE,
  code_drill_stale: CODE_BACKUP_LATE,
  restore_drill_failed: RESTORE_DRILL_MISSING,
  restore_drill_stale: RESTORE_DRILL_MISSING,
  backup_verify_failed: guide(
    '最近一次备份校验没有通过：有分片缺失、大小或 SHA-256 与清单不符、行数不符，或校验没能读完。备份存在不等于能恢复。',
    '按状态里各问题的计数和运行记录的结果码查看应用的备份；有新的完整备份后再校验一次，通过后该问题恢复。',
  ),
  parse_failed: MAIL_RECORDS_FAILED,
  delivery_failed: MAIL_RECORDS_FAILED,
  endpoint_blocked: MAIL_RECORDS_FAILED,
};

/** The guidance of the codes named by their suffix or prefix (Cloudflare's usage, a host's daemons), or null. */
function patternGuidance(code: string, source?: string): AlertGuidance | null {
  if (source === 'cloudflare' && code.endsWith('_anomaly')) {
    return guide(
      '昨天（UTC）这项用量超过了基线（过去 4 周同一星期几的中位数）的 3 倍，且没有登记的预期窗口能解释它。',
      '打开「用量」看这一天的主要来源；是预期的批量任务就登记预期窗口，不是就找到最大的消耗方处理。',
    );
  }
  if (source === 'cloudflare' && code.endsWith('_exhaustion')) {
    return guide(
      '按近 7 天的速度（扣除预期窗口的预计增量），这项含量会在本账期结束前用完；超出后 Workers / Durable Objects 会被消费上限拦截到账期结束。',
      '打开「用量」看预测和主要来源，先让最大的消耗方减负；登记窗口内的任务只上报，不会被自动停止。',
    );
  }
  if (code.endsWith('_projected_high')) {
    return guide(
      '按当前速度线性估算，本账期结束前该项用量将达到或超过 Workers Paid 套餐包含量（100%）。超出套餐包含量后，Workers / Durable Objects 会被消费上限全部拦截到账期结束。',
      '打开「用量」页查看主要来源与账期余量，先暂停或限速批量任务，确保日常服务留有余量。',
    );
  }
  if (source === 'cloudflare' && code.endsWith('_storage_high')) {
    return guide(
      '这类存储用掉了套餐含量的 80% 以上，或者某个应用的数据超过了它在 app.toml 登记的上限。',
      '打开「用量」的资源表看哪一份最大：该清理就改它的保留规则，确实需要更多就调高登记的上限。',
    );
  }
  if (source === 'cloudflare' && code.endsWith('_high')) {
    return guide(
      '该项配额已用达到或超过 80%（95% 为严重）。Workers Paid 下若超出套餐包含量，Workers / Durable Objects 会被消费上限全部拦截到账期结束；Workers Free 下日常配额超 80% 会触发自动降载。',
      '打开「用量」页核对主要来源与账期余量，必要时暂停批量任务。',
    );
  }
  return code.startsWith('daemon_')
    ? guide('最新主机报告显示该系统服务状态异常或尚未确认。', '打开服务器查看具体服务状态，处理对应服务后刷新观测。')
    : null;
}

/**
 * Explain observable facts and a useful next step; never guess an outage's cause. A code without guidance of its own
 * has none (null): the strip and the pages never repeat a sentence that fits every code.
 */
export function alertGuidance(code: string, source?: string): AlertGuidance | null {
  if (source === 'personal-mcp') {
    if (code === 'delivery_failed')
      return guide('个人 MCP 有事件回调未被助理接管。', '在助理里检查订阅，核对连接状态后重新订阅。');
    if (code === 'subscription_rejected')
      return guide('最近一次订阅请求被拒绝。', '先解决回调配置或连接错误，再在助理中重新订阅。');
    if (code === 'source_unavailable')
      return guide('个人 MCP 无法读取来源服务的当前状态。', '查看来源服务的检查状态，恢复后会继续检查。');
  }
  // Home's own backup has no request-a-backup operation: its Alarm retries by itself.
  if (source === 'dashboard' && (code === 'backup_stale' || code === 'backup_failed')) {
    return guide(
      'Home 自己的每日备份没有新的完整成功记录。',
      '失败后每小时自动重试，最多 3 次，之后在下一次每日备份时再试。用 GET /api/v1/backupStatus 查看任务状态，按 dashboard/docs/backup.md 处理；完成一次备份后该问题会恢复。',
    );
  }
  return Object.hasOwn(BY_CODE, code) ? (BY_CODE[code] as AlertGuidance) : patternGuidance(code, source);
}
