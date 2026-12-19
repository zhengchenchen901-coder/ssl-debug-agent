import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import auth from "../plugins/remote-debug-agent/local-auth.cjs";
import { resolveDataDir } from "../plugins/remote-debug-agent/runtime-support.js";
import { orderContract, safeExportCode } from "./order-export-contract.js";
import { issueOdTicket, odBudgetPolicy, odCollectionRoute } from "./od-execution-budget.js";
import { postOdCollection } from "./od-collection-http.js";

async function main() {
  let request;
  const od = process.argv.length === 3 && process.argv[2] === "--od-release-test";
  try {
    if (process.argv.length !== 2 && !od) throw Error();
    const timer = setTimeout(() => process.stdin.destroy(Error()), 10000);
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > 98304) throw Error();
        chunks.push(chunk);
      }
      request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      orderContract(request);
      if (od && (!odBudgetPolicy(request.type) ||
          realpathSync(".") !== realpathSync(new URL("../../OD-Release-Test/", import.meta.url)) ||
          JSON.parse(readFileSync("package.json", "utf8")).name !== "od-release-test")) throw Error();
    } finally { clearTimeout(timer); }
  } catch { throw Error("EXPORT_INVALID"); }

  process.stdout.write(JSON.stringify(await sendOrderSource(request, od)) + "\n");
}

export async function callOrderSource(request) {
  return sendOrderSource(request, false);
}

async function sendOrderSource(request, od) {
  orderContract(request);
  const dir = resolveDataDir();
  const token = auth.readAuthToken(auth.resolveAuthFile(dir));
  const { port, host } = JSON.parse(readFileSync(path.join(dir, ".runtime", "agent-state.json"), "utf8"));
  if (host !== "127.0.0.1" || !Number.isInteger(port) || port < 1 || port > 65535) throw Error();
  const origin = "http://127.0.0.1:" + port;
  const nonce = randomBytes(32).toString("hex");
  const health = await fetch(origin + "/health", { redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { "X-Remote-Debug-Challenge": nonce } });
  const identity = await health.json();
  auth.verifyHealthProof(token, nonce, origin, identity);
  if (!health.ok || identity.mode !== "manager") throw Error();

  const policy = od ? odBudgetPolicy(request.type) : null;
  const ticket = policy && issueOdTicket(path.join(dir, ".runtime"), request);
  let response;
  try {
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (ticket) headers[policy.header] = ticket.nonce;
    const send = policy?.route === odCollectionRoute ? postOdCollection : fetch;
    response = await send(origin + (policy?.route ?? "/mongodb/source-export"), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(policy?.clientMs ?? 95000),
      headers, body: JSON.stringify(request),
    });
  } finally { if (ticket) ticket.dispose(); }
  if (response.status === 404) throw Error("EXPORT_UNAVAILABLE");
  const size = Number(response.headers.get("content-length"));
  if (!size || size > 25 * 1024 * 1024) throw Error("EXPORT_LIMIT");
  const body = await response.json();
  if (!response.ok || body.ok !== true) throw Error(safeExportCode(body.error?.code));
  orderContract(request, body.result);
  return body.result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => {
  process.stderr.write(safeExportCode(error?.message) + "\n");
  process.exitCode = 1;
});
