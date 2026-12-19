import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import auth from "../plugins/remote-debug-agent/local-auth.cjs";
import { resolveDataDir } from "../plugins/remote-debug-agent/runtime-support.js";
import { orderContract, safeExportCode } from "./order-export-contract.js";

async function main() {
  let request;
  try {
    if (process.argv.length !== 2) throw Error();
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
    } finally { clearTimeout(timer); }
  } catch { throw Error("EXPORT_INVALID"); }

  process.stdout.write(JSON.stringify(await callOrderSource(request)) + "\n");
}

export async function callOrderSource(request) {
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

  const response = await fetch(origin + "/mongodb/source-export", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(95000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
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
