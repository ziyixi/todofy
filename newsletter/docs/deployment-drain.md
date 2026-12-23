# 停止前的排空合同

Newsletter 使用独立 VPS 进程和自己的 SQLite，模型由统一 Router 执行，镜像是 `ghcr.io/ziyixi/todofy-newsletter`。
由 [Flux](../../platform/flux/README.md) 换 Pod 就是一次停止和一次启动：旧进程先关闭入口、做完手上的事再退出，
新进程启动时自己重新开门。没有别的操作会关这道门，也没有需要人恢复的状态。

## Pod 停止时的排空

K3s 停掉 Newsletter 的 Pod 之前先跑它的 `preStop`：`newsletter admin drain stop --timeout 1680`。它关闭入口，等正在跑的
step、投递和写入结束后才返回，进程随后收到 SIGTERM。新进程取得独占目录锁、完成启动恢复后重新打开入口，
所以普通重启、换镜像和主机重启都不需要别人来恢复。

- 只剩残留活动（已经没有运行中的 edition、workflow attempt、投递或采集）时最多再等 120 秒，交给新进程的启动恢复。
- 等满 1680 秒，或连续三次读不到状态，就直接退出。之后按下文的取消与恢复规则处理，不会重发或重放。Pod 的宽限期是
  1800 秒，留给进程退出。
- 手工运行 `stop` 会一直关着入口，直到进程重启。

关闭入口在 SQLite 的同一写事务里完成；每个新 HTTP run、发送、Worker step、存档的日志导入和每一批副本在领取或
写入前先登记活动。已登记的活动自然完成并写回原账本，后续 step 暂停。采编 DAG 可能跨多个 step，排空不要求整期跑完：
queued 任务与已冻结输入、原 run/event/request key 保留，重启后按原状态继续。

在途同时看活动账本和实际的 submitting/running 账本：活动、运行中刊期、workflow attempt、采集和邮件 submitting。
扫描、存档的导入和发送、模型等待和本地渲染由外围活动覆盖。`newsletter admin status` 只读业务账本，不含活动，
不能代替它（见[维护说明](maintenance.md)）。

## 取消、未知结果与启动恢复

正常结束但供应商结果为 unknown 的活动已经停止在本机执行，不计入在途；unknown 原账本不改写为成功，也不授权重发。
远端会话关闭失败或超时时，即使普通模型 timeout 已转成业务失败，会话保持 open，活动结束后记为 closing，继续计入在途；
进程内的重试循环每 60 秒对它的会话重发幂等 Close（每次至多 30 秒），Router 确认后登记关闭并删除该活动。
会话最长活 840 秒，到期后 Router 总能确认。

被取消的活动（cancelled、SystemExit 等中断，或清理本身被取消）持久记为 uncertain，不能被 Worker 的异常处理正常返回抹掉，
继续计入在途。只有服务取得独占目录锁、确认旧进程已经退出后，启动恢复才把残留活动记为 interrupted
（closing 活动在会话确认关闭后直接删除），并由原恢复逻辑保存供应商 unknown。会话仍 open 的 interrupted 活动继续计入在途，
等 Close 得到确认。这避免取消 `to_thread` 等操作后误称后台工作已结束。interrupted 活动计入 unknown，可以与新任务并存，
不因升级消失或变成成功。

## 私有机器 HTTP 接口

`POST /internal/deployment/drain`，无 body，只供上面的 `stop` 使用：关闭入口，或在已经关闭时返回当前计数。
沿用 `NEWSLETTER_SEND_TOKEN` Bearer 身份，editor token 无此权限（401）。不新增公共入口。
回答是 `version:1`，含 `request_key`、`state`（`draining`）、`busy`、`inflight`、`unknown`、`queued`，
不含邮件正文、提示词、模型输出、供应商响应或登录信息。

入口关闭期间，新的业务 run 和 send 得到 503 `deployment_draining`，`Retry-After` 30 秒；同键重复也拒绝，重启后返回原回执。
业务查询、预览和健康检查仍可用：`/healthz` 200 表示进程健康，不代表入口开着。

客户端默认访问本机 `http://127.0.0.1:8080`（`NEWSLETTER_SERVICE_URL` 可改；容器私网可用 `http://newsletter:8080`，其它主机必须
HTTPS），不跟随重定向，不继承代理，响应上限 64 KiB，并严格核对字段、非负整数计数以及 busy 与 inflight 一致。

唯一的 owner 例外是[控制台](console.md)的只读监听（`NEWSLETTER_CONSOLE_PORT`）：它不接受这些 token，不取
`service.lock`/`store.lock`，不登记 `deployment_activities`，也不受入口影响；它只读 SQLite 快照，所以排空期间照常回答，
Pod 重建期间暂不可用。

## 远端模型活动

`deployment_model_contexts` 在发送 Create 前保存调用方选择的会话 ID、所属活动和稳定 Close request ID，不保存提示词或结果。
正常退出只有在 Router 返回 `closed` 或 `expired` 后才登记关闭。

独占本地目录只证明旧 Newsletter 进程已停止。Worker 领取任何工作之前先对未确认的远端会话执行一次幂等 Close（至多 30 秒），
没有确认的由重试循环继续，期间计入在途。Router 或它背后的网关不可用时引擎照常启动：已就绪的刊期仍能发送，
控制台仍能打开。不重放模型调用，不重发业务。Router 对未知会话写关闭墓碑，以阻止响应丢失后的晚到 Create。

## 本地验证边界

`tests/test_deployment_drain.py` 使用合成 SQLite、mock editor/mail 与 HTTP transport，覆盖关闭与新工作的竞态、排队保留、
当前 step/send 完成、unknown、取消后的在途计数、重启后重新开门、权限、Pod 停止时的等待与超时。
这不证明生产远端模型清理、思源存档、Resend、VPS 升级或真实恢复已经验收。
