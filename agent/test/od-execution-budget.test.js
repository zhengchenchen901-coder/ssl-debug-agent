import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { syntheticSource } from "./helpers/order-source.js";
import { createExecutionBudget, issueOdTicket, odBudgetPolicy, odRoute } from "../od-execution-budget.js";

const type = "order-scenarios-preflight";
const header = { type, schema: 4, batch: "b".repeat(64), after: 100, through: 200 };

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
