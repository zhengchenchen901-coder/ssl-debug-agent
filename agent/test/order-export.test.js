import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import crypto from "node:crypto";
import { order, syntheticSource } from "./helpers/order-source.js";
import { firstGrantPatch, reviewOrders } from "../order-scenarios-review.mjs";
import { issueOdTicket, odRoute, odBudgetPolicy } from "../od-execution-budget.js";
import { normalizeMongoQuery } from "../mongodb.js";

const through = Date.UTC(2026, 0, 3);
const request = { schema: 5, fixture: true, type: "order-scenarios-export", batch: "a".repeat(64), after: through - 1000, through };

test("黑名单同源迁移、自动纳入、移除与源端过滤，旧授权不能由请求覆盖", async t => {
  const s = await syntheticSource(t);
  const { fixture, ...header } = request;
  const old = s.approved(header);
  const discover = { type: "order-scenarios-discover", schema: 4, mode: "blacklist",
    scope: old.policy.scope, previous: old.policy.entries.map(([ref]) => ref) };
  assert.equal((await s.request(discover)).error.code, "EXPORT_SCOPE");
  s.policy.restaurants = { mode: "blacklist" };
  delete s.policy.historicalZones;
  s.stores.push({ string_id: "NEW01", time_zone: "UTC" });
  s.names.push("Res_NEW01_Order", "Res_NEW01_History_Order");
  s.current = [order(1, new Date(through))];
  s.byName.Res_NEW01_Order = [order(2, new Date(through))];
  assert.equal((await s.request({ ...discover, scope: "b".repeat(64) })).error.code, "EXPORT_SCOPE");
  const first = await s.request(discover);
  assert.equal(first.ok, true, first.error?.code);
  const { scope } = first.result;
  const hash = data => crypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");
  function body(found, codes) {
    const excluded = codes.map(id => hash(["order-exclude:v1", id])).sort();
    const clock = "wall-iso/date-utc", currency = "EUR";
    return { ...header, version: 2, policy: { mode: "blacklist", clock, currency, scope,
      excluded, entries: found.candidates.map(([ref]) => ref) },
      digest: hash(["blacklist:v1", 2, scope, clock, currency, excluded]) };
  }
  const blocked = body(first.result, ["EXAMPLE1", "LATER"]);
  const result = await s.request(blocked);
  assert.equal(result.result?.count, 1, result.error?.code);
  assert.equal(result.result.stores.excluded, 1);
  assert.deepEqual(s.indexReads, ["Res_NEW01_Order", "Res_NEW01_History_Order"]);
  assert.ok(!s.opened.includes("Res_EXAMPLE1_Order"));
  const all = await s.request(body(first.result, []));
  assert.equal(all.result.count, 2);
  assert.equal(all.result.rows[1].token, result.result.rows[0].token);
  s.stores.push({ string_id: "LATER", time_zone: null });
  s.names.push("Res_LATER_Order", "Res_LATER_History_Order");
  const refreshed = await s.request({ ...discover, scope, previous: null });
  assert.equal(refreshed.result.scope, scope);
  assert.equal(refreshed.result.stores.paired, 3);
  assert.equal((await s.request(blocked)).error.code, "EXPORT_SCOPE");
  const probe = { ...body(refreshed.result, ["LATER"]), type: "order-scenarios-preflight" };
  assert.equal((await s.request(probe)).result.stores.excluded, 1);
  assert.ok(!s.opened.includes("Res_LATER_Order"));
  assert.equal((await s.request(body(refreshed.result, []))).error.code, "EXPORT_CLOCK");
  assert.equal((await s.request({ ...probe, digest: "a".repeat(64) })).error.code, "EXPORT_INVALID");
  s.policy.restaurants = [];
  assert.equal((await s.request(probe)).error.code, "EXPORT_GRANT_EMPTY");
});

test("源端快照、同毫秒跨页、历史集合、成功口径与脱敏边界", async t => {
  const s = await syntheticSource(t);
  const at = new Date(through);
  s.current = Array.from({ length: 257 }, (_, i) => order(i, at));
  s.current.push(order(310, new Date(request.after)), { ...order(311, at), status: "1" },
    { ...order(312, at), payment_status: "3" }, order(313, new Date(through + 1)));
  s.history = [{ ...order(320, at.toISOString()), type: "2" }, { ...order(321, at.toISOString()), channels: 2 },
    { ...order(322, at.toISOString()), coupons: [{ discount_type: "0" }] },
    { ...order(323, at.toISOString()), bags: [{ set_meals: [{}] }] }];
  const response = await s.request(request);
  assert.equal(response.ok, true, response.error?.code);
  assert.equal(s.pages, 4);
  assert.equal(s.snapshot, "snapshot");
  const { rows, count } = response.result;
  assert.equal(count, 261);
  assert.equal(rows[0].structure.guest, null);
  assert.equal(rows[0].structure.bags[0][0].unitCents, 617);
  assert.equal(rows[0].token, crypto.createHmac("sha256", Buffer.from(s.policy.key, "hex"))
    .update("order:v2:yenneferbak:" + s.current[0]._id.toHexString()).digest("hex"));
  assert.deepEqual(rows.slice(-4).map(r => r.unavailable), ["fulfillment", "payment", "adjustments", "items"]);
  assert.equal(JSON.stringify(s.pipeline[1].$sort), '{"create_time":1,"_id":1}');
  assert.doesNotMatch(JSON.stringify(s.pipeline), /address|belonged_customer|payment_details\.id/);
  const audit = fs.readFileSync(s.config.audit.logPath, "utf8");
  assert.doesNotMatch(audit, /token|rows|batch|scope|synthetic-private/);
  for (const privateValue of [s.policy.key, "synthetic-private", s.current[0]._id.toHexString()]) {
    assert.ok(!s.wire.includes(privateValue) && !audit.includes(privateValue));
  }
});

test("忽略历史来源，只按窗口细分支付和商品首因，不导出身份线索或商品内容", async t => {
  const s = await syntheticSource(t);
  const at = new Date(through);
  const dish = { dish_type: "0", num: 2, origin_price: 6.17 };
  const cases = [
    { order_creation_origin: "OD_APP" }, { order_creation_origin: "synthetic-private" },
    { order_creation_origin: undefined }, { order_origin_program: "Phone" },
    { order_creation_origin: "OD_MOP", channels: 0 }, { channels: 2 }, { channel: "PAYPAL" },
    { bags: [{}, {}] }, { bags: [{ dishs: [dish], package_meals: [{}] }] },
    { bags: [{ dishs: [dish, dish] }] }, { bags: [{ dishs: [{ ...dish, dish_type: "4" }] }] },
    { bags: [{ dishs: [{ ...dish, num: "2" }] }] }, { bags: [] },
    { guest_info: "synthetic-private", belonged_customer: "synthetic-private", is_guest: true },
    { type: "4", bags: [{ dishs: [{ ...dish, num: 1, dish_type: "4" }] }] },
  ];
  s.current = cases.map((fields, i) => ({ ...order(i, at), ...fields }));
  const response = await s.request(request);
  assert.equal(response.ok, true, response.error?.code);
  const { rows, breakdown } = response.result;
  assert.deepEqual(breakdown, {
    payment: { missing: 1, multiple: 1, unsupported: 1 },
    items: { bags: 0, meals: 0, lines: 0, type: 2, quantity: 1, malformed: 2 },
  });
  assert.equal(rows.length, cases.length);
  assert.doesNotMatch(JSON.stringify(s.pipeline), /order_creation_origin|order_origin_program/);
  for (const row of rows.slice(0, 4)) {
    assert.deepEqual(row.structure, rows.at(-2).structure);
    assert.deepEqual(row.expected, rows.at(-2).expected);
  }
  for (const row of rows.slice(4, -2).filter((_, i) => i !== 5)) assert.deepEqual(Object.keys(row).sort(), ["created", "success", "token", "unavailable"]);
  assert.equal(rows[9].structure.bags[0].length, 2);
  for (const row of rows.slice(-2)) assert.equal(row.structure.guest, null);
  assert.doesNotMatch(s.wire, /synthetic-private|guest_info|belonged_customer|OD_APP|PAYPAL|dish_type/);
});

test("请求不得指定目标、查询、脚本或私密字段，通用查询限制不变", async t => {
  const s = await syntheticSource(t);
  for (const extra of [{ instanceId: "default" }, { type: "raw" }, { schema: 1 }, { filter: {} }, { script: "x" },
    { collection: "x" }, { database: "x" }, { key: "x" }, { after: 1 }, { through: request.after }]) {
    assert.equal((await s.request({ ...request, ...extra })).error.code, "EXPORT_INVALID");
  }
  s.disabled = true;
  assert.equal((await s.request(request)).error.code, "EXPORT_DENIED");
  s.disabled = false;
  s.config.mongodb.allowedDatabases = ["other"];
  assert.equal((await s.request(request)).error.code, "EXPORT_DENIED");
  assert.equal(s.executions, 0);
  assert.throws(() => normalizeMongoQuery({ operation: request.type }, s.config.mongodb));
});

test("密钥、范围、异常分页、超时、超限或受污染输出一律失败", async t => {
  const s = await syntheticSource(t);
  s.current = [order(1, new Date(through))];
  for (const [object, field, value, code] of [
    [s.policy, "key", undefined, "EXPORT_KEY"], [s.policy, "clock", "local", "EXPORT_CLOCK"],
    [s, "invalidTime", true, "EXPORT_CLOCK"],
    [s, "limit", true, "EXPORT_LIMIT"], [s, "cut", true], [s, "error", true], [s, "truncated", true], [s, "timedOut", true, "EXPORT_BUDGET"],
    [s, "tamper", text => text.replace('"success":true', '"success":true,"phone":"synthetic-private"'), "EXPORT_INVALID"],
    [s, "tamper", text => text.slice(0, -1)],
  ]) {
    const old = object[field];
    object[field] = value;
    assert.deepEqual(await s.request(request), { ok: false, error: { code: code || "EXPORT_INCOMPLETE" } }, field);
    object[field] = old;
  }
  s.names.push("Res_EXAMPLE2_Order");
  assert.equal((await s.request(request)).result.stores.orphan, 1);
  s.stores.push({ string_id: "EXAMPLE2" });
  s.names.push("Res_EXAMPLE2_History_Order");
  assert.equal((await s.request(request)).error.code, "EXPORT_SCOPE");
  s.names.splice(1);
  assert.equal((await s.request(request)).error.code, "EXPORT_SCOPE");
});

test("仅对在册成对门店读取，跳过项分组，新增匹配必须单独批准", async t => {
  const s = await syntheticSource(t);
  const ids = Array.from({ length: 438 }, (_, i) => String(i).padStart(5, "0"));
  s.policy.restaurants = ids.slice(0, 238);
  s.policy.historicalZones = Object.fromEntries(s.policy.restaurants.map(id => [id, "Asia/Shanghai"]));
  s.stores = ids.map(string_id => ({ string_id, time_zone: "Asia/Shanghai" }));
  const pairs = s.policy.restaurants.flatMap(id => ["Res_" + id + "_Order", "Res_" + id + "_History_Order"]);
  s.names.splice(0, 2, ...pairs, ...ids.slice(238, 371).map(id => "Res_" + id + "_History_Order"),
    ...ids.slice(371, 376).map(id => "Res_" + id + "_Order"),
    "Res_AAAAA_Order", "Res_AAAAA_History_Order", "Customer_Order", "Restaurant_Coupon_Order",
    "ResServiceOrder", "ResServiceOrderLog");
  s.byName[pairs.at(-1)] = [order(9, "2026-01-03T08:00:00.000Z")];
  const reply = await s.request(request);
  assert.equal(reply.ok, true, reply.error?.code);
  assert.deepEqual(reply.result.stores, { registered: 438, paired: 238, historyOnly: 133,
    currentOnly: 5, missing: 62, orphan: 1, fallback: 0 });
  assert.equal(reply.result.count, 1);
  assert.equal(reply.result.rows[0].created, through);
  assert.deepEqual(s.indexReads, pairs);
  assert.equal(s.audits, 476);
  assert.ok(!s.indexInTransaction);
  assert.deepEqual([...s.orderTransactions], [2]);
  assert.ok(s.boundaries > 10);
  s.stores.push({ string_id: "AAAAA" });
  assert.equal((await s.request(request)).error.code, "EXPORT_SCOPE");
  s.stores.pop();
  s.stores.push(s.stores[0]);
  assert.equal((await s.request(request)).error.code, "EXPORT_SCOPE");
  assert.equal(s.audits, 476);
});

test("索引检查不占用订单事务寿命，复核门店或时区失败时不读订单", async t => {
  const s = await syntheticSource(t);
  const { fixture, ...header } = request;
  const body = s.approved(header);
  const policy = odBudgetPolicy(body.type);
  const ticket = issueOdTicket(path.dirname(s.config.runtime.statePath), body);
  s.delay = 65000;
  s.lifetime = 60000;
  s.current = [order(1, new Date(through))];
  s.history = [order(2, new Date(through))];
  const result = await s.request(body, undefined, policy.route, { [policy.header]: ticket.nonce });
  assert.equal(result.result?.count, 2, result.error?.code);
  assert.ok(!s.indexInTransaction);
  assert.deepEqual([...s.orderTransactions], [2]);
  assert.equal(s.aborts, 2);
  s.elapsed = s.delay = 0;
  for (const stores of [[], [{ string_id: "OTHER", time_zone: "UTC" }],
    [{ string_id: "EXAMPLE1", time_zone: "Europe/Rome" }]]) {
    s.changedStores = stores;
    assert.equal((await s.request(body)).error.code, "EXPORT_SCOPE");
    assert.equal(s.audits, 2);
  }
  delete s.changedStores;
  s.change = true;
  const reads = s.indexReads.length;
  assert.equal((await s.request(body)).error.code, "EXPORT_SCOPE");
  assert.equal(s.indexReads.length, reads + 2);
  assert.equal(s.audits, 2);
});

test("快照故障仅回传固定错误码，旧驱动吞掉中止错误也拒收", async t => {
  const s = await syntheticSource(t);
  for (const [field, code, expected] of [
    ["orderCode", 290, "EXPIRED"], ["orderCode", 251, "LOST"],
    ["orderCode", 239, "UNAVAILABLE"], ["orderCode", 246, "UNAVAILABLE"],
    ["abortCode", 251, "LOST"],
  ]) {
    s[field] = code;
    assert.deepEqual(await s.request(request), { ok: false, error: { code: "EXPORT_SNAPSHOT_" + expected } });
    delete s[field];
  }
});

test("时间前缀、已有四列前缀和有界主键回退使用不同排序，范围一致", async t => {
  const s = await syntheticSource(t);
  s.current = [order(1, new Date(through))];
  const first = (await s.request(request)).result;
  for (const key of [{ create_time: 1, _id: 1, extra: 1 }, { status: 1, payment_status: 1, create_time: 1, _id: 1 }]) {
    s.index = { key };
    assert.deepEqual((await s.request(request)).result, first);
  }
  s.indexes = [{ name: "_id_", key: { _id: 1 } }, { name: "hidden", hidden: true, key: { create_time: 1, _id: 1 } }];
  const fallback = (await s.request(request)).result;
  assert.equal(fallback.stores.fallback, 2);
  assert.equal(fallback.scope, first.scope);
  assert.deepEqual(fallback.rows, first.rows);
  assert.equal(s.pipeline[0].$sort._id, 1);
  assert.equal(s.pipeline[1].$limit, 200001);
  assert.ok(s.pipeline[2].$match);
  s.scanned = 200001;
  assert.equal((await s.request(request)).error.code, "EXPORT_LIMIT");
});

test("资源压力在批次边界暂停，恢复后同事务继续，超内存则拒收", async t => {
  const s = await syntheticSource(t);
  s.current = Array.from({ length: 1024 }, (_, i) => order(i, new Date(through)));
  let paused, resumed;
  s.onBoundary = () => {
    if (s.boundaries !== 2) return;
    paused = s.pages;
    s.sample(0);
    setTimeout(() => {
      resumed = s.pages;
      s.sample(4 * 1024 ** 3);
    }, 140);
  };
  const result = await s.request(request);
  assert.equal(result.result?.count, 1024, result.error?.code);
  assert.ok(paused > 0 && paused < s.pages);
  assert.equal(paused, resumed);
  assert.equal(s.aborts, 2);
  assert.equal(s.resourceClient.entries.size, 0);
  s.rss = 300 * 1024 ** 2;
  assert.equal((await s.request(request)).error.code, "EXPORT_BUDGET");
});

test("固定读策略不依赖写开关及集合写白名单，已有权限不扩大目标", async t => {
  const s = await syntheticSource(t);
  Object.assign(s.config.mongodb, { writeEnabled: true, mutationsEnabled: true, bulkEnabled: true });
  const original = structuredClone(s.config.mongodb);
  s.privileges = [{ resource: { db: "yenneferbak", collection: "" },
    actions: ["find", "listIndexes", "listCollections", "insert"] }];
  assert.ok((await s.request(request)).ok);
  assert.deepEqual(s.config.mongodb, original);
  assert.deepEqual(s.indexReads, s.names);
  for (const action of ["find", "listIndexes", "listCollections"]) {
    s.privileges[0].actions = ["find", "listIndexes", "listCollections", "insert"].filter(a => a !== action);
    assert.equal((await s.request(request)).error.code, "EXPORT_PRIVILEGES");
  }
});

test("非标准命名、重复令牌和集合重建均拒收", async t => {
  const s = await syntheticSource(t);
  s.names.push("Res_EXAMPLE1_Order_Log");
  assert.ok((await s.request(request)).ok);
  for (const name of ["Res_A123_History_Order", "res_abcde_order", "Res_ABCDE_Order_copy"]) {
    s.names.push(name);
    assert.equal((await s.request(request)).error.code, "EXPORT_SCOPE");
    s.names.pop();
  }
  s.change = true;
  assert.equal((await s.request(request)).error.code, "EXPORT_SCOPE");
  s.change = false;
  s.history = s.current = [order(1, new Date(through))];
  assert.equal((await s.request(request)).error.code, "EXPORT_INCOMPLETE");
  s.current = [];
  s.history = [order(2, new Date(through)), order(1, new Date(through))];
  assert.equal((await s.request(request)).error.code, "EXPORT_INCOMPLETE");
});

test("罗马冬夏、春季跳时和秋季重叠按真实瞬时归窗，不依赖标识生成日期", async t => {
  const s = await syntheticSource(t);
  s.stores[0].time_zone = s.policy.historicalZones.EXAMPLE1 = "Europe/Rome";
  for (const [at, text] of [
    ["2026-01-03T00:00:00.000Z", "2026-01-03T01:00:00.000Z"],
    ["2026-07-02T22:00:00.045Z", "2026-07-03T00:00:00.045Z"],
    ["2026-03-29T00:59:59.999Z", "2026-03-29T01:59:59.999Z"],
    ["2026-03-29T01:00:00.000Z", "2026-03-29T03:00:00.000Z"],
    ["2026-10-25T02:00:00.000Z", "2026-10-25T03:00:00.000Z"],
  ]) {
    const end = Date.parse(at);
    s.current = [order(1, text), order(2, new Date(end))];
    const reply = await s.request({ ...request, after: end - 1, through: end });
    assert.deepEqual(reply.result?.rows.map(r => r.created), [end, end], reply.error?.code);
  }
  for (const day of ["2026-03-29", "2026-10-25"]) {
    s.current = [order(3, day + "T02:30:00.000Z")];
    const after = Date.parse(day);
    assert.equal((await s.request({ ...request, after, through: after + 3600000 })).error.code, "EXPORT_CLOCK");
  }
  for (const zone of ["Invalid/Zone", undefined, "UTC"]) {
    s.policy.historicalZones.EXAMPLE1 = zone;
    assert.equal((await s.request(request)).error.code, "EXPORT_CLOCK");
  }
});

test("default 只接受生产库 yenneferbak，配置、策略、连接和授权均不得回退到本地库名", async t => {
  const s = await syntheticSource(t);
  for (const [obj, field, value, code] of [
    [s.config.mongodb, "database", "yennefer", "EXPORT_DATABASE"],
    [s.config.mongodb, "allowedDatabases", ["yennefer"], "EXPORT_DENIED"],
    [s.policy, "database", "yennefer", "EXPORT_DATABASE"],
    [s, "profile", { database: "yennefer" }, "EXPORT_DATABASE"],
    [s, "profile", { databaseName: "yennefer" }, "EXPORT_DATABASE"],
    [s, "database", "yennefer", "EXPORT_DATABASE"],
    [s, "grantDatabase", "yennefer", "EXPORT_PRIVILEGES"],
  ]) {
    const previous = obj[field];
    obj[field] = value;
    assert.equal((await s.request(request)).error.code, code, field);
    obj[field] = previous;
  }
  assert.equal(s.inventories, 0);
  s.profile = { database: "yenneferbak", databaseName: "yenneferbak" };
  assert.equal((await s.request(request)).ok, true);
});

test("默认库 admin 只检查名称，发现、预检和导出均显式选择生产业务库", async t => {
  const s = await syntheticSource(t);
  s.database = "admin";
  const discover = { schema: 4, type: "order-scenarios-discover" };
  for (const body of [discover, { ...request, type: "order-scenarios-preflight" }, request]) {
    const reply = await s.request(body);
    assert.equal(reply.ok, true, reply.error?.code);
  }
  assert.deepEqual(s.selectedDatabases, Array(3).fill("yenneferbak"));
  const previous = s.inventories;
  for (const name of ["admin", "yennefer", "other"]) {
    s.selectedDatabase = name;
    assert.equal((await s.request(discover)).error.code, "EXPORT_DATABASE");
  }
  assert.equal(s.inventories, previous);
});

test("实际库、账号有效权限、索引、会话和事务单独阻断", async t => {
  const s = await syntheticSource(t);
  for (const [obj, field, value, code] of [
    [s.config.mongodb, "database", "other", "DATABASE"],
    [s, "database", "other", "DATABASE"],
    [s, "privileges", [], "PRIVILEGES"],
    [s, "hello", { setName: null }, "SNAPSHOT"],
    [s, "hello", { maxWireVersion: 7 }, "SNAPSHOT"],
    [s, "hello", { logicalSessionTimeoutMinutes: null }, "SNAPSHOT"],
    [s, "index", { partialFilterExpression: {} }, "INDEX"],
    [s, "index", { key: { create_time: 1 } }, "INDEX"],
    [s, "delay", 23000, "BUDGET"],
    [s, "noSnapshot", true, "SNAPSHOT"],
    [s, "noStats", true, "INCOMPLETE"],
    [s, "abortError", true, "SNAPSHOT"],
  ]) {
    const old = obj[field];
    obj[field] = value;
    assert.equal((await s.request(request)).error.code, "EXPORT_" + code, field);
    obj[field] = old;
  }
  assert.equal(s.aborts, 7);
});

test("仓库运行包清单、两端路由和序列化执行器可用", async t => {
  const root = new URL("../../plugins/remote-debug-agent/runtime/agent/", import.meta.url);
  const manifest = JSON.parse(fs.readFileSync(new URL("runtime-manifest.json", root)));
  for (const file of [manifest.server, manifest.worker]) {
    const data = fs.readFileSync(new URL(file, root));
    assert.equal(crypto.createHash("sha256").update(data).digest("hex"), manifest.hashes[file]);
    assert.ok(data.includes("/mongodb/source-export") && data.includes("mongo_export"));
  }
  const apps = (await import(new URL(manifest.server, root))).default;
  const s = await syntheticSource(t, apps);
  s.history = [order(11, new Date(through))];
  const reply = await s.request(request);
  assert.equal(reply.result?.count, 1, reply.error?.code);
  assert.equal(s.aborts, 2);
  const { fixture, ...header } = request;
  const probe = s.approved({ ...header, type: "order-scenarios-preflight" });
  const ticket = issueOdTicket(path.dirname(s.config.runtime.statePath), probe);
  s.delay = 23000;
  const checked = await s.request(probe, undefined, odRoute, { "X-OD-Preflight": ticket.nonce });
  assert.equal(checked.result?.count, 0, checked.error?.code);
  assert.equal(JSON.parse(s.wire).extensions, 1);
  const task = s.approved(header);
  const policy = odBudgetPolicy(task.type);
  const grant = issueOdTicket(path.dirname(s.config.runtime.statePath), task);
  s.elapsed = 0;
  s.delay = 100000;
  s.history = [order(11, new Date(through).toISOString())];
  const collected = await s.request(task, undefined, policy.route, { [policy.header]: grant.nonce });
  assert.equal(collected.result?.count, 1, collected.error?.code);
  assert.equal(JSON.parse(s.wire).extensions, 1);
});

test("等待批次预算时断开请求，快照中止并释放资源", async t => {
  const s = await syntheticSource(t);
  const controller = new AbortController();
  s.current = Array.from({ length: 1024 }, (_, i) => order(i, new Date(through)));
  s.onBoundary = () => {
    if (!s.pages) return;
    s.sample(0);
    controller.abort();
  };
  await assert.rejects(s.request(request, controller.signal), { name: "AbortError" });
  for (let i = 0; i < 100 && s.resourceClient.entries.size; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(s.aborts, 2);
  assert.equal(s.resourceClient.entries.size, 0);
  assert.equal([...s.resourceClient.registry.tasks.values()][0].status, "cancelled");
  assert.ok(s.pages < 8);
});

test("独立发现许可与订单权限分离，空许可只访问最小投影，拒绝请求自授权", async t => {
  const s = await syntheticSource(t);
  const discovery = { schema: 4, type: "order-scenarios-discover" };
  const { fixture, ...header } = request;
  const valid = s.approved(header);
  s.policyText = '{"restaurants":[],' + JSON.stringify(s.policy).slice(1);
  assert.equal((await s.request(valid)).error.code, "EXPORT_SCOPE");
  delete s.policyText;
  delete s.policy.discovery;
  assert.equal((await s.request(discovery)).error.code, "EXPORT_DISCOVERY_DENIED");
  assert.ok((await s.request(valid)).ok);
  s.indexReads = [];
  s.opened = [];
  s.policy.restaurants = [];
  s.policy.historicalZones = {};
  s.policy.discovery = false;
  const before = s.inventories;
  assert.equal((await s.request(discovery)).error.code, "EXPORT_DISCOVERY_DENIED");
  for (const extra of [{ discovery: true }, { grant: valid.policy.scope }, { restaurants: [] }, { reviewedScope: valid.policy.scope }]) {
    assert.equal((await s.request({ ...discovery, ...extra })).error.code, "EXPORT_INVALID");
  }
  assert.equal(s.inventories, before);
  s.policy.discovery = true;
  const first = await s.request(discovery);
  assert.deepEqual(first.result.candidates, valid.policy.entries);
  assert.deepEqual(s.opened, ["Restaurant"]);
  assert.deepEqual(JSON.parse(JSON.stringify(s.projection)), [{ $limit: 513 }, { $project: { _id: 0, string_id: 1, time_zone: 1 } }]);
  assert.deepEqual(s.indexReads, []);
  assert.doesNotMatch(s.wire, /EXAMPLE1|synthetic-private|rows|key/);
  const audit = fs.readFileSync(s.config.audit.logPath, "utf8");
  assert.match(audit, /order-scenarios-discover/);
  assert.match(audit, /EXPORT_DISCOVERY_DENIED/);
  assert.ok(!audit.includes(first.result.scope) && !audit.includes(first.result.candidates[0][0]));
  for (const [k, value, code] of [["discovery", 1, "EXPORT_SCOPE"], ["unknown", true, "EXPORT_SCOPE"],
    ["historicalZones", { EXAMPLE1: "Asia/Tokyo" }, "EXPORT_CLOCK"], ["restaurants", ["A1234"], "EXPORT_SCOPE"]]) {
    const prev = s.policy[k];
    s.policy[k] = value;
    assert.equal((await s.request(discovery)).error.code, code);
    s.policy[k] = prev;
  }
});

test("批量核准展示全部门店和时区，要求精确数量、最终复核及两次发现一致", async () => {
  const candidates = Array.from({ length: 238 }, (_, i) =>
    [i.toString(16).padStart(64, "0"), i ? "Europe/Rome" : "UTC"]);
  const data = { type: "order-scenarios-discover", schema: 4, scope: "a".repeat(64), candidates,
    stores: { registered: 438, paired: 238, historyOnly: 133, currentOnly: 5, missing: 62, orphan: 0, fallback: 0 } };
  const reviewedScope = crypto.createHash("sha256").update(JSON.stringify(["order-review:v4", data.scope])).digest("hex");
  const code = reviewedScope.slice(0, 16);
  const read = () => structuredClone(data);
  const answers = (...values) => () => values.shift();
  const inputs = [code, "ALL", "ALL 238", "REVIEW"];
  const previews = [];
  const result = await reviewOrders((prompt, preview) => {
    if (preview) previews.push(preview);
    return inputs.shift();
  }, read);
  assert.deepEqual(result, { reviewedScope });
  assert.equal(previews.length, 1);
  for (const [id, zone] of candidates) assert.ok(previews[0].includes(id + "　" + zone));
  assert.match(previews[0], /UTC　1 家\nEurope\/Rome　237 家/);
  assert.deepEqual(await reviewOrders(answers(code, "y", "ALL", "ALL 238", "REVIEW"), read), result);
  for (const token of ["", "y", "ALL", "ALL 237", "ALL 438"]) {
    await assert.rejects(reviewOrders(answers(code, "ALL", token, "REVIEW"), read), /EXPORT_CLOCK/);
  }
  await assert.rejects(reviewOrders(answers(code, "ALL", "ALL 238", ""), read), /EXPORT_DENIED/);
  let calls = 0;
  await assert.rejects(reviewOrders(answers(code, "ALL", "ALL 238", "REVIEW"), () => {
    const snapshot = read();
    if (calls++) snapshot.candidates[0][1] = "Europe/Rome";
    return snapshot;
  }), /EXPORT_SCOPE/);
  assert.equal(calls, 2);
  data.candidates[0][1] = null;
  await assert.rejects(reviewOrders(() => assert.fail("未知时区不能进入核准"), read), /EXPORT_CLOCK/);
});

test("管理员两次独立发现，拒绝错码、未核准、漂移及越权，源端迁移才生效", async t => {
  const s = await syntheticSource(t);
  const { fixture, ...header } = request;
  const valid = s.approved(header);
  const code = crypto.createHash("sha256").update(JSON.stringify(["order-review:v4", valid.policy.scope])).digest("hex");
  s.policy.restaurants = [];
  const read = async q => (await s.request(q)).result;
  const answers = (...values) => () => values.shift();
  const confirm = () => answers(code.slice(0, 16), "y", "REVIEW");
  await assert.rejects(reviewOrders(answers("bad"), read), /EXPORT_SCOPE/);
  await assert.rejects(reviewOrders(answers(code.slice(0, 16), "n"), read), /EXPORT_CLOCK/);
  let count = 0;
  await assert.rejects(reviewOrders(confirm(), async q => {
    if (count++) s.names.push("Res_A1234_Order");
    return read(q);
  }), /EXPORT_SCOPE/);
  const result = await reviewOrders(confirm(), read);
  assert.deepEqual(result, { reviewedScope: code });
  assert.deepEqual(firstGrantPatch(result, false), [
    { op: "test", path: "/discovery", value: true },
    { op: "test", path: "/restaurants", value: [] },
    { op: "replace", path: "/restaurants", value: result },
  ]);
  assert.deepEqual(firstGrantPatch(result, true).slice(2, 4), [
    { op: "test", path: "/historicalZones", value: {} }, { op: "remove", path: "/historicalZones" },
  ]);
  assert.equal((await s.request(valid)).error.code, "EXPORT_GRANT_EMPTY");
  assert.equal((await s.request({ ...valid, ...result })).error.code, "EXPORT_INVALID");
  assert.equal(s.indexReads, undefined);
  for (const bad of [{ ...result, all: true }, { reviewedScope: "0".repeat(64) }, { reviewedScope: "*" }]) {
    s.policy.restaurants = bad;
    assert.equal((await s.request(valid)).error.code, "EXPORT_SCOPE");
  }
  s.policy.restaurants = result;
  assert.ok((await s.request(valid)).ok);
  const indices = s.indexReads.length;
  s.names.push("Res_A1234_History_Order");
  s.stores.push({ string_id: "A1234", time_zone: "UTC" });
  delete s.policy.historicalZones;
  assert.equal((await s.request(request)).error.code, "EXPORT_SCOPE");
  assert.equal(s.indexReads.length, indices);
  s.policy.restaurants = [];
  assert.equal((await s.request(valid)).error.code, "EXPORT_GRANT_EMPTY");
});

test("快照内撤销发现或订单授权，拒绝交付", async t => {
  const s = await syntheticSource(t);
  s.onBoundary = () => { s.policy.discovery = false; };
  assert.equal((await s.request({ schema: 4, type: "order-scenarios-discover" })).error.code, "EXPORT_SCOPE");
  s.onBoundary = () => { s.policy.restaurants = []; };
  assert.equal((await s.request(request)).error.code, "EXPORT_SCOPE");
  assert.equal(s.indexReads, undefined);
});

test("独立预检不读订单内容，缺策略、权限或快照时关闭", async t => {
  const s = await syntheticSource(t);
  const probe = { ...request, type: "order-scenarios-preflight" };
  s.current = [order(18, new Date(through))];
  s.missingPolicy = true;
  assert.equal((await s.request(probe)).error.code, "EXPORT_POLICY_MISSING");
  s.missingPolicy = false;
  s.privileges = [];
  assert.equal((await s.request(probe)).error.code, "EXPORT_PRIVILEGES");
  delete s.privileges;
  s.noSnapshot = true;
  assert.equal((await s.request(probe)).error.code, "EXPORT_SNAPSHOT");
  s.noSnapshot = false;
  const reply = await s.request(probe);
  assert.deepEqual(reply.result.rows, []);
  assert.equal(reply.result.stores.paired, 1);
  assert.equal(s.indexReads.length, 2);
  assert.equal(s.aborts, 2);
  assert.equal(s.audits, 0);
  assert.equal(s.pages, 0);
});

test("发现仅返回稳定引用和候选，拒绝旧协议、伪造配置与超限输入", async t => {
  const s = await syntheticSource(t);
  const discovery = { schema: 4, type: "order-scenarios-discover" };
  const { fixture, ...header } = request;
  const valid = s.approved(header);
  const first = await s.request(discovery);
  assert.deepEqual(first.result.candidates, valid.policy.entries);
  assert.equal(first.result.scope, valid.policy.scope);
  assert.doesNotMatch(s.wire, /EXAMPLE1|synthetic-private|rows|key/);
  assert.equal(s.indexReads, undefined);
  assert.equal(s.audits, 0);
  assert.equal((await s.request(discovery)).result.scope, first.result.scope);
  for (const bad of [{ ...header, schema: 3 }, { ...valid, version: 2 },
    { ...valid, policy: { ...valid.policy, database: "other" } },
    { ...discovery, extra: "x".repeat(100000) }]) {
    assert.equal((await s.request(bad)).error.code, "EXPORT_INVALID");
  }
  s.policy.restaurants = [];
  const before = s.inventories;
  for (const body of [valid, { ...valid, type: "order-scenarios-preflight" }]) {
    assert.equal((await s.request(body)).error.code, "EXPORT_GRANT_EMPTY");
  }
  assert.equal(s.inventories, before);
  s.policy = { key: s.policy.key };
  assert.equal((await s.request(valid)).error.code, "EXPORT_GRANT");
  assert.equal((await s.request({ ...valid, grant: valid.policy.scope })).error.code, "EXPORT_INVALID");
  const file = path.resolve(path.dirname(s.config.runtime.statePath), "..", "order-scenarios.scope");
  fs.writeFileSync(file, "0".repeat(64));
  assert.equal((await s.request(valid)).error.code, "EXPORT_SCOPE");
  fs.writeFileSync(file, valid.policy.scope);
  s.policy.restaurants = [];
  assert.equal((await s.request(valid)).error.code, "EXPORT_GRANT_EMPTY");
  delete s.policy.restaurants;
  assert.ok((await s.request(valid)).ok);
  assert.ok(!s.command.includes(valid.policy.entries[0][0]));
  assert.ok(!s.wire.includes(valid.policy.entries[0][0]));
  s.policy.unrecognized = true;
  assert.equal((await s.request(valid)).error.code, "EXPORT_SCOPE");
});

test("v5 多袋、包餐嵌套套餐和加料仅保留逐层结构，超限不截断", async t => {
  const s = await syntheticSource(t);
  const at = new Date(through);
  const dish = { dish_type: "0", origin_name: "synthetic-private", num: 2, origin_price: 0,
    condiment: [{ price: 0.6, name: "synthetic-private" }] };
  const set = { dish_type: "2", num: 1, origin_price: 3, origin_set_meal_areas: [
    { origin_additional_fees: 1, dishes: [dish], origin_id: "synthetic-private" }] };
  const meal = { dish_type: "1", num: 2, origin_price: 10, origin_package_meal_areas: [
    { set_meals: [set], dishes: [dish] }] };
  const normal = { dish_type: "0", origin_price: 2, num: 2, reduced_fees: 2, total_price_with_tax: 2 };
  const cases = [
    { bags: [{ dishs: [normal, dish] }, { package_meals: [meal] }], service_fee: 1, vip_discount: 0.5,
      payment_type: "0", channel: "PAYPAL", paymentAmount: 22.5, total_price_with_tax: 22.5,
      coupons: [{ coupon_type: "standard", discount_type: "1", discount_value: 2, coupon_code: "synthetic-private" }],
      total_coupon_price: 2 },
    { bags: Array(9).fill({ dishs: [dish] }) },
    { bags: [{ dishs: Array(25).fill(dish) }] },
    { bags: [{ set_meals: [{ ...set, origin_set_meal_areas: [] }] }] },
    { bags: [{ dishs: [{ ...dish, condiment: [{ price: 1, num: 3 }] }] }] },
    { bags: [{ dishs: [{ ...dish, num: 1.5 }] }] },
    { bags: [{ dishs: [{ ...dish, origin_price: 1.235 }] }] },
    { bags: [{ dishs: [{ ...dish, is_return_dish: true }] }] },
    { bags: [{ dishs: [{ ...dish, origin_price: undefined }] }] },
    { bags: Array(6).fill({ dishs: Array(22).fill(dish) }) },
    { paymentAmount: "synthetic-private" },
    { coupons: [{ coupon_type: "standard", discount_type: "0", discount_value: 1 }] },
  ];
  s.current = cases.map((o, n) => ({ ...order(n, at), ...o }));
  const reply = await s.request(request);
  assert.ok(reply.ok, reply.error?.code);
  const [first, ...others] = reply.result.rows;
  const { bags } = first.structure;
  assert.equal(first.structure.paymentCents, 2250);
  assert.equal(first.structure.couponCents, 200);
  assert.equal(bags[0][0].reductionCents, 200);
  assert.equal(bags[0].length, 2);
  assert.equal(bags[1][0].kind, "package");
  const nested = bags[1][0].areas[0].items[1];
  assert.equal(nested.kind, "set");
  assert.equal(nested.areas[0].items[0].unitCents, 0);
  assert.deepEqual(nested.areas[0].items[0].extras, [60]);
  assert.deepEqual(others.map(o => o.unavailable), ["items", "items", "items", "items", "items",
    "amount", "adjustments", "amount", "items", "amount", "adjustments"]);
  assert.doesNotMatch(s.wire, /synthetic-private|payment_details|origin_name|coupon_code/);
  const projection = JSON.stringify(s.pipeline.at(-1).$project);
  for (const key of ["$$ROOT.total_price_with_tax", "$$bag.package_meals", "$$detail.amount", "$$coupon.discount_value", "$$extra.price"]) {
    assert.ok(projection.includes(key));
  }
  assert.doesNotMatch(projection, /order_creation_origin|order_origin_program|name|address|customer|coupon_code|credential/);
  assert.equal((await s.request({ ...request, schema: 4 })).error.code, "EXPORT_INVALID");
  s.tamper = v => v.replace('"extras":[60]', '"extras":[60],"name":"synthetic-private"');
  assert.equal((await s.request(request)).error.code, "EXPORT_INVALID");
});
