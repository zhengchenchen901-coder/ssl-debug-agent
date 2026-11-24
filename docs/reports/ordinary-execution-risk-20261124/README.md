# 普通执行未知风险接续变更记录（2026-11-24）

- 分发版本：2.4.0+codex.20261124.1
- runtimeId：2.4.0:f1a14b43e2a70c3deb5315f08ec4eb589967fd49325d9efdc5637d6b28420e59
- 已核对 26 个 runtime 产物 SHA-256；三个 bundle 语法检查通过。
- 新增普通入口 prepare_document_execution_risk，复用独立管理员及原生验证。未知历史、不可变效果、当前精确前像/UUID、单次批准/保留/恢复、原保护记录、回滚和审计贯通。MCP 不能批准或自带证明。
- 修正普通接续成功结果被导入专用回执规则阻止登记的问题；普通接续仍由 Manager 向 worker 读取精确终态证据，不能使用调用者自报结果。
- 完整用法见 [操作说明](../../ordinary-execution-risk.md)。

## 验证

共 113 项测试通过（不同文件的独立测试计数，重复运行不重复计数）：普通执行 7、既有执行风险 17、真实公开 MCP/Manager/worker 接线 3、文档/处置/隐私回归 25、导入/批量回归 57、runtime-support 4。

浏览器通过普通执行风险独立工作台：范围/前置条件显示、错误阶段确认句拒绝、原生验证调用、批准不写库、刷新后保留批准。截图位于 output/document-execution-risk-browser/。

MongoDB、SSH、原生身份验证均使用明确隔离替身；浏览器和 MCP/HTTP/Manager/worker 是真实本地接线。未连接生产。Windows 夹具对 Linux 目录 fsync 使用模型，文件 fsync 和进程中断保持实际执行；不把该结果当成真实 Linux 目录耐久性验收。最初未适配时的 SIGKILL/目录句柄失败已通过测试夹具适配，最终完整 17 项通过。

## 安装状态

可安装目录 plugins/remote-debug-agent/；打包文件位于 output/remote-debug-agent-2.4.0+codex.20261124.1.zip。尚未安装到缓存，也未重启真实 Manager/worker。安装后须重新加载插件，并在获准的空闲窗口更新运行中的服务；旧进程不会自动获得新能力。未审批、消费或执行原生产意图，未重做已修复短链。

仓库原已有的版本元数据改动保留后，本次将分发版本更新为新日期版本；没有重置无关文件。

## 后续本地安装（2026-11-24）

用户授权“更新本地插件”后，通过 codex plugin add remote-debug-agent@remote-debug-local 安装并保持启用 2.4.0+codex.20261124.1。104 个文件与源码逐一一致，26 个 runtime 产物哈希通过，安装入口环境检查 7/7 通过。旧版本程序已备份并保留。原有三个相关 Node 进程 PID 未变化；没有重启 Manager/worker，没有触发生产风险审核或写入。当前会话和运行服务仍需后续重载才能使用新增能力。
