import { request } from "node:http";
import { odCollectionRoute } from "./od-execution-budget.js";

// 长任务可能在数分钟后才返回响应头。仅此本机入口由上层截止信号统一控制，禁止重定向。
export function postOdCollection(url, { headers, body, signal }) {
  const target = new URL(url);
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || target.pathname !== odCollectionRoute ||
      target.search || target.username || target.password || !signal) throw Error("EXPORT_DENIED");
  return new Promise((resolve, reject) => {
    const req = request(target, { method: "POST", headers, signal, agent: false }, res => {
      const length = Number(res.headers["content-length"]);
      if (!Number.isSafeInteger(length) || length <= 0 || length > 25 * 1024 * 1024) {
        res.destroy();
        reject(Error("EXPORT_LIMIT"));
        return;
      }
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        if (!res.complete) return reject(Error("EXPORT_INCOMPLETE"));
        const content = Buffer.concat(chunks).toString("utf8");
        resolve({
          status: res.statusCode, ok: res.statusCode === 200,
          headers: new Headers({ "content-length": String(length) }),
          text: async () => content, json: async () => JSON.parse(content),
        });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
