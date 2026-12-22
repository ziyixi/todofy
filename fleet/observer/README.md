Observer 在 `platform/src/personal_cloud/observer/`，随平台镜像发布。
`platform-observer` k3s CronJob 每五分钟使用只读 projected ServiceAccount 与独立状态 PVC 发送签名报告。
宿主只读挂载系统 bus socket、meminfo、PID 1 的 `net/dev`（宿主网络命名空间）以及 `/usr/lib/os-release`、`/var/lib/rancher/k3s`
（仅作 statvfs 目标，不列出、不读取）和平台 connector 的二进制文件（只算 SHA-256，不执行）；采集四个固定 systemd unit
元数据与节点数值，权限边界见 `platform/systemd/README.md`。
宿主组件（`host_components`）把节点的 kubelet 版本和 connector 二进制与镜像里烤入的 `platform/versions.json` 比：
k3s 低于钉住的版本、connector 不是钉住的那个构建即 `outdated`，读不到为 `unknown`，只报状态，不报路径或版本列表；
镜像不带该文件时整段省略。
主机收敛（`host_converge`，`platform/src/personal_cloud/observer/host_converge.py`）只读挂载
`/var/lib/personal-cloud/host-converge`（`DirectoryOrCreate`），只读其中 `status/` 的协议标记、agent 状态、启用记录与启用被拒记录，
不跟随符号链接、不超过合同上限，从不读 `request/`、`state/`，也不发送 `root_nonce`
（[host-converge-v1](../../contracts/host-converge-v1/README.md)）。
节点数值（`platform/src/personal_cloud/observer/metrics.py`）只含数字：累计 CPU 时间、负载、内存与 swap、文件系统、
物理网卡合计字节数（不发送网卡名）、boot ID 与 uptime，以及按声明别名汇总的 CPU 与内存
（metrics.k8s.io，最多 16 个）。读不到的部分直接省略，不猜测为零。

Deployment、CronJob 与 Pod 模板上的 `fleet.ziyixi.science/workload` 标签由部署声明生成，`app.kubernetes.io/part-of`
标签写所属应用的 app.toml id。观察器跨命名空间读取带标签的 Deployment、CronJob、当前 Pod 和 Pod metrics，新增工作负载
不需要再改 Fleet 的列表。独立就绪清单保留无 Pod 的 Deployment；CronJob 只报告最近一次按计划运行的结果（状态与时间，
不含计划表达式），若上次计划运行失败后有带同一工作负载标签的 `Succeeded` Pod 在该次计划时间（及任何更晚失败 Pod）之后完成
（例如发布或手动 `create job --from=cronjob/...` 恢复成功），观察器将其视为已恢复并在状态目录的 `cronjob-success.json`
记住该完成时间，直到下一次计划运行或 Kubernetes 自身记录更晚的 `lastSuccessfulTime`；读不到 CronJob 时清单记为截断；运行中的 CronJob Pod 另参与资源曲线。某行的当前 Pod 有容器在等镜像
（`ErrImagePull`、`ImagePullBackOff`）时，该行带 `image_pull_failed: true`，不报原因文字。上次运行失败的 CronJob 行
另读该别名在上次成功之后最新的失败 Pod，带 `last_failure`（`oom_killed` 内存上限、`deadline_exceeded` 超时、`evicted`
被驱逐、`error` 其他非零退出）和容器退出码 `last_exit_code`，不报终止消息或日志；失败 Pod 已被清掉或读不到时不带。
已结束、删除中的 Pod 不参与当前值。清单读取失败、分页不完整或别名冲突保持未知，
不与发布版本核验混用。就绪探针未声明时明确显示；Kubernetes Ready 不代表外部入口或业务成功。

只读发现权限的唯一来源在 `platform/k3s/observer-discovery`。正常 main 发布先通过受控 Actions 核对并应用它，
VPS 发布等待该步骤与 Fleet 消费端成功后再更新观察器。身份没有 Secret、日志、exec 或修改资源的权限。
内存可用量是 MemAvailable 加上 ZFS ARC 高于 `c_min` 的部分（与 htop、btop 同一规则：内核在内存压力下回收它，
MemAvailable 却不计入），不超过总量；ARC 统计是内核全局、所有用户可读的 `/proc/spl/kstat/zfs/arcstats`，无需挂载。
非 ZFS 主机或该文件读不到、格式不对时只用 MemAvailable。心跳的内存百分比用同一读数，`memory_high` 与资源曲线一致。
心跳的磁盘百分比 `disk_used_percent`（Home 的“磁盘使用率”）取系统盘与 k3s 数据盘中较满的一个，不含观察器自己的小卷：
那个卷在 ZFS 上是单独的数据集，几乎总是 0%。
k3s/节点离线时报告停止，Fleet 呈现 stale/missing；没有宿主 binary、用户、timer 或长效 Kubernetes token。
