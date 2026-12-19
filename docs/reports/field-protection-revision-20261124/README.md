# 字段级保护与独立重审最终交付

最终安装版本：2.4.0+codex.20261124.6。
Runtime：2.4.0:84f62ef757f0cffa0fc6df5aa99501f8bea9aa75d2fc6b6d966489f59ca0453a。

## 实现

新普通document/transaction准备对可安全支持的幂等set/unset自动推导writePaths/guardPaths和数组位置/唯一性，绑定_id、原filter、所属集团（存在时）、URL项id/_id/type/source、UUID及连接配置。字段范围进入protectionHash和planHash。新prepare/commit/rollback不再用无关元数据、统计、税务等全份文档变化当作字段冲突；回滚只恢复实际写入叶子。未知数值BSON宽度、任意复杂谓词、非幂等/结构性更新仍严格保护，不能自由移除guard。旧计划与旧审批不重解释。特殊Double的fallback保留NaN/Infinity类型，防止与null混淆。

prepare_field_revision以旧riskPlanId创建独立新审核，不继承批准、不延长原expiry、不改旧reserved。原不可变效果被自动提取为标量叶子补丁；原filters与必要身份不允许变化。新原生所有者批准后，正常continue_execution先永久关闭原mutation和所有旧候选的受管理调度，写入并独立读回退休控制，再发布/放行唯一新child。原unknown、旧审批/期限/保留身份、所有旧记录与谱系完整保留。晚到旧候选不得重新放行，新unknown不得自动重派；下一次必须显式新revision和独立批准。没有宣称全局终止旧已派发helper。

## 业务顺序

1. 当前过期reserved案例：remote_debug_mongodb_disposition，原instanceId=default、database=yenneferbak，mode=prepare_field_revision，riskPlanId=73503896f207c0180e6192c08b12b307895cc92c9c0755a38bdb3ce9c3f10621。不要传旧reviewHash或自由替代请求。
2. inspect_execution_risk读取返回的新ID；独立工作台执行风险阶段核对新字段范围、忽略的无关差异、旧候选/旧审核、当前精确字段前像及UUID，输入本次专用确认句并完成新鲜原生OS所有者验证。旧批准不能代替。
3. continue_execution只传新riskPlanId/reviewHash，完成退休及读回并建立唯一新child；再单独确认正常execute的child mutationId/planHash。已知新child提交支持字段级回滚，保留后来无关变化。
4. 没有旧审核的首次字段替代用prepare_field_replacement_risk+原intentId；若最新审核再次过期/保留需重新审阅，以最新riskPlanId再次prepare_field_revision，仍须新独立批准。真实相关guard变化会拒绝，不是任意重试开关。

详见[操作文档](../../field-protection-revision.md)，已同步分发skill和桌面记录。

## 准确验证统计

- 源码/回归132/132通过，另补充unset专项1/1通过，合计133个源码测试。日志分别保存，不重复累计已重跑用例。
- 公开MCP7/7通过，覆盖独立工作台批准、旧保留独立revision、原/旧候选退休、字段替代提交回滚，以及正常公开prepare_transaction/execute/rollback。
- Runtime4/4通过。
- 真实隔离MongoDB4.2.24+Node12.22.12+driver3.7.4验收1/1通过：ObjectId/BSON身份、NaN与null类型变化拒绝、第二文档保护失败时第一写入真实事务回滚、新审核/退休读回、后续无关变化保留和字段级回滚。专用internal网络，无对外端口，未连接生产；本次创建的容器和网络已清理。
- 安装目录MCP、bundled Manager/隐私worker及bundled固定helper（仅SSH/数据库由隔离替身提供）端到端1/1通过，包含新审核及正常公开准备/提交/回滚，未只替换内部函数冒充安装版。
- 浏览器1/1通过，核对字段范围、忽略差异、旧审批不沿用、专用确认句、原生验证、批准无业务写入和刷新恢复。截图output/field-revision-risk-browser。
- 104安装文件与源码一致，26runtime产物哈希一致，安装环境7/7通过。

最终无未解决的验证失败。新增真实BSON测试最初漏写数组项ID guard，被正确拒绝；补齐测试请求guard后真实验收通过，没有降低生产校验。

## 安装与重载

曾观察到.5缓存目录的runtimeId仍为.4哈希，不能把目录存在当验收；最终使用独立.6正常安装，逐文件和hash验证，旧程序保留。

本维护只完成安装，没有执行真实MCP/Manager/worker重启或生产能力加载验证。业务会话需核对并加载最终.6三者；不匹配上述runtimeId才在安全空闲窗口正常重载，不要反复重启旧版。未操作真实保护SQLite、解码refs、改写旧审批/期限、准备/消费/执行生产计划、重做Short_Url或部署业务前后端。
