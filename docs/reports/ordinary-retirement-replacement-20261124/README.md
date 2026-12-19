# 普通执行未知：独立终止并替代交付

版本 2.4.0+codex.20261124.3；策略 human-ordinary-retire-replace-v1。

新增 prepare_document_replacement_risk，只接受原实例/数据库/intentId，不接受自由新写入提案。独立管理员读取字段级差异、原业务请求、精确派生标量补丁、当前前像/集合UUID并完成专用确认句与新鲜原生所有者验证，才能结束原未来受管理调度并授权唯一关联子计划准备。正常execute仍需另行确认。严格接续入口保持独立。

原不确定operation永远保留；批准只把受管理task标为retired_unknown/active=false，并保留审计和保护。远端先持久保存原mutation退休/子计划谱系控制，再发布子计划；Manager通过固定内部只读路由读回，核对业务身份/退休回执，成功后才放行子计划。每次HTTP调用的operationId/耗时等元数据不作为退休回执比较对象。没有全局终止旧在途helper的声明。

原whole-container赋值按历史效果提取本来改变的叶子，避免覆盖当前无关字段。结构增删、非set/unset更新、业务guard变化、目标ID或数组非效果内容变化均明确拒绝。独立页面显示写入字段当前差异，绝不静默重置；原请求之外的字段不能由调用者加入。子计划再次未知不能再替代。迟到原提交关闭子计划调度，已知子提交保留当前前像的受保护回滚。

验证：91项源码/接线测试通过（既有普通/执行风险27，新增退休替代9，公开MCP6，文档/数组/导入/runtime49）。浏览器验证专用“终止并替代”标签、字段差异、永久受管理终止说明、错误阶段确认句拒绝、原生验证、批准不写库及刷新恢复。截图在output/document-replacement-risk-browser。MongoDB、SSH和原生验证为隔离替身，浏览器/MCP/HTTP/Manager/worker真实本地运行，不连接生产。

已构建并安装启用本地.3插件，104文件一致、26项runtime哈希通过，旧程序保留；安装版隔离验收日志另附。未重启真实Manager/worker，未准备/批准/消费/执行default生产意图，未重做Short_Url。原会话须在安全空闲窗口加载新MCP、Manager与worker后，以原intent进入独立审核。

详见[业务流程](../../ordinary-retirement-replacement.md)。本报告不是生产风险批准。

安装目录的MCP、bundled Manager、bundled隐私worker隔离完整两文档终止替代/提交/回滚验收1/1通过；环境检查7/7通过。未调用真实实例生命周期接口。
