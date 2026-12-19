// One save for several lists at once.
//
// Classifying a bank line can touch the ledger, the bills, the vendors and the
// expenses. Saved one after another, a failure half way leaves them disagreeing,
// and a run of large saves in a row is what froze the database twice. This
// reads the lists once, applies the changes record by record onto that fresh
// copy, checks nobody else saved in between, and writes every list in a single
// request, so either all of them change or none do. It gives up after 20
// seconds and never retries.
//
//   changes: [{ key, upserts: [record], deletes: [id], prepend: true, edit: list => list }]
//   edit runs on the freshly read list, after upserts and deletes, for a change to
//   one field on many records (a vendor rename) that must not carry stale copies.
//   db:      a Supabase client
// Returns { values: { key: newList }, revs: { key: revBeforeSave } }.

const asList = v => {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") { try { const p = JSON.parse(v); if (Array.isArray(p)) return p; } catch {} }
  return null;
};

export const applyListChange = (list, { upserts = [], deletes = [], prepend = true, edit = null } = {}) => {
  const gone = new Set(deletes);
  const byId = new Map(upserts.filter(x => x?.id).map(x => [x.id, x]));
  const seen = new Set();
  const out = [];
  for (const row of list) {
    const id = row?.id;
    if (id && gone.has(id)) continue;
    if (id && byId.has(id)) { out.push(byId.get(id)); seen.add(id); } else out.push(row);
  }
  const fresh = [...byId.values()].filter(x => !seen.has(x.id) && !gone.has(x.id));
  const next = prepend ? [...fresh, ...out] : [...out, ...fresh];
  if (typeof edit !== "function") return next;
  const edited = edit(next);
  if (!Array.isArray(edited)) throw new Error("saveMany: edit must return the list.");
  return edited;
};

const fail = (message, code) => Object.assign(new Error(message), { code });

export async function saveManyCore(db, changes, { timeoutMs = 20000 } = {}) {
  const list = (changes || []).filter(c => c?.key && ((c.upserts || []).length || (c.deletes || []).length || typeof c.edit === "function"));
  if (!list.length) return { values: {}, revs: {} };
  const keys = list.map(c => c.key);
  if (new Set(keys).size !== keys.length) throw fail("saveMany: each list may appear only once.", "BAD_CHANGES");
  if (list.some(c => (c.upserts || []).some(x => !x?.id))) throw fail("saveMany: every record needs an id.", "BAD_CHANGES");

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let writing = false;
  const run = async query => {
    const { data, error } = await query.abortSignal(ctl.signal);
    if (ctl.signal.aborted) throw fail(writing
      ? "The save did not finish in time. Reload to see whether it went through before trying again."
      : "The save took too long, so nothing was saved. Try again in a minute.", "SAVE_TIMEOUT");
    if (error) throw fail(error.message || "Save failed.", "SAVE_FAILED");
    return data || [];
  };
  const readRevs = async () => Object.fromEntries((await run(db.from("app_data_versions").select("key,rev").in("key", keys))).map(r => [r.key, r.rev]));

  try {
    const revs = await readRevs();
    const rows = await run(db.from("app_data").select("key,value").in("key", keys));
    const stored = new Map(rows.map(r => [r.key, r.value]));
    const values = {};
    for (const c of list) {
      const has = stored.has(c.key) && stored.get(c.key) != null;
      const curr = has ? asList(stored.get(c.key)) : [];
      if (!curr) throw fail(`${c.key} is not a list, so it was not saved.`, "BAD_VALUE");
      values[c.key] = applyListChange(curr, c);
    }
    const now = await readRevs();
    const moved = keys.filter(k => revs[k] !== now[k]);
    if (moved.length) throw fail("Someone else saved while this was being prepared, so nothing was saved. Try again.", "STALE_LIST");
    writing = true;
    await run(db.from("app_data").upsert(keys.map(k => ({ key: k, value: values[k] }))).select("key"));
    return { values, revs };
  } finally {
    clearTimeout(timer);
  }
}
