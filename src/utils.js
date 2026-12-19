import { useState, useEffect } from "react";
import { supabase } from "./supabase.js";
import { saveManyCore } from "../lib/saveMany.js";

export const mob=window.innerWidth<700;

// ── Demo mode: no auth, no Supabase writes, hardcoded data ───────────────────
export const DEMO_MODE = import.meta.env.VITE_DEMO_MODE === "true";

// ── In-memory cache: fetch only requested keys, serve everything from RAM ──
const _cache=new Map();
let _lastFetchAt=0;
/* How long a copy counts as current without being re-read. It used to be 10
   minutes, so every open tab downloaded every big key (stock 1.8 MB, orders
   2.6 MB, finance 0.8 MB…) six times an hour whether or not anything had
   changed; with a few tabs open that, plus re-reads on every save, wore out the
   Micro database's disk and CPU until it stopped answering (1 Dec 2026). Every
   write to app_data and app_rows bumps app_data_versions (a trigger), which tabs
   check once a minute, so a key is now re-read when its version moves, not on
   a timer. The TTL is only a safety net. */
const CACHE_TTL=6*60*60*1000;
const _serverRev=new Map(); // key → newest rev seen in app_data_versions
const _keyRev=new Map();    // key → rev the cached copy is known to be at least as new as
const _keyGen=new Map();    // key → bumped on each invalidation; a read begun before it is stale
const _inflight=new Map();  // key → the read already under way
const LS_CACHE_KEY="ng-sb-cache-v1";
const LS_CACHE_TS ="ng-sb-cache-ts-v1";
const LS_VERSION_TS="ng-appdata-version-ts-v1";
const _keyFetchedAt=new Map();
let _batchKeys=new Set();
let _batchResolvers=new Map();
let _batchTimer=null;
let _lastLocalSave=new Map();
let _lastVersionTs="";
try{_lastVersionTs=localStorage.getItem(LS_VERSION_TS)||"";}catch{}

let _refreshCallbacks=[];
export const onCacheRefresh=(cb)=>{_refreshCallbacks.push(cb);return()=>{_refreshCallbacks=_refreshCallbacks.filter(x=>x!==cb);};};
const _notifyRefresh=keys=>_refreshCallbacks.forEach(cb=>{try{cb(keys);}catch(e){}});

const DEPRECATED_KEYS=["ng-stock-photos-v1"];

/* ── Keys kept one row per item (table app_rows) ───────────────────────────
   An array key here lives as rows, (key, id) → item, not as one app_data value.
   Listings were a single 4.6 MB row: saving one piece rewrote all of it, and
   every open tab downloaded all of it again, which used up the database's disk
   IO budget. Now a save writes the items that changed, and a tab that already
   holds the list fetches only rows changed since it last looked (deleted rows
   come back as tombstones). The rest of the app still sees one array.
   Should app_rows not exist (migration not run), the key falls back to app_data. */
const ROW_KEYS=new Set(["ng-listings-v1"]);
let _rowsMissing=false;
const _isRowKey=k=>ROW_KEYS.has(k)&&!_rowsMissing;
const _rowMark=new Map(); // key → newest updated_at fetched
const _rowPos=new Map();  // key → Map(id → pos)
const _missingRowsTable=e=>/app_rows|schema cache|does not exist|42P01|42883|PGRST20[0-9]/i.test(`${e?.code||""} ${e?.message||""}`);
const _posOf=k=>{if(!_rowPos.has(k))_rowPos.set(k,new Map());return _rowPos.get(k);};
// Items this device added and the server hasn't numbered yet stay at the front.
const _sortByPos=(k,list)=>{const pos=_posOf(k);return list.map((x,i)=>[x,i]).sort((a,b)=>((pos.get(a[0]?.id)??-Infinity)-(pos.get(b[0]?.id)??-Infinity))||(a[1]-b[1])).map(([x])=>x);};
const _fetchRowKey=async(k,signal)=>{
  const mark=_cache.has(k)?_rowMark.get(k):null;
  // A few seconds' overlap: a row written just before the mark but committed after it isn't missed.
  const since=mark?new Date(Date.parse(mark)-30000).toISOString():null;
  const rows=[];
  for(let from=0;;from+=1000){
    let q=supabase.from("app_rows").select("id,pos,data,deleted,updated_at").eq("key",k);
    q=since?q.gt("updated_at",since):q.eq("deleted",false);
    const{data,error}=await q.order("updated_at",{ascending:true}).order("id",{ascending:true}).range(from,from+999).abortSignal(signal);
    if(error){
      const e=new Error(error.message||"Load failed");
      e.code=error.code;
      e.transient=signal?.aborted||!error.code||/abort|fetch|network/i.test(error.message||"");
      throw e;
    }
    rows.push(...(data||[]));
    if(!data||data.length<1000)break;
  }
  const pos=_posOf(k);
  if(!since){
    pos.clear();
    rows.forEach(r=>pos.set(r.id,r.pos));
    _cache.set(k,_sortByPos(k,rows.map(r=>r.data)));
  }else if(rows.length){
    const byId=new Map(_arrayValue(_cache.get(k)).filter(x=>x?.id).map(x=>[x.id,x]));
    rows.forEach(r=>{if(r.deleted){byId.delete(r.id);pos.delete(r.id);}else{byId.set(r.id,r.data);pos.set(r.id,r.pos);}});
    _cache.set(k,_sortByPos(k,[...byId.values()]));
  }
  let newest=mark||"";
  rows.forEach(r=>{if(r.updated_at&&(!newest||Date.parse(r.updated_at)>Date.parse(newest)))newest=r.updated_at;});
  if(newest)_rowMark.set(k,newest);
};
// What a save changed against what this device held: the items to write, the ids to remove.
const _rowDiff=(prev,next)=>{
  const prevById=new Map(_arrayValue(prev).filter(x=>x?.id).map(x=>[x.id,x]));
  const nextIds=new Set();
  const items=[];
  _arrayValue(next).forEach(x=>{
    if(!x?.id)return;
    nextIds.add(x.id);
    const was=prevById.get(x.id);
    if(!was||_jsonStable(was)!==_jsonStable(x))items.push(x);
  });
  const deletes=prev===undefined?[]:[...prevById.keys()].filter(id=>!nextIds.has(id));
  return{items,deletes};
};
// Returns false when app_rows isn't there, so the caller writes app_data instead.
const _applyRows=async(k,items,deletes)=>{
  for(let i=0;i<Math.max(items.length,1);i+=200){
    const{error}=await supabase.rpc("app_rows_apply",{p_key:k,p_items:items.slice(i,i+200),p_deletes:i===0?deletes:[]});
    if(error){
      if(_missingRowsTable(error)){_rowsMissing=true;return false;}
      throw new Error(error.message);
    }
  }
  // New items get their place from the server; others' changes come along too.
  _fetchKeysRetrying([k],{},2).catch(()=>{});
  return true;
};
const _isFresh=k=>_cache.has(k)&&(Date.now()-(_keyFetchedAt.get(k)||0))<CACHE_TTL;
/* Out of date: the copy stays on screen (stale-while-revalidate) and the next
   loadK reads the new one behind it. Before the stored copy is read back, the
   key is dropped instead, so an old stored copy can't come back over it.
   A tab nobody is looking at doesn't re-read at all until it is looked at:
   every save used to send every open tab, hidden or not, to download the
   whole key again. */
const _pendingNotify=new Set();
const _isHidden=()=>typeof document!=="undefined"&&document.visibilityState==="hidden";
const _invalidateKeys=keys=>{
  const wanted=[...new Set((keys||[]).filter(k=>k&&!DEPRECATED_KEYS.includes(k)))];
  if(!wanted.length)return;
  wanted.forEach(k=>{
    _keyGen.set(k,(_keyGen.get(k)||0)+1);
    _keyFetchedAt.delete(k);
    _keyRev.delete(k);
    if(!_hydrateDone){_cache.delete(k);_droppedEarly.add(k);}
  });
  _persistCache();
  if(_isHidden()){wanted.forEach(k=>_pendingNotify.add(k));return;}
  _notifyRefresh(wanted);
};
const _rememberVersionTs=ts=>{
  if(!ts)return;
  if(!_lastVersionTs||new Date(ts).getTime()>new Date(_lastVersionTs).getTime()){
    _lastVersionTs=ts;
    try{localStorage.setItem(LS_VERSION_TS,ts);}catch{}
  }
};
const _safeForLocalCache=(value)=>{
  const scrub=v=>{
    if(typeof v==="string"&&v.startsWith("data:"))return "";
    if(Array.isArray(v))return v.map(scrub);
    if(v&&typeof v==="object"){
      const out={};
      Object.entries(v).forEach(([k,val])=>{
        if(typeof val==="string"&&val.startsWith("data:"))return;
        out[k]=scrub(val);
      });
      return out;
    }
    return v;
  };
  return scrub(value);
};

/* ── Device cache: IndexedDB ───────────────────────────────────────────────
   The copy of app_data this device keeps, so a screen paints at once from it
   and refreshes behind. It lived in localStorage, which holds about 5 MB; the
   data is 16 MB (listings alone 4 MB), so every save overflowed it, the copy
   was wiped, and every screen waited on a full download. IndexedDB has room.
   One entry per key ({v, ts}); a save writes only the keys that changed, a
   little after the change, and a key invalidated by another device is deleted. */
const IDB_NAME="ng-cache",IDB_STORE="app_data";
let _idbOpen=null;
const _idb=()=>_idbOpen||(_idbOpen=new Promise((res,rej)=>{
  if(typeof indexedDB==="undefined")return rej(new Error("no IndexedDB"));
  const r=indexedDB.open(IDB_NAME,1);
  r.onupgradeneeded=()=>r.result.createObjectStore(IDB_STORE);
  r.onsuccess=()=>res(r.result);
  r.onerror=()=>rej(r.error);
  r.onblocked=()=>rej(new Error("IndexedDB blocked"));
}));
const _persistedRef=new Map(); // key → the value object last written to IndexedDB
const _droppedEarly=new Set(); // invalidated before the stored copy was read back
let _hydrateDone=false;
let _flushTimer=null;
const _flushCache=async()=>{
  _flushTimer=null;
  const puts=[],dels=[];
  _cache.forEach((v,k)=>{if(!DEPRECATED_KEYS.includes(k)&&_persistedRef.get(k)!==v)puts.push([k,v]);});
  _persistedRef.forEach((_,k)=>{if(!_cache.has(k))dels.push(k);});
  _droppedEarly.forEach(k=>{if(!_cache.has(k)&&!dels.includes(k))dels.push(k);});
  if(!puts.length&&!dels.length)return;
  try{
    const db=await _idb();
    await new Promise((res,rej)=>{
      const tx=db.transaction(IDB_STORE,"readwrite"),st=tx.objectStore(IDB_STORE);
      // rev: which version this copy is, so the next start can trust it without a download.
      // mark/pos: a row key (listings) then asks only for rows changed since, not all 5 MB.
      puts.forEach(([k,v])=>st.put({v:_safeForLocalCache(v),ts:_keyFetchedAt.get(k)||Date.now(),rev:_keyRev.get(k),
        ...(_isRowKey(k)&&_rowMark.has(k)?{mark:_rowMark.get(k),pos:[..._posOf(k)]}:{})},k));
      dels.forEach(k=>st.delete(k));
      tx.oncomplete=res;tx.onerror=()=>rej(tx.error);tx.onabort=()=>rej(tx.error);
    });
    puts.forEach(([k,v])=>_persistedRef.set(k,v));
    dels.forEach(k=>{_persistedRef.delete(k);_droppedEarly.delete(k);});
  }catch{
    // A copy that couldn't be brought up to date mustn't be painted next time.
    try{const db=await _idb();const st=db.transaction(IDB_STORE,"readwrite").objectStore(IDB_STORE);puts.forEach(([k])=>st.delete(k));}catch{}
  }
};
// Called after every change to the cache; the write follows shortly, batched.
const _persistCache=()=>{
  if(DEMO_MODE||_flushTimer)return;
  _flushTimer=setTimeout(_flushCache,400);
};
/* Read the stored copy back at startup. A key this session already holds (fresh
   from the server, or just saved) or has been told is out of date is left alone.
   What comes back paints at once but always counts as stale, so the first loadK
   also refreshes it from the server: a save made just before the tab closed may
   not have reached the copy, and it must not pass for current. */
const _hydrate=async()=>{
  const db=await _idb();
  const [keys,rows]=await new Promise((res,rej)=>{
    const tx=db.transaction(IDB_STORE,"readonly"),st=tx.objectStore(IDB_STORE);
    const k=st.getAllKeys(),v=st.getAll();
    tx.oncomplete=()=>res([k.result||[],v.result||[]]);tx.onerror=()=>rej(tx.error);
  });
  keys.forEach((k,i)=>{
    const row=rows[i];
    if(!row||DEPRECATED_KEYS.includes(k)||_cache.has(k)||_droppedEarly.has(k))return;
    _cache.set(k,row.v);
    _keyFetchedAt.set(k,0);
    _persistedRef.set(k,row.v);
    if(row.rev!=null)_keyRev.set(k,row.rev);
    if(row.mark&&Array.isArray(row.pos)&&_isRowKey(k)){_rowMark.set(k,row.mark);_rowPos.set(k,new Map(row.pos));}
  });
};
/* The localStorage copy older versions kept: read once for this first paint,
   then removed. Its keys aren't in IndexedDB yet, so the next write puts them there. */
const _loadLegacyLS=()=>{
  try{
    const raw=localStorage.getItem(LS_CACHE_KEY);
    const ts =localStorage.getItem(LS_CACHE_TS);
    if(raw&&ts){
      const obj=JSON.parse(raw);
      Object.entries(obj).forEach(([k,v])=>{
        if(DEPRECATED_KEYS.includes(k))return;
        _cache.set(k,v);
        _keyFetchedAt.set(k,parseInt(ts,10)||0);
      });
      _lastFetchAt=parseInt(ts,10)||0;
    }
  }catch(e){}
  try{localStorage.removeItem(LS_CACHE_KEY);localStorage.removeItem(LS_CACHE_TS);}catch{}
};
if(!DEMO_MODE)_loadLegacyLS();
// loadK waits for the stored copy, but never more than 2s: a stuck IndexedDB
// must not stand between a screen and the network.
const _hydrated=DEMO_MODE?Promise.resolve():Promise.race([
  _hydrate().catch(()=>{}).finally(()=>{_hydrateDone=true;_persistCache();}),
  new Promise(r=>setTimeout(r,2000)),
]);
let _ready=_hydrated; // + the first versions read, set up below
if(typeof window!=="undefined"&&!DEMO_MODE)window.addEventListener("pagehide",()=>{_flushCache();});

/* ── Loading from Supabase: a time limit, and retries ──────────────────────
   A request the database took and never answered used to hang its screen on
   "Loading…" until reload. Each attempt is now cut off (25s, then 40s, then
   60s — the big keys are several MB), and a timed-out or dropped request is
   tried again after a pause that grows to 20s. An error the server actually
   returned (no access, a bad query) is not retried. */
const _LOAD_LIMITS=[25000,40000,60000];
const _LOAD_PAUSES=[2000,5000,10000,20000,40000];
const _transient=e=>e?.name==="AbortError"||e?.transient||e instanceof TypeError||/fetch|network|timed out|load failed/i.test(e?.message||"");
const _fetchKeys=async(keys,{silent=false,timeoutMs=_LOAD_LIMITS[0]}={})=>{
  const wanted=[...new Set(keys.filter(k=>k&&!DEPRECATED_KEYS.includes(k)))];
  if(!wanted.length)return;
  const ctl=new AbortController();
  const timer=setTimeout(()=>ctl.abort(),timeoutMs);
  const plain=[];
  let res={data:[]};
  // The version known before reading: the copy that comes back is at least that new.
  const revAt=new Map(wanted.map(k=>[k,_serverRev.get(k)]));
  const genAt=new Map(wanted.map(k=>[k,_keyGen.get(k)||0]));
  const settle=(k,now)=>{
    if((_keyGen.get(k)||0)!==genAt.get(k))return; // changed while reading: stays stale, read again
    _keyFetchedAt.set(k,now);
    if(revAt.get(k)!=null)_keyRev.set(k,revAt.get(k));else _keyRev.delete(k);
  };
  try{
    for(const k of wanted){
      if(!_isRowKey(k)){plain.push(k);continue;}
      try{await _fetchRowKey(k,ctl.signal);settle(k,Date.now());}
      catch(e){if(_missingRowsTable(e)){_rowsMissing=true;plain.push(k);}else throw e;}
    }
    if(plain.length)res=await supabase.from("app_data").select("key,value").in("key",plain).abortSignal(ctl.signal);
  }
  finally{clearTimeout(timer);}
  const {data,error}=res;
  if(error){
    const e=new Error(error.message||"Load failed");
    // An aborted or dropped request comes back as an error object, not a throw.
    e.transient=ctl.signal.aborted||!error.code||/abort|fetch|network/i.test(error.message||"");
    throw e;
  }
  const now=Date.now();
  const found=new Set();
  (data||[]).forEach(r=>{
    if(DEPRECATED_KEYS.includes(r.key))return;
    _cache.set(r.key,r.value);
    settle(r.key,now);
    found.add(r.key);
  });
  plain.forEach(k=>{
    if(!found.has(k)){
      _cache.set(k,[]);
      settle(k,now);
    }
  });
  _lastFetchAt=now;
  _persistCache();
  // silent=true: internal fetch (e.g. pre-merge read in saveStockK) — don't notify
  // UI components, as the cache will be overwritten by the imminent write.
  if(!silent)_notifyRefresh(wanted);
};
const _fetchKeysRetrying=async(keys,opts={},attempts=Infinity)=>{
  for(let i=0;;i++){
    try{return await _fetchKeys(keys,{...opts,timeoutMs:_LOAD_LIMITS[Math.min(i,_LOAD_LIMITS.length-1)]});}
    catch(e){
      if(!_transient(e)||i+1>=attempts)throw e;
      // Jittered, so tabs that failed together don't all come back at the same moment.
      await new Promise(r=>setTimeout(r,_LOAD_PAUSES[Math.min(i,_LOAD_PAUSES.length-1)]*(0.75+Math.random()*0.5)));
    }
  }
};

// A key already being read is joined, not read a second time: screens that
// mount together, or one that re-renders while the database is slow, used to
// stack up parallel downloads of the same multi-MB key.
const _queueKeyFetch=k=>_inflight.has(k)?_inflight.get(k).then(()=>_cache.get(k)||[]):new Promise((resolve,reject)=>{
  if(!_batchResolvers.has(k))_batchResolvers.set(k,[]);
  _batchResolvers.get(k).push({resolve,reject});
  _batchKeys.add(k);
  if(_batchTimer)return;
  _batchTimer=setTimeout(async()=>{
    const keys=[..._batchKeys];
    const resolvers=_batchResolvers;
    _batchKeys=new Set();
    _batchResolvers=new Map();
    _batchTimer=null;
    // A screen waiting on this has nothing to show without it: keep trying.
    const run=_fetchKeysRetrying(keys);
    keys.forEach(key=>_inflight.set(key,run));
    try{
      await run;
      keys.forEach(key=>(resolvers.get(key)||[]).forEach(r=>r.resolve(_cache.get(key)||[])));
    }catch(e){
      keys.forEach(key=>(resolvers.get(key)||[]).forEach(r=>r.reject(e)));
    }finally{
      keys.forEach(key=>{if(_inflight.get(key)===run)_inflight.delete(key);});
    }
  },0);
});

export const warmCache=()=>{
  if(DEMO_MODE)return Promise.resolve();
  // Previous versions downloaded the whole app_data table here. That was costly:
  // large JSON rows made login/tab-focus expensive. Keep warmup local-only and
  // let loadK batch the exact keys each screen needs.
  return Promise.resolve();
};

// Re-fetch on tab return — but throttled: only if cache is stale (>10 min).
// A device that was closed/backgrounded while another device saved misses the live
// invalidate broadcast, so on focus we mark cached keys stale and tell every mounted
// screen to refetch from Supabase — otherwise it keeps showing an old copy forever.
if(typeof document!=="undefined"&&!DEMO_MODE){
  document.addEventListener("visibilitychange",()=>{
    if(document.visibilityState!=="visible")return;
    // What changed while nobody was looking is read now, once.
    if(_pendingNotify.size){const ks=[..._pendingNotify];_pendingNotify.clear();_notifyRefresh(ks);}
    _catchUpVersions().catch(()=>{});
    if((Date.now()-_lastFetchAt)<CACHE_TTL)return;
    _lastFetchAt=Date.now();
    const keys=[..._cache.keys()].filter(k=>!DEPRECATED_KEYS.includes(k));
    if(!keys.length)return;
    keys.forEach(k=>_keyFetchedAt.delete(k)); // force next loadK/loadKFresh to hit the network
    _notifyRefresh(keys);
  });
  window.addEventListener("online",()=>_catchUpVersions().catch(()=>{}));
}

/* The first read takes the whole versions table (one small row per key): a
   copy kept on this device whose version still matches is current, and is
   used without downloading it again. After that, only what changed since. */
let _versionsKnown=false;
const _catchUpVersions=async()=>{
  if(DEMO_MODE)return;
  const full=!_versionsKnown;
  const before=_lastVersionTs;
  let q=supabase.from("app_data_versions").select("key,ts,rev").order("ts",{ascending:true});
  if(!full&&before)q=q.gt("ts",before);
  const{data,error}=await q;
  if(error)return; // migration may not be applied yet; broadcast fallback still works
  if(full)await _hydrated;
  const rows=(data||[]).filter(r=>r?.key&&!DEPRECATED_KEYS.includes(r.key));
  const changed=[];
  const now=Date.now();
  rows.forEach(r=>{
    _rememberVersionTs(r.ts);
    _serverRev.set(r.key,r.rev);
    if(_cache.has(r.key)&&_keyRev.get(r.key)===r.rev){
      if(!_inflight.has(r.key)&&!_isFresh(r.key))_keyFetchedAt.set(r.key,now); // the copy here is this version
      return;
    }
    // Full read: a copy without a known version is only out of date if it changed since we last looked.
    if(full&&!(before&&new Date(r.ts).getTime()>new Date(before).getTime()))return;
    changed.push(r.key);
  });
  _versionsKnown=true;
  if(changed.length)_invalidateKeys(changed);
};

// Invalidation. Each tab broadcasts its own saves on "ng-appdata-invalidate"
// (instant). Writes made elsewhere (crons, API routes, the bot) bump a tiny row in
// app_data_versions, which tabs poll once a minute while visible. We used to
// subscribe to postgres_changes on that table, but Realtime then has to decode the
// whole WAL, including every large app_data write; on 20 Nov 2026 those reads hit
// statement timeouts and exhausted the DB pool for ~30 min. Polling avoids that.
if(!DEMO_MODE){
  // Screens wait for this (at most 4s) so a current copy on the device isn't downloaded again.
  _ready=Promise.race([_catchUpVersions().catch(()=>{}),new Promise(r=>setTimeout(r,4000))]).then(()=>_hydrated);
  setInterval(()=>{
    if(typeof document!=="undefined"&&document.visibilityState!=="visible")return;
    _catchUpVersions().catch(()=>{});
  },60_000);
  const _dataChannel=supabase.channel("ng-appdata-invalidate");
  _dataChannel
    .on("broadcast",{event:"invalidate"},({payload})=>{
      const k=payload?.key;
      if(!k||DEPRECATED_KEYS.includes(k))return;
      if(_lastLocalSave.get(k)===payload.ts)return;
      _invalidateKeys([k]);
    })
    .subscribe();
  globalThis.__ngDataChannel=_dataChannel;
}

// Synchronous cache read — returns cached value if available (even if stale), null if unknown.
// Use for useState(() => readCache(k) ?? []) to avoid the "Loading..." flash when LS cache is warm.
export const readCache=k=>{
  if(DEMO_MODE)return null;
  return _cache.has(k)?(_cache.get(k)??[]):null;
};

export function useLiveK(key,fallback=[]){
  const [value,setValue]=useState(()=>readCache(key)??fallback);
  useEffect(()=>{
    let cancelled=false;
    loadK(key).then(v=>{if(!cancelled)setValue(v??fallback);}).catch(()=>{});
    return()=>{cancelled=true;};
  },[key]);
  useEffect(()=>onCacheRefresh(keys=>{
    if(!keys.includes(key))return;
    loadK(key).then(v=>setValue(v??fallback)).catch(()=>{});
  }),[key]);
  return value;
}

export const loadK=async k=>{
  if(DEMO_MODE){
    const{DEMO_DATA}=await import("./demoData.js");
    return DEMO_DATA[k]||[];
  }
  await _ready;
  if(_isFresh(k))return _cache.get(k);
  if(_cache.has(k)){
    _queueKeyFetch(k).catch(()=>{});
    return _cache.get(k);
  }
  await _queueKeyFetch(k);
  return _cache.has(k)?_cache.get(k):[];
};

export const loadKFresh=async k=>{
  if(DEMO_MODE)return loadK(k);
  await _ready;
  /* Read just before a write. If the copy here is the version the server has,
     it is the current one: one tiny row is read instead of the whole key (a
     stock save used to download all 1.8 MB first). */
  if(!_isRowKey(k)&&_cache.has(k)&&_keyRev.has(k)&&!_inflight.has(k)){
    const{data,error}=await supabase.from("app_data_versions").select("rev").eq("key",k).maybeSingle();
    if(!error&&data&&data.rev===_keyRev.get(k))return _cache.get(k);
  }
  // Three tries, then the caller's fallback takes over.
  await _fetchKeysRetrying([k],{silent:true},3);
  return _cache.has(k)?_cache.get(k):[];
};

// ── Offline write queue ───────────────────────────────────────────────────────
const OQ_KEY="ng-offline-queue-v1";
const _getOQ=()=>{try{return JSON.parse(localStorage.getItem(OQ_KEY)||"[]");}catch{return[];}};
const _setOQ=q=>{try{localStorage.setItem(OQ_KEY,JSON.stringify(q));}catch{}};

// Enqueue a key-value pair (dedup: latest value wins). Store the pre-edit base
// so reconnect sync can merge only the user's offline changes.
const _enqueueWrite=(k,v,base)=>{
  const q=_getOQ();
  const idx=q.findIndex(x=>x.k===k);
  const prevBase=idx>=0?q[idx].base:base;
  if(idx>=0)q[idx]={k,v,base:prevBase,ts:Date.now()};
  else q.push({k,v,base,ts:Date.now()});
  _setOQ(q);
};

// Flush queue → Supabase (called on 'online' event)
export const syncOfflineQueue=async()=>{
  const q=_getOQ();
  if(!q.length)return 0;
  const failed=[];
  for(const item of q){
    try{
      if(_isRowKey(item.k)){
        const{items,deletes}=_rowDiff(item.base,item.v);
        if(await _applyRows(item.k,items,deletes))continue;
      }
      const value=Array.isArray(item.v)?await _mergeArrayAgainstFresh(item.k,item.v,item.base):item.v;
      _cache.set(item.k,value);
      _keyFetchedAt.set(item.k,Date.now());_keyRev.delete(item.k);
      _persistCache();
      await _putValueK(item.k,value);
    }catch{failed.push(item);}
  }
  _setOQ(failed);
  return q.length-failed.length; // number successfully synced
};

export const getOfflineQueueCount=()=>_getOQ().length;

const _jsonStable=v=>{try{return JSON.stringify(v??null);}catch{return String(v);}};
const _putValueK=async(k,value)=>{
  const{error}=await supabase.from("app_data").upsert({key:k,value});
  if(error)throw new Error(error.message);
  const ts=Date.now();
  _lastLocalSave.set(k,ts);
  globalThis.__ngDataChannel?.send({type:"broadcast",event:"invalidate",payload:{key:k,ts}}).catch(()=>{});
};
const _mergeArrayAgainstFresh=async(k,next,prev)=>{
  const nextList=_arrayValue(next);
  const prevList=_arrayValue(prev);
  const hasIds=nextList.some(x=>x?.id)||prevList.some(x=>x?.id);
  if(!hasIds)return nextList;

  const fresh=await loadKFresh(k).catch(()=>prevList);
  const freshList=_arrayValue(fresh);
  const prevById=new Map(prevList.filter(x=>x?.id).map(x=>[x.id,x]));
  const freshById=new Map(freshList.filter(x=>x?.id).map(x=>[x.id,x]));
  const nextIds=new Set(nextList.filter(x=>x?.id).map(x=>x.id));
  const deletedIds=new Set(prevList.filter(x=>x?.id&&!nextIds.has(x.id)).map(x=>x.id));
  const out=[];
  const seen=new Set();

  for(const item of nextList){
    if(!item?.id){out.push(item);continue;}
    if(deletedIds.has(item.id))continue;
    const prevItem=prevById.get(item.id);
    const changed=!prevItem||_jsonStable(prevItem)!==_jsonStable(item);
    const freshItem=freshById.get(item.id);
    if(changed)out.push(item);
    else if(freshItem)out.push(freshItem);
    // If a row was unchanged locally and disappeared remotely, respect the remote delete.
    seen.add(item.id);
  }

  for(const item of freshList){
    if(!item?.id||seen.has(item.id)||deletedIds.has(item.id))continue;
    out.push(item);
  }
  return out;
};

export const saveK=async(k,d,{merge=true}={})=>{
  if(DEMO_MODE)return; // no-op — demo data is read-only
  const prev=_cache.has(k)?_cache.get(k):undefined;
  const persisted=_safeForLocalCache(d);
  _cache.set(k,persisted);            // update cache immediately so UI stays snappy
  _keyFetchedAt.set(k,Date.now());_keyRev.delete(k);
  _persistCache();            // keep the device copy in sync so next load is fresh

  // If offline: queue the write and return — UI already has the latest data
  if(!navigator.onLine){
    _enqueueWrite(k,persisted,prev);
    return;
  }

  if(_isRowKey(k)){
    const{items,deletes}=_rowDiff(prev,persisted);
    if(await _applyRows(k,items,deletes))return;
  }

  const value=merge&&Array.isArray(persisted)?await _mergeArrayAgainstFresh(k,persisted,prev):persisted;
  _cache.set(k,value);
  _keyFetchedAt.set(k,Date.now());_keyRev.delete(k);
  _persistCache();
  await _putValueK(k,value);
  /* The merge can bring back rows this device never had — an invoice another
     booth phone wrote while this one was asleep. They went to the server and
     into the cache, but the screen that called saveK is still rendering the
     list it passed in, and nothing else was ever going to tell it: two phones
     at the same show would sit on different counts until one was reloaded.
     A save that changed what this device holds is itself news. */
  if(_jsonStable(value)!==_jsonStable(persisted))_notifyRefresh([k]);
};

const _arrayValue=v=>Array.isArray(v)?v:[];
const _upsertLocalItem=(arr,item,{prepend=true}={})=>{
  const list=_arrayValue(arr);
  const id=item?.id;
  if(!id)return list;
  if(list.some(x=>x?.id===id))return list.map(x=>x?.id===id?item:x);
  return prepend?[item,...list]:[...list,item];
};
const _deleteLocalItem=(arr,id)=>_arrayValue(arr).filter(x=>x?.id!==id);
const _setCachedValue=(k,value)=>{
  _cache.set(k,_safeForLocalCache(value));
  _keyFetchedAt.set(k,Date.now());_keyRev.delete(k);
  _persistCache();
  _notifyRefresh([k]);
};
const _versionOf=item=>Number.isFinite(+item?._version)?+item._version:0;
export const isConflictError=e=>e?.code==="STALE_RECORD"||/changed in another tab|updated by someone else|no longer on the server|stale/i.test(e?.message||"");
const _conflictError=(k,id,result)=>{
  const latest=result?.latest||null;
  const who=latest?.updatedBy||"someone else";
  const when=latest?.updatedAt?` at ${new Date(latest.updatedAt).toLocaleString()}`:"";
  // No `latest` means the row the write expected to update is not on the server at all,
  // which is a different problem from losing a race against another editor — say so
  // rather than blaming an edit that never happened.
  const err=new Error(latest
    ?`This record was updated by ${who}${when}. Reload latest before saving.`
    :"This record is no longer on the server — it was deleted elsewhere. Reload latest before saving.");
  err.code="STALE_RECORD";
  err.key=k;
  err.id=id;
  err.latest=latest;
  err.items=Array.isArray(result?.items)?result.items:null;
  return err;
};

export const upsertItemK=async(k,item,{prepend=true}={})=>{
  if(DEMO_MODE)return [];
  if(!item?.id)throw new Error("upsertItemK requires item.id");
  const curr=_cache.has(k)?_cache.get(k):(await loadK(k).catch(()=>[]));
  const optimistic=_upsertLocalItem(curr,item,{prepend});
  _setCachedValue(k,optimistic);

  if(!navigator.onLine){
    _enqueueWrite(k,optimistic,curr);
    return optimistic;
  }

  if(_isRowKey(k)){
    const{data:row,error:rowErr}=await supabase.rpc("app_rows_upsert",{p_key:k,p_item:item,p_prepend:prepend});
    if(!rowErr){
      if(row?.pos!=null)_posOf(k).set(item.id,row.pos);
      return _arrayValue(_cache.get(k));
    }
    if(!_missingRowsTable(rowErr))throw new Error(rowErr.message);
    _rowsMissing=true;
  }

  const{data,error}=await supabase.rpc("app_data_upsert_item",{p_key:k,p_item:item,p_prepend:prepend});
  if(error){
    // Migration not applied yet: keep the app functional and still avoid stale
    // whole-array clobber by merging onto a fresh server copy before saveK.
    if(/app_data_upsert_item|schema cache|function/i.test(error.message||"")){
      const fresh=await loadKFresh(k).catch(()=>optimistic);
      const merged=_upsertLocalItem(fresh,item,{prepend});
      await saveK(k,merged);
      return merged;
    }
    throw new Error(error.message);
  }
  const next=Array.isArray(data)?data:optimistic;
  _setCachedValue(k,next);
  return next;
};

/* Several lists in ONE write: lib/saveMany.js reads them once, applies the
   record changes onto that fresh copy, checks no one saved in between, and
   writes them all in a single request with a 20 second cut-off. For saves that
   touch more than one list (classifying a bank line). Lists in app_data only.
     changes: [{ key, upserts:[record], deletes:[id], prepend:true }]
   Not used yet: it is here for the payments step of docs/accounting-rethink.md. */
export const saveManyK=async(changes,opts={})=>{
  if(DEMO_MODE)return {};
  const list=(changes||[]).filter(c=>c?.key);
  if(list.some(c=>_isRowKey(c.key)))throw new Error("saveManyK is for app_data lists, not row lists.");
  if(!navigator.onLine)throw new Error("You are offline, so nothing was saved.");
  const{values}=await saveManyCore(supabase,list,opts);
  const keys=Object.keys(values);
  const ts=Date.now();
  keys.forEach(k=>{
    _cache.set(k,_safeForLocalCache(values[k]));
    _keyFetchedAt.set(k,ts);_keyRev.delete(k);
    _lastLocalSave.set(k,ts);
    globalThis.__ngDataChannel?.send({type:"broadcast",event:"invalidate",payload:{key:k,ts}}).catch(()=>{});
  });
  if(keys.length){_persistCache();_notifyRefresh(keys);}
  return values;
};

/* Many items in one write, for bulk actions. A row key goes in app_rows_apply
   calls of at most 200; anything else is one merge-and-save of the array.
   Never loop upsertItemK over a selection: chained per-item saves froze
   Supabase twice. */
export const upsertItemsK=async(k,items,{prepend=true}={})=>{
  if(DEMO_MODE)return [];
  const list=(items||[]).filter(x=>x?.id);
  if(!list.length)return _arrayValue(_cache.get(k));
  const curr=_cache.has(k)?_cache.get(k):(await loadK(k).catch(()=>[]));
  let optimistic=_arrayValue(curr);
  // Prepending one at a time in reverse keeps the batch in its given order at the top.
  [...list].reverse().forEach(x=>{optimistic=_upsertLocalItem(optimistic,x,{prepend});});
  if(!navigator.onLine){
    _setCachedValue(k,optimistic);
    _enqueueWrite(k,optimistic,curr);
    return optimistic;
  }
  if(_isRowKey(k)){
    _setCachedValue(k,optimistic);
    if(await _applyRows(k,list,[]))return _arrayValue(_cache.get(k));
  }
  await saveK(k,optimistic);
  _notifyRefresh([k]);
  return _arrayValue(_cache.get(k));
};

export const deleteItemK=async(k,id)=>{
  if(DEMO_MODE)return [];
  if(!id)throw new Error("deleteItemK requires id");
  const curr=_cache.has(k)?_cache.get(k):(await loadK(k).catch(()=>[]));
  const optimistic=_deleteLocalItem(curr,id);
  _setCachedValue(k,optimistic);

  if(!navigator.onLine){
    _enqueueWrite(k,optimistic,curr);
    return optimistic;
  }

  if(_isRowKey(k)){
    const{error:rowErr}=await supabase.rpc("app_rows_delete",{p_key:k,p_id:id});
    if(!rowErr){_posOf(k).delete(id);return _arrayValue(_cache.get(k));}
    if(!_missingRowsTable(rowErr))throw new Error(rowErr.message);
    _rowsMissing=true;
  }

  const{data,error}=await supabase.rpc("app_data_delete_item",{p_key:k,p_id:id});
  if(error){
    if(/app_data_delete_item|schema cache|function/i.test(error.message||"")){
      const fresh=await loadKFresh(k).catch(()=>optimistic);
      const merged=_deleteLocalItem(fresh,id);
      await saveK(k,merged);
      return merged;
    }
    throw new Error(error.message);
  }
  const next=Array.isArray(data)?data:optimistic;
  _setCachedValue(k,next);
  return next;
};

export const upsertVersionedItemK=async(k,item,{prepend=true,user="Admin"}={})=>{
  if(DEMO_MODE)return [];
  if(!item?.id)throw new Error("upsertVersionedItemK requires item.id");
  const expectedVersion=_versionOf(item);
  const optimistic=_upsertLocalItem(_cache.has(k)?_cache.get(k):(await loadK(k).catch(()=>[])),item,{prepend});
  _setCachedValue(k,optimistic);

  if(!navigator.onLine){
    throw new Error("You are offline. Reconnect and reload latest before saving this record.");
  }

  const{data,error}=await supabase.rpc("app_data_upsert_item_versioned",{
    p_key:k,
    p_item:item,
    p_expected_version:expectedVersion,
    p_prepend:prepend,
    p_user:user,
  });
  if(error)throw new Error(error.message);
  if(data?.ok===false||data?.status===409){
    if(Array.isArray(data?.items))_setCachedValue(k,data.items);
    throw _conflictError(k,item.id,data);
  }
  const next=Array.isArray(data?.items)?data.items:optimistic;
  _setCachedValue(k,next);
  return next;
};

export const deleteVersionedItemK=async(k,itemOrId,{user="Admin"}={})=>{
  if(DEMO_MODE)return [];
  const id=typeof itemOrId==="string"?itemOrId:itemOrId?.id;
  if(!id)throw new Error("deleteVersionedItemK requires item id");
  const curr=_cache.has(k)?_cache.get(k):(await loadK(k).catch(()=>[]));
  const item=typeof itemOrId==="string"?_arrayValue(curr).find(x=>x?.id===id):itemOrId;
  const expectedVersion=_versionOf(item);
  const optimistic=_deleteLocalItem(curr,id);
  _setCachedValue(k,optimistic);

  if(!navigator.onLine){
    throw new Error("You are offline. Reconnect and reload latest before deleting this record.");
  }

  const{data,error}=await supabase.rpc("app_data_delete_item_versioned",{
    p_key:k,
    p_id:id,
    p_expected_version:expectedVersion,
    p_user:user,
  });
  if(error)throw new Error(error.message);
  if(data?.ok===false||data?.status===409){
    if(Array.isArray(data?.items))_setCachedValue(k,data.items);
    throw _conflictError(k,id,data);
  }
  const next=Array.isArray(data?.items)?data.items:optimistic;
  _setCachedValue(k,next);
  return next;
};

export const uid=()=>Math.random().toString(36).substr(2,9);
export const today=()=>new Date().toISOString().slice(0,10);

// ── Activity log ─────────────────────────────────────────────────────────────
const ACT_KEY="ng-activity-v1";
const _actChannel=supabase.channel("ng-act-broadcast");
_actChannel.subscribe();

export const logActivity=async(entry)=>{
  if(DEMO_MODE)return;
  try{
    const curr=Array.isArray(_cache.get(ACT_KEY))?_cache.get(ACT_KEY):(await loadK(ACT_KEY)||[]);
    const rec={id:uid(),ts:new Date().toISOString(),...entry};
    const next=[rec,...curr].slice(0,200);
    _cache.set(ACT_KEY,next);
    _keyFetchedAt.set(ACT_KEY,Date.now());_keyRev.delete(ACT_KEY);
    saveK(ACT_KEY,next).catch(()=>{});
    _actChannel.send({type:"broadcast",event:"act",payload:rec}).catch(()=>{});
  }catch(e){console.warn("logActivity:",e);}
};

export const subscribeActivity=(cb)=>{
  const handler=({payload})=>cb(payload);
  _actChannel.on("broadcast",{event:"act"},handler);
  return()=>{try{_actChannel.off("broadcast",handler);}catch{}};
};
export const fmtDate=d=>d?new Date(d).toLocaleDateString("en-IN",{day:"2-digit",month:"short",year:"2-digit"}):"—";
export const daysSince=d=>{if(!d)return null;const ts=new Date(d).getTime();if(isNaN(ts))return null;return Math.floor((Date.now()-ts)/86400000);};
export const inr=n=>n!=null&&n!==""?"₹"+(+n).toLocaleString("en-IN",{minimumFractionDigits:2,maximumFractionDigits:2}):"—";
export const pct=(a,b)=>b?Math.min(100,Math.round(a/b*100)):0;
export const calcGST=(base,gst)=>(+base||0)*(+gst||0)/100;
export const lineBase=(i)=>(+i.qty||0)*(+i.rate||0);
export const lineTotal=(i)=>lineBase(i)+calcGST(lineBase(i),i.gst);
export const billTotal=items=>items.reduce((s,i)=>s+lineTotal(i),0);
export const billSubtotal=items=>items.reduce((s,i)=>s+lineBase(i),0);
export const billGST=items=>items.reduce((s,i)=>s+calcGST(lineBase(i),i.gst),0);

export function useDark(){
  const [dark,setDark]=useState(()=>document.documentElement.classList.contains('dark'));
  const toggle=()=>{const next=!dark;setDark(next);document.documentElement.classList.toggle('dark',next);localStorage.setItem('ng-theme',next?'dark':'light');};
  return[dark,toggle];
}

export function useDebounce(value, delay=300){
  const [debouncedValue, setDebouncedValue]=useState(value);
  useEffect(()=>{
    const timer=setTimeout(()=>setDebouncedValue(value), delay);
    return ()=>clearTimeout(timer);
  },[value,delay]);
  return debouncedValue;
}
