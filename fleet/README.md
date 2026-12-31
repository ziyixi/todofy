# Fleet / 服务器监控

Fleet 保存 VPS 的有界状态报告，显示 k3s、系统 daemon、Newsletter 和各服务在跑的版本。
它没有 SSH、远程命令或 Kubernetes 修改权限。Newsletter 仍是独立 VPS 服务。

Newsletter 的未确认数量是几类记录的合计，可能包含历史运行中断及重叠计数，不能当作失败邮件数。
只有投递的未确认记录、最近一次投递被邮件服务拒绝，以及每日投递逾期（洛杉矶时间 09:30 后当天仍没有接管记录，或结果未确认超过 2.5 小时），
才作为警告交给 Home；其余计数只作提示。时限依据 06:00（洛杉矶）开始、之后每小时接续的每日任务，按当地日历日期判断，夏令时不影响，见 `worker/src/health.ts`。
Fleet 只显示计数；运行、期刊与思源存档的详情在 Newsletter 控制台，按 Newsletter 自己的 SQLite 记录读取。
Fleet 保留只读；提醒的关闭与恢复在 Home 管理。Newsletter 控制台的地址由本应用 `wrangler.toml` 的公开
`NEWSLETTER_URL` 声明（`tools/cloud-config/generate.py` 按公开配置生成），UI 构建时读取；不从观察报告或另一应用的配置推断地址。

Newsletter 的“内容配置”显示引擎正在读的版本和摘要、观测时间及安全错误码；Flux 有没有把新设置送到，看任务
`settings-newsletter-delivery`。引擎读不到挂载的设置、改用上次运行冻结的那份时，“读取失败”会向 Home 提醒；没有完整的
记录只作提示。两者都不改变进程或每日投递结果。
Home 复用 Fleet `VpsOps.status()`（props 为 newsletter）的信号与数值时间，版本身份只在 Fleet 显示，不增加远端检查。

- `worker/src/`：独立 HMAC 机器入口、Access owner API、SQLite DO 状态与 Home service bindings；`metrics.ts` 是节点遥测历史。
- `web/`：只读 owner UI，个人控制台“服务器”下的“概览”与“资源”两页（见[页面](#页面)）；每分钟读取缓存观测，
  资源曲线与定时任务的运行每五分钟读取一次，不探测服务器。页面从设备打开，先显示上次读到的状态，同时重新读取
  （[offline shell](../packages/offline-shell/README.md)）。
- `programs/` 与入口 `FleetApi`：程序经[程序入口](../api/README.md#call-an-app)只读页面能看到的内容；没有公网地址，只经
  同账户 service binding。
- `platform/go/observer/`：非 root k3s CronJob，使用平台镜像每五分钟发送状态与节点数值；只读挂载见 `docs/observer.md`。
- `faults/`：故障测试，用正式产物跑 Access 或 Home 不回答、服务器停止上报与重启。
- `proto/fleet/` 与 `contracts/fleet-report-v1/`：owner API 与机器元数据合同。

机器路径 `/api/internal/fleet/v1/receipt` 单独 Access Bypass，只接受独立密钥签名；其余路径必须 owner JWT。
没有 owner mutation，因此没有 CSRF token 或管理动作。未来增加写操作必须先加入 Origin/CSRF 鉴权。

Fresh ≤10分钟，stale ≤20分钟，之后 missing；k3s 或节点失联也会停止 observer，不能确定故障原因。固定 scope 为 k3s/cloudflared/ssh 和 Newsletter。
只有平台服务当前读到的 SHA、image、request ID 匹配，且 Newsletter worker 健康、gate active 时，部署才就绪。Pod ready 不替代 provider 业务成功。

## Build and check

```sh
bazel test //fleet:check
bazel build //fleet
```

构建/检查脚本使用相同的 Bazel 依赖；交互式开发保持本地绑定。工具安装见[根依赖指南](../docs/dependencies.md)。

## 页面

“概览”从一行事实开始，接着是主机、k3s、隧道、定时任务、数据备份、发布六步各自的状态，再往下是同一条时间轴上的负载和
谁在运行（24 小时或 7 天），旁边是内存用在哪，最后一排小图。悬停看数值；点一下打开一个细节窗口，图在上、文字在下，
窗口里再点只换这个窗口的内容。打开的是什么写在地址里（`#/job/<别名>`、`#/job/<别名>/<日期>` 只看那一天、`#/app/<应用 id>`、
`#/metric/memory`、`#/at/<秒>`、`#/host` 等，见 `web/src/links.ts`），刷新、分享链接和手机返回都认它。“资源”是各应用和整机的长期曲线。
没有记录的一段是缺口，不画成零；刚开始记的历史写明从哪天起；还在读的部分写“正在读取”，不写“没有”。

报告过期时，概览、资源和每个窗口的最上面都写明最近一次上报在多久以前，状态点一律是“还不知道”，不拿当时的“正常”当现在。
页面自己读不到新数据时也一样：时间照走，已读到的内容留着，并写明是什么时候读到的。

最下面是服务器里面的地图（`#/map` 直接到这里）：外面的请求、到点的任务和新版本，经过隧道、定时任务和发布到各应用，再到备份。
粗细与动点是最近 24 小时整台服务器收的字节、运行次数和发布次数；报告里没有每个应用收到多少请求，那些线不动。有服务没有就绪的
应用变红，连着它的线也变红并停下。画法是共享的 `systemMap`，数据在 `web/src/map.ts`。

## 节点遥测

报告可选携带 `metrics`（`fleet.telemetry.v1.NodeMetrics`）：累计计数原样上报，Fleet 在接收时用同一 boot 的上一份报告算
平均 CPU%（iowait 单列）与网络速率。重启（boot ID 变化）、计数回退、CPU 或网卡数量变化、间隔超过 15 分钟时只记仪表值，
不算速率，图上是缺口而不是零。旧 observer 没有 `metrics` 的报告照常接收；Fleet 先于平台镜像发布。

历史在 SQLite DO 的 `metric_points` 中按节点（`host_key`）分三层，每行存每个序列的和、计数与最大值：
5 分钟点保留 14 天，小时汇总 180 天，日汇总 2 年；单节点约 9,100 行、约 10 MB。每份报告写节点行与三层各一行，
到期行每层每次最多删 32 行且只经主键；workerd 实测稳定状态每份报告 6 行写、16 行读（每天约 1,700 写）。

| 范围 | 读取层 | 步长 | 最多点数 |
| --- | --- | --- | --- |
| `day` | 5 分钟 | 5 分钟 | 288 |
| `week` | 小时 | 1 小时 | 168 |
| `month` | 小时 | 3 小时 | 240 |
| `half_year` | 日 | 1 天 | 180 |
| `two_years` | 日 | 3 天 | 244 |

Owner API（`proto/fleet/ui/v1`）：`GET /api/v1/nodes`、`GET /api/v1/nodes/{node}`（最新样本）和
`GET /api/v1/nodes/{node}:summarizeMetrics?range=&end_time=&metrics=`（每点为步长内 5 分钟样本的均值与最大值，
一次最多读 730 行）。任一上报文件系统用量 ≥90% 沿用现有 `disk_high`；ZFS 上按数据集计算。

定时任务的历史在 `job_runs`（`worker/src/job-runs.ts`），每次运行一行（计划时间、结束时间、结果、失败原因与退出码；observer
自己的任务不记，每份报告就是它的一次运行），保留 90 天；没有变化时只读不写。
用任务框架的任务（[docs/jobs.md](../docs/jobs.md)）每小时起来看一次，没有要做的也算成功退出，所以集群记的时间说明不了它做没做：
它的运行照报告里它自己的记录写，一个计划时间一行，做完、放弃或还在重试都写在那一行，起来看一眼不算一次；放弃的那次没有结束时间，
页面写“放弃了”，不算用时。它上一次成功的时间和“数据备份”一步的一天之内也按这份记录算。用上框架以前那个 CronJob 的运行照旧留着。
其余的 CronJob，报告只带最近一次按计划的运行，Fleet 每看到一次新的就记一行：成功的结束时间来自 Kubernetes，失败的是首份看到
失败的报告的时间（最多晚 5 分钟）；两份报告之间被下一次运行盖过、又没看到结束的记 `unseen`。失败之后手动补跑成功不改那次失败。
`GET /api/v1/jobs/{job}/runs?start_time=` 读一个任务的运行，`jobs/-` 读最近一份报告列出的每个任务，每个任务最多 700 次
（半小时一次的任务，14 天的格子也放得下）；那份报告的清单不可用或被截断时，这段时间里有过记录的任务也读出来
（一共最多 32 个），否则清单一读不到，从前的记录就跟着从页面上消失。
Home「后台任务」页要的任务记录（ops-v1 `jobs`，[docs/jobs.md](../docs/jobs.md)）由 `worker/src/job-records.ts` 放进状态：
用任务框架的任务照搬报告里的记录；每日简报的引擎自己记账，它每一天的结果由上面的运行历史得出。

发布的历史在 `releases`（`worker/src/releases.ts`）：报告只带每个运行时工作负载现在运行的提交与镜像摘要，换了才记一行，
每个工作负载的第一行是开始记录时已在运行的那个版本；一共保留 512 行，`GET /api/v1/fleetStatus` 带最近 64 行。

Observer 的检查随 `//platform:check`；所有固定状态/遥测测试使用合成数据。生产仅通过 main Actions 发布，
安装与身份配置由根部署流程管理。

Fleet stores bounded VPS observations and the releases they show. Its owner UI is read-only; its independent HMAC identity can only
submit telemetry. Missing telemetry remains unknown, and process/readiness checks never claim mail or model success.

## 工作负载就绪

网关换版期间仍能回答健康检查时，发布未就绪单独提示。登录异常保留独立提醒，健康探针失联仍报严重故障。

“k3s”与“定时任务”两步，以及每个应用的细节窗口，按应用显示部署声明的公开监控别名：分组取工作负载的 `app.kubernetes.io/part-of` 标签（app.toml 的 id，
`tools/service-catalog/completeness.py` 在 CI 里要求每个 k3s 工作负载都带它），公开应用显示 app.toml 里的名字
（`web/src/apps.ts` 的生成区段 `vps-apps`），私有应用显示 id，没有标签的旧报告行归入“未归属应用”。常驻服务显示
Kubernetes 状态、就绪与期望副本数、重启次数和是否声明就绪探针；定时任务（CronJob）显示最近一次按计划运行的结果、
上次运行和上次成功时间、是否暂停，上次运行失败且 observer 读到原因时还显示失败原因（超出内存上限被终止、超过运行时限、
被节点驱逐或出错退出）和退出码。Flux 送进集群的每个服务和每份私有应用设置也是其中一行（别名以 `-delivery` 结尾，
页面写“新版本送达”）：一次运行就是一个新版本，没送到时服务仍在用旧版本，这一行显示失败。常驻服务最多 16 项、定时任务
（含送达）最多 32 项，各自按别名排序；新增声明由 observer 发现，Fleet 无需维护应用列表。
报告只含别名、应用 id、固定状态、时间与数值，不含 namespace、对象或 Pod 名称、计划表达式、探测地址及响应内容。

旧报告未提供清单、发现不可用或清单截断时，页面会说明未知范围：“k3s”“隧道”“定时任务”“数据备份”四步写“清单没有读全”或
“没有读到清单”，不显示正常；没读到的任务只画从前的记录。已经读到的坏消息照样报。“k3s”一步要集群就绪、每个服务都就绪才是正常，
停着的、状态不明的各自数出来。缺少计数显示未知；没有声明探针时明确显示
“没有就绪检查”。这些观测使用报告时间，发布版本仍由独立的运行时与发布证据核验。提醒只按状态得出，不按应用写死：
常驻服务未就绪超过 10 分钟为 `workload_unready`，定时任务上次运行失败或新版本没有送到为 `workload_job_failed`（下次成功即消失；
指标除计数外逐个列出失败任务的别名 `job_<别名>`，连字符换成下划线，最多 10 个，Home 的事项因此说明是哪个任务；
observer 读到上次运行为何结束时名字带上原因、值是退出码，如 `job_sample_backup_oom_killed: 137` 是超出内存上限被杀，
原因只有 `oom_killed`、`deadline_exceeded`、`evicted`、`error` 四种；任务自己的记录写明了原因的，另有一项
`reason_<代码>`，如 `reason_model_unusable: 1`，值是有几个任务因此失败；失败的任务都有自己的记录时，`last_failure_ms`
是最近失败的那一次从什么时候开始：多数任务一天一次，Home 靠它分清修好以后又坏了，还是只是还没轮到下一次），
服务或定时任务的 Pod 等待镜像（`ErrImagePull`、`ImagePullBackOff`，observer 只报 `image_pull_failed`）超过 10 分钟为
`workload_image_pull_failed`（计数是这样的行数），按该应用的恢复手册重新发布一次即可；
清单不完整为 `workload_inventory_incomplete`。由 Fleet 提供 Home 状态的 VPS 应用（Newsletter、Codex 推理，
由 app.toml 生成）各自承担自己工作负载的提醒和计数 `workloads`、`workloads_unready`、`jobs_failed`；其余（平台、书架转换、
私有应用、未归属）算在服务器（Fleet）自己的状态上。
主机上的 k3s 比 observer 镜像里的 `platform/versions.json` 旧时（observer 只报 `current`/`outdated`/`unknown`），服务器（Fleet）的
状态出现 `host_component_outdated`。k3s 由[官方升级镜像](../platform/flux/README.md#k3s)随平台发布升级，升级后下一轮报告即消失，
Fleet 从不自动升级。
Fleet 接收端先于新 observer 发布，旧报告继续有效。合同见 [fleet-report-v1](../contracts/fleet-report-v1/README.md)。
