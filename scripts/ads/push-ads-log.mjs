#!/usr/bin/env node
/* The Mac's half of Listing Manager → Etsy → 📣 Etsy Ads (src/EtsyAds.jsx):
   what the daily ads task decided, which the Etsy Ads page can't tell.
   Etsy's own numbers come in through the browser (src/etsyAdsImport.js).

   node scripts/ads/push-ads-log.mjs [--note "today's line for Sir"]

   Reads ~/Desktop/etsy-ads/: ads-change-log.csv (every switch on/off and why),
   atyahara-ads-focus-40.csv (the focus set) and etsy-ad-spend.csv (the budget
   per day). Writes app_data ng-etsy-ads-log-v1. Nothing on Etsy is touched. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { supa } from "../raj/raj-common.mjs";

const DIR = join(homedir(), "Desktop", "etsy-ads");
const arg = k => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };

// A CSV line with quoted fields ("a, b").
function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const out = []; let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
    }
    out.push(cur); rows.push(out);
  }
  const [head, ...body] = rows;
  return body.map(r => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}
const read = f => { try { return parseCsv(readFileSync(join(DIR, f), "utf8")); } catch { return []; } };

const changes = read("ads-change-log.csv").slice(-250).reverse()
  .map(r => ({ date: r.date, shop: r.shop, id: r.listing_id, title: r.title, change: r.change, rule: r.rule, numbers: r.numbers }));
const focus = read("atyahara-ads-focus-40.csv").map(r => ({ id: r.listing_id, price: +r.price_inr || 0, type: r.type, title: r.title }));
const spend = read("etsy-ad-spend.csv");
const budgets = spend.filter(r => r.budget_usd).map(r => ({ date: r.date, shop: r.shop, budget: +r.budget_usd }));
const lastBudget = shop => budgets.filter(b => b.shop === shop).sort((a, b) => a.date.localeCompare(b.date)).pop()?.budget ?? null;

// The rules the task runs by, as Sir agreed them (ETSY-ADS-PLAYBOOK-AND-GUARDRAILS.md §5c; skill etsy-ad-spend-log B1).
const rules = [
  "Atyahara keeps 30–50 pieces on ads: one-of-a-kind, ₹23,000–46,000, spheres and bowls first, then towers and freeforms, then carvings, then up to 8 mineral specimens.",
  "Proven ad sellers (3× return or better) stay on at any price; at most 5 pieces over ₹46,000 (spheres or bowls), plus the six Sir added on 19 Dec.",
  "Never on ads: Collector's Corner (except Sir's picks), rough stones, wellness, bracelets, wholesale deals, jewellery and DIY tools.",
  "Stop-loss: off at US$35 spent or 80 clicks with no order, judged 10 days after the last click.",
  "Everything else off, including listings Etsy puts on ads by itself when they are new or renewed.",
  "Any change beyond these rules is asked of Sir first. EarthEditions ads are off since 9 Dec 2026.",
];

const value = { updated_at: new Date().toISOString(), note: arg("--note") || "", budget: { atyahara: lastBudget("Atyahara"), earth: lastBudget("EarthEditions") },
  focus, changes, rules, ee_off_since: "2026-12-09" };
const sb = supa();
const { error } = await sb.from("app_data").upsert({ key: "ng-etsy-ads-log-v1", value }, { onConflict: "key" });
if (error) { console.error("Not saved:", error.message); process.exit(1); }
console.log(`Saved ng-etsy-ads-log-v1: ${changes.length} changes, ${focus.length} focus pieces, budget US$${value.budget.atyahara}/day.`);
