import vm from "node:vm";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { RemoteResourceManager } from "../../remote-resource-manager.js";
import { WorkerResourceClient } from "../../worker-resource-client.js";
import { once, EventEmitter } from "node:events";
import { createApp, createManagerApp } from "../../server.js";
import { loadConfig } from "../../config.js";

export function order(n, time) {
  return {
    _id: { toHexString: () => n.toString(16).padStart(24, "0") }, create_time: time,
    status: "4", payment_status: "0", payment_type: "1", channels: 1, channel: "COD", type: "1",
    order_creation_origin: "OD_WEB", order_origin_program: "Ordelivery", total_price_with_tax: 12.34,
    bags: [{ dishs: [{ dish_type: "0", num: 2, origin_price: 6.17 }] }],
    address: "synthetic-private", payment_details: [{ id: "synthetic-private" }],
  };
}

export async function syntheticSource(t, apps = { createApp, createManagerApp }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rda-order-"));
  const dir = path.join(base, "RemoteDebugAgent");
  fs.mkdirSync(dir);
  const statePath = path.join(dir, ".runtime", "agent-state.json");
  const config = loadConfig({ REMOTE_DEBUG_RUNTIME_STATE_PATH: statePath, REMOTE_DEBUG_INSTANCE_ID: "default" }, dir);
  config.mongodb = { enabled: true, configPath: "/home/app/synthetic.json", driverPath: "/home/app/synthetic",
    configProfile: "example", database: "yenneferbak", uriKey: "url" };
  const names = ["Res_EXAMPLE1_Order", "Res_EXAMPLE1_History_Order"];
  config.mongodb.allowedDatabases = ["yenneferbak"];
  config.mongodb.allowedCollections = ["Restaurant"];
  const data = {
    stores: [{ string_id: "EXAMPLE1", time_zone: "UTC" }], byName: {}, inventories: 0, audits: 0, aborts: 0,
    base, config, names, current: [], history: [], pages: 0, executions: 0,
    policy: { discovery: true, database: "yenneferbak", profile: "example", restaurants: ["EXAMPLE1"], absent: [], retired: [], historicalZones: { EXAMPLE1: "UTC" }, clock: "wall-iso/date-utc", currency: "EUR",
      key: crypto.randomBytes(32).toString("hex") },
  };
  const files = {
    constants: {}, openSync: () => {
      if (data.missingPolicy) throw Object.assign(Error(), { code: "ENOENT" });
      return 1;
    }, closeSync() {},
    fstatSync: () => ({ isFile: () => true, nlink: 1, mode: 0o600, uid: 123, size: 400 }),
    readFileSync: file => file === 1 ? data.policyText ?? JSON.stringify(data.policy) :
      JSON.stringify({ example: { url: "synthetic-private", ...data.profile } }),
  };
  function cursor(values, pageSize) {
    let i = 0;
    return {
      hasNext: () => i < values.length,
      next() {
        if (pageSize && data.error) throw Error("synthetic-private");
        if (pageSize && i % pageSize === 0) data.pages++;
        return values[i++];
      },
      close() {},
    };
  }
  class MongoClient {
    events = {};
    on(name, fn) { this.events[name] = fn; }
    async connect() {}
    async close() {}
    startSession() {
      const events = this.events;
      return this.session = {
        txnNumber: 0,
        startTransaction(opts) {
          if (this.active) throw Error();
          this.txnNumber++;
          this.startedAt = data.elapsed || 0;
          data.snapshot = opts.readConcern.level;
          this.active = this.first = true;
        },
        inTransaction() { return this.active; },
        abortTransaction() {
          this.active = false;
          data.aborts++;
          if (data.abortCode && this.txnNumber === 2) {
            events.commandFailed({ commandName: "abortTransaction", failure: { code: data.abortCode } });
            return;
          }
          if (!data.abortError) events.commandSucceeded({ commandName: "abortTransaction", reply: { ok: 1 } });
        },
        endSession() {},
      };
    }
    db(name) {
      const client = this;
      if (name === undefined) return { databaseName: data.database ?? "yenneferbak" };
      (data.selectedDatabases ||= []).push(name);
      const events = this.events;
      return {
        databaseName: data.selectedDatabase ?? name,
        command(cmd) {
          if (cmd.connectionStatus && cmd.showPrivileges) {
            const grant = (collection, ...actions) => ({ resource: { db: data.grantDatabase ?? "yenneferbak", collection }, actions });
            return { authInfo: { authenticatedUsers: [{ user: "synthetic" }], authenticatedUserPrivileges: data.privileges ||
              [grant("", "listCollections"), grant("Restaurant", "find"),
                ...(Array.isArray(data.policy.restaurants) ? data.policy.restaurants : data.stores.map(s => s.string_id)).flatMap(id => ["_Order", "_History_Order"].map(suffix => grant("Res_" + id + suffix, "find", "listIndexes"))),
                ...(data.extra || [])] } };
          }
          if (cmd.isMaster) return { setName: "synthetic", ismaster: true, logicalSessionTimeoutMinutes: 30,
            maxWireVersion: 8, ...data.hello };
          throw Error();
        },
        listCollections({ name: pattern }) {
          data.inventories++;
          return cursor(["Restaurant", ...names].filter(n => pattern.test(n)).map(name =>
            ({ name, type: "collection", info: { uuid: name + (data.change && client.indexChecked ? 1 : 0) } })));
        },
        collection(name) {
          (data.opened ||= []).push(name);
          const docs = data.byName[name] ?? (name === names[0] ? data.current : name === names[1] ? data.history : []);
          return {
            listIndexes() {
              client.indexChecked = true;
              if (client.session.active) data.indexInTransaction = true;
              if (data.delay) data.elapsed = data.delay;
              (data.indexReads ||= []).push(name);
              return cursor(data.indexes || [{ name: "order_range", key: { create_time: 1, _id: 1 },
                ...data.index }]);
            },
            aggregate(pipeline, options) {
              const session = options.session;
              if (options.allowDiskUse !== false || !options.maxTimeMS || !session.active) throw Error();
              if ((data.elapsed || 0) - session.startedAt > data.lifetime) throw Object.assign(Error(), { code: 290 });
              events.commandStarted({ commandName: "aggregate", command: { aggregate: name, lsid: {}, txnNumber: session.txnNumber,
                autocommit: false, startTransaction: session.first, readConcern: { level: data.noSnapshot ? "local" : data.snapshot } } });
              session.first = false;
              if (name === "Restaurant") {
                data.projection = pipeline;
                const stores = session.txnNumber === 2 && data.changedStores || data.stores;
                return cursor(stores.slice(0, pipeline[0].$limit));
              }
              if (data.orderCode) throw Object.assign(Error("synthetic-private"), { code: data.orderCode });
              (data.orderTransactions ||= new Set()).add(session.txnNumber);
              if (!["order_range", "_id_"].includes(options.hint)) throw Error();
              const success = docs.filter(d => d.status === "4" && ["0", "1"].includes(d.payment_status));
              const match = (o, range) => typeof o.create_time === typeof range.$gt &&
                o.create_time > range.$gt && o.create_time <= range.$lte;
              if (pipeline.at(-1).$facet) {
                data.audits++;
                data.auditPipeline = pipeline;
                const ranges = pipeline.at(-1).$facet.stats[1].$group.count.$sum.$cond[0].$or.map(expr =>
                  ({ $gt: expr.$and[0].$gt[1], $lte: expr.$and[1].$lte[1] }));
                const total = data.limit ? 50001 : success.length;
                const count = data.limit ? total : success.filter(o => ranges.some(range => match(o, range))).length;
                return cursor(data.noStats ? [] : [{ scanned: [{ n: data.scanned ?? Math.max(docs.length, total) }], stats: total || data.invalidTime ?
                  [{ total, count, invalid: data.invalidTime ? 1 : 0 }] : [] }]);
              }
              data.pipeline = pipeline;
              const selected = success.filter(o => pipeline.find(stage => stage.$match?.$or).$match.$or.some(f => match(o, f.create_time)));
              if (data.cut) selected.pop();
              return cursor(selected, options.batchSize);
            },
          };
        },
      };
    }
  }
  class SourceDate extends Date {
    // 模拟时间只改变当前时刻，驱动返回的原生日期仍属于 Date。
    static [Symbol.hasInstance](value) { return value instanceof Date; }
    static now() { return Date.now() + (data.elapsed || 0); }
  }
  const proc = new EventEmitter();
  const resources = new RemoteResourceManager();
  const resourceClient = new WorkerResourceClient({ instanceId: "default", processObject: proc, send(frame) {
    const reply = f => setImmediate(() => proc.emit("message", f));
    if (frame.type === "resource_hello") resources.attach("default", frame.epoch, reply);
    if (frame.type === "resource_task") resources.report("default", frame.epoch, frame.task);
    if (frame.type === "resource_sync") {
      resources.rebalance();
      reply({ ...frame, type: "resource_sync_ack" });
    }
  } });
  data.resourceClient = resourceClient;
  data.sample = memoryAvailableBytes => resources.sample("default", resourceClient.epoch, {
    cpuCores: 4, cpuBusyRatio: 0.1, memoryAvailableBytes, totalMemoryBytes: 8 * 1024 ** 3, load1: 0.1, ioWaitRatio: 0 });
  data.sample(4 * 1024 ** 3);
  const sampling = setInterval(() => data.sample(4 * 1024 ** 3), 5000);
  t.after(() => clearInterval(sampling));
  t.after(() => { resourceClient.close(); resources.close(); });
  async function runSSH(command, opts) {
    if (!command.startsWith("node --max-old-space-size=160 -e '") || opts.taskType !== "mongo_export" ||
        !opts.resourceTaskId || !opts.keepStdinOpen) throw Error();
    data.command = command;
    data.executions++;
    const stdin = new PassThrough();
    stdin.write(opts.stdin);
    opts.onChannel(stdin);
    opts.operation.signal.addEventListener("abort", () => stdin.end(), { once: true });
    const output = [];
    const source = command.slice(command.indexOf("'") + 1, -1).replaceAll("'\"'\"'", "'");
    await vm.runInNewContext(source, {
      setTimeout, clearTimeout, setImmediate, Date: data.delay ? SourceDate : Date, Buffer,
      require: name => {
        if (name === "fs") return files;
        if (name === "crypto") return crypto;
        if (name === "readline") return readline;
        if (name === config.mongodb.driverPath) return { MongoClient };
        throw Error();
      },
      process: { stdin, cpuUsage: () => ({ user: 0, system: 0 }), memoryUsage: () => ({ rss: data.rss || 1000 }),
        getuid: () => 123, stdout: { write(v) {
          if (v !== "?") return output.push(v);
          data.boundaries = (data.boundaries || 0) + 1;
          data.onBoundary?.();
          opts.onStdoutChunk(Buffer.from(v));
        } }, stderr: {} },
    });
    data.wire = output.join("");
    opts.onStdoutChunk(Buffer.from(data.tamper ? data.tamper(data.wire) : data.wire));
    return { exitCode: 0, stdoutTruncated: data.truncated, timedOut: data.timedOut };
  }

  const servers = [];
  t.after(() => {
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    fs.rmSync(base, { recursive: true, force: true });
  });
  async function listen(app) {
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    return server.address().port;
  }
  const authToken = crypto.randomBytes(32).toString("hex");
  const worker = await listen(apps.createApp({ config, runSSH, resourceClient, authToken }));
  const registry = { getInternal: id => ({ id, enabled: !data.disabled, mongodb: config.mongodb }) };
  const workerManager = {
    async callInstance(id, route, body, _headers, { signal }) {
      const response = await fetch("http://127.0.0.1:" + worker + route, {
        method: "POST", signal, headers: { Authorization: "Bearer " + authToken, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const value = await response.json();
      if (!response.ok) throw value.error;
      return { ...value, instanceId: id };
    },
  };
  const app = apps.createManagerApp({ config, cwd: dir, registry, workerManager, privacyService: {}, resourceManager: {} });
  const port = await listen(app);
  fs.writeFileSync(statePath, JSON.stringify({ host: "127.0.0.1", port }));
  // 独立合成旧范围，防止协议升级改变已有水位绑定。
  data.approved = header => {
    const ids = [...(Array.isArray(data.policy.restaurants) ? data.policy.restaurants : data.stores.map(s => s.string_id))].sort();
    const mac = text => crypto.createHmac("sha256", Buffer.from(data.policy.key || "00", "hex")).update(text).digest("hex");
    const zone = id => data.stores.find(s => s.string_id === id)?.time_zone || "UTC";
    const targets = ["Restaurant", ...ids.flatMap(id => ["Res_" + id + "_Order", "Res_" + id + "_History_Order"])];
    const clock = "wall-iso/date-utc", currency = "EUR";
    const scope = mac("scope:v3:registered-pairs:yenneferbak:" + JSON.stringify([
      "example", clock, currency, ids.map(id => [id, zone(id)]), targets.map(n => [n, n + "0"])]));
    const entries = ids.map(id => [mac("restaurant:v4:yenneferbak:" + id), zone(id)]).sort();
    const digest = crypto.createHash("sha256").update(JSON.stringify([4, 1, scope, clock, currency, entries])).digest("hex");
    return { ...header, version: 1, policy: { clock, currency, scope, entries }, digest };
  };
  data.request = async (body, signal, route = "/mongodb/source-export", headers = {}) => {
    if (body.fixture) { const { fixture, ...header } = body; body = data.approved(header); }
    const response = await fetch("http://127.0.0.1:" + port + route, {
      method: "POST", signal, headers: { ...headers, Authorization: "Bearer " + app.locals.authToken, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.json();
  };
  return data;
}
