# 控制台只读接口

Newsletter 控制台（[`newsletter-console/`](../../newsletter-console/README.md)）是 owner 查看每日简报的只读页面：
完整期刊正文、运行与失败原因、来源与配置版本、模型调用、投递结果和思源存档的状态。页面和 owner 登录在 Cloudflare
Worker 上；所有数据都由本服务从自己的 SQLite 读出并回答。合同是根 proto 的 `newsletter.ui.v1`，语义、边界与一致性规则见
[合同说明](../../contracts/newsletter-ui-v1/README.md)。

**记录以 SQLite 为准。** 思源笔记里的是存档：记录写完之后由 `notes_archive.py` 逐份送去，从不作为来源或流水线步骤，在思源里的
修改也不会回写。控制台里的存档状态是引擎自己记下的结果（`console_archive.py`：每一份送到没有、何时送到、为什么没送成），回答时
不访问思源；一份副本是否已经过时，用存档程序自己的指纹判断。

## 监听与身份

- `NEWSLETTER_CONSOLE_PORT`（默认 0 = 关闭；1024–65535，且不能等于主端口）开启同一进程里的第二个监听，生产清单设为 8081，
  由数据面 K3s Tunnel 经集群内 `Service/newsletter:8081` 访问。这个值只由清单设置，私有 Secret 不能改（`tools/vps-bootstrap/prepare.py` 的 `CONTROLLED`）。
- 路由正好是生成的 `HTTP_BINDINGS`，每个 `/api/v1/` 换成 `/api/newsletter/v1/`，只有 GET；没有 `/healthz`、文档或任何
  引擎接口，主端口也没有这些路由。
- 每个请求先核对恰好一个 `Cf-Access-Jwt-Assertion`，再解码或读取：RS256 与密钥 ID、团队 Access 证书、精确的 issuer 与
  控制台应用的 AUD、过期与签发时间（容许 60 秒偏差）、大小上限，以及 owner 身份断言的形状（有 email 和 subject；
  service token 的断言被拒绝）。实现是与 Codex 网关共用的 [packages/py-access](../../packages/py-access/README.md)（配置 PyJWT，调用方 `identity`），`console_access.py` 只烘焙和读取策略。不比对邮箱：镜像公开、
  主机不保存个人值；谁能登录由 Access 的 owner 策略决定。
- issuer 与 AUD 都是公开值，镜像构建时从 `config/cloud.toml` 和 `config/resources.toml` 的
  `access_audiences["newsletter-console"]` 烘焙到 `/opt/newsletter/console-access.json`。还没有记录 AUD 时不写这个文件，
  控制台对每个请求回答 503 `NOT_CONFIGURED`，引擎不受影响。改了 AUD 要重新构建 Newsletter 镜像。
- 绑定失败（端口占用等）只记录 `console_listener_failed`，引擎照常服务；控制台在存储打开并恢复之后启动，在 worker 和存储
  关闭之前停止，不接管进程信号。

## 只读

每个回答是一个短的只读快照：独立连接、`mode=ro`、`query_only`、不信任 schema、只允许读取的 authorizer，一个读事务后关闭；
在工作线程里运行，同时最多两个。它不取 `service.lock`/`store.lock`，不登记部署活动，也不写任何表（连监控快照记录的
`monitoring_unknowns` 也不写），所以 drain、frozen 期间照常回答；Pod 重建期间不可用。查询都有上限且按键读取：一个月的
期刊（最多 64）、最近 14 天每天一次的运行、一次运行的调用（最多 200），冻结输入只取需要的 JSON 标量。`ListRuns` 和
`SummarizeModelUsage` 覆盖全部历史（控制台把它们画在一条时间轴上），由 `console_history.py` 用几条聚合查询一次读完，
只有没写成的运行才逐个读节点来说明原因。

回答由线编解码器写成紧凑 JSON（`console_api.encode`），与 TypeScript 的 `toWire` 字节相同，控制台 Worker 不解析直接转发。
错误是 `google.rpc.Status`，只带 `common.errors.v1` 原因和固定文字；日志只记异常类和散列引用，从不记录断言、请求或记录内容。

## 一致性

运行详情另有检索漏斗与必知追踪（`Run.funnel`、`headlines`、`consensus_leads`、`reference`、`must_know_candidates`，只在 GetRun 回答；
`funnel` 另由首屏图表用的 `SummarizeRecentDays` 回答，范围是 `Overview.days` 的那些运行，另带节点和不含说明的选题）：
每个搜集方向的线索、尝试打开、交接（分新闻/研究/未定和全文/摘要/仅线索）、入池（其中接续近 30 天已刊线索的
条数）、丢弃及原因、入选、刊出、用时和该方向搜集调用的用量；头条源的分组计数；被代码记为“头条共识”的候选走到了
哪一步（选题引用了同组某篇报道地址上的候选也算）和候选池为它的组带上的冻结摘要家数；搜集交接时 change_basis 以“必知：”
开头的候选（必知的另一条来路，标记是搜集模型自己写的；选题再判断但不记结论）走到了哪一步，同地址的候选算同一篇，
列在自己写了标记的方向下，入池的还要候选池里的分类（选题看到的）仍带标记，没进候选池时写丢弃原因；以及维基百科参照里每条事件的最好强匹配到了哪一级（已刊、入选未刊、未入选、入池被丢、
往期已见、种子被截、未见、未确定；运行还没到候选池时记尚未入池）。
它们读这次运行的 `feeds`、搜集、候选池、选题产物和发布快照里有界的子树，按候选 ID 和地址串起来；参照比对用
`researcher.ReferenceTerms`，与抓取时同一规则，另认 `feed_urls` 里的地址。只有弱匹配、或弱匹配比强匹配走得更远时
记为未确定；参照读不到时写“参照不可用”，从不写“无漏报”。参照源不计入运行的订阅源计数和外部接口。

规则只在 `console_views.py` 写一次：预算总是运行冻结时的值；运行停止原因的判定顺序；期刊类型与
存档里的类型同一规则；待核对计数与最近投递使用监控快照的同一谓词和查询（`monitoring_status`），排队与进行中使用部署 gate 的同一谓词（与 Fleet 的“排队”“进行中”相同）；配置状态使用
`monitoring_api.config_status` 的同一读取和 Fleet 的同一判定。上线前没有记录的字段（模型调用的时间、目的、Router 请求，订阅源
计数，搜集的尝试打开数和候选池的丢弃记录）保持缺省，界面写「上线前未记录」，不显示为 0。

## 测试与 fixture

- `tests/support/console_world.py` 用引擎自己的建表和固定时间写出一个合成世界（10-27 已投递、10-28 选题超出冻结预算后
  无可发布内容、修订、样张，以及一份存档可能有的全部状态），没有任何生产数据。
- `contracts/newsletter-ui-v1/fixtures/` 是读接口对这个世界的 golden 回答。`bazel test //newsletter/tests:console_test`
  校验，fixture 重写只用于有意的合同更新；`proto/test/newsletter-ui.test.ts` 用 TypeScript 编解码器逐字节往返。
- `test_console_access.py`、`test_console_read.py`、`test_console_readonly.py`、`test_console_listener.py`、
  `test_console_views.py`、`test_console_api_surface.py`、`test_console_contract.py` 覆盖身份、读取规则、只读、监听生命周期、
  纯规则、路由和字节；镜像 smoke 检查烘焙的策略，并确认无登录请求被拒绝、引擎路由不在控制台端口上。
