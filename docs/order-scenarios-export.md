# 订单场景源端只读导出 v3

## 接入

本机使用 Node 22.18。开发依赖在 agent 目录执行 `npm ci`，按常规流程执行 `npm run build:runtime` 生成仓库内运行包。使用更新后的本机 Manager 和 Worker。CLI 不启动、重载或修改任何实例，不依赖 MCP、AI 或交互会话。已有 Manager 过旧或离线时直接失败。源码方式可在 agent 目录用 `npm start` 启动独立 Manager，需要使用已审核的同一数据目录、实例注册表和常驻服务设置。

CLI 按插件的 resolveDataDir 规则查本机状态和受保护的鉴权文件。独立运行可以通过 REMOTE_DEBUG_DATA_DIR 指定 RDA 数据目录。OD 子进程使用当前账户的默认数据目录，不能从任务传入路径或令牌。Manager 监听 IPv4 回环地址，CLI 先核验健康挑战响应，再向同一端口发出认证请求，禁止重定向。Manager 使用现有 WorkerManager 的实例运行态、配置指纹与认证检查，Worker 使用现有 SSH 调度和 mongo_export 批量资源池。只支持已启用的 default 实例和已启用的自动 MongoDB 连接，生产业务库固定为 yenneferbak。本地测试库为 yennefer，禁止作为生产源库或备用连接。Manager 和 Worker 均核实声明库及数据库许可。订单读范围由固定执行器、独立源端策略和快照内在册清单共同限定。保留现有实例写能力、批量开关和写入白名单，不向执行器传递这些字段。订单集合无需加入写白名单。不得扩展通用权限、绕开指纹或自动切库。

源端必须单独批准。固定文件 `/etc/remote-debug-agent/order-scenarios.json` 由源端运行用户持有，0600、普通文件、无链接、最多 64 KiB，父目录受管理员保护且不在文件读取白名单内。文件由源端管理，不随代码发布。缺失时关闭导出。以下仅列字段定义。

| 字段 | 约束 |
|---|---|
| key | 源端安全随机生成的独立 32 字节密钥，以 64 位小写十六进制编码。不得复用业务凭据或反复生成 |
| profile | 与已批准的 RDA 自动 MongoDB 配置分组完全一致 |
| database | 固定 yenneferbak |
| restaurants | 批准读取的全部成对集合编号数组，1–512 项，五位或八位大写字母数字，不能重复 |
| absent | 保留字段，必须为空数组 |
| retired | 保留字段，必须为空数组 |
| clock | 固定 `wall-iso/date-utc`，仅接受已确认的墙钟字符串与 UTC BSON Date 语义 |
| historicalZones | 以 restaurants 编号为键、经核实全历史适用的 IANA 时区名为值，仅批准的在册成对门店，逐店一项 |
| currency | 只允许 EUR。须确认所有门店和历史期间均符合 |

所有字段必填，不接受额外策略字段。只读取 Restaurant 的 string_id、time_zone，最多在册 512 家，元数据最多 1024 个合法编号。严格匹配 Res_<编号>_Order 和 Res_<编号>_History_Order。在册且两表齐全的编号集合必须与 restaurants 完全相同，新增匹配未经批准、授权店缺表或离册、编号重复、异常命名、视图、UUID 缺失或批内变化均拒收。其余仅历史、仅当前、两表皆无、未在册各类只统计数量，不查索引或内容。忽略已知的 Customer_Order、Restaurant_Coupon_Order、ResServiceOrder、ResServiceOrderLog 及合法门店前缀下的 Booking_Order 及其 History、Log 表、Customer_Order、Order_Log 和 Order_Auto_Coupon_State。其余以 Res 开头含 order 或以 _Order、-Order 结尾的可疑名称按大小写不敏感方式发现，严格校验目标大小写。不能按抽样数量直接生成许可。

## 数据库准入

- 使用已配置分组及 URI，校验声明的库和驱动默认库。读前读后通过 connectionStatus 的 showPrivileges 核验单一认证身份的有效授权。核验 yenneferbak 的 listCollections、Restaurant 和逐目标集合 find、逐订单集合 listIndexes。可识别库级或逐集合授权，其他权限不授予额外采集范围。核验失败、身份改变或缺少必要权限即拒绝。只用固定只读命令，不试写、不建索引、不借用高权限账号。
- 仅支持具备会话的副本集主节点，要求 maxWireVersion 至少 8。用真实 Restaurant 只读聚合作为首条事务命令，核验 snapshot、会话和事务号、autocommit=false，检查后续聚合、事务内 getMore 及成功 abortTransaction。失败清理并退出，禁止降级。管理员另核实服务端版本、FCV、驱动支持范围、事务寿命和快照资源。入口不增加读取集群参数的权限。

## 命令和契约

从 RDA 根目录运行 `node agent/order-scenarios-export.mjs '<单个 JSON 参数>'`。以下是格式示意。只在已授权环境调用，禁止将成功输出重定向到日志。

```json
{"type":"order-scenarios-export","schema":3,"batch":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","after":1767353400000,"through":1767360600000}
```

单次采集前可使用同一 CLI 把 type 改为 order-scenarios-preflight，其余四个字段使用拟采集部署组合与窗口。预检沿用实例、源端策略、范围、时钟、读取权限和资源核验，在只读快照内查询在册门店，核对索引元数据并中止事务。不会聚合订单内容。CLI 成功只返回 ready 和 stores。缺少源端策略时返回 EXPORT_POLICY_MISSING，不能自动创建。预检不能证明历史时间来源、实际订单数据质量或整窗耗时，正式采集仍重复全部准入检查。

只接受这五个字段。batch 是部署组合 SHA-256，时间为 UTC 毫秒整数，左开右闭，上界不超过当前时刻，最长 31 天。专用接口 `POST /mongodb/source-export` 由源码中的固定类型表分派。新增类型须独立实现校验、目标策略、只读执行器和测试。禁止增加调用者提供的查询、投影、脚本、连接或文件参数。通用 Mongo 查询入口和返回上限保持原样。

成功退出码 0，stdout 只有一个 UTF-8 JSON 对象，回显五个请求字段并增加 complete=true、count、scope、stores、rows。stores 只含在册 registered、成对 paired、仅历史 historyOnly、仅当前 currentOnly、两表皆无 missing、未在册编号 orphan、主键回退表数 fallback。旧响应缺字段拒收。count 必须等于行数，scope 绑定 v3、库、分组、币种、时间解释、逐店时区、在册成对策略、排序后的授权及目标集合 UUID。此前的旧范围、绑定 yennefer 的范围摘要和 v2 水位均不得直接续用，须保留原状态并单独评估迁移。每条记录包含 token、created、success=true。token 使用同一独立密钥计算 HMAC-SHA256，消息为固定域 order:v2:yenneferbak: 加小写 ObjectId，输出 64 位小写十六进制，跨窗口及归档稳定。明文标识不出源端。两种行结构互斥。

- 可核对金额的记录增加 input 和 expected。input 包含 fulfillment（pickup、delivery、park）、guest（固定 null）、mode（online、offline）、lines（1）、quantity（1–500）、unitCents（1–1000000）、couponCents（0–1000000）。expected 包含 amountCents（0–100000000）、discountCents（0–1000000）、currency（EUR）、status（字符串 0、1）。金额均为整数分。
- 无法安全表达的记录只增加 unavailable，枚举为 origin、fulfillment、payment、items、adjustments 或 amount。计入完整性与频率，禁止生成候选。

失败退出码 1，stdout 空，stderr 只给固定错误码。

| 错误码 | 处置 |
|---|---|
| EXPORT_INVALID / EXPORT_UNAVAILABLE | 核验 v3 契约、CLI、专用路由和两级服务版本 |
| EXPORT_DENIED / EXPORT_DATABASE | 核验实例、白名单、声明库及连接默认库 |
| EXPORT_INSTANCE_WRITE / EXPORT_PRIVILEGES | 分别核验实例写开关及账号实际最小只读授权 |
| EXPORT_KEY / EXPORT_SCOPE | 核验受保护策略和批准范围，禁止自动重置来源 |
| EXPORT_CLOCK / EXPORT_SNAPSHOT | 分别核验历史时间解释及主节点快照事务 |
| EXPORT_INDEX / EXPORT_BUDGET | 分别核验复合索引及耗时、超时预算 |
| EXPORT_LIMIT / EXPORT_INCOMPLETE | 核验并发、数量、体积和读取完整性 |

Manager 和 Worker 只审计类型、阶段、成功与否、耗时、数量或固定错误码。数据不进入实例记忆、通用输出预览或交付物。

## 业务依据与边界

核对本地 BE master 的 src/constants/status.constant.ts、src/models/order.entity.ts、src/controllers/v3/order-next.controller.ts、src/services/order.service.ts 和 src/constants/tools.constant.ts。按完成状态 4 且未退款或申请退款筛选，即 payment_status 仅 0、1。已确认、已取消、仅付款等不视为完成。BE 的 DT 与 convertDateByTimeZoneName 可能把墙钟写成带 Z 的标准毫秒串。按批准的历史时区用 Intl 计算窗口两侧各扩两天内的逐小时偏移，取最小和最大偏移形成候选墙钟窗口，再逐条按当地日期往返校验，精确裁切到 UTC 左开右闭区间。候选中跳时无解、回拨多解或当前时区不符均拒绝。BSON Date 仅按明确批准的 UTC 瞬时处理。对象标识仅用于排序与去重。当前门店配置不能证明过去的时区，曾换区、来源混写、历史不明或源端时区数据未经核验时不得批准此策略。

仅尝试解释 OD_WEB、Ordelivery。type 0、1、4 分别是配送、自取和到店游玩。payment_type 0、1 是线上、线下，另核对单一支付类型，混合支付不映射。bags.dishs 的 num 和 origin_price 为数量和单价。仅识别单行且商品类型匹配的普通商品或游玩项目。固定金额券取 standard、discount_type 1 和 discount_value，实付取 total_price_with_tax，券优惠取 total_coupon_price。组合、加料、积分、额外费用或其他折扣不推导为普通商品。游客也会被关联顾客，已存订单无法证明创建时登录状态，v3 不提供可试跑身份。

按顺序选用已有的升序前缀 {status:1,payment_status:1,create_time:1,_id:1}、{create_time:1,_id:1} 或单列 {_id:1}，仅限可见、完整、非稀疏、简单排序的索引。按名称指定 hint，不建索引。时间前缀按原值和主键排序，四列前缀额外先按支付状态排序，主键回退按 _id 排序。所有路径先在快照内核对成功记录时间格式和候选总数。单表最多 20 万条、整批 200 万条，多读一条判定超限。四列前缀按成功记录计，其他路径先限制全表行数再筛选，主键回退取数也先限制再过滤。只在有候选时取数，每页 128 行，最多候选数加一。验证顺序、数量及跨表唯一性。截断、权限不足、审计失败均整批拒收。

Worker 注册独立批量任务，复用主机采样、共享预算及 SSH 传输节流。同一 SSH 通道与同一快照内串行读取，每轮最多 16 次检查，到一秒后在下一检查点重新请求预算。按游标读取和每 128 行检查，批次边界同步最新预算、等待压力解除并按调度延时派发。远端计量投影字节、处理器用时和进程内存。资源等待消耗总时限。正在执行的数据库命令受超时及行数限制，协作限速无法直接控制数据库进程的磁盘吞吐。控制器不可用时禁止退回普通 mongo_read。

整批最多 50000 条候选和 24 MiB。单操作 maxTimeMS 不超过 10 秒，总预算 45 秒，索引核验后至少预留 5 秒或一轮核验耗时加 1.5 秒，取较大值。源端看门狗 55 秒，服务请求 90 秒。禁止磁盘排序，单进程只接纳一次导出。超限不得缩减门店、截断时间或推进原水位。

在 agent 目录运行 `node --test test/order-export.test.js test/mongodb.test.js test/resource-mongo-integration.test.js test/resources.test.js test/security.test.js`。跨仓验证在 OD-Release-Test 目录运行 `node --test tests/integration/order-rda.test.mjs`。测试仅使用临时本机服务和模拟源端。生产启用另见 OD-Release-Test 的 docs/order-scenes-production.md。
