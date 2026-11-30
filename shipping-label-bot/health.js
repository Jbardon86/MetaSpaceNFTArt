// Health check for the Magic Straws shipping bot - runs at the end of every run.
//
// Uses the bot's own Magic Straws Shopify login, so it never depends on which
// store someone's Claude/Shopify connector happens to be signed in to.
// If any order is stuck it prints "HEALTH PROBLEM" lines and the run exits
// with a failure, which makes Render send its "cron job failed" email.
//
// Stuck means (all older than STUCK_MINUTES, default 90):
//   - paid, unfulfilled order with no label bought (or tagged label-error / label-hold)
//   - shipped order whose label + packing slip are not in OneDrive (no docs-saved / docs-none)
//   - shipped order with a tracking number that is not in SOS (no sos-saved), or tagged sos-error

const STUCK_MS = Number(process.env.STUCK_MINUTES ?? 90) * 60000;

function newest(dates) {
  return dates.filter(Boolean).map((d) => Date.parse(d)).filter(Number.isFinite).reduce((a, b) => Math.max(a, b), 0);
}

export async function checkHealth({ gql, now = Date.now(), log = console.log, warn = console.error }) {
  const since = new Date(now - 7 * 86400000).toISOString().slice(0, 10);
  const d = await gql(`query($open: String!, $shipped: String!) {
    open: orders(first: 50, query: $open) { nodes { name createdAt tags } }
    shipped: orders(first: 100, query: $shipped, sortKey: CREATED_AT, reverse: true) { nodes {
      name tags fulfillments { createdAt status trackingInfo { number } } } } }`,
    {
      open: `fulfillment_status:unfulfilled financial_status:paid status:open created_at:>=${since}`,
      shipped: `fulfillment_status:shipped created_at:>=${since}`,
    });

  const problems = [];
  for (const o of d.open.nodes) {
    const t = o.tags || [];
    if (t.includes("auto-labeled")) continue; // label just bought; Shopify search hasn't caught up yet
    if (t.includes("label-error")) problems.push(`${o.name}: label purchase failed (label-error)`);
    else if (t.includes("label-hold")) problems.push(`${o.name}: held, needs a person (label-hold)`);
    else if (now - Date.parse(o.createdAt) > STUCK_MS) problems.push(`${o.name}: paid but no label after ${Math.round((now - Date.parse(o.createdAt)) / 60000)} min`);
  }
  for (const o of d.shipped.nodes) {
    const t = o.tags || [];
    const live = (o.fulfillments || []).filter((f) => f.status !== "CANCELLED");
    const shippedAt = newest(live.map((f) => f.createdAt));
    if (!shippedAt || now - shippedAt < STUCK_MS) continue;
    const hasTracking = live.some((f) => (f.trackingInfo || []).some((x) => (x.number || "").trim()));
    if (!t.includes("docs-saved") && !t.includes("docs-none")) problems.push(`${o.name}: label/slip not in OneDrive`);
    if (t.includes("sos-error")) problems.push(`${o.name}: SOS receipt did not match, needs a person (sos-error)`);
    else if (hasTracking && !t.includes("sos-saved")) problems.push(`${o.name}: tracking not in SOS`);
  }

  if (!problems.length) { log("HEALTH: OK"); return { ok: true, problems }; }
  for (const p of problems) warn(`HEALTH PROBLEM ${p}`);
  return { ok: false, problems };
}
