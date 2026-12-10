#!/usr/bin/env node
/* Merges enriched candidates, drops shops we already know and duplicates, scores and tiers
   each shop and writes its email and two follow-ups (logic in lib/leadBuild.js, shared with the
   server's daily lead finder).
   node scripts/outreach/build-leads.mjs out.json in1.json [in2.json ...] */
import { readFileSync, writeFileSync } from "node:fs";
import { supa } from "../raj/raj-common.mjs";
import { knownSet, buildLeads } from "../../lib/leadBuild.js";
const [out, ...ins] = process.argv.slice(2);
const known = await knownSet(supa());
const cands = ins.flatMap(f => JSON.parse(readFileSync(f, "utf8")));
const { leads, dropped } = buildLeads(cands, known);
writeFileSync(out, JSON.stringify(leads, null, 1));
const by = {}; for (const l of leads) by[`${l.country}-${l.tier}`] = (by[`${l.country}-${l.tier}`] || 0) + 1;
console.log(leads.length, JSON.stringify(dropped), JSON.stringify(by));
