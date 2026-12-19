# 字段级保护与过期保留计划的独立重新审核

最终版本：2.4.0+codex.20261124.6。旧完整文档审批不自动升级；旧审批和期限不延长。

## 当前业务会话的顺序

1. 加载最终版MCP、Manager与worker，核实capabilities包含fieldRevisionMode=prepare_field_revision。原业务上下文、实例和数据库不变。
2. 对已有过期reserved审核，使用remote_debug_mongodb_disposition，传原instanceId、database、mode=prepare_field_revision、riskPlanId=旧审核ID。例如本案使用73503896f207c0180e6192c08b12b307895cc92c9c0755a38bdb3ce9c3f10621。不传旧reviewHash、confirmation、当前值、自由写入提案或自编actor。对于没有前一风险审核的未知普通执行，首次使用mode=prepare_field_replacement_risk并传原intentId。
3. inspect_execution_risk读取新ID。独立管理员工作台的执行风险阶段显示“字段级终止并替代：新独立审核，旧审批不沿用”，核对写入路径、必要guard路径、集合UUID、原与旧候选、旧审核状态/期限、忽略的无关差异（不会覆盖）、实际新请求、剩余迟到风险及新期限。
4. 输入本次专用确认句并完成新鲜原生OS所有者验证。新reviewHash及新批准独立生成，不转换旧批准。聊天、MCP及Manager token都不能批准。
5. continue_execution传新riskPlanId/reviewHash。固定helper先永久关闭原mutation和所有旧候选的后续受管理调度，保存控制记录和唯一新child；Manager独立读回并匹配所有目标回执后才放行。inspect/observe可读取新计划，旧记录仍保留原unknown/reserved/审批/expiry。正常业务execute仍需对新child mutationId/planHash另行确认。
6. 若新审核也过期或尚未完成而需重新审核，对“最新审核ID”再次显式prepare_field_revision；必须再走独立原生审核。不能改旧reserved状态、清锁、换身份直接prepare_transaction或复用旧确认。新unknown不会自动重派，只有新的显式人工revision能关闭其未来调度并接受未知风险。

## 字段保护

新普通prepare会自动从原不可变请求推导可安全字段化的set/unset计划：绑定writePaths、原filter的所有必要guard、所属集团（存在时）、目标_id、URL项id/_id/type/source及必要数组位置/唯一性、集合UUID与连接配置。保护范围进入planHash及protectionHash。数组目标重排、重复目标身份、相关类型/值或UUID变化仍拒绝；追加不影响目标身份的其他项可保留。旧plan不重新解释。

原整段对象/数组set会根据历史前像提取“原本改变的标量叶子”，新请求仅写这些叶子，不覆盖当前整份Restaurant或urls。相关旧URL、归属及身份guard变化会拒绝；不接受调用者自由去掉guard或增加业务效果。任意predicate、结构增删、非幂等操作或不能忠实保留的BSON保护类型继续严格保护；新字段审核会明确拒绝不支持的scope。旧驱动将有限BSON数字类型提升成普通JS数字时，不把不可验证的数字宽度当成已绑定类型。NaN/Infinity的fallback编码保留Double标记，防止与null混淆。

支持的字段计划在prepare→approve→continue→execute→rollback各阶段，只比较受保护投影，无关元数据、统计、税务等变化不阻断。MongoDB事务内重新核对投影，提交前再次核对UUID/退休控制。回滚仅恢复本计划写入叶子，并校验这些字段及业务/数组身份的已知后像，保留后来无关变化。事务仍为全事务原子性，混合安全字段与严格操作会显示各操作保护方式。

## 退休与未知历史

not_observed从不证明未派发。新审核明确接受旧原执行及旧候选可能在途、迟到和重复风险；远端managed-retirement记录只是永久关闭受管理调度，不是业务执行回执或全局进程终止证明。新控制与完整旧谱系保留，旧原/旧候选调度不与新候选并行放行；已派发的不识别新控制的旧代码仍有残余风险，工作台和确认句明确告知。旧原/旧候选若出现已知提交，新的受控执行会停止。

新审核15分钟有效，沿新版本协议单次批准/消费，丢回复恢复同一保留身份。保留的旧记录不改写；每次revision均有独立记录、审计和双向目标控制。远端已有旧控制时必须属于已知谱系，否则拒绝。不存在伪造旧未执行证明、强行补写旧业务receipt或清锁。

## 安装与验证边界

最终版为.6，须更新MCP、Manager、worker才生效；仅缓存目录存在或只换MCP不足以验收。本维护没有重启真实服务，没有准备/批准/消费/执行任何生产计划，没有重做Short_Url，未部署业务前后端代码。
