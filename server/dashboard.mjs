// Local read-only dashboard.
//
// Default bind is loopback only. There are no write endpoints and no external
// assets. If a non-loopback host is requested, a token is mandatory.

import { createServer } from "node:http"
import { existsSync } from "node:fs"
import { catalog, catalogInfo, flatten } from "../src/catalog.mjs"
import { chainFromOpencodeConfig } from "../src/opencode-config.mjs"
import { defaultPath, load, summary } from "../src/health.mjs"
import { reliabilityReport } from "../src/reliability.mjs"
import { qualityReport } from "../src/quality.mjs"
import { doctor } from "../src/doctor.mjs"
import { aliasConfigPath, aliasReport, loadAliases } from "../src/aliases.mjs"
import { policyPath, loadPolicy } from "../src/policy.mjs"
import { listAccounts, loadAccountConfig, loadSyncConfig } from "../src/sync-views.mjs"
import { compareSnapshots, loadSnapshot, makeSnapshot } from "../src/drift.mjs"
import { checkBearer, checkSecret } from "../src/auth.mjs"

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>model-lifeguard dashboard</title>
<style>
:root{color-scheme:dark;--bg:#0d1117;--panel:#161b22;--line:#30363d;--text:#e6edf3;--muted:#8b949e;--ok:#3fb950;--warn:#d29922;--bad:#f85149;--accent:#58a6ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
header{padding:20px 28px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center}
h1{margin:0;font-size:18px}a{color:var(--accent)}main{padding:24px 28px;max-width:1400px;margin:auto}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:24px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:14px}
.card b{display:block;font-size:26px;margin-top:4px}section{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:16px;margin-bottom:18px}
h2{margin:0 0 12px;font-size:15px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:normal}.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}
pre{margin:0;white-space:pre-wrap;word-break:break-word;color:var(--muted)}
button{background:#21262d;border:1px solid var(--line);color:var(--text);border-radius:6px;padding:7px 12px;cursor:pointer}
small{color:var(--muted)}.empty{color:var(--muted);font-style:italic}
</style></head><body>
<header><h1>model-lifeguard</h1><div><button onclick="load()">Refresh</button> <a href="/api/overview">JSON</a></div></header>
<main><div id="error" class="bad"></div>
<div id="catalog-banner" class="warn" hidden></div>
<div class="cards" id="cards"></div>
<section><h2>Fallback chain</h2><div id="chain"></div></section>
<section><h2>Reliability</h2><div id="reliability"></div></section>
<section><h2>Quality evidence</h2><div id="quality"></div></section>
<section><h2>Dead and cooling down</h2><div id="dead"></div></section>
<section><h2>Catalog drift</h2><div id="drift"></div></section>
<section><h2>Accounts and policy</h2><div id="misc"></div></section>
</main>
<script>
const token=new URLSearchParams(location.search).get('token');
function node(tag,cls,text){const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined&&text!==null)n.textContent=String(text);return n}
function cell(value){return value&&typeof value==='object'&&value.t!==undefined?value:{t:value}}
function fillTable(id,headers,rows,emptyText){
  const root=document.getElementById(id);root.replaceChildren();
  if(!rows.length){root.appendChild(node('div','empty',emptyText));return}
  const table=node('table');const thead=node('thead');const hr=node('tr');
  headers.forEach(h=>hr.appendChild(node('th',null,h)));thead.appendChild(hr);table.appendChild(thead);
  const tbody=node('tbody');
  rows.forEach(row=>{const tr=node('tr');row.forEach(raw=>{const c=cell(raw);tr.appendChild(node('td',c.c,c.t))});tbody.appendChild(tr)});
  table.appendChild(tbody);root.appendChild(table)
}
async function load(){
  const headers=token?{Authorization:'Bearer '+token}:{};
  try{
    const r=await fetch('/api/overview',{headers});
    if(!r.ok)throw new Error('HTTP '+r.status);
    const d=await r.json();
    document.getElementById('error').textContent='';
    const banner=document.getElementById('catalog-banner');
    if(d.catalog.available&&!d.catalog.stale){banner.hidden=true}
    else{banner.hidden=false;banner.textContent=d.catalog.available?'Katalog zastaralý — data ze dne '+d.catalog.fetchedAt:'Katalog nedostupný'+(d.catalog.fetchedAt?' — data ze dne '+d.catalog.fetchedAt:' — žádná data')}
    const s=d.health.summary;
    const cards=document.getElementById('cards');cards.replaceChildren();
    [['Recorded',s.total],['Alive',s.alive.length],['Dead',s.dead.length],['Cooling down',s.blocked.length],['Chain',d.chain.length],['Policy',d.policy.enabled?'active':'default']]
      .forEach(([k,v])=>{const card=node('div','card');card.appendChild(node('small',null,k));card.appendChild(node('b',null,v));cards.appendChild(card)});
    fillTable('chain',['Severity','Rule','Model','Message'],d.doctor.issues.map(i=>[
      {t:i.severity,c:i.severity==='error'?'bad':'warn'},i.code,i.model||'',i.message
    ]),'No chain issues.');
    fillTable('reliability',['Score','Status','Model','Samples','p95'],d.reliability.map(r=>[
      r.score,r.status,r.key,r.samples,r.p95Ms?Math.round(r.p95Ms)+'ms':'-'
    ]),'No observations yet.');
    fillTable('quality',['Model','Local bench','Public reference','Real tasks'],d.quality.map(q=>[
      q.key,
      q.localBenchmark?q.localBenchmark.score+'/100 ('+q.localBenchmark.pack+')':'-',
      q.publicBenchmarks&&q.publicBenchmarks.matches.length?q.publicBenchmarks.matches.map(m=>m.benchmark+' '+m.score+m.unit).join(', '):'-',
      q.realTasks.samples?q.realTasks.score+'/100 ('+q.realTasks.samples+')':'-'
    ]),'No quality evidence yet.');
    fillTable('dead',['State','Model','Reason'],[
      ...s.dead.map(x=>[{t:'dead',c:'bad'},x.key,x.reason||'']),
      ...s.blocked.map(x=>[{t:'cooling',c:'warn'},x.key,x.reason||''])
    ],'Everything is available.');
    const dr=d.drift.counts||{};
    fillTable('drift',['Added','Removed','Changed'],[[dr.added,dr.removed,dr.changed]],'No baseline yet.');
    const drift=document.getElementById('drift');
    drift.insertBefore(node('p',null,d.drift.previousAt?'Baseline '+d.drift.previousAt:'No baseline yet'),drift.firstChild);
    const acc=d.accounts.length?d.accounts.map(a=>a.providerID+'/'+a.id+' ('+(a.configured?'key present':'key missing')+')').join(', '):'none';
    const misc=document.getElementById('misc');misc.replaceChildren();
    const p=node('p');p.appendChild(node('small',null,'Accounts: '));p.appendChild(document.createTextNode(acc));misc.appendChild(p);
    misc.appendChild(node('pre',null,JSON.stringify(d.policy.rules,null,2)));
  }catch(e){document.getElementById('error').textContent=String(e.message||e)}
}
load();setInterval(load,60000);
</script></body></html>`

function isLoopback(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1"
}

function send(response, status, body, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
    ...headers,
  })
  response.end(typeof body === "string" ? body : JSON.stringify(body))
}

async function overview({ harness, chain, catalogOptions = {} }) {
  const path = defaultPath(harness)
  const health = load(path)
  let models = []
  let catalogState
  try {
    const raw = await catalog(catalogOptions)
    const current = catalogInfo()
    models = flatten(raw)
    catalogState = { available: true, stale: current.stale, fetchedAt: current.fetchedAt }
  } catch (error) {
    if (error?.code !== "catalog-unavailable") throw error
    catalogState = { available: false, stale: true, fetchedAt: null }
  }
  const byKey = new Map(models.map((model) => [model.key, model]))
  const policy = existsSync(policyPath()) ? loadPolicy() : undefined
  const aliases = existsSync(aliasConfigPath()) ? loadAliases() : undefined

  const report = doctor({
    chain,
    models,
    health,
    configuredProviders: undefined,
    policy,
    aliases,
    catalogAvailable: catalogState.available,
  })

  const previous = loadSnapshot()
  const drift = catalogState.available
    ? compareSnapshots(previous, makeSnapshot(models))
    : { previousAt: null, counts: { added: 0, removed: 0, changed: 0 }, skipped: "catalog unavailable" }

  const publicModels = Object.fromEntries(
    Object.entries(health.models).map(([key, entry]) => [key, {
      ok: entry.ok,
      reason: entry.reason ?? null,
      checkedAt: entry.checkedAt ?? null,
      ...(Number.isFinite(entry.latencyMs) ? { latencyMs: entry.latencyMs } : {}),
      ...(entry.quota ? { quota: entry.quota } : {}),
    }]),
  )
  const accounts = listAccounts(loadAccountConfig()).map(({ providerID, id, configured }) => ({ providerID, id, configured }))
  const sync = loadSyncConfig()

  return {
    generatedAt: new Date().toISOString(),
    harness,
    chain,
    catalog: catalogState,
    health: { summary: summary(health), models: publicModels },
    reliability: reliabilityReport(health).slice(0, 20),
    quality: qualityReport(health),
    doctor: report,
    aliasIssues: catalogState.available && aliases ? aliasReport(chain, { models, aliases }) : [],
    drift: { previousAt: drift.previousAt ?? null, counts: drift.counts, skipped: drift.skipped ?? null },
    accounts,
    sync: { harnesses: sync.harnesses },
    policy: { enabled: Boolean(policy), rules: policy ?? {} },
    catalogSize: byKey.size,
  }
}

export function createDashboard({ harness = "opencode", token, catalogOptions, allowQueryToken = false } = {}) {
  const chain = chainFromOpencodeConfig()
  const handler = async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost")
    if (token) {
      const headerOk = checkBearer(request.headers.authorization, token)
      const queryOk = allowQueryToken && checkSecret(url.searchParams.get("token"), token)
      if (!headerOk && !queryOk) {
        send(response, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" })
        return
      }
    }
    if (request.method !== "GET") {
      send(response, 405, { error: "method not allowed" })
      return
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      send(response, 200, HTML, { "Content-Type": "text/html; charset=utf-8" })
      return
    }
    try {
      if (url.pathname === "/api/overview") {
        send(response, 200, await overview({ harness, chain, catalogOptions }))
        return
      }
      if (url.pathname === "/api/health") {
        send(response, 200, load(defaultPath(harness)))
        return
      }
      send(response, 404, { error: "not found" })
    } catch (error) {
      send(response, 500, { error: String(error?.message ?? error) })
    }
  }
  return handler
}

export function startDashboard({ harness, token = process.env.LIFEGUARD_DASHBOARD_TOKEN } = {}) {
  const host = process.env.HOST ?? "127.0.0.1"
  const port = Number(process.env.PORT ?? 8788)
  if (!isLoopback(host) && !token) throw new Error("non-loopback dashboard requires LIFEGUARD_DASHBOARD_TOKEN")
  const server = createServer(createDashboard({ harness, token, allowQueryToken: isLoopback(host) }))
  server.listen(port, host, () => console.log(`model-lifeguard dashboard on http://${host}:${port}`))
  return server
}
