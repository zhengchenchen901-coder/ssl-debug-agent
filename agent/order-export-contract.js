import crypto from "node:crypto";

export function createOrderContract(crypto) {
  function structureOf(s, e, check) {
    const shape = (v, keys) => v && typeof v === "object" && !Array.isArray(v) &&
      JSON.stringify(Object.keys(v).sort()) === JSON.stringify(keys.split(" "));
    const int = (v, max = 100000000) => Number.isSafeInteger(v) && v >= 0 && v <= max;
    const optional = v => v === null || int(v);
    let remaining = 128;
    function sequence(values, min, max, map) {
      check(Array.isArray(values) && values.length >= min && values.length <= max &&
        Object.keys(values).length === values.length && (remaining -= values.length) >= 0);
      return values.map(map);
    }
    check(shape(s, "bags channel couponCents deliveryCents fulfillment guest paymentCents serviceCents vipCents") &&
      s.guest === null && ["pickup", "delivery", "park"].includes(s.fulfillment) &&
      ["STRIPE", "COD", "VIVA", "PAYPAL", "2PAYNOW"].includes(s.channel) &&
      optional(s.paymentCents) && int(s.couponCents, 1000000) && int(s.deliveryCents) && int(s.serviceCents) && int(s.vipCents));
    check(shape(e, "amountCents currency discountCents status") && e.currency === "EUR" &&
      ["0", "1"].includes(e.status) && int(e.amountCents) && int(e.discountCents) && (s.couponCents || !e.discountCents));
    function items(lines, allowed, top) {
      return sequence(lines, 1, 24, d => {
        check(shape(d, "areas extraTotalCents extras kind lineCents quantity reductionCents unitCents") &&
          allowed.includes(d.kind) && int(d.quantity, 500) && d.quantity && int(d.unitCents, 1000000) &&
          optional(d.extraTotalCents) && optional(d.lineCents) && int(d.reductionCents) &&
          (!d.reductionCents || (top && s.couponCents)));
        const extras = sequence(d.extras, 0, 12, v => { check(int(v, 1000000)); return v; });
        const meal = d.kind === "set" || d.kind === "package";
        const areas = sequence(d.areas, meal ? 1 : 0, meal ? 12 : 0, area => {
          check(shape(area, "feeCents items") && optional(area.feeCents));
          return { feeCents: area.feeCents, items: items(area.items, d.kind === "package" ? ["dish", "set"] : ["dish"], false) };
        });
        check(!d.extraTotalCents || extras.length || areas.length);
        return { kind: d.kind, quantity: d.quantity, unitCents: d.unitCents, extras, areas,
          extraTotalCents: d.extraTotalCents, lineCents: d.lineCents, reductionCents: d.reductionCents };
      });
    }
    const bags = sequence(s.bags, 1, 8, lines => items(lines, s.fulfillment === "park" ? ["park"] : ["dish", "set", "package"], true));
    return { structure: { fulfillment: s.fulfillment, guest: null, channel: s.channel, paymentCents: s.paymentCents,
      couponCents: s.couponCents, deliveryCents: s.deliveryCents, serviceCents: s.serviceCents, vipCents: s.vipCents, bags },
      expected: { amountCents: e.amountCents, discountCents: e.discountCents, currency: "EUR", status: e.status } };
  }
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
    const dynamic = discover ? request.mode === "blacklist" : request?.policy?.mode === "blacklist";
    const refs = values => Array.isArray(values) && values.length <= 512 &&
      values.every((v, i) => hash(v) && (!i || v > values[i - 1]));
    check(request && request.schema === (discover ? 4 : 5) && Buffer.byteLength(JSON.stringify(request)) <= 98304);
    if (discover && dynamic) {
      check(exact(request, "mode previous schema scope type") && (hash(request.scope) || request.scope === null) &&
        (request.previous === null || (request.scope && refs(request.previous) && request.previous.length)));
    } else if (discover) check(exact(request, "schema type"));
    else {
      check(exact(request, "after batch digest policy schema through type version") &&
        ["order-scenarios-export", "order-scenarios-preflight"].includes(request.type) &&
        hash(request.batch) && number(request.after, 1, Date.now()) &&
        number(request.through, request.after + 1, Math.min(Date.now(), request.after + 31 * 86400000)) &&
        number(request.version, 1, Number.MAX_SAFE_INTEGER));
      const p = request.policy;
      check(p && p.clock === "wall-iso/date-utc" && p.currency === "EUR");
      if (dynamic) {
        check(exact(p, "clock currency entries excluded mode scope") && refs(p.excluded) && hash(p.scope) && refs(p.entries));
        check(request.digest === crypto.createHash("sha256").update(JSON.stringify([
          "blacklist:v1", request.version, p.scope, p.clock, p.currency, p.excluded])).digest("hex"));
      } else {
        check(exact(p, "clock currency entries scope") && hash(p.scope));
        entries(p.entries, false);
        check(p.entries.length && request.digest === crypto.createHash("sha256")
          .update(JSON.stringify([4, request.version, p.scope, p.clock, p.currency, p.entries])).digest("hex"));
      }
    }
    if (arguments.length === 1) return;
    check(result && result.schema === request.schema && result.type === request.type && hash(result.scope));
    const stats = result.stores;
    const filtered = dynamic && !discover;
    check(exact(stats, filtered ? "currentOnly excluded fallback historyOnly missing orphan paired registered" :
      "currentOnly fallback historyOnly missing orphan paired registered") &&
      Object.values(stats).every(n => number(n, 0, 1024)) && stats.registered <= 512 &&
      stats.paired + stats.historyOnly + stats.currentOnly + stats.missing === stats.registered &&
      (!filtered || stats.excluded <= request.policy.excluded.length) &&
      stats.fallback <= 2 * (stats.paired - (filtered ? stats.excluded : 0)));

    if (discover) {
      check(exact(result, "candidates schema scope stores type") && !stats.fallback);
      if (dynamic && request.scope && !request.previous) check(request.scope === result.scope);
      entries(result.candidates, true);
      check(result.candidates.length === stats.paired);
      return;
    }
    const exporting = request.type === "order-scenarios-export";
    check(exact(result, exporting ? "after batch breakdown complete count digest rows schema scope stores through type version"
      : "after batch complete count digest rows schema scope stores through type version") &&
      Object.keys(request).every(key => key === "policy" || request[key] === result[key]) && result.complete === true &&
      result.scope === request.policy.scope && stats.paired === request.policy.entries.length &&
      (!dynamic || stats.paired !== stats.excluded || result.count === 0) &&
      number(result.count, 0, 50000) && Array.isArray(result.rows) && result.rows.length === result.count);
    if (request.type === "order-scenarios-preflight") check(result.count === 0);
    const tokens = new Set(), totals = { items: 0, payment: 0 };
    let bytes = 0;
    for (const row of result.rows) {
      check(row && row.success === true && hash(row.token) && !tokens.has(row.token) &&
        number(row.created, request.after + 1, request.through));
      tokens.add(row.token);
      const size = Buffer.byteLength(JSON.stringify(row));
      check(size <= 16384 && (bytes += size + 1) <= 24 * 1024 * 1024);
      if (exact(row, "created success token unavailable")) {
        check(["fulfillment", "payment", "items", "adjustments", "amount"].includes(row.unavailable));
        if (Object.prototype.hasOwnProperty.call(totals, row.unavailable)) totals[row.unavailable]++;
        continue;
      }
      check(exact(row, "created expected structure success token"));
      structureOf(row.structure, row.expected, check);
    }
    if (exporting) {
      check(exact(result.breakdown, "items payment"));
      for (const [reason, keys] of Object.entries({
        items: "bags lines malformed meals quantity type", payment: "missing multiple unsupported",
      })) {
        const counts = result.breakdown[reason];
        check(exact(counts, keys) && Object.values(counts).every(n => number(n, 0, result.count)) &&
          Object.values(counts).reduce((sum, n) => sum + n, 0) === totals[reason]);
      }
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
