# 普通 MongoDB 执行结果未知：人工核实重试

2026-11-24，分发版本 2.4.0+codex.20261124.1。

普通 document / transaction 的 mutations/execute 意图保持 uncertain 时，可以独立批准一个关联接续计划。复用独立管理员工作台及新鲜原生 OS 所有者验证，不要求导入替代谱系。索引、集合创建、批量与导入不能借此普通入口扩权。

## 业务会话用法

1. 先用 remote_debug_mongodb_recover_operation 的 inspect/reconcile 查看原意图。机器证据不足仍保持 unknown；planned、数据未变化、无回执均不证明未执行。
2. 调用 remote_debug_mongodb_disposition，传原 instanceId、database、mode=prepare_document_execution_risk、intentId。不传 import 的 riskPlanId、actor 或自制回执。
3. 使用返回的 riskPlanId 调用 mode=inspect_execution_risk。独立管理员在工作台“未知任务风险处置 → 执行结果未知（独立批准）”加载该 ID，核对原意图/执行操作、原 mutationId/planHash、未知历史、精确请求/前像、当前集合 UUID、唯一新计划、到期时间及迟到/重复/部分成功风险。按页面原文输入确认句，完成原生所有者验证。聊天确认、Manager token 和 MCP 不能批准。**批准风险不执行业务写入。**
4. 人工批准后调用 mode=continue_execution，传同一 riskPlanId 和 reviewHash。只准备一个关联子计划；重启/丢回复后仍恢复相同子计划，不能换身份或清锁。
5. 检查子计划的 mutationId/planHash、目标和范围，再取得独立业务确认，使用普通 remote_debug_mongodb_execute_mutation。已知提交的子计划可通过原有精确后像保护回滚；原未知计划不授予回滚所有权。子计划再次未知不能自动再建接续。

## 绑定与保护

- 原不可变请求、BSON 表达及顺序、文档/事务前像必须一致。当前前像不同会阻止核实准备，不提供任意修改提案入口。每个目标集合绑定当前可观察 UUID，执行时再次检查 UUID 和原有精确前像。
- 计划固定 15 分钟有效；工作台原有 5 分钟审阅会话和 60 秒原生验证新鲜度保持生效。过期审核需重新核对同一原意图；远端已持久保留的唯一子计划仅允许幂等完成发布。
- 本机关闭原 mutation 后续受管理写入；远端在原 mutation 目录先持久写入 execution-continuation 控制记录，再发布子计划。保留原 manifest、所有回执、未知意图及审计，绝不伪造历史执行证据。
- 并发消费最多发布一个子计划；另一调用可能返回 busy，随后只恢复同一保留结果。新 helper 在写入前和提交前检查关联保护，原执行迟到提交观测会关闭子计划调度。已经派发的旧 helper 仍可能迟到提交，这属于人工接受的剩余风险，不宣称全局撤销凭证或绝对阻止历史提交。
- 普通分支复用内部 worker-only execution-review/execution-continue 固定路由；Manager 不公开代理，隐私上下文不接收用户提供的 proposal、binding 或批准 actor。

## 构建与安装

源码在 agent/ 与 plugins/remote-debug-agent/，使用 npm run build:runtime --prefix agent 构建。分发目录为 plugins/remote-debug-agent/，runtime-manifest.json 记录产物哈希。按仓库 scripts/install.ps1 安装后重新加载插件，运行中的 Manager/worker 需要在业务空闲并获授权后更新到新 runtime；旧进程不会因磁盘文件更新自动获得能力。

本任务只准备可安装源码和 runtime，未修改安装缓存，未重启真实服务，未审批、消费或执行生产意图。

## 2026-11-24.2 审核前像比较与错误分类修复

普通文档和事务的前像比较改为按文档身份和规范化类型值核对，与普通提交保护规则一致；对象字段顺序、查询返回文档顺序不同不会单独造成冲突。数组顺序、类型、值和文档身份的变化仍会阻断，原请求和原计划不变。导入的有序字节约束不变。

BUSINESS_EXECUTION_RISK_PREIMAGE_CHANGED 表示远端当前文档与原前像不符，不表示本地存储损坏；不会创建风险计划或允许重试业务写入。不要清锁、换身份或改写原前像绕过此拒绝。此前某次 BUSINESS_STORAGE_UNAVAILABLE 实为远端 MONGODB_MUTATION_CONFLICT；新版为固定安全分类并使用固定提示，不泄露原文档或驱动错误。实际生产冲突是否只有字段顺序差异，须原会话加载新版后沿同一意图核实，本次没有重新读取生产文档或执行真实准备。
