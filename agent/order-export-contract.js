import crypto from "node:crypto";

export function createOrderContract(crypto) {
  return function orderContract(request, result) {
    function check(condition) {
      if (!condition) throw new Error("EXPORT_INVALID");
    }
    const exact = (obj, keys) => obj && typeof obj === "object" && !Array.isArray(obj) &&
      JSON.stringify(Object.keys(obj).sort()) === JSON.stringify(keys.split(" "));
    const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
    const number = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
    const discover = request && request.type === "order-scenarios-discover";
    const validZone = value => {
      if (typeof value !== "string" || value.length > 64 || !/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z_+-]+)+)$/.test(value)) return false;
      try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
    };
    function entries(list, candidates) {
      check(Array.isArray(list) && list.length <= 512);
      let last = "";
      for (const pair of list) {
        check(Array.isArray(pair) && pair.length === 2 && hash(pair[0]) && pair[0] > last &&
          ((candidates && pair[1] === null) || validZone(pair[1])));
        last = pair[0];
      }
    }
    check(request && request.schema === 4 && Buffer.byteLength(JSON.stringify(request)) <= 98304);
    if (discover) check(exact(request, "schema type"));
    else {
      check(exact(request, "after batch digest policy schema through type version") &&
        ["order-scenarios-export", "order-scenarios-preflight"].includes(request.type) &&
        hash(request.batch) && number(request.after, 1, Date.now()) &&
        number(request.through, request.after + 1, Math.min(Date.now(), request.after + 31 * 86400000)) &&
        number(request.version, 1, Number.MAX_SAFE_INTEGER));
      const p = request.policy;
      check(exact(p, "clock currency entries scope") && p.clock === "wall-iso/date-utc" && p.currency === "EUR" && hash(p.scope));
      entries(p.entries, false);
      check(p.entries.length && request.digest === crypto.createHash("sha256")
        .update(JSON.stringify([4, request.version, p.scope, p.clock, p.currency, p.entries])).digest("hex"));
    }
    if (arguments.length === 1) return;
    check(result && result.schema === 4 && result.type === request.type && hash(result.scope));
    const stats = result.stores;
    check(exact(stats, "currentOnly fallback historyOnly missing orphan paired registered") &&
      Object.values(stats).every(n => number(n, 0, 1024)) && stats.registered <= 512 &&
      stats.paired + stats.historyOnly + stats.currentOnly + stats.missing === stats.registered &&
      stats.fallback <= 2 * stats.paired);

    if (discover) {
      check(exact(result, "candidates schema scope stores type") && !stats.fallback);
      entries(result.candidates, true);
      check(result.candidates.length === stats.paired);
      return;
    }
    check(exact(result, "after batch complete count digest rows schema scope stores through type version") &&
      Object.keys(request).every(key => key === "policy" || request[key] === result[key]) && result.complete === true &&
      result.scope === request.policy.scope && stats.paired === request.policy.entries.length &&
      number(result.count, 0, 50000) && Array.isArray(result.rows) && result.rows.length === result.count);
    if (request.type === "order-scenarios-preflight") check(result.count === 0);
    const tokens = new Set();
    for (const row of result.rows) {
      check(row && row.success === true && hash(row.token) && !tokens.has(row.token) &&
        number(row.created, request.after + 1, request.through));
      tokens.add(row.token);
      if (exact(row, "created success token unavailable")) {
        check(["origin", "fulfillment", "payment", "items", "adjustments", "amount"].includes(row.unavailable));
        continue;
      }
      check(exact(row, "created expected input success token") &&
        exact(row.input, "couponCents fulfillment guest lines mode quantity unitCents") &&
        exact(row.expected, "amountCents currency discountCents status"));
      const i = row.input, e = row.expected;
      check(i.guest === null && ["pickup", "delivery", "park"].includes(i.fulfillment) &&
        ["online", "offline"].includes(i.mode) && i.lines === 1 && number(i.quantity, 1, 500) &&
        number(i.unitCents, 1, 1000000) && number(i.couponCents, 0, 1000000) &&
        e.currency === "EUR" && ["0", "1"].includes(e.status) &&
        number(e.amountCents, 0, 100000000) && number(e.discountCents, 0, 1000000));
    }
  };
}
export const orderContract = createOrderContract(crypto);

export const exportErrors = Object.freeze({
  EXPORT_DISCOVERY_DENIED: 403, EXPORT_GRANT: 403, EXPORT_INVALID: 400, EXPORT_DENIED: 403, EXPORT_KEY: 503, EXPORT_POLICY_MISSING: 503, EXPORT_SCOPE: 503,
  EXPORT_DATABASE: 403, EXPORT_PRIVILEGES: 403, EXPORT_GRANT_EMPTY: 403,
  EXPORT_SNAPSHOT: 503, EXPORT_INDEX: 503, EXPORT_CLOCK: 503, EXPORT_BUDGET: 503,
  EXPORT_SNAPSHOT_EXPIRED: 503, EXPORT_SNAPSHOT_LOST: 503, EXPORT_SNAPSHOT_UNAVAILABLE: 503,
  EXPORT_LIMIT: 413, EXPORT_INCOMPLETE: 502, EXPORT_UNAVAILABLE: 503,
});

export function safeExportCode(code) {
  return typeof code === "string" && Object.hasOwn(exportErrors, code) ? code : "EXPORT_UNAVAILABLE";
}
