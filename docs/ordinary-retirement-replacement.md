# 普通执行未知：人工终止并替代

分发版本 2.4.0+codex.20261124.3，策略 human-ordinary-retire-replace-v1。

## 业务会话用法

1. 保持原意图及原实例/数据库不变。严格接续仍使用 prepare_document_execution_risk。真实前像已变化时，独立调用 remote_debug_mongodb_disposition 的 mode=prepare_document_replacement_risk，只传原 instanceId、database、intentId；不传自由替代提案。
2. inspect_execution_risk 读取返回的 riskPlanId。独立管理员工作台选择“执行结果未知（严格接续 / 终止并替代）”，加载该ID；页面明确显示“终止并替代”、原执行身份、当前字段差异、原请求、精确派生新计划、当前前像和UUID、到期时间及残余风险。
3. 输入本计划专用确认句并完成新鲜原生OS所有者验证。批准会永久结束旧任务后续受管理的本机调度；历史仍unknown，不证明未执行或已回滚，不保证旧在途helper全局终止。聊天、MCP、Manager token都不能批准。
4. continue_execution 传同一riskPlanId/reviewHash；只建立唯一关联子计划。远端先保存退休控制记录，再发布子计划，Manager通过独立固定只读路由读回退休/子计划核实。读回失败时子计划保持不可调度，重复调用只能恢复同一保留身份，不能换identity、清锁或建立普通新事务绕过。
5. 检查子计划的精确请求、mutationId/planHash后，另行确认正常execute。已知子计划提交可按精确后像保护回滚到本次审核的当前前像。未知原计划不获得回滚所有权；未知子计划不能再派生替代计划。

## 写入范围

只支持原文档的set/unset业务效果，原操作数量、集合、ID和过滤保护条件不能自由更换。原先设置整个对象/数组时，按历史前像提取原本发生变化的标量叶子，仅写这些叶子，保留当前无关字段。原更新中的非幂等操作、结构增删、不能确定的数组身份变化及业务保护条件变化明确拒绝。字段差异仅在独立人工页面展示，MCP常规返回不泄漏完整业务文档。原请求、历史执行状态、journal、审计和保护记录完整保留。

审核15分钟有效；到期未保留的计划需重新审阅。已持久保留身份可幂等完成同一发布。并发只有一个退休/子计划；迟到原提交观测关闭子计划调度，提交前再次检查原控制记录和集合UUID。旧已派发代码仍可能迟到提交，属于人明确接受的剩余风险。

## 更新与重载

正常安装本地插件后，需要在安全空闲窗口加载新MCP、Manager和worker。单纯安装或只换MCP不会更新旧worker内的固定helper。本维护任务不重启真实服务、不准备或消费生产风险、不重做已成功Short_Url。

## .20261124.4：保留计划的只读观察

同一原实例、数据库和riskPlanId调用mode=observe_execution，无需confirmation或reviewHash，不接受自编快照。Manager读取原加密审核快照，固定helper只读观察退休控制和已固定child，并核对当前事实。返回comparison区分exact_bytes、serialization_only、current_values_changed、collection_identity_changed、source_changed、original_facts_changed或observation_unavailable；后者附有限remoteCode。retirement/child分别表示not_observed、精确匹配或conflict。缺记录不证明未派发，reserved也不证明已写远端控制。

此入口不会消费、发布、延长期限或改审批状态。真实漂移继续阻断；仅对象遍历/查询返回顺序差异时，继续使用原批准快照原字节，而非重新生成child身份。原child/hash/proposalDigest/reviewHash/审批/expiry均不变。过期且缺远端正向持久保留证据时不能新建控制或child；已持久保留的唯一child可以幂等完成原发布，但不延长其业务/回滚期限。
