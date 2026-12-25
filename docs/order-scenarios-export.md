# 订单场景源端只读导出 v5

## 接入

本机使用 Node 22.18。开发依赖在 agent 目录执行 `npm ci`，按常规流程执行 `npm run build:runtime` 生成仓库内运行包。使用更新后的本机 Manager 和 Worker。CLI 不启动、重载或修改任何实例，不依赖 MCP、AI 或交互会话。已有 Manager 过旧或离线时直接失败。源码方式可在 agent 目录用 `npm start` 启动独立 Manager，需要使用已审核的同一数据目录、实例注册表和常驻服务设置。

CLI 按插件的 resolveDataDir 规则查本机状态和受保护的鉴权文件。独立运行可以通过 REMOTE_DEBUG_DATA_DIR 指定 RDA 数据目录。OD 子进程使用当前账户的默认数据目录，不能从任务传入路径或令牌。Manager 监听 IPv4 回环地址，CLI 先核验健康挑战响应，再向同一端口发出认证请求，禁止重定向。Manager 使用现有 WorkerManager 的实例运行态、配置指纹与认证检查，Worker 使用现有 SSH 调度和 mongo_export 批量资源池。只支持已启用的 default 实例和已启用的自动 MongoDB 连接，生产业务库固定为 yenneferbak。本地测试库为 yennefer，禁止作为生产源库或备用连接。Manager 和 Worker 均核实声明库及数据库许可。订单读范围由固定执行器、独立源端策略和快照内在册清单共同限定。保留现有实例写能力、批量开关和写入白名单，不向执行器传递这些字段。订单集合无需加入写白名单。不得扩展通用权限、绕开指纹或自动切库。

源端必须单独批准。固定文件 `/etc/remote-debug-agent/order-scenarios.json` 由源端运行用户持有，0600、普通文件、无链接、最多 64 KiB，父目录受管理员保护且不在文件读取白名单内。文件由源端管理，不随代码发布。缺失时关闭导出。密钥只在临时源端程序内使用。禁止读取回传、迁移或重置真实密钥。下表列出原文件的兼容约束。

| 字段 | 约束 |
|---|---|
| key | 源端安全随机生成的独立 32 字节密钥，以 64 位小写十六进制编码。不得复用业务凭据或反复生成 |
| profile | 与已批准的 RDA 自动 MongoDB 配置分组完全一致 |
| database | 固定 yenneferbak |
| discovery | 仅布尔 true 允许专用元数据发现。缺失或 false 关闭发现，不改变订单许可 |
| restaurants | 空数组明确拒绝订单。非空编号数组为原许可，1–512 项，五位或八位大写字母数字，不能重复。逐店审核可用只有 reviewedScope 字段的对象。黑名单模式使用只有 mode 字段且值为 blacklist 的对象 |
| absent | 保留字段，必须为空数组 |
| retired | 保留字段，必须为空数组 |
| clock | 固定 `wall-iso/date-utc`，仅接受已确认的墙钟字符串与 UTC BSON Date 语义 |
| historicalZones | 以 restaurants 编号为键、经核实全历史适用的 IANA 时区名为值，仅批准的在册成对门店，逐店一项 |
| currency | 只允许 EUR。须确认所有门店和历史期间均符合 |

密钥必填。其他字段只要存在就作为独立限制，缺项不从请求补写，不接受未知字段、冲突或旧例外。已有非空 restaurants 必须精确匹配，空清单不授权订单。重复字段拒绝，严禁删除旧字段绕过限制。旧文件中的时区、时钟、分组、数据库或授权与实际情况不符时继续阻断，由负责人单独审核。

没有 restaurants 时，仅持有密钥不能授权订单读取。经授权发现后，RDA 管理员独立核查范围、来源、身份和门店，才可在本机 default Worker 实例目录（与 .runtime 同级）的受控文件 `order-scenarios.scope` 中绑定发现结果的 scope。仅允许 64 位小写十六进制和可选换行，普通单链接文件，限制写入权限。此文件如存在也会约束已有门店许可。Worker 每次从固定位置读取，单独通过 SSH 标准输入交给源端，OD 无接口设置它。缺少必要授权返回 EXPORT_GRANT，绑定冲突返回 EXPORT_SCOPE。此授权不得随发现或业务批准自动签发。不向远端写入配置。

## 黑名单模式

先升级 CLI、Manager、Worker 和 OD。由源端配置管理员核对当前授权，在原配置中单独将 `restaurants` 切换为 `{"mode":"blacklist"}` 并启用 `discovery`。保留现有密钥、配置分组、数据库、EUR 和时间语义。此模式使用在册餐厅的当前 IANA 时区解释墙钟时间，源端应确认所采窗口适用。历史时区表或 Worker 固定绑定存在时拒绝混用，须由原管理方独立审核迁移。旧空清单、逐店许可和缺省配置不会自动切换，客户端请求不能授予此权限。

OD 在「采集策略」启用黑名单。发现使用 schema 4，附加 `mode: "blacklist"`、`scope` 和 `previous`。全新策略后两项为 null。首次迁移按 previous 中原引用定位旧子集，重建 v3 摘要并核验原 scope，原门店缺失、时区或 UUID 改变时拒绝。后续 previous 为 null，校验新 scope。黑名单来源绑定使用独立域，包含数据库、分组、时间口径、币种和 Restaurant 集合 UUID，由原密钥计算。每批仍复查集合身份和快照内的门店，不在批次之间绑定固定的门店集合。

预检和采集使用 schema 5。策略含 mode、clock、currency、scope、entries 和 excluded。每批重新发现的全部成对门店引用按序放入 entries，源端逐项核对。excluded 为客户端配置编号的固定域摘要列表。策略摘要绑定版本、来源、时间口径、币种和排除项。源端按编号摘要过滤后才构建查询目标和检查订单索引。stores 额外返回 excluded 表示成对门店中的命中数，实际纳入数为 paired 减 excluded。空黑名单允许所有符合条件的门店，新增餐厅无需逐店授权。旧订单令牌域、去重和字段脱敏规则不变。以下授权说明适用于旧版逐店模式。

## 首次发现和空清单迁移

1. **源端管理员**在受保护策略中单独审批 `"discovery":true`，保留 `"restaurants":[]` 及全部其他限制。用现有配置变更审计记录授权阶段、时间和结论。元数据许可只供专用发现请求使用，不能经客户端传入。仅核验拓扑、身份、listCollections 和 Restaurant 的 find，快照内只聚合 Restaurant。订单表只出现于集合清单，禁止访问索引和内容。关闭发现不影响已获批的订单预检和导出。
2. **OD 业务审核人**发现并保存草稿，核对分类和历史证据，逐项核准后批准本地版本。只在受控界面向管理员出示该版本的 16 位范围核对码。不得通过日志或消息转交源端策略、密钥、门店清单或原始 scope。无独立历史证据与引用对应关系时停止。
3. **RDA 管理员**在受控交互终端从本仓根目录运行 `node agent/order-scenarios-review.mjs`。工具复用本机鉴权、固定发现入口和两级审计，拒绝参数和管道输入。核对分类并输入 OD 范围核对码。按独立证据逐店核实全历史时区，可输入 `y` 确认当前门店，也可在任一门店提示处输入 `ALL` 查看完整清单及候选时区汇总。全部核实后按提示输入 `ALL 成对门店总数`（如 `ALL 238`）批量确认，数量包含之前已确认的门店。确认 EUR、墙钟 ISO 和 UTC BSON Date 后输入 `REVIEW`。工具再次发现，比较全部分类、候选、引用与范围，任一不同则停止。未知时区、空范围、数量错误或取消均不生成变更。
4. **首次授权变更**只生成带前置检查的 JSON Patch。输入 KEEP 保留已有时区约束，包括字段缺省的情况。旧空清单如同时带有 `historicalZones: {}`，仅在逐店复核并批准迁移这个空占位后输入 EMPTY。该模式会先检验该字段严格等于空对象，再原子移除空占位并改用绑定逐店时区的摘要。保留空对象将继续阻止订单读取。非空历史约束不能移除。两种模式都要求 discovery 为 true 且 restaurants 严格为空数组。
5. **源端策略负责人**独立检查配置版本、审批记录及变更条件，在受保护的配置管理中按原版本原子应用变更。若不支持 JSON Patch，须核对全部 test 条件，在同一受控变更中仅按对应操作更新字段。任一条件不符即停止。仅将空数组显式替换为 `{"reviewedScope":"<完整指纹>"}`，按上一步处理空时区占位。保持密钥、其他限制、属主和文件权限。审阅工具无写入能力，输出本身没有授权效力。订单权限由源端文件的管理权限控制，不能凭 OD 或 Manager 的调用凭据授予。旧非空许可与缺省 restaurants 的旧绑定不使用首次迁移补丁。
6. **授权后**单独批准预检，源端按实时门店、时区和集合身份重算 scope，使用 SHA-256 对 UTF-8 的 `JSON.stringify(["order-review:v4",scope])` 求完整指纹。短码仅为其前 16 位。实际订单请求必须匹配完整指纹、已有本机约束和逐店策略。预检不写水位。每次源端读取交付前复核受保护策略，Worker 再核对本机绑定。复核失败整批拒收。
7. **撤销**由负责人显式将 restaurants 设为 [] 拒绝订单，另将 discovery 设为 false 关闭发现。停止调度并取消在途任务。已有非空许可或指纹与实时范围冲突时，保留原状态，单独审定差异和水位迁移。不得自动更新摘要或删除旧限制。已经在途的快照无法追溯撤回，需核对最后成功水位。

发现与采集只读取 Restaurant 的 string_id、time_zone，最多在册 512 家，元数据最多 1024 个合法编号。严格匹配 Res_<编号>_Order 和 Res_<编号>_History_Order。在册且两表齐全的编号集合必须符合已有非空许可，新增匹配未经批准、授权店缺表或离册、编号重复、异常命名、视图、UUID 缺失或批内变化均拒收。其余仅历史、仅当前、两表皆无、未在册各类只统计数量，不查索引或内容。忽略已知的 Customer_Order、Restaurant_Coupon_Order、ResServiceOrder、ResServiceOrderLog 及合法门店前缀下的 Booking_Order 及其 History、Log 表、Customer_Order、Order_Log 和 Order_Auto_Coupon_State。其余以 Res 开头含 order 或以 _Order、-Order 结尾的可疑名称按大小写不敏感方式发现，严格校验目标大小写。不能按抽样数量直接生成许可。

## 数据库准入

- 使用已配置分组及 URI，驱动默认库仅接受 yenneferbak 或 admin。默认库句柄只检查名称，所有读命令均显式选用 yenneferbak，并再次核验实际业务库句柄。实例、分组和源端策略中的显式业务库声明仍须为 yenneferbak。读前读后通过 connectionStatus 的 showPrivileges 核验单一认证身份的有效授权。核验 yenneferbak 的 listCollections、Restaurant 和逐目标集合 find、逐订单集合 listIndexes。可识别库级或逐集合授权，其他权限不授予额外采集范围。核验失败、身份改变或缺少必要权限即拒绝。只用固定只读命令，不试写、不建索引、不借用高权限账号。
- 仅支持具备会话的副本集主节点，要求 maxWireVersion 至少 8。用真实 Restaurant 只读聚合作为首条事务命令，核验 snapshot、会话和事务号、autocommit=false，检查后续聚合、事务内 getMore 及成功 abortTransaction。失败清理并退出，禁止降级。管理员另核实服务端版本、FCV、驱动支持范围、事务寿命和快照资源。入口不增加读取集群参数的权限。

发现和预检只开一个门店快照。正式导出先用门店快照核准范围，确认事务中止后再逐表检查索引。另行复核集合 UUID、策略和权限，随后在同一会话开启新事务，核验事务号已变化。第二个快照必须覆盖门店复核、全部订单核对和分页取数。在册名单或成对门店时区变化时禁止读取订单。两个事务共享任务预算，任一失败均整批拒收。

## 命令和契约

从 RDA 根目录运行 `node agent/order-scenarios-export.mjs`。仅通过标准输入传递单个 UTF-8 JSON 对象，输入后关闭管道。禁止在参数、环境、审计或日志放入配置。CLI 与专用 POST /mongodb/source-export 均限制为 96 KiB，Worker 生成的首个 SSH 输入帧上限为 128 KiB。CLI、Manager、Worker、远端和 OD 必须配套升级，旧协议直接拒绝。源端只运行固定程序，不接收客户端提供的查询、投影、脚本、连接或文件参数。

- 发现输入为 `{"type":"order-scenarios-discover","schema":4}`。返回 type、schema、scope、stores 和 candidates。候选为按引用排序的二元组数组，每项含源端 HMAC 引用和当前 IANA 时区，无法核验记为 null。无订单内容、订单索引或真实门店编号。只能在受控本地界面审阅，禁止转储。当前值不能证明历史时间。
- 预检和导出固定 schema 5，拒绝旧版。发现和策略摘要沿用 v4。预检和导出分别用 order-scenarios-preflight 和 order-scenarios-export。请求字段严格为 type、schema、batch、after、through、version、digest、policy。batch 为部署组合摘要，时间为 UTC 毫秒，左开右闭，上界不超过当前时刻，最长 31 天。version 为正整数。policy 只含 scope、clock、currency、entries，分别为发现范围、wall-iso/date-utc、EUR 和按引用升序排列的已核准二元组。digest 为 JSON.stringify([4,version,scope,clock,currency,entries]) 的 UTF-8 SHA-256 小写十六进制。摘要只校验完整性。实际授权独立复核。仅允许核实全历史与当前一致的门店。
- 成功退出码 0，stdout 只有一个 JSON 对象。预检与导出回显除 policy 外的七个字段，增加 complete=true、count、scope、stores、rows。预检使用拟采窗口，只核验门店、权限、索引和事务，返回空 rows，OD 验证后显示 ready。正式采集重复校验，源端按实时清单、集合身份和当前时区重新计算范围，变更即阻断。

stores 只含在册 registered、成对 paired、仅历史 historyOnly、仅当前 currentOnly、两表皆无 missing、未在册编号 orphan、主键回退表数 fallback。旧响应缺字段拒收。count 必须等于行数，scope 绑定 v3、库、分组、币种、时间解释、逐店时区、在册成对策略、排序后的授权及目标集合 UUID。此前的旧范围、绑定 yennefer 的范围摘要和 v2 水位均不得直接续用，须保留原状态并单独评估迁移。每条记录包含 token、created、success=true。token 使用同一独立密钥计算 HMAC-SHA256，消息为固定域 order:v2:yenneferbak: 加小写 ObjectId，输出 64 位小写十六进制，跨窗口及归档稳定。明文标识不出源端。两种行结构互斥。

- 可安全表达的记录增加 structure 和 expected。structure 仅含 fulfillment（pickup、delivery、park）、guest（固定 null）、channel、paymentCents、couponCents、deliveryCents、serviceCents、vipCents 和 bags。单一渠道仅限线下 COD、线上 STRIPE、PAYPAL、VIVA、2PAYNOW，兼容小写 cod、stripe。支付明细缺额为 null，零可能是旧版占位。expected 仅含 amountCents、discountCents、currency（EUR）、status（字符串 0、1）。金额为非负整数分，最高 100000000，券面额与单价最高 1000000。
- bags 最多 8 袋，每袋或区域最多 24 行。行仅含 kind（dish、park、set、package）、quantity（1–500）、unitCents、extras（最多 12 个加料价格）、areas（最多 12 个含 feeCents、items 的区域）、extraTotalCents、lineCents 和 reductionCents。区域费、加料汇总与历史行金额允许 null。包餐区域允许单品和套餐，套餐区域仅允许单品，游玩不混用。节点总数含袋、行、区域及加料最多 128，记录含头最多 16 KiB。禁止截断。
- 无法安全表达的记录只增加 unavailable，枚举为 fulfillment、payment、items、adjustments 或 amount。计入完整性与频率，禁止生成候选。

正式导出在响应顶层同时返回 breakdown。发现和预检不返回该字段。更新时需配套支持该字段的 OD、CLI、Manager 和 Worker。每个窗口只统计首个阻断原因，含重叠记录。各组只含以下非负整数，分别与对应 unavailable 行数核对。禁止携带原始值，禁止写入单条快照或改变去重语义。

- payment 为 missing（无有效明细数组）、multiple（多笔）、unsupported（渠道或支付方式不符）。
- items 为 bags（袋格式或数量超限）、meals（非法组合或临时菜）、lines（行数、节点或记录容量超限）、type（类型不符）、quantity（数量异常）、malformed（缺袋或缺菜等结构异常）。

失败退出码 1，stdout 空，stderr 只给固定错误码。

| 错误码 | 处置 |
|---|---|
| EXPORT_INVALID / EXPORT_UNAVAILABLE | 核验 v5 契约、CLI、专用路由和两级服务版本 |
| EXPORT_DENIED / EXPORT_DATABASE | 核验实例、白名单、声明库及连接默认库 |
| EXPORT_DISCOVERY_DENIED | 请源端管理员单独审核 discovery 元数据许可，保持订单限制 |
| EXPORT_GRANT_EMPTY | 源端 restaurants 为空数组，不允许预检或导出。管理员按首次迁移步骤审核。本机 scope 无法覆盖。发现仍报此码时检查运行版本 |
| EXPORT_GRANT / EXPORT_PRIVILEGES | 分别核验独立门店许可及账号实际读取权限 |
| EXPORT_KEY / EXPORT_SCOPE | 核验受保护策略和批准范围，禁止自动重置来源 |
| EXPORT_CLOCK / EXPORT_SNAPSHOT | 分别核验历史时间解释及主节点快照事务 |
| EXPORT_SNAPSHOT_EXPIRED | 事务超过寿命限制（290），核对事务耗时及 transactionLifetimeLimitSeconds |
| EXPORT_SNAPSHOT_LOST | 事务已不存在（251），核查中止记录和主节点切换，不能仅凭此码判断超时 |
| EXPORT_SNAPSHOT_UNAVAILABLE | 快照过旧或不可用（239 或 246），核查历史保留时间和读取耗时 |
| EXPORT_INDEX / EXPORT_BUDGET | 分别核验复合索引及耗时、超时预算 |
| EXPORT_LIMIT / EXPORT_INCOMPLETE | 核验并发、数量、体积和读取完整性 |

Manager 和 Worker 只审计类型、阶段、成功与否、耗时、数量或固定错误码。数据不进入实例记忆、通用输出预览或交付物。

## 业务依据与边界

核对本地 BE master 的 src/constants/status.constant.ts、src/models/order.entity.ts、src/controllers/v3/order-next.controller.ts、src/services/order.service.ts 和 src/constants/tools.constant.ts。按完成状态 4 且未退款或申请退款筛选，即 payment_status 仅 0、1。已确认、已取消、仅付款等不视为完成。BE 的 DT 与 convertDateByTimeZoneName 可能把墙钟写成带 Z 的标准毫秒串。按批准的历史时区用 Intl 计算窗口两侧各扩两天内的逐小时偏移，取最小和最大偏移形成候选墙钟窗口，再逐条按当地日期往返校验，精确裁切到 UTC 左开右闭区间。候选中跳时无解、回拨多解或当前时区不符均拒绝。BSON Date 仅按明确批准的 UTC 瞬时处理。对象标识仅用于排序与去重。当前门店配置不能证明过去的时区，曾换区、来源混写、历史不明或源端时区数据未经核验时不得批准此策略。

手动与定时采集统一忽略历史订单来源和所属程序，不投影、不筛选、不导出，测试固定通过 Web 下单。type 0、1、4 分别是配送、自取和到店游玩。payment_type 0、1 是线上、线下，另核对单一支付类型，混合支付不映射。bags.dishs 的 num 和 origin_price 为数量和单价。order-governance.js 在固定执行器内使用有界数组投影，按原袋与区域提取 dishs、set_meals、package_meals、origin_set_meal_areas、origin_package_meal_areas 和 condiment.price。子项原价不重复累加。固定金额券取 standard、discount_type 1 和 discount_value，实付取 total_price_with_tax，券优惠取 total_coupon_price。组合、加料、积分、额外费用或其他折扣不推导为普通商品。游客也会被关联顾客，已存订单无法证明创建时登录状态，v5 不提供可试跑身份。

按顺序选用已有的升序前缀 {status:1,payment_status:1,create_time:1,_id:1}、{create_time:1,_id:1} 或单列 {_id:1}，仅限可见、完整、非稀疏、简单排序的索引。按名称指定 hint，不建索引。时间前缀按原值和主键排序，四列前缀额外先按支付状态排序，主键回退按 _id 排序。所有路径先在快照内核对成功记录时间格式和候选总数。单表最多 20 万条、整批 200 万条，多读一条判定超限。四列前缀按成功记录计，其他路径先限制全表行数再筛选，主键回退取数也先限制再过滤。只在有候选时取数，每页 128 行，最多候选数加一。验证顺序、数量及跨表唯一性。截断、权限不足、审计失败均整批拒收。

Worker 注册独立批量任务，复用主机采样、共享预算及 SSH 传输节流。同一 SSH 通道与同一快照内串行读取，每轮最多 16 次检查，到一秒后在下一检查点重新请求预算。按游标读取和每 128 行检查，批次边界同步最新预算、等待压力解除并按调度延时派发。远端计量投影字节、处理器用时和进程内存。资源等待消耗总时限。正在执行的数据库命令受超时及行数限制，协作限速无法直接控制数据库进程的磁盘吞吐。控制器不可用时禁止退回普通 mongo_read。

整批最多 50000 条候选和 24 MiB。单操作 maxTimeMS 不超过 10 秒，普通入口初始执行预算 45 秒，索引核验后至少预留 5 秒或一轮核验耗时加 1.5 秒，取较大值。普通入口的源端看门狗 55 秒，服务请求 90 秒。禁止磁盘排序，单进程只接纳一次导出。超限不得缩减门店、截断时间或推进原水位。

### OD 专用任务预算

OD 在同级 OD-Release-Test 项目根目录以 `--od-release-test` 启动配套 CLI。CLI 核对目录和包名，使用原有本机鉴权。Manager 在受保护运行目录核销一次性空票据，票据绑定本次请求，有效期 30 秒。Manager 和 Worker 均按代码名单校验请求类型和专用入口。普通 CLI、原有 RDA 工具和发现门店保持原预算。

| OD 工具 | 专用入口 | 初始执行时间 | 每次续期 | 最长执行时间 | 看门狗 | 服务请求 | CLI 请求 |
|---|---|---|---|---|---|---|---|
| 只读预检 | `/mongodb/source-export/od-release-test` | 45 秒 | 10 秒 | 75 秒 | 85 秒 | 90 秒 | 95 秒 |
| 正式采集 | `/mongodb/source-export/od-release-test/collect` | 180 秒 | 60 秒 | 360 秒 | 370 秒 | 390 秒 | 395 秒 |

源端在执行时间或所需预留不足时按需续期，每个任务最多 3 次。全程共享同一个截止时间。预留检查可能提前消耗续期。续期用尽后仍不足则返回 `EXPORT_BUDGET`。不重启任务、不重试数据库命令、不延长事务寿命或增加资源配额。Worker 收到有效计数后在审计记录中写入 `budgetExtensions`，范围为 0 至 3。资源不足、单条命令超时等仍可提前失败。更新时同步部署 CLI、Manager 和 Worker，旧版缺少 OD 专用入口时相应操作停止。

在 agent 目录运行 `node --test test/order-export.test.js test/od-execution-budget.test.js test/mongodb.test.js test/resource-mongo-integration.test.js test/resources.test.js test/security.test.js`。跨仓验证在 OD-Release-Test 目录运行 `node --test tests/integration/order-rda.test.mjs`。测试仅使用临时本机服务和模拟源端。生产启用另见 OD-Release-Test 的 docs/order-scenes-production.md。
