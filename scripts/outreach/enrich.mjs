#!/usr/bin/env node
/* Reads each lead's own website and pulls the public contact email, Instagram handle and stock
   signals (logic in lib/leadEnrich.js, shared with the server's daily lead finder).
   node scripts/outreach/enrich.mjs in.json out.json */
import { readFileSync, writeFileSync } from "node:fs";
import { enrichLead } from "../../lib/leadEnrich.js";
const [inp, out] = process.argv.slice(2);
const leads = JSON.parse(readFileSync(inp, "utf8"));
let i = 0;
for (const l of leads) { await enrichLead(l); if (++i % 20 === 0) console.error(i, leads.length); }
writeFileSync(out, JSON.stringify(leads, null, 1));
console.log("done", leads.length, "email", leads.filter(l => l.email).length, "ig", leads.filter(l => l.instagram).length);
