import fs from "node:fs";
import path from "node:path";
import express from "express";
import { writeAuditLog } from "./audit.js";
import { setTimeout as delay } from "node:timers/promises";
import { quotePosixArgument } from "./ssh.js";
import { REMOTE_RESOURCE_RUNTIME_SOURCE } from "./remote-resource-runtime-source.js";
import { normalizeMongoConfig } from "./mongodb.js";
import { createOrderContract, orderContract, exportErrors, safeExportCode } from "./order-export-contract.js";
import { createOrderGovernance } from "./order-governance.js";
import { remoteOrders } from "./order-export-remote.js";
import { consumeOdTicket, createExecutionBudget, odBudgetPolicy, odRoute, odCollectionRoute } from "./od-execution-budget.js";

const route = "/mongodb/source-export";
const maximum = 24 * 1024 * 1024;
// 仅允许在源码中注册完整的请求校验、执行器和目标策略。
const orders = { validate: orderContract, remote: remoteOrders, instance: "default", database: "yenneferbak" };
const definitions = new Map([
  ["order-scenarios-discover", orders],
  ["order-scenarios-export", orders],
  ["order-scenarios-preflight", orders],
]);

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function authorize(def, mongo) {
  if (mongo?.enabled !== true) fail("EXPORT_DENIED");
  if (mongo.database !== def.database) fail("EXPORT_DATABASE");
  if (!Array.isArray(mongo.allowedDatabases) || !mongo.allowedDatabases.includes(def.database)) fail("EXPORT_DENIED");
  return normalizeMongoConfig(mongo);
}

// 命令只包含固定代码。请求、只读连接描述和逐批预算经标准输入传递。
async function runSource(remote, validate, runtime, errors, maximum, createBudget, policy, governance) {
  const emit = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write = () => true;
  const timer = setTimeout(() => process.exit(1), policy ? policy.watchdogMs : 55000);
  const input = require("readline").createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  let budget;
  function deliver(value) {
    emit(JSON.stringify(policy ? { extensions: budget ? budget.used() : 0, value } : value));
  }
  try {
    const frame = (await lines.next()).value;
    if (Buffer.byteLength(frame) > 131072) throw Error("EXPORT_LIMIT");
    const { request, mongo } = JSON.parse(frame);
    let revision = 0, permits = 0, until = 0, pending = 0;
    budget = createBudget(policy);
    const meter = runtime({ cpuPercent: 30, rssLimitBytes: 256 * 1048576 });
    async function checkpoint(bytes = 0, flush = false) {
      if (!flush && (!permits || Date.now() >= until)) {
        emit("?");
        const grant = JSON.parse((await lines.next()).value);
        if (!grant.parallelism || !grant.cpuMilliCores || !meter.update(grant, ++revision)) throw Error("EXPORT_BUDGET");
        permits = 16;
        until = Date.now() + 1000;
      }
      permits--;
      try {
        pending += bytes;
        if (flush || !permits || pending >= 32768) {
          await meter.consume("read", pending);
          await meter.consume("process", pending);
          pending = 0;
        } else meter.health();
      } catch { throw Error("EXPORT_BUDGET"); }
    }
    const result = await remote(request, mongo, validate, checkpoint, budget.remaining, governance);
    await checkpoint(0, true);
    const json = JSON.stringify(result);
    if (Buffer.byteLength(json) > maximum) throw Error("EXPORT_LIMIT");
    budget.remaining();
    // 正式采集可能接近输出上限，复用已校验的序列化结果。
    if (policy) emit('{"extensions":' + budget.used() + ',"value":' + json + '}');
    else emit(json);
  } catch (e) {
    deliver({ code: errors.includes(e && e.message) ? e.message : "EXPORT_INCOMPLETE" });
  } finally {
    clearTimeout(timer);
    input.close();
    process.stdin.destroy();
  }
}

// 由本机 RDA 管理员独立绑定范围，禁止请求体指定授权或文件路径。
function localGrant(config) {
  const file = path.resolve(path.dirname(config.runtime.statePath), "..", "order-scenarios.scope");
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 66) fail("EXPORT_DENIED");
    const scope = fs.readFileSync(file, "utf8").trim();
    if (!/^[a-f0-9]{64}$/.test(scope)) fail("EXPORT_DENIED");
    return scope;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    fail("EXPORT_DENIED");
  }
}

async function execute(def, request, config, operation, runSSH, resources, policy, audit) {
  if (config.instanceId !== def.instance) fail("EXPORT_DENIED");
  const mongo = authorize(def, config.mongodb);
  mongo.grant = localGrant(config);
  if (!resources) fail("EXPORT_BUDGET");
  const taskId = resources.register({ type: "mongo_export",
    label: policy?.route === odCollectionRoute ? "OD 历史订单采集（长任务）" : "订单场景只读采集" });
  let status = "failed";
  const controller = new AbortController();
  const signal = AbortSignal.any([operation.signal, controller.signal]);
  try {
    resources.update(taskId, { status: "starting", phase: "waiting_resources" });
    await resources.wait(taskId, signal);
    const source = REMOTE_RESOURCE_RUNTIME_SOURCE + "\n(" + runSource + ")(" + def.remote + "," +
      "(" + createOrderContract + ")(require('crypto')),createRemoteResourceRuntime," + JSON.stringify(Object.keys(exportErrors)) + "," +
      maximum + "," + createExecutionBudget + "," + JSON.stringify(policy) + "," + createOrderGovernance + ");";
    const command = "node --max-old-space-size=160 -e " + quotePosixArgument(source);
    let channel, waiting = false, batches = 0, bytes = 0;
    const chunks = [];
    async function grant() {
      waiting = true;
      resources.update(taskId, { inFlight: false, status: "running", phase: "waiting_resources",
        progress: { nextBatch: batches } });
      await resources.synchronize(taskId);
      let budget;
      do {
        budget = await resources.wait(taskId, signal);
        if (budget.dispatchDelayMs) await delay(budget.dispatchDelayMs, undefined, { signal });
      } while (budget !== resources.budget(taskId));
      signal.throwIfAborted();
      resources.update(taskId, { inFlight: true, phase: "reading" });
      batches++;
      waiting = false;
      channel.write(JSON.stringify(budget) + "\n");
    }
    const stdin = JSON.stringify({ request, mongo }) + "\n";
    if (Buffer.byteLength(stdin) > 131072) fail("EXPORT_LIMIT");
    const output = await runSSH(command, {
      config, operation: { ...operation, signal }, taskType: "mongo_export", resourceTaskId: taskId,
      priority: "background", captureStdout: false, keepStdinOpen: true,
      stdin,
      onChannel(stream) { channel = stream; },
      onStdoutChunk(chunk) {
        // 源端等待单字节请求的答复后才继续，最终只接受一个 JSON 对象。
        if (!bytes && chunk.length === 1 && chunk[0] === 63 && !waiting && channel) {
          grant().catch(() => controller.abort(Object.assign(Error("EXPORT_BUDGET"), { code: "EXPORT_BUDGET" })));
          return;
        }
        bytes += chunk.length;
        // 为固定续期计数信封保留空间，解包后仍执行原始载荷上限。
        if (bytes > maximum + (policy ? 32 : 0)) fail("EXPORT_LIMIT");
        chunks.push(chunk);
      },
    });
    if (output.timedOut || controller.signal.aborted) fail("EXPORT_BUDGET");
    if (output.exitCode !== 0 || output.stderr || output.stderrTruncated || output.stdoutTruncated ||
        signal.aborted || waiting || !bytes) fail("EXPORT_INCOMPLETE");
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { fail("EXPORT_INCOMPLETE"); }
    if (policy) {
      if (!Number.isInteger(data?.extensions) || data.extensions < 0 || data.extensions > policy.maxExtensions) fail("EXPORT_INVALID");
      audit.budgetExtensions = data.extensions;
      data = data.value;
      if (!data || Buffer.byteLength(JSON.stringify(data)) > maximum) fail("EXPORT_LIMIT");
    }
    if (data?.code) fail(safeExportCode(data.code));
    if (!batches) fail("EXPORT_BUDGET");
    if (localGrant(config) !== mongo.grant) fail("EXPORT_SCOPE");
    try { def.validate(request, data); } catch { fail("EXPORT_INVALID"); }
    status = "completed";
    return data;
  } finally {
    controller.abort();
    resources.update(taskId, { status: operation.signal.aborted ? "cancelled" : status, phase: "finished", inFlight: false });
  }
}

export function installExportParser(app) {
  app.use(route, express.json({ limit: "96kb", inflate: false }));
  app.use(route, (_error, _req, res, _next) => {
    res.status(400).json({ ok: false, error: { code: "EXPORT_INVALID" } });
  });
}

export function installSourceExports(app, { config, registry, workerManager, resourceClient, runSSH, createRequestOperation }) {
  // 独立于通用查询、任务输出与实例记忆。两层都验证，审计失败也不交付。
  let busy = false;
  app.post([route, odRoute, odCollectionRoute], async (req, res) => {
    const start = Date.now();
    const def = definitions.get(req.body?.type);
    const audit = { tool: def ? req.body.type : "source-export", phase: registry ? "manager" : "worker" };
    let acquired = false;
    try {
      if (!def) fail("EXPORT_INVALID");
      try { def.validate(req.body); } catch { fail("EXPORT_INVALID"); }
      const od = req.path === odRoute || req.path === odCollectionRoute;
      const policy = od ? odBudgetPolicy(req.body.type) : null;
      if (od && (policy?.route !== req.path || (registry && !consumeOdTicket(path.dirname(config.runtime.statePath),
        req.get(policy.header), req.body)))) fail("EXPORT_DENIED");
      if (busy) fail("EXPORT_LIMIT");
      acquired = busy = true;
      const operation = createRequestOperation(req, res, policy?.route === odCollectionRoute ? odCollectionRoute : route, config, audit.phase);
      let result;
      if (registry) {
        const instance = registry.getInternal(def.instance);
        if (!instance?.enabled || instance.id !== def.instance) fail("EXPORT_DENIED");
        authorize(def, instance.mongodb);
        const response = await workerManager.callInstance(def.instance, policy?.route ?? route, req.body, {}, { signal: operation.signal, deadlineAt: operation.deadlineAt });
        if (response.ok !== true || response.instanceId !== def.instance) fail("EXPORT_INCOMPLETE");
        result = response.result;
      } else {
        result = await execute(def, req.body, config, operation, runSSH, resourceClient, policy, audit);
      }
      try { def.validate(req.body, result); } catch { fail("EXPORT_INVALID"); }
      operation.signal.throwIfAborted();
      await writeAuditLog(config.audit.logPath, { ...audit, ok: true, resultCount: result.count, stores: result.stores, durationMs: Date.now() - start });
      res.json({ ok: true, result });
    } catch (error) {
      const code = safeExportCode(error?.code);
      await writeAuditLog(config.audit.logPath, { ...audit, ok: false, errorCode: code, durationMs: Date.now() - start }).catch(() => {});
      res.status(exportErrors[code]).json({ ok: false, error: { code } });
    } finally {
      if (acquired) busy = false;
    }
  });
}
