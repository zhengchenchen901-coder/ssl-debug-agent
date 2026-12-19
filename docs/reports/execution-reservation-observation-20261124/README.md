# 保留执行冲突诊断与只读观察（.20261124.4）

有限本地审计确认 operationId=3715dad3-3dc6-463c-aedd-66413fa98377 在2026-11-24 07:50:02 UTC由worker的mongodb-mutation-execution_risk_continue返回MONGODB_EXECUTION_REVIEW_CONFLICT（mongodb-mutation / execution_risk_continue）。不是Manager退休读回比较报错。该粗分类本身不能证明真实值变化，也不能证明退休记录或child存在/不存在。本任务没有读取生产业务文档、解码引用、打开真实受保护SQLite，未调用该风险计划的prepare/continue/execute/审批。

## 隔离复现与修复

.3重新读取当前前像并重新计算整个有序JSON proposal。即便值和类型完全相同，仅对象字段/查询返回顺序不同也会改变派生childID和摘要。已隔离复现；这不等于已证明生产此冲突就是该原因。

.4由Manager从受保护记录获取原已批准proposal。固定helper先核实其原始digest/binding/planHash；当前精确类型值、UUID、原效果与源配置均相同的serialization_only情况，只使用原批准字节。原child ID/planHash/proposalDigest/reviewHash/approval/expiry不重算、不改写。真实漂移返回BUSINESS_EXECUTION_RISK_SNAPSHOT_CHANGED并继续保护。导入和严格接续策略不变。

## 支持的无副作用核实方法

原业务会话加载.4 MCP、Manager、worker后，remote_debug_mongodb_disposition传原instanceId/database、mode=observe_execution和原riskPlanId。无需reviewHash或确认句，不接受调用者快照。入口只读：不保留、不消费、不发布、不续期、不修改本地保护状态，也不登记准备成功。

comparison分类：exact_bytes、serialization_only、current_values_changed、collection_identity_changed、source_changed、original_facts_changed、observation_unavailable（后者可带有限remoteCode）。retirement/child为not_observed、exact_record_observed/exact_plan_observed或conflict。not_observed不能当成未派发证明。此方法可确认是否观察到原精确退休控制与已固定child，无须重试continue。

若原期限已过且远端无正向持久保留，不允许发布新的退休控制/child；本地reserved不是豁免。已有原精确持久保留仅可完成同一发布，原业务/回滚期限不延长。即使修复序列化也不恢复过期授权。对于真实漂移或无法观察的状态，不清锁、不变更身份或审批记录。

## 验证及分发

91项源码/接线检查通过：既有回归72，退休替代9，只读观察5，公开MCP1，runtime4。部分TAP包含重复测试，不重复计数。覆盖真实值/UUID拒绝、序列化兼容保留原child、审批/期限不变、过期无远端控制拒绝、过期已保留恢复原字节、缺child观察不发布、越权/自编快照拒绝。MongoDB/SSH/原生身份均为隔离替身。

正常更新本地插件.4，旧程序保留；不重启真实服务。原会话必须核实新MCP/Manager/worker的runtime加载后再只读观察。本报告不批准生产消费或写入。

安装版MCP+bundled Manager+bundled隐私worker隔离观察/同身份继续/提交/回滚验收1/1通过；104安装文件一致，26项runtime哈希及7项环境检查通过。旧版本程序保留，未执行真实服务重启。
