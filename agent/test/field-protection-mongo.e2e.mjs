// Real, disposable Mongo 4.2 replica set + Node 12/driver 3.7.4. No saved
// instances/configuration/credentials or external ports are used.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { runMongoMutation } from "../mongodb-mutations.js";
import { importConfig } from "./helpers/import-fixture.js";
import { documentExecutionRiskFixture } from "./helpers/document-execution-risk-fixture.js";

test("real field transactions and independently approved revision preserve unrelated current values", { timeout: 120000 }, async t => {
  const suffix = randomBytes(5).toString("hex"), network = "rda-field-" + suffix, mongo = network + "-mongo", helper = network + "-node";
  const docker = (args, input) => execFileSync("docker", args, { input, encoding: "utf8", timeout: 30000, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const driver = path.resolve(import.meta.dirname, "../../../OD-Yennefer-BE/node_modules");
  let netCreated = false, mongoCreated = false, helperCreated = false;
  try {
    docker(["network", "create", "--internal", network]); netCreated = true;
    docker(["run", "-d", "--name", mongo, "--network", network, "yennefer-e2e-mongo:4.2.24", "mongod", "--replSet", "rda", "--bind_ip_all"]); mongoCreated = true;
    let initiated = false, ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        if (!initiated) { docker(["exec", mongo, "mongo", "--quiet", "--eval", `rs.initiate({_id:'rda',members:[{_id:0,host:'${mongo}:27017'}]})`]); initiated = true; }
        ready = docker(["exec", mongo, "mongo", "--quiet", "--eval", "db.isMaster().ismaster"]).trim() === "true";
        if (ready) break;
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(ready, true, "isolated replica set must become primary");
    docker(["run", "-d", "--name", helper, "--network", network, "--mount", `type=bind,source=${driver},target=/home/app/node_modules,readonly`, "-w", "/home/app", "node:12.22.12-alpine", "tail", "-f", "/dev/null"]); helperCreated = true;
    const node = script => docker(["exec", "-i", helper, "node"], script);
    node(`require('fs').writeFileSync('/home/app/config.json',JSON.stringify({test:{url:'mongodb://${mongo}:27017/test?replicaSet=rda'}}));`);
    const read = body => JSON.parse(node(`const {MongoClient}=require('/home/app/node_modules/mongodb');(async()=>{const c=await MongoClient.connect(JSON.parse(require('fs').readFileSync('/home/app/config.json')).test.url,{useUnifiedTopology:true});try{${body}}finally{await c.close()}})().catch(e=>{process.stderr.write(String(e.code));process.exitCode=1});`));
    const rows = ["a", "b"].map(id => ({ _id: id, belonged_group: "Koun", urls: [{ id: "link-" + id, type: "MAIN", source: "GROUP_URL", url: "alpha" }], metadata: 1 }));
    read(`await c.db('test').collection('members').insertMany(${JSON.stringify(rows)});console.log('true');`);
    const op = id => ({ database: "test", collection: "members", operation: "updateOne", filter: { _id: id, belonged_group: "Koun", "urls.0.id": "link-" + id, "urls.0.url": "alpha" }, update: { $set: { "urls.0.url": "koun" } } });
    const run = request => runMongoMutation(request, { config: importConfig, runSSH: async (_cmd, { stdin }) => { try { return { stdout: node(stdin), stderr: "", exitCode: 0, timedOut: false }; } catch (e) { return { stdout: String(e.stdout || ""), stderr: "", exitCode: e.status || 1, timedOut: false }; } } });
    read("const ObjectId=require('/home/app/node_modules/mongodb').ObjectID;await c.db('test').collection('members').insertOne({_id:new ObjectId('507f1f77bcf86cd799439011'),belonged_group:'Koun',urls:[{id:new ObjectId('507f1f77bcf86cd799439012'),type:'MAIN',source:'GROUP_URL',url:'alpha'}],metadata:1});console.log('true');");
    const oid = await run({ mode: "prepare", database: "test", collection: "members", operation: "updateOne", filter: { _id: { $oid: "507f1f77bcf86cd799439011" }, "urls.0.id": { $oid: "507f1f77bcf86cd799439012" } }, update: { $set: { "urls.0.url": "koun" } } });
    assert.equal(oid.protectionMode, "derived_fields_v1");
    await run({ mode: "commit", mutationId: oid.mutationId, planHash: oid.planHash, confirmation: "确认执行" });
    await run({ mode: "rollback", mutationId: oid.mutationId, planHash: oid.planHash, confirmation: "确认回滚" });
    read("const ObjectId=require('/home/app/node_modules/mongodb').ObjectID;await c.db('test').collection('members').updateOne({_id:new ObjectId('507f1f77bcf86cd799439011')},{$set:{'urls.0.source':null}});console.log('true');");
    const typed = await run({ mode: "prepare", database: "test", collection: "members", operation: "updateOne", filter: { _id: { $oid: "507f1f77bcf86cd799439011" }, "urls.0.id": { $oid: "507f1f77bcf86cd799439012" } }, update: { $set: { "urls.0.url": "koun" } } });
    assert.equal(typed.protectionMode, "derived_fields_v1");
    read("const ObjectId=require('/home/app/node_modules/mongodb').ObjectID;await c.db('test').collection('members').updateOne({_id:new ObjectId('507f1f77bcf86cd799439011')},{$set:{'urls.0.source':NaN}});console.log('true');");
    await assert.rejects(run({ mode: "commit", mutationId: typed.mutationId, planHash: typed.planHash, confirmation: "确认执行" }), { code: "MONGODB_MUTATION_CONFLICT" });
    read("const ObjectId=require('/home/app/node_modules/mongodb').ObjectID;await c.db('test').collection('members').updateOne({_id:new ObjectId('507f1f77bcf86cd799439011')},{$set:{'urls.0.source':'GROUP_URL'}});console.log('true');");
    const p = await run({ mode: "prepare", kind: "transaction", database: "test", operations: [op("a"), op("b")] });
    assert.equal(p.protectionMode, "derived_fields_v1");
    read("await c.db('test').collection('members').updateOne({_id:'b'},{$set:{'urls.0.url':'changed'}});console.log('true');");
    await assert.rejects(run({ mode: "commit", mutationId: p.mutationId, planHash: p.planHash, confirmation: "确认执行" }), { code: "MONGODB_MUTATION_CONFLICT" });
    assert.equal(read("console.log(JSON.stringify((await c.db('test').collection('members').findOne({_id:'a'})).urls[0].url));"), "alpha", "first write must be aborted with second guard failure");
    read("await c.db('test').collection('members').updateOne({_id:'b'},{$set:{'urls.0.url':'alpha'}});console.log('true');");
    const h = { state: { rows: new Map() }, key: id => JSON.stringify(id), run };
    const x = await documentExecutionRiskFixture(t, { harness: h, transaction: true, replacement: true, editRow: r => rows.find(d => d._id === r._id), editOperation: r => op(r.filter._id) });
    const old = await x.prepare(); await x.approve(old); x.f.call("execution_risk_reserve", { riskPlanId: old.riskPlanId, reviewHash: old.reviewHash });
    read("await c.db('test').collection('members').updateMany({},{$set:{metadata:2}});console.log('true');");
    const revision = await x.pub({ mode: "prepare_field_revision", riskPlanId: old.riskPlanId }); await x.approve(revision);
    read("await c.db('test').collection('members').updateMany({},{$set:{metadata:3}});console.log('true');");
    const child = await x.next(revision); assert.equal(child.result.retirement.closedTargets.length, 2);
    const execute = async mode => {
      const request = { mutationId: child.mutationId, planHash: child.planHash, confirmation: mode === "commit" ? "确认执行" : "确认回滚" };
      const intent = x.f.call("intent", { route: "/mongodb/mutations/" + (mode === "commit" ? "execute" : "rollback"), request, identity: { instanceId: x.f.instance.id, ...request } });
      const execution = x.f.call("claim_execution", { id: intent.id, operationId: "real-field-" + mode, attempt: intent.executionAttempt });
      return run({ ...request, mode, _businessExecution: execution });
    };
    await execute("commit");
    read("await c.db('test').collection('members').updateMany({},{$set:{metadata:4}});console.log('true');");
    await execute("rollback");
    const final = read("console.log(JSON.stringify(await c.db('test').collection('members').find({}).toArray()));");
    assert.ok(final.every(d => d.metadata === 4 && d.urls[0].url === "alpha"));
    console.log(JSON.stringify({ realMongo: "4.2.24", helperNode: "12.22.12", driver: "3.7.4", atomicAbortVerified: true, fieldRollbackVerified: true, independentApproval: "isolated substitute", network: "dedicated internal without published ports" }));
  } finally {
    if (helperCreated) docker(["rm", "-fv", helper]);
    if (mongoCreated) docker(["rm", "-fv", mongo]);
    if (netCreated) docker(["network", "rm", network]);
  }
});
