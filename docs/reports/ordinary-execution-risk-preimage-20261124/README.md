# 普通执行审核误报存储不可用的修复

版本：2.4.0+codex.20261124.2。

## 已核实根因

用户报告的 operationId bf58d77c-e733-48ca-9939-bf6c7925ef18 在本地 default 审计中记录 worker 工具 mongodb-mutation-execution_risk_review、ok=false、errorCode=MONGODB_MUTATION_CONFLICT、errorPhase=execution_risk_review。只读取了这些有限元数据，没有读取或解密真实隐私数据库、opaque 引用、凭据或业务文档。

1. Manager 的私有存储 HTTP 入口将非 BUSINESS_* 远端错误统归为 BUSINESS_STORAGE_UNAVAILABLE；因此用户看到的“存储问题”实际来自远端前像冲突，并非已证实的 SQLite/密钥损坏。
2. 新增普通审核错误地沿用了导入专用有序 JSON 摘要比较完整前像，普通提交则按身份及规范化值比较。本地隔离旧 planned 两文档事务证明：仅字段顺序变化就能触发旧实现冲突。现已统一到普通提交语义。原 manifest、请求、hash、未知状态及独立批准边界不变。
3. 此修复没有读取生产当前值，不能据此断言此次生产差异只有字段顺序。真实值、类型、数组顺序、ID 变化仍拒绝并返回 BUSINESS_EXECUTION_RISK_PREIMAGE_CHANGED，不会建立 riskPlanId。原会话需在加载新版后核实同一保护意图。

## 验证边界

仅本地隔离 VM MongoDB/SSH 与原生验证替身；MCP、HTTP Manager、worker、独立工作台接线真实运行。未准备、批准、消费、执行任何生产意图，未重启真实服务。

测试日志随本报告保存：文档/执行风险 27 项、MCP 5 项（含完整两文档 planned 事务、顺序兼容、真实漂移的明确公开错误、提交和回滚）、普通文档/数组/导入/runtime 49 项。最终结果以附带 TAP 日志为准。

## 分发安装

2.4.0+codex.20261124.2 已通过正常插件安装入口安装并保持启用。104 个安装文件与源码一致，26 个 runtime 产物哈希通过，安装入口环境检查 7/7 通过。旧版本程序已备份并保留。没有执行真实 Manager/worker 重启；需在业务安全空闲窗口加载新版 Manager/worker 与 MCP，才会使用修复逻辑。

安装版隔离验收 2/2 通过：使用安装目录的 MCP、bundled Manager 和 bundled privacy worker，保持相同事务断言；SSH/MongoDB 仍为隔离固定 helper 替身。验证 planned 旧事务、字段顺序兼容、成功登记/回滚以及真实值漂移公开拒绝。没有启动真实实例。
