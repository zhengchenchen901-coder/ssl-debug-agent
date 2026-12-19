import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { syntheticSource } from "./helpers/order-source.js";
import { createExecutionBudget, issueOdTicket, odBudgetPolicy, odRoute } from "../od-execution-budget.js";
import { operationPolicy } from "../operation.js";
import { postOdCollection } from "../od-collection-http.js";
import { createServer } from "node:http";
import { once } from "node:events";

const type = "order-scenarios-preflight";
const header = { type, schema: 4, batch: "b".repeat(64), after: 100, through: 200 };
const collection = odBudgetPolicy("order-scenarios-export");

test("正式采集初始三分钟，续期三次各一分钟，连接和清理有独立余量", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const task = createExecutionBudget(collection);
  assert.equal(operationPolicy(collection.route).maxMs, 390000);
  assert.equal(operationPolicy(collection.route).defaultMs, 390000);
  assert.equal(collection.clientMs, 395000);
  assert.equal(collection.watchdogMs, 370000);
  assert.equal(operationPolicy("/mongodb/source-export").defaultMs, 90000);
  t.mock.timers.tick(179999);
  assert.equal(task.remaining(), 1);
  for (let count = 1; count <= 3; count++) {
    t.mock.timers.tick(1);
    assert.equal(task.remaining(), 10000);
    assert.equal(task.used(), count);
    t.mock.timers.tick(59999);
    assert.equal(task.remaining(), 1);
  }
  t.mock.timers.tick(1);
  assert.throws(() => task.remaining(), /EXPORT_BUDGET/);
  assert.equal(task.used(), 3);
});

test("长任务只使用本机采集入口，等待响应期间支持取消", async t => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + server.address().port;
  const controller = new AbortController();
  const options = { body: "{}", signal: controller.signal };
  assert.throws(() => postOdCollection(base + odRoute, options), /EXPORT_DENIED/);
  const received = once(server, "request");
  const pending = postOdCollection(base + collection.route, options);
  await received;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("只有 OD 正式采集票据可用长预算，采集超限不重试", async t => {
  const s = await syntheticSource(t);
  const dir = path.dirname(s.config.runtime.statePath);
  const body = s.approved({ ...header, type: "order-scenarios-export" });
  const run = (input, nonce) => s.request(input, undefined, collection.route, { [collection.header]: nonce });
  const ticket = issueOdTicket(dir, body);
  assert.equal((await run(s.approved(header), ticket.nonce)).error.code, "EXPORT_DENIED");
  assert.equal((await run(body, "0".repeat(64))).error.code, "EXPORT_DENIED");
  assert.equal((await run({ ...body, timeoutMs: 900000 }, ticket.nonce)).error.code, "EXPORT_INVALID");
  s.delay = 60000;
  assert.equal((await s.request(body)).error.code, "EXPORT_BUDGET");
  s.elapsed = 0;
  assert.equal((await run(body, ticket.nonce)).result?.count, 0);
  assert.equal(JSON.parse(s.wire).extensions, 0);
  assert.equal((await run(body, ticket.nonce)).error.code, "EXPORT_DENIED");
  for (const [ms, used] of [[100000, 1], [130000, 2], [160000, 3], [185000, 3]]) {
    s.elapsed = 0;
    s.delay = ms;
    const result = await run(body, issueOdTicket(dir, body).nonce);
    if (ms === 185000) assert.equal(result.error?.code, "EXPORT_BUDGET");
    else assert.equal(result.result?.count, 0);
    assert.equal(JSON.parse(s.wire).extensions, used);
  }
  assert.equal(s.executions, 6);
});

test("续期逐次累计，单命令最多十秒，第四次失败，新任务从零开始", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const task = createExecutionBudget(odBudgetPolicy(type));
  const plain = createExecutionBudget(null);
  assert.equal(task.remaining(), 10000);
  t.mock.timers.tick(44999);
  assert.equal(task.remaining(), 1);
  assert.equal(task.used(), 0);
  for (let count = 1; count <= 3; count++) {
    t.mock.timers.tick(count === 1 ? 1 : 10000);
    assert.equal(task.remaining(), 10000);
    assert.equal(task.used(), count);
    assert.throws(() => plain.remaining(), /EXPORT_BUDGET/);
  }
  t.mock.timers.tick(10000);
  assert.throws(() => task.remaining(), /EXPORT_BUDGET/);
  assert.equal(task.used(), 3);
  assert.equal(createExecutionBudget(odBudgetPolicy(type)).used(), 0);
});

test("OD 专用预检验证票据、名单和预算，普通入口不续期", async t => {
  const s = await syntheticSource(t);
  const dir = path.dirname(s.config.runtime.statePath);
  const request = s.approved(header);
  const ordinary = s.approved({ ...header, type: "order-scenarios-export" });
  const od = (body, nonce) => s.request(body, undefined, odRoute, nonce ? { "X-OD-Preflight": nonce } : {});
  const ticket = issueOdTicket(dir, request);
  assert.equal((await od(request)).error.code, "EXPORT_DENIED");
  assert.equal((await od({ ...request, through: 201 }, ticket.nonce)).error.code, "EXPORT_DENIED");
  assert.equal((await od({ ...request, maxExtensions: 99 }, ticket.nonce)).error.code, "EXPORT_INVALID");
  for (const body of [ordinary, { type: "order-scenarios-discover", schema: 4 }]) {
    const other = issueOdTicket(dir, body);
    assert.equal((await od(body, other.nonce)).error.code, "EXPORT_DENIED");
    other.dispose();
  }
  assert.equal(s.executions, 0);
  // 索引耗时同时参与剩余预算预留检查，模拟单次续期和三次续期。
  s.delay = 23000;
  assert.equal((await s.request(request)).error.code, "EXPORT_BUDGET");
  s.elapsed = 0;
  assert.equal((await od(request, ticket.nonce)).result?.count, 0);
  assert.equal((await od(request, ticket.nonce)).error.code, "EXPORT_DENIED");
  for (const delay of [33000, 38000]) {
    s.elapsed = 0;
    s.delay = delay;
    const result = await od(request, issueOdTicket(dir, request).nonce);
    if (delay === 33000) assert.equal(result.result?.count, 0);
    else assert.equal(result.error?.code, "EXPORT_BUDGET");
  }
  assert.equal(s.executions, 4);
  assert.equal(s.audits, 0);
  const audit = fs.readFileSync(s.config.audit.logPath, "utf8");
  assert.ok(!audit.includes(ticket.nonce));
  const rows = audit.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.filter(r => r.budgetExtensions !== undefined).map(r => [r.budgetExtensions, r.ok]),
    [[1, true], [3, true], [3, false]]);
});
