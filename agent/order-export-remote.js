// 该函数整体序列化后在源端执行。只注入固定实现和已验证的配置，禁止引用模块闭包。
export async function remoteOrders(request, config, validate, checkpoint, budget) {
  const fs = require("fs");
  const crypto = require("crypto");
  const stop = code => { throw new Error(code); };
  const requireScope = ok => { if (!ok) stop("EXPORT_SCOPE"); };
  validate(request);
  const discover = request.type === "order-scenarios-discover";
  function readPolicy() {
    try {
      const fd = fs.openSync("/etc/remote-debug-agent/order-scenarios.json", fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const file = fs.fstatSync(fd);
        if (!file.isFile() || file.size > 65536 || file.nlink !== 1 || file.uid !== process.getuid() ||
            (file.mode & 0o777) !== 0o600) stop("EXPORT_KEY");
        return fs.readFileSync(fd, "utf8");
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if (error.code === "ENOENT") stop("EXPORT_POLICY_MISSING");
      stop("EXPORT_KEY");
    }
  }
  const original = readPolicy();
  let policy;
  try { policy = JSON.parse(original); } catch { stop("EXPORT_KEY"); }
  // JSON.parse 会静默覆盖同名字段。按实际键数核对，避免空清单或显式拒绝被重复键替换。
  const fields = original.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1;
  let actual = 0;
  JSON.stringify(policy, (_, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) actual += Object.keys(value).length;
    return value;
  });
  requireScope(actual === fields);
  if (!policy || typeof policy.key !== "string" || !/^[0-9a-f]{64}$/.test(policy.key) ||
      /^(.+)\1+$/.test(policy.key)) stop("EXPORT_KEY");
  const key = Buffer.from(policy.key, "hex");
  const mac = text => crypto.createHmac("sha256", key).update(text).digest("hex");
  const database = "yenneferbak";
  const validIds = list => Array.isArray(list) && list.length <= 512 && new Set(list).size === list.length &&
    list.every(id => typeof id === "string" && /^(?:[A-Z0-9]{5}|[A-Z0-9]{8})$/.test(id));
  // 旧文件存在的每项约束都必须成立。未知字段和旧例外一律拒绝，客户端不能覆盖。
  requireScope(Object.keys(policy).every(k => ["key", "profile", "database", "restaurants",
    "absent", "retired", "clock", "currency", "historicalZones", "discovery"].includes(k)));
  const list = policy.restaurants;
  // 单一字段只允许一种授权方式，空数组始终拒绝订单。摘要模式须由源端管理员显式迁移。
  const reviewed = list && typeof list === "object" && !Array.isArray(list) &&
    Object.keys(list).length === 1 && typeof list.reviewedScope === "string" && /^[a-f0-9]{64}$/.test(list.reviewedScope);
  const empty = Array.isArray(list) && list.length === 0;
  if (config.database !== database || (policy.database !== undefined && policy.database !== database)) stop("EXPORT_DATABASE");
  requireScope((policy.profile === undefined || policy.profile === config.configProfile) &&
    (policy.currency === undefined || policy.currency === "EUR") &&
    [policy.absent, policy.retired].every(list => list === undefined || (validIds(list) && !list.length)) &&
    (policy.discovery === undefined || typeof policy.discovery === "boolean") &&
    (list === undefined || validIds(list) || reviewed));
  if (discover && policy.discovery !== true) stop("EXPORT_DISCOVERY_DENIED");
  if (!discover && empty) stop("EXPORT_GRANT_EMPTY");
  if (policy.clock !== undefined && policy.clock !== "wall-iso/date-utc") stop("EXPORT_CLOCK");
  const names = new Map(), targets = new Set(["Restaurant"]);
  const zones = Object.create(null);
  const clocks = new Map();
  function makeClock(timeZone) {
    // ISO 的 Z 是 BE 写入的字面量。用真实日期的时区规则反解，保留毫秒。
    if (typeof timeZone !== "string" || !/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z_+-]+)+)$/.test(timeZone)) stop("EXPORT_CLOCK");
    const fmt = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", year: "numeric",
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    function offset(ms) {
      const p = {};
      for (const part of fmt.formatToParts(ms)) if (part.type !== "literal") p[part.type] = Number(part.value);
      const delta = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - (ms - ms % 1000);
      if (p.hour > 23 || !Number.isInteger(delta) || Math.abs(delta) > 86400000) stop("EXPORT_CLOCK");
      return delta;
    }
    // 扩展两侧以覆盖回拨时同一墙钟在窗外的另一个解。按时区复用偏移集合。
    const offsets = new Set();
    for (let t = request.after - 2 * 86400000; t <= request.through + 2 * 86400000; t += 3600000) {
      offsets.add(offset(t));
    }
    const iso = ms => new Date(ms).toISOString();
    return {
      low: iso(request.after + Math.min(...offsets)), high: iso(request.through + Math.max(...offsets)),
      resolve(text) {
        const ms = Date.parse(text);
        if (!Number.isSafeInteger(ms) || iso(ms) !== text) stop("EXPORT_CLOCK");
        const matches = [...offsets].filter(delta => offset(ms - delta) === delta);
        if (matches.length !== 1) stop("EXPORT_CLOCK");
        return ms - matches[0];
      },
    };
  }
  const file = JSON.parse(fs.readFileSync(config.configPath, "utf8"));
  const profile = file[config.configProfile];
  const uri = config.uriKey.split(".").reduce((o, field) => o && o[field], profile);
  if (typeof uri !== "string" || !uri || [profile.database, profile.databaseName].some(db =>
      db !== undefined && db !== config.database)) stop("EXPORT_DATABASE");

  function cents(n, max) {
    if (typeof n !== "number") return null;
    const value = Math.round(n * 100);
    return n >= 0 && Math.abs(n * 100 - value) < 1e-6 && value <= max ? value : null;
  }
  function sanitize(o, base) {
    const skip = unavailable => ({ ...base, unavailable });
    if (o.currencyMismatch) return skip("amount");
    if (o.order_creation_origin !== "OD_WEB" || o.order_origin_program !== "Ordelivery") return skip("origin");
    if (!["0", "1", "4"].includes(o.type)) return skip("fulfillment");
    const fulfillment = o.type === "0" ? "delivery" : o.type === "4" ? "park" : "pickup";
    const online = o.payment_type === "0";
    if ((!online && o.payment_type !== "1") || o.channels !== 1 ||
        !(online ? ["STRIPE", "stripe"] : ["COD", "cod"]).includes(o.channel)) return skip("payment");
    const empty = list => list == null || (Array.isArray(list) && list.length === 0);
    const bag = Array.isArray(o.bags) && o.bags.length === 1 && o.bags[0];
    const d = bag && Array.isArray(bag.dishs) && bag.dishs.length === 1 && bag.dishs[0];
    if (!d || d.dish_type !== (fulfillment === "park" ? "4" : "0") ||
        !empty(bag.set_meals) || !empty(bag.temp_dishs) || !empty(bag.package_meals) ||
        !Number.isSafeInteger(d.num) || d.num < 1 || d.num > 500) return skip("items");
    if (!empty(d.condiment) || !empty(d.discounts) || d.old_price != null || d.is_points_redemption ||
        d.is_return_dish || d.discount_reduced_fees || d.total_condiment_price ||
        o.adjusted || !empty(o.discounts)) return skip("adjustments");
    let couponCents = 0;
    if (!empty(o.coupons)) {
      const c = Array.isArray(o.coupons) && o.coupons.length === 1 && o.coupons[0];
      if (!c || c.coupon_type !== "standard" || c.discount_type !== "1" ||
          !(couponCents = cents(c.discount_value, 1000000))) return skip("adjustments");
    }
    const unitCents = cents(d.origin_price, 1000000);
    const amountCents = cents(o.total_price_with_tax, 100000000);
    const discountCents = cents(o.total_coupon_price == null ? 0 : o.total_coupon_price, 1000000);
    if (!unitCents || amountCents === null || discountCents === null) return skip("amount");
    if (!couponCents && (discountCents || d.reduced_fees)) return skip("adjustments");
    // BE 在游客下单时也会关联顾客，不能从关联关系推断登录状态。
    return { ...base,
      input: { fulfillment, guest: null, mode: online ? "online" : "offline", lines: 1, quantity: d.num, unitCents, couponCents },
      expected: { amountCents, discountCents, currency: "EUR", status: o.payment_status } };
  }

  // Mongo 只返回必要的数值、枚举、结构标志，支付对象和顾客信息不进入读取游标。
  const projection = {
    _id: 1, create_time: 1, status: 1, payment_status: 1, payment_type: 1, type: 1,
    order_creation_origin: 1, order_origin_program: 1, total_price_with_tax: 1, total_coupon_price: 1,
    "coupons.discount_type": 1, "coupons.discount_value": 1, "coupons.coupon_type": 1,
    currencyMismatch: { $not: [{ $in: [{ $ifNull: ["$currency", "EUR"] }, ["EUR", "eur"]] }] },
    channels: { $cond: [{ $isArray: "$payment_details" }, { $size: "$payment_details" }, 0] },
    channel: { $arrayElemAt: [{ $ifNull: ["$payment_details.type", []] }, 0] },
    adjusted: { $or: ["$vip_discount", "$balance_consume", "$tip", "$driverTip", "$service_fee",
      "$bagFee", "$serviceCharge", "$ignore_money", "$total_use_discount_price", "$total_delivery_fee_with_tax"] },
    "discounts._id": 1, "bags.set_meals._id": 1, "bags.temp_dishs._id": 1, "bags.package_meals._id": 1,
  };
  for (const field of ["dish_type", "num", "origin_price", "old_price", "is_points_redemption", "is_return_dish",
    "condiment._id", "discounts._id", "discount_reduced_fees", "total_condiment_price", "reduced_fees"]) {
    projection["bags.dishs." + field] = 1;
  }
  const driver = require(config.driverPath);
  const legacy = !!driver.ObjectID && !driver.MongoServerError;
  const client = new driver.MongoClient(uri, {
    ...(legacy ? { useNewUrlParser: true, useUnifiedTopology: true, poolSize: 2 } : { maxPoolSize: 2 }),
    monitorCommands: true, readPreference: "primary", serverSelectionTimeoutMS: 8000,
    connectTimeoutMS: 8000, socketTimeoutMS: 15000,
  });
  const rows = [], tokens = new Set();
  let session, phase = "EXPORT_SNAPSHOT";
  let remaining = 2000000, bytes = 1024;
  async function consume(cursor, fn) {
    try {
      let size = 0, page = 0;
      do {
        await checkpoint(size);
        budget(1500);
        size = 0;
        page = 0;
        while (page < 128 && await cursor.hasNext()) {
          budget();
          const doc = await cursor.next();
          size += Buffer.byteLength(JSON.stringify(doc));
          page++;
          fn(doc);
        }
      } while (page === 128);
      if (size) await checkpoint(size);
    } finally { await cursor.close(); }
  }
  const keyPattern = { status: 1, payment_status: 1, create_time: 1, _id: 1 };
  try {
    // 老驱动可能吞掉 abort 错误。只检查命令标志，不打印、持久化或转发命令内容。
    let started = false, aborted = false, unsafe = false, aggregates = 0, expected = 0;
    let transaction, abortCode;
    client.on("commandStarted", event => {
      const c = event.command;
      if (event.commandName !== "aggregate" && !(started && !aborted &&
          ["getMore", "abortTransaction"].includes(event.commandName))) return;
      const identity = JSON.stringify([c.lsid, c.txnNumber]);
      if (event.commandName === "aggregate") {
        if (aggregates++ === 0) {
          started = c.startTransaction === true && c.readConcern &&
            c.readConcern.level === "snapshot" && c.aggregate === "Restaurant";
          transaction = identity;
        } else if (c.startTransaction) unsafe = true;
      }
      if (!c.lsid || c.txnNumber == null || c.autocommit !== false || transaction !== identity) unsafe = true;
    });
    client.on("commandSucceeded", event => {
      if (event.commandName === "abortTransaction" && event.reply && event.reply.ok === 1) aborted = true;
    });
    client.on("commandFailed", event => {
      if (event.commandName === "abortTransaction" && event.failure) abortCode = event.failure.code;
    });
    await checkpoint();
    budget();
    await client.connect();
    // 连接默认库可以是 admin，仅检查名称。所有读取命令都通过固定业务库句柄发出。
    const defaultName = client.db().databaseName;
    if (defaultName !== database && defaultName !== "admin") stop("EXPORT_DATABASE");
    const db = client.db(database);
    if (db.databaseName !== database) stop("EXPORT_DATABASE");
    const command = cmd => db.command({ ...cmd, maxTimeMS: budget() }, { readPreference: "primary" });
    let principal;
    async function privileges() {
      phase = "EXPORT_PRIVILEGES";
      const { authInfo } = await command({ connectionStatus: 1, showPrivileges: true });
      const check = ok => { if (!ok) stop("EXPORT_PRIVILEGES"); };
      check(authInfo && Array.isArray(authInfo.authenticatedUsers) && authInfo.authenticatedUsers.length === 1 &&
        authInfo.authenticatedUsers[0].user && Array.isArray(authInfo.authenticatedUserPrivileges));
      const identity = JSON.stringify(authInfo.authenticatedUsers[0]);
      check(!principal || principal === identity);
      principal = identity;
      // 只判断当前认证身份是否拥有必要的读取权限，其他授权不参与目标选择。
      const grants = authInfo.authenticatedUserPrivileges;
      const has = (name, action) => grants.some(({ resource, actions }) =>
        resource && (resource.db === database || resource.db === "") &&
        (resource.collection === name || resource.collection === "") &&
        Array.isArray(actions) && actions.includes(action));
      check(has("", "listCollections") && [...targets].every(name => has(name, "find")) &&
        [...names.keys()].every(name => has(name, "listIndexes")));
    }
    await privileges();
    phase = "EXPORT_SNAPSHOT";
    const hello = await command({ isMaster: 1 });
    if (!hello.setName || hello.msg === "isdbgrid" || !(hello.ismaster === true || hello.isWritablePrimary === true) ||
        !Number.isInteger(hello.maxWireVersion) || hello.maxWireVersion < 8 ||
        !(hello.logicalSessionTimeoutMinutes > 0)) stop("EXPORT_SNAPSHOT");

    async function inventory() {
      phase = "EXPORT_SCOPE";
      const found = new Map(), pairs = new Map();
      await consume(db.listCollections({ name: /^(Restaurant$|Res.*order|.*[_-]order$)/i },
        { maxTimeMS: budget(), batchSize: 128 }), item => {
        const name = item.name;
        if (/^(?:Customer_Order|Restaurant_Coupon_Order|ResServiceOrder|ResServiceOrderLog)$/.test(name) ||
            /^Res_(?:[A-Z0-9]{5}|[A-Z0-9]{8})_(?:Booking_Order(?:_History|_Log)?|Customer_Order|Order_Log|Order_Auto_Coupon_State)$/.test(name)) return;
        requireScope(!found.has(name) && item.type === "collection" && item.info && item.info.uuid);
        found.set(name, item.info.uuid);
        if (name === "Restaurant") return;
        const match = /^Res_([A-Z0-9]{5}|[A-Z0-9]{8})_(History_)?Order$/.exec(name);
        requireScope(match);
        pairs.set(match[1], (pairs.get(match[1]) || 0) | (match[2] ? 2 : 1));
        requireScope(pairs.size <= 1024);
      });
      requireScope(found.has("Restaurant"));
      return { pairs, found, signature: JSON.stringify([...found].sort(([a], [b]) => a < b ? -1 : 1)) };
    }
    const before = await inventory();
    const hints = new Map();
    const stores = { registered: 0, paired: 0, historyOnly: 0, currentOnly: 0, missing: 0, orphan: 0, fallback: 0 };
    phase = "EXPORT_SNAPSHOT";
    session = client.startSession({ causalConsistency: false });
    function aggregate(name, pipeline) {
      expected++;
      return db.collection(name).aggregate(pipeline, { session, maxTimeMS: budget(1500),
        collation: { locale: "simple" }, batchSize: 128, allowDiskUse: false,
        ...(hints.has(name) ? { hint: hints.get(name).hint } : {}) });
    }
    async function startSnapshot() {
      phase = "EXPORT_SNAPSHOT";
      started = aborted = unsafe = false;
      aggregates = expected = 0;
      abortCode = undefined;
      const previous = transaction;
      session.startTransaction({ readConcern: { level: "snapshot" }, readPreference: "primary" });
      const registry = new Map();
      await consume(aggregate("Restaurant", [{ $limit: 513 },
        { $project: { _id: 0, string_id: 1, time_zone: 1 } }]), doc => {
        const id = doc.string_id;
        requireScope(validIds([id]) && registry.size < 512 && !registry.has(id));
        registry.set(id, doc.time_zone);
      });
      if (!started || unsafe || previous === transaction || !session.inTransaction()) stop("EXPORT_SNAPSHOT");
      return registry;
    }
    async function finishSnapshot() {
      phase = "EXPORT_SNAPSHOT";
      if (unsafe || !session.inTransaction() || expected !== aggregates) stop("EXPORT_SNAPSHOT");
      await session.abortTransaction();
      if (!aborted && abortCode) throw Object.assign(Error(), { code: abortCode });
      if (!aborted || unsafe || session.inTransaction()) stop("EXPORT_SNAPSHOT");
    }
    // 门店快照只用于核准索引检查范围，逐表查索引期间不持有事务。
    const current = await startSnapshot();
    await finishSnapshot();
    stores.registered = current.size;
    for (const id of before.pairs.keys()) if (!current.has(id)) stores.orphan++;
    const ids = [];
    for (const id of current.keys()) {
      const field = ["missing", "currentOnly", "historyOnly", "paired"][before.pairs.get(id) || 0];
      stores[field]++;
      if (field === "paired") ids.push(id);
    }
    ids.sort();
    if (Array.isArray(list) && !empty) requireScope(JSON.stringify(ids) === JSON.stringify(list.slice().sort()));
    // 空清单配套的空时区表没有任何历史证明，只能用于发现。
    const history = policy.historicalZones;
    const legacy = empty && history && typeof history === "object" && !Array.isArray(history) &&
      !Object.keys(history).length ? undefined : history;
    if (legacy !== undefined && (!legacy || typeof legacy !== "object" || Array.isArray(legacy) ||
        Object.keys(legacy).length !== ids.length)) stop("EXPORT_CLOCK");

    const candidates = [], approved = new Map(discover ? [] : request.policy.entries);
    for (const id of ids) {
      const ref = mac("restaurant:v4:" + database + ":" + id);
      let zone = current.get(id);
      try {
        if (typeof zone !== "string" || zone.length > 64 || !/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z_+-]+)+)$/.test(zone)) throw Error();
        new Intl.DateTimeFormat("en", { timeZone: zone });
      } catch { zone = null; }
      candidates.push([ref, zone]);
      zones[id] = zone;
      if (legacy && (!zone || legacy[id] !== zone)) stop("EXPORT_CLOCK");
      if (!discover) {
        requireScope(approved.has(ref));
        if (!zone || approved.get(ref) !== zone) stop("EXPORT_CLOCK");
        if (!clocks.has(zone)) {
          try { clocks.set(zone, makeClock(zone)); } catch { stop("EXPORT_CLOCK"); }
        }
      }
      for (const suffix of ["_Order", "_History_Order"]) {
        const name = "Res_" + id + suffix;
        targets.add(name);
        if (!discover) names.set(name, id);
      }
    }
    candidates.sort(([a], [b]) => a < b ? -1 : 1);
    // 保持既有范围与去重域。发现只读取元数据和门店投影，不查订单索引或内容。
    const scope = mac("scope:v3:registered-pairs:" + database + ":" + JSON.stringify([
      config.configProfile, "wall-iso/date-utc", "EUR", ids.map(id => [id, zones[id]]),
      [...targets].map(name => [name, before.found.get(name)])]));
    if (reviewed) requireScope(list.reviewedScope === crypto.createHash("sha256")
      .update(JSON.stringify(["order-review:v4", scope])).digest("hex"));
    if (discover) {
      targets.clear();
      targets.add("Restaurant");
    } else {
      requireScope(approved.size === ids.length && request.policy.scope === scope);
      // 密钥只用于脱敏。没有独立源端门店许可时，必须有 Worker 管理员绑定的范围。
      if (config.grant !== null && config.grant !== scope) stop("EXPORT_SCOPE");
      if (policy.restaurants === undefined && config.grant !== scope) stop("EXPORT_GRANT");
      requireScope(readPolicy() === original);
      await privileges();
    }
    phase = "EXPORT_INDEX";
    const indexStart = Date.now();
    const timeKey = { create_time: 1, _id: 1 };
    const idKey = { _id: 1 };
    for (const name of names.keys()) {
      let best;
      await consume(db.collection(name).listIndexes({ maxTimeMS: budget(5000) }), index => {
        if (!index.name || index.hidden || index.partialFilterExpression || index.sparse || index.buildUUID ||
            (index.collation && index.collation.locale !== "simple")) return;
        const entries = Object.entries(index.key);
        const sort = [keyPattern, timeKey, idKey].find(pattern => {
          const prefix = Object.entries(pattern);
          return JSON.stringify(entries.slice(0, prefix.length)) === JSON.stringify(prefix) &&
            (pattern !== idKey || entries.length === 1);
        });
        if (sort && (!best || Object.keys(sort).length > Object.keys(best.sort).length)) {
          best = { hint: index.name, sort };
        }
      });
      if (!best) stop("EXPORT_INDEX");
      if (best.sort === idKey) stores.fallback++;
      hints.set(name, best);
    }
    budget(Math.max(5000, Date.now() - indexStart + 1500));
    const exporting = request.type === "order-scenarios-export";
    if (exporting) {
      // 查索引期间集合可能已重建，读取订单前再次核验集合身份。
      requireScope(before.signature === (await inventory()).signature);
      requireScope(readPolicy() === original);
      await privileges();
      // 全部订单共用一个新快照。先在此快照内复核门店，禁止跨快照拼接订单。
      const confirmed = await startSnapshot();
      requireScope(confirmed.size === current.size);
      for (const [id, zone] of current) {
        requireScope(confirmed.has(id) && (before.pairs.get(id) !== 3 || confirmed.get(id) === zone));
      }
    }
    phase = "EXPORT_INCOMPLETE";
    const success = { status: "4", payment_status: { $in: ["0", "1"] } };
    const dateRange = { $gt: new Date(request.after), $lte: new Date(request.through) };
    const inside = range => ({ $and: [{ $gt: ["$create_time", range.$gt] }, { $lte: ["$create_time", range.$lte] }] });
    // 预检仅核验范围、索引和门店快照，禁止执行任何订单数据聚合。
    for (const [name, restaurant] of exporting ? names : []) {
      const clock = clocks.get(zones[restaurant]);
      const wallRange = { $gt: clock.low, $lte: clock.high };
      const cap = Math.min(remaining, 200000);
      // 一次有上限的成功记录核对，不能让无法定位的时间在范围查询中静默消失。
      const isDate = { $eq: [{ $type: "$create_time" }, "date"] };
      const isIso = { $and: [{ $eq: [{ $type: "$create_time" }, "string"] },
        { $eq: ["$create_time", { $dateToString: { date: { $convert: { input: "$create_time", to: "date", onError: null } } } }] }] };
      const group = { _id: null, total: { $sum: 1 },
        invalid: { $sum: { $cond: [{ $or: [isDate, isIso] }, 0, 1] } },
        count: { $sum: { $cond: [{ $or: [inside(dateRange), inside(wallRange)] }, 1, 0] } } };
      // 无成功前缀时先限制总扫描条数，再筛成功，防止大量非成功记录绕过上限。
      const sort = hints.get(name).sort;
      const bounded = [...(sort === keyPattern ? [{ $match: success }] : []),
        { $sort: sort }, { $limit: cap + 1 }];
      let count;
      await consume(aggregate(name, [...bounded,
        { $project: { _id: 0, status: 1, payment_status: 1, create_time: 1 } },
        { $facet: { scanned: [{ $count: "n" }], stats: [{ $match: success }, { $group: group }] } }]), doc => {
        if (count !== undefined || !Array.isArray(doc.stats) || doc.stats.length > 1 ||
            !Array.isArray(doc.scanned) || doc.scanned.length > 1) stop("EXPORT_INCOMPLETE");
        const scanned = doc.scanned.length ? doc.scanned[0].n : 0;
        if (!Number.isSafeInteger(scanned) || scanned < 0) stop("EXPORT_INCOMPLETE");
        if (scanned > cap) stop("EXPORT_LIMIT");
        const stat = doc.stats.length ? doc.stats[0] : { total: 0, invalid: 0, count: 0 };
        if (!Number.isSafeInteger(stat.total) || !Number.isSafeInteger(stat.count) ||
            stat.total > scanned || stat.count < 0 || stat.count > stat.total) stop("EXPORT_INCOMPLETE");
        if (stat.total > cap || stat.count + tokens.size > 50000) stop("EXPORT_LIMIT");
        if (stat.invalid !== 0) stop("EXPORT_CLOCK");
        remaining -= scanned;
        count = stat.count;
      });
      if (count === undefined) stop("EXPORT_INCOMPLETE");
      if (!count) continue;
      const filter = { ...success, $or: [{ create_time: dateRange }, { create_time: wallRange }] };
      let last = "", read = 0;
      const ordered = sort === idKey ? [...bounded, { $match: filter }] : [{ $match: filter }, { $sort: sort }];
      await consume(aggregate(name, [...ordered, { $limit: count + 1 },
        { $project: projection }]), doc => {
        const id = doc._id.toHexString();
        const iso = typeof doc.create_time === "string";
        const range = iso ? wallRange : dateRange;
        if (++read > count || doc.status !== "4" || !["0", "1"].includes(doc.payment_status) ||
            !/^[0-9a-f]{24}$/.test(id) || (!iso && !(doc.create_time instanceof Date)) ||
            !(doc.create_time > range.$gt && doc.create_time <= range.$lte)) stop("EXPORT_INCOMPLETE");
        // BSON 排序中字符串在日期之前。排序使用原值，归窗只使用唯一还原的瞬时。
        const position = sort === idKey ? id : (sort === keyPattern ? doc.payment_status : "") + (iso ? "0" + doc.create_time : "1" + doc.create_time.toISOString()) + id;
        const token = mac("order:v2:" + database + ":" + id);
        if (position <= last || tokens.has(token)) stop("EXPORT_INCOMPLETE");
        last = position;
        tokens.add(token);
        const created = iso ? clock.resolve(doc.create_time) : doc.create_time.getTime();
        if (created <= request.after || created > request.through) return;
        const row = sanitize(doc, { token, created, success: true });
        bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
        if (bytes > 24 * 1024 * 1024) stop("EXPORT_LIMIT");
        rows.push(row);
      });
      if (read !== count) stop("EXPORT_INCOMPLETE");
    }
    if (exporting) await finishSnapshot();
    requireScope(before.signature === (await inventory()).signature);
    await privileges();
    const { policy: ignored, ...header } = request;
    const result = discover ? { ...header, scope, stores, candidates } :
      { ...header, complete: true, scope, stores, count: rows.length, rows };
    validate(request, result);
    requireScope(readPolicy() === original);
    budget();
    return result;
  } catch (error) {
    if (error && (error.code === 50 || error.code === 262 || error.name === "MongoNetworkTimeoutError")) stop("EXPORT_BUDGET");
    if (error && error.code === 290) stop("EXPORT_SNAPSHOT_EXPIRED");
    if (error && error.code === 251) stop("EXPORT_SNAPSHOT_LOST");
    if (error && [239, 246].includes(error.code)) stop("EXPORT_SNAPSHOT_UNAVAILABLE");
    if (error && [20, 225, 263, 286].includes(error.code)) stop("EXPORT_SNAPSHOT");
    if (error && error.code === 13) stop("EXPORT_PRIVILEGES");
    if (error && /^EXPORT_[A-Z_]+$/.test(error.message)) throw error;
    stop(phase);
  } finally {
    try {
      if (session) {
        try { if (session.inTransaction()) await session.abortTransaction(); }
        finally { await session.endSession(); }
      }
    } finally { await client.close(); }
    budget();
  }
}
