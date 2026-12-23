/* PokeSniper web dashboard.
 *
 * A static page: everything goes straight from this browser to GitHub's API
 * with the access token you sign in with. Nothing else is involved.
 *   - Run: starts the scan workflow, shows its steps live, lists past runs
 *   - Reports: what each run found, read from the private repo's `results`
 *     branch: GitHub's runs (publish_results.py) and the PC's
 *     (sync_reports.py), if a scan was run there
 *   - Cards / Settings / Schedule: edit cards.json, settings.json and the
 *     workflow's schedule, each saved as a commit on `main`. Cards also
 *     browses catalog/ (every set from Base Set on, built by
 *     catalog.py) by set or by Pokemon, and ticking a card there adds it
 *     to cards.json
 */
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
const safeUrl = u => /^https:\/\//i.test(u || "") ? u : "#";
const num = v => (v == null || v === "" || isNaN(+v)) ? null : +v;
const money = v => v == null ? "—" : "$" + Number(v).toFixed(2);
const plural = (n, w, ws = w + "s") => `${n.toLocaleString()} ${n === 1 ? w : ws}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const store = {
  get(k, d) { try { const v = localStorage.getItem("ps_" + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem("ps_" + k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem("ps_" + k); } catch (e) {} },
};

const API = "https://api.github.com";
const WORKFLOW = "scan.yml";
const WORKFLOW_PATH = ".github/workflows/" + WORKFLOW;
const EBAY_DAILY = 5000;
const ACTIONS_MONTHLY = 2000;        // free plan, private repo (a public runner repo has no limit)
// ETB Scanner: one eBay call per promo that's switched on, plus the token
const etbCalls = () => (S.promos.length ? S.promos.filter(p => !shared().etbOff.has(p.key)).length : 28) + 1;
const LANGS = ["japanese", "korean", "chinese", "thai", "indonesian", "italian"];
const DEMO = new URLSearchParams(location.search).has("demo");

const S = {
  token: "", repo: "",
  runner: "", runnerPublic: false,   // the repo whose Actions run the scans (settings.json runner_repo), else repo
  cfg: null, cfgSha: null,           // cards.json
  prices: {cards: {}},
  promos: [],                        // promos.json: the ETB Scanner's promos
  settings: {}, settingsSha: null,
  yml: "", ymlSha: null,
  changelog: null,
  refs: new Set(),                   // card keys with reference art in references/
  actions: [],                       // workflow runs, newest first
  selectedRun: null, jobs: {},       // run id -> jobs API answer
  results: null,                     // runs.json from the results branch (null = none yet)
  runData: new Map(),                // results run id -> {hits, etb}
  view: "run",
};

/* ------------------------------------------------------------------ helpers */
function toast(title, msg = "", kind = "") {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.innerHTML = `<b>${esc(title)}</b>${esc(msg)}`;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), kind === "bad" ? 9000 : 5000);
}
function patch(el, html) { if (el && el._html !== html) { el.innerHTML = html; el._html = html; } }
function fmtClock(d) { return d.toLocaleTimeString([], {hour: "numeric", minute: "2-digit"}); }
function fmtDay(d) {
  const today = new Date(), y = new Date(Date.now() - 864e5);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], {weekday: "short", month: "short", day: "numeric"});
}
function fmtDur(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return sec + "s";
  const m = Math.floor(sec / 60), s = sec % 60;
  return m < 60 ? `${m}m ${String(s).padStart(2, "0")}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
function fmtIn(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return "any minute";
  if (m < 60) return `in ${m} min`;
  return `in ${Math.floor(m / 60)}h ${m % 60}m`;
}
function meter(el, frac, invert) {
  const f = Math.max(0, Math.min(1, frac));
  el.firstElementChild.style.width = (f * 100).toFixed(1) + "%";
  const bad = invert ? f > 0.9 : f < 0.1, mid = invert ? f > 0.7 : f < 0.3;
  el.classList.toggle("low", bad); el.classList.toggle("mid", !bad && mid);
}

/* ------------------------------------------------------------------ GitHub API */
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}
const b64encode = text => b64bytes(new TextEncoder().encode(text));
function b64bytes(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

class GhError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

async function gh(path, {method = "GET", body, raw = false} = {}) {
  if (DEMO) return window.PS_DEMO.handle(path, {method, body, raw});
  let res;
  try {
    res = await fetch(API + path, {
      method, cache: "no-store",
      headers: {
        Authorization: `Bearer ${S.token}`,
        Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? {"Content-Type": "application/json"} : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new GhError("Couldn't reach GitHub. Check your connection.", 0);
  }
  if (res.status === 401) { signOut("GitHub didn't accept the token (expired or revoked?). Sign in with a new one."); throw new GhError("Signed out", 401); }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch (e) {}
    if (res.status === 403 && /Resource not accessible/i.test(msg))
      msg += " — the token is missing a permission (needs Actions, Contents and Workflows: Read and write).";
    throw new GhError(msg, res.status);
  }
  if (res.status === 204 || res.status === 202) return null;
  return raw === "blob" ? res.blob() : raw ? res.text() : res.json();
}
const repoPath = p => `/repos/${S.repo}${p}`;
// Runs, Run now, Cancel and the workflow file: in the runner repo, which may be another one
const runPath = p => `/repos/${S.runner || S.repo}${p}`;
const contentsPath = (p, ref, repo = S.repo) => `/repos/${repo}/contents/${p.split("/").map(encodeURIComponent).join("/")}` + (ref ? `?ref=${ref}` : "");

async function getFile(path, ref = "main", repo = S.repo) {
  const j = await gh(contentsPath(path, ref, repo));
  return {text: b64decode(j.content || ""), sha: j.sha};
}
async function getRaw(path, ref) { return gh(contentsPath(path, ref), {raw: true}); }

/* Read-modify-write one file on main. mutate(text) returns the new text;
 * on a conflict (someone else saved first) it re-reads and re-applies once.
 * A file that isn't there yet is mutate("") and gets created. */
async function saveFile(path, mutate, message, repo = S.repo) {
  for (let attempt = 0; ; attempt++) {
    const cur = await getFile(path, "main", repo).catch(e => { if (e.status === 404) return {text: "", sha: undefined}; throw e; });
    const next = mutate(cur.text);
    if (next === cur.text) return cur;
    try {
      const r = await gh(contentsPath(path, undefined, repo), {method: "PUT", body: {
        message, content: b64encode(next), sha: cur.sha, branch: "main"}});
      return {text: next, sha: r.content.sha};
    } catch (e) {
      if ((e.status === 409 || e.status === 422) && attempt === 0) continue;
      throw e;
    }
  }
}

/* ------------------------------------------------------------------ loading */
async function loadConfig() {
  // Prices: the newest run's copy, else whatever was last pushed to main
  const [cards, prices, settings, yml, changelog, tree, promos] = await Promise.allSettled([
    getFile("cards.json"), getRaw("prices.json", "results").catch(() => getRaw("prices.json", "main")), getFile("settings.json"),
    getFile(WORKFLOW_PATH, "main", S.runner || S.repo), getRaw("changelog.json", "main"),
    gh(repoPath("/git/trees/main?recursive=1")), getRaw("promos.json", "main"),
  ]);
  if (promos.status === "fulfilled") try {
    S.promos = JSON.parse(promos.value).promos.map(p => ({...p, key: `${p.name} ${p.number}`}));
  } catch (e) {}
  if (cards.status === "rejected") throw cards.reason;
  S.cfg = JSON.parse(cards.value.text); S.cfgSha = cards.value.sha;
  if (prices.status === "fulfilled") try { S.prices = JSON.parse(prices.value); } catch (e) {}
  if (settings.status === "fulfilled") { S.settings = JSON.parse(settings.value.text || "{}"); S.settingsSha = settings.value.sha; }
  if (yml.status === "fulfilled") { S.yml = yml.value.text; S.ymlSha = yml.value.sha; }
  if (changelog.status === "fulfilled") try { S.changelog = JSON.parse(changelog.value); } catch (e) {}
  if (tree.status === "fulfilled") {
    S.refs = new Set();
    for (const t of tree.value.tree || []) {
      const m = /^references\/([^/]+)\/[^/]+\.(png|jpe?g|webp)$/i.exec(t.path);
      if (m) S.refs.add(m[1]);
    }
  }
}
async function loadActions() {
  const j = await gh(runPath(`/actions/workflows/${WORKFLOW}/runs?per_page=25`));
  const before = new Map(S.actions.map(r => [r.id, r.status]));
  S.actions = j.workflow_runs || [];
  const finished = S.actions.filter(r => r.status === "completed" && before.has(r.id) && before.get(r.id) !== "completed");
  return finished;
}
async function loadResults() {
  try {
    S.results = JSON.parse(await getRaw("runs.json", "results"));
  } catch (e) {
    if (e.status === 404) S.results = null; else throw e;
  }
}
async function runData(id) {
  if (!S.runData.has(id)) {
    const [hits, etb] = await Promise.all([
      getRaw(`runs/${id}/hits.json`, "results").then(JSON.parse).catch(() => []),
      getRaw(`runs/${id}/etb.json`, "results").then(JSON.parse).catch(() => []),
    ]);
    S.runData.set(id, {hits, etb});
  }
  return S.runData.get(id);
}

/* ------------------------------------------------------------------ cards model */
function cardRows(pendingAware = true) {
  const table = (S.prices && S.prices.cards) || {};
  const pct = num(S.settings?.cloud?.price_pct) ?? num(S.cfg?.defaults?.price_pct) ?? 100;
  const adds = pendingAware ? [...Cd.adds.values()].filter(c => Cd.pending.get(c.key)) : [];
  return [...(S.cfg?.cards || []), ...adds].map(c => {
    const p = table[c.key] || {};
    const market = num(p.market) ?? num(c._market) ?? num(CAT.market.get(c.key));
    let cap = num(c.max_price), source = "manual";
    if (cap == null) { cap = market != null ? Math.round(market * pct) / 100 : num(S.cfg?.defaults?.max_price); source = market != null ? "market" : "default"; }
    const label = c.label || c.key;
    const [nameNum, setName] = label.split(" — ");
    const m = /-(\d+)-[a-z-]+$/.exec(c.key);
    const saved = !c._new && c.enabled !== false;
    const enabled = pendingAware && Cd.pending.has(c.key) ? Cd.pending.get(c.key) : saved;
    return {
      key: c.key, label, name: (nameNum || label).replace(/\s+[A-Z]*\d+[a-z]?$/, "").trim(),
      number: p.number || (m ? m[1] : ""), set: setName || "Other", rarity: p.rarity || "",
      enabled, saved, queries: (c.queries || [c.key]).length, qs: c.queries || [c.key],
      market, cap, source, tcg: p.tcgplayer_id || c.tcgplayer_id,
      // Card Hunter fetches TCGplayer's scan for a card that has a product id
      hasRef: S.refs.has(c.key) || !!c.tcgplayer_id,
    };
  });
}
const tcgImg = (id, size = "200w") => id ? `https://tcgplayer-cdn.tcgplayer.com/product/${id}_${size}.jpg` : "";
const enabledCards = () => cardRows(false).filter(c => c.enabled);
// Buy It Now listed-within + auctions: card_hunter searches each query
// twice, newest-first and soonest-ending. Default: the scheduled runs' options.
const splitSearch = (type, newHours) => (type || "both") === "both" && num(newHours) > 0;
const callsPerRun = (cards, etb = true, form = usualRun()) =>
  hunterCalls(cards, form) + (etb ? etbCalls() : 0);
// card_hunter.search_plan's passes for these options, each true when it has
// a time window for eBay to filter by (auction hours 0 = every auction)
function searchPasses({type, newh, hours}) {
  if (splitSearch(type, newh)) return [true, num(hours) !== 0];
  return [(type || "both") !== "auction" && num(newh) > 0];
}
function hunterCalls(cards, form) {
  const passes = searchPasses(form);
  if (!shared().grouped) return cards.reduce((n, c) => n + c.queries, 0) * passes.length;
  // Grouped searches (card_hunter.prefetch_grouped): a card's queries less
  // any that only narrow another of them; one-word ones ORed together, 96
  // characters to a search, on every pass with a time window (newest-first
  // ones often take a second page); the rest one by one, as ever.
  const names = new Set(), solo = [];
  for (const c of cards) {
    const words = c.qs.map(q => new Set(q.toLowerCase().split(/\s+/)));
    c.qs.forEach((q, i) => {
      if (words.some((w, j) => j !== i && [...w].every(x => words[i].has(x)) && (w.size < words[i].size || j < i))) return;
      if (/^[^\s,()"*-][^\s,()"*]*$/.test(q)) names.add(q.toLowerCase()); else solo.push(q);
    });
  }
  let groups = 0, len = 0;
  for (const n of names) {
    if (!len || len + n.length + 2 > 96) { groups++; len = 0; }
    len += n.length + 1;
  }
  const w = passes.filter(Boolean).length, u = passes.length - w;
  return groups * w + (passes[0] ? Math.ceil(groups / 2) : 0) + solo.length * w + (names.size + solo.length) * u;
}
// what a scheduled run spends: only the scans ticked in Settings
const scheduledOn = tool => S.settings?.cloud?.[tool] !== false;
const scheduledCalls = cards => (scheduledOn("hunter") ? callsPerRun(cards, false) : 0) + (scheduledOn("etb") ? etbCalls() : 0);

/* Average billed minutes of recent successful runs, else a guess from card count */
function minutesPerRun() {
  const done = S.actions.filter(r => !isPricesRun(r) && r.status === "completed" && r.conclusion === "success" && r.run_started_at).slice(0, 10);
  if (done.length) {
    const avg = done.reduce((n, r) => n + (Date.parse(r.updated_at) - Date.parse(r.run_started_at)) / 60000, 0) / done.length;
    return Math.max(1, avg);
  }
  return 2 + enabledCards().length * 0.03;
}

/* ------------------------------------------------------------------ header */
function lastReset(now = new Date()) {       // eBay's quota resets 07:00 UTC
  const r = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 7));
  if (r > now) r.setUTCDate(r.getUTCDate() - 1);
  return r;
}
function renderQuota() {
  // the latest count is the run that finished last: the always-on server's
  // runs start an hour before they're posted
  const last = (S.results || []).filter(r => r.api_left != null)
    .reduce((a, r) => (!a || new Date(r.finished || r.started) > new Date(a.finished || a.started) ? r : a), null);
  if (!last) { $("#q-num").textContent = "—"; $("#q-sub").textContent = "Shows after the first published run"; meter($("#q-meter"), 0); return; }
  const at = new Date(last.finished || last.started);
  const reset = at < lastReset();
  const left = reset ? EBAY_DAILY : last.api_left;
  $("#q-num").textContent = left.toLocaleString();
  $("#q-sub").textContent = reset ? "Reset since the last run" : `As of the ${fmtClock(at)} run · resets 3 AM Eastern`;
  meter($("#q-meter"), left / EBAY_DAILY);
}
function renderVersion() {
  const v = S.changelog?.versions?.[0]?.version;
  const b = $("#ver");
  b.classList.toggle("hidden", !v);
  if (v) b.textContent = "v" + v;
}
$("#ver").onclick = () => {
  const vs = S.changelog?.versions || [];
  $("#cl-body").innerHTML = vs.map(v => `<div class="rel"><div class="rel-head"><span class="rel-v">v${esc(v.version)}</span>
      <span class="rel-t">${esc(v.title)}</span><span class="rel-d">${esc(v.date)}</span></div>
      <ul>${(v.notes || []).map(n => `<li>${esc(n)}</li>`).join("")}</ul></div>`).join("");
  $("#cl").classList.remove("hidden");
};
$("#cl-close").onclick = () => $("#cl").classList.add("hidden");
$("#cl").onclick = e => { if (e.target.id === "cl") $("#cl").classList.add("hidden"); };

(function theme() {
  const saved = store.get("theme", null);
  if (saved) document.documentElement.dataset.theme = saved;
  $("#theme-btn").onclick = () => {
    const cur = document.documentElement.dataset.theme ||
      (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    const next = cur === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    store.set("theme", next);
  };
})();

function show(view) {
  S.view = view;
  $$("#nav button").forEach(b => b.classList.toggle("active", b.dataset.view === view));
  $$(".view").forEach(v => v.classList.toggle("hidden", v.id !== "view-" + view));
  store.set("view", view);
  ({run: renderRun, results: renderResults, cards: () => { renderCards(); loadCatalog(); },
    counter: () => { renderCounter(); loadCatalog(); loadCounter(); ccLookup(); },
    trades: () => { renderTrades(); loadCatalog(); loadTrades(); loadCounter().then(ccLookup); },
    purchases: () => {
      renderPurchases(); loadCatalog(); loadPurchases(); loadCounter().then(ccLookup);
      catalogReady().then(() => patch($("#pu-sets"), [...CAT.bySlug.values()].map(s => `<option value="${esc(s.name)}">`).join("")));
    }, schedule: renderSchedule, settings: renderSettings}[view] || (() => {}))();
}
$("#nav").onclick = e => { const b = e.target.closest("[data-view]"); if (b) show(b.dataset.view); };
document.addEventListener("click", e => { const b = e.target.closest("[data-goto]"); if (b) show(b.dataset.goto); });

/* ================================================================== RUN */
const RN = {cards: [], sel: -1, ready: false};

// The options start as the scheduled runs' (Settings tab), and a run sends
// only what's different: auto_run.py puts it on top of those.
function usualRun() {
  const c = S.settings?.cloud || {};
  return {type: c.type || "both", newh: num(c.new_hours) || 0, hours: num(c.auction_hours) ?? 5,
          pct: num(c.price_pct) ?? num(S.cfg?.defaults?.price_pct) ?? 100};
}
function initRunForm() {
  if (RN.ready || !S.cfg || !S.settings) return;
  RN.ready = true;
  const u = usualRun();
  $("#rn-bin").checked = u.type !== "auction";
  $("#rn-auc").checked = u.type !== "buy-now";
  $("#rn-new-on").checked = u.newh > 0;
  $("#rn-new").value = u.newh || 24;
  $("#rn-auc-on").checked = u.hours > 0;
  $("#rn-hours").value = u.hours || 5;
  $("#rn-pct").value = u.pct;
  // a manual run starts with the scans the scheduled ones do
  $("#rn-etb").checked = scheduledOn("etb");
  $("#rn-hunter").checked = scheduledOn("hunter");
  $("#rn-score").placeholder = S.cfg?.defaults?.min_score ?? 55;
}
function runForm() {
  const bin = $("#rn-bin").checked, auc = $("#rn-auc").checked;
  return {bin, auc, type: bin && auc ? "both" : bin ? "buy-now" : auc ? "auction" : "",
          newh: bin && $("#rn-new-on").checked ? num($("#rn-new").value) : 0,
          hours: auc && $("#rn-auc-on").checked ? num($("#rn-hours").value) : 0,
          price: num($("#rn-price").value), pct: num($("#rn-pct").value), score: num($("#rn-score").value)};
}
function runArgs() {
  const f = runForm(), u = usualRun(), a = [];
  RN.cards.forEach(k => a.push("--card", k));
  if (f.type !== u.type) a.push("--type", f.type);
  if (f.bin && f.newh !== u.newh) a.push("--new-hours", String(f.newh));
  if (f.auc && f.hours !== u.hours) a.push("--auction-hours", String(f.hours));
  if (f.price != null) a.push("--max-price", String(f.price));
  else if (f.pct != null && f.pct !== u.pct) a.push("--price-pct", String(f.pct));
  if (f.score != null) a.push("--min-score", String(Math.round(f.score)));
  if ($("#rn-all").checked) a.push("--all");
  return a;
}
// why the run can't start yet, if it can't
function runProblem() {
  if (!$("#rn-etb").checked && !$("#rn-hunter").checked) return "Nothing selected";
  if (!$("#rn-hunter").checked) return "";
  const f = runForm();
  if (!f.type) return "Pick Buy It Now, Auctions or both";
  if (f.bin && $("#rn-new-on").checked && !(f.newh >= 1)) return "Listed within: at least 1 hour";
  if (f.auc && $("#rn-auc-on").checked && !(f.hours >= 1)) return "Ending within: at least 1 hour";
  if ($("#rn-price").value.trim() && !(f.price > 0)) return "Max price must be over $0";
  if (f.price == null && $("#rn-pct").value.trim() && !(f.pct > 0)) return "% of market must be over 0";
  if ($("#rn-score").value.trim() && !(f.score >= 0 && f.score <= 100)) return "Min score goes from 0 to 100";
  return "";
}
function syncRunForm() {
  const bin = $("#rn-bin").checked, auc = $("#rn-auc").checked;
  $("#rn-new-on").disabled = !bin;
  $("#rn-new").disabled = !bin || !$("#rn-new-on").checked;
  $("#rn-new").closest(".lfilter").classList.toggle("off", !bin);
  $("#rn-auc-on").disabled = !auc;
  $("#rn-hours").disabled = !auc || !$("#rn-auc-on").checked;
  $("#rn-hours").closest(".lfilter").classList.toggle("off", !auc);
  $("#rn-pct").disabled = $("#rn-price").value.trim() !== "";          // a flat cap replaces it
  $("#rn-etb-tool").classList.toggle("off", !$("#rn-etb").checked);
  $("#rn-hunter-tool").classList.toggle("off", !$("#rn-hunter").checked);
  renderRunCost();
}
function renderRunCost() {
  const etb = $("#rn-etb").checked, hunter = $("#rn-hunter").checked;
  const cards = RN.cards.length ? cardRows(false).filter(c => RN.cards.includes(c.key)) : enabledCards();
  const f = runForm(), hunterCalls = callsPerRun(cards, false, f);
  const problem = runProblem();
  $("#rn-etb-cost").textContent = `≈ ${plural(etbCalls(), "eBay call")}`;
  $("#rn-hunter-cost").textContent = `${plural(cards.length, "card")} · ≈ ${plural(hunterCalls, "eBay call")}` +
    (splitSearch(f.type, f.newh) ? " (each search runs twice: newest Buy It Now, then auctions)" : "");
  $("#rn-cost").textContent = problem || `≈ ${((hunter ? hunterCalls : 0) + (etb ? etbCalls() : 0)).toLocaleString()} eBay calls`;
  $("#rn-cost").classList.toggle("bad-t", !!problem && problem !== "Nothing selected");
  $("#rn-go").disabled = !!problem;
}
["input", "change"].forEach(ev => $("#view-run").addEventListener(ev, e => {
  if (e.target.closest(".tool") && /^rn-(etb|hunter|email|price|score|pct|bin|auc|new|hours|all)/.test(e.target.id || "")) syncRunForm();
}));

// Saved for every run, scheduled ones too: the ZIP, the
// languages and the ETB promos. A change saves a moment later, so a burst of
// ticks is one commit; SV.want holds it until then.
const SV = {want: null, note: "", timer: null};
function shared() {
  if (SV.want) return SV.want;
  const s = S.settings || {};
  return {zip: s.ship_to_zip || "", tax: num(s.sales_tax_pct) ?? 0, off: new Set(s.exclude_languages || []), condOff: new Set(s.exclude_conditions || []),
          graded: {include_graded: s.include_graded === true, etb_include_graded: s.etb_include_graded === true},
          grouped: s.grouped_search === true, etbOff: new Set(s.etb_off || []),
          emailEvery: EMAIL_EVERY.includes(s.etb_email_every) ? s.etb_email_every : ""};
}
// settings.json etb_email_every: how often the always-on server emails when
// it finds nothing ("" = only when something's found; auto_run.py, etb_loop.py)
const EMAIL_EVERY = ["hourly", "full", "pass"];
function changeShared(fn, note) {
  const w = shared();
  SV.want = {zip: w.zip, tax: w.tax, off: new Set(w.off), condOff: new Set(w.condOff), graded: {...w.graded}, grouped: w.grouped, etbOff: new Set(w.etbOff), emailEvery: w.emailEvery};
  fn(SV.want);
  SV.note = SV.note && SV.note !== note ? "run settings" : note;
  clearTimeout(SV.timer);
  SV.timer = setTimeout(flushShared, 1200);
  renderRunShared(); renderRunCost();
}
async function flushShared() {
  clearTimeout(SV.timer); SV.timer = null;
  const w = SV.want, note = SV.note;
  if (!w) return;
  SV.note = "";
  try {
    const r = await saveFile("settings.json", text => {
      const d = JSON.parse(text || "{}");
      d.ship_to_zip = w.zip;
      d.sales_tax_pct = w.tax;
      d.exclude_languages = LANGS.filter(l => w.off.has(l));
      d.exclude_conditions = CONDS.map(([c]) => c).filter(c => w.condOff.has(c));
      d.include_graded = w.graded.include_graded;
      d.etb_include_graded = w.graded.etb_include_graded;
      d.grouped_search = w.grouped;
      if (w.emailEvery) d.etb_email_every = w.emailEvery; else delete d.etb_email_every;
      if (S.promos.length) d.etb_off = S.promos.map(p => p.key).filter(k => w.etbOff.has(k));
      return JSON.stringify(d, null, 2) + "\n";
    }, `Dashboard: ${note}`);
    S.settings = JSON.parse(r.text); S.settingsSha = r.sha;
    if (!SV.timer) SV.want = null;               // nothing newer waiting
    toast("Saved", "Every run uses it from now on.", "good");
  } catch (e) {
    if (e.status !== 401) toast("Couldn't save", e.message, "bad");
  }
  renderRunShared(); renderRunCost();
}
document.addEventListener("visibilitychange", () => { if (document.hidden && SV.timer) flushShared(); });

function renderRunShared() {
  const w = shared();
  if (document.activeElement?.id !== "rn-zip") $("#rn-zip").value = w.zip;
  if (document.activeElement?.id !== "rn-tax") $("#rn-tax").value = w.tax || "";
  $("#rn-zip-notice").classList.toggle("hidden", !!w.zip);
  const cap = l => l[0].toUpperCase() + l.slice(1);
  patch($("#rn-langs"), `<label class="dd-item" title="Always included"><input type="checkbox" checked disabled> English</label>` +
    LANGS.map(l => `<label class="dd-item"><input type="checkbox" data-lang="${l}" ${w.off.has(l) ? "" : "checked"}> ${cap(l)}</label>`).join(""));
  const langsOn = LANGS.filter(l => !w.off.has(l));
  $("#lang-dd-label").textContent = langsOn.length === LANGS.length ? "All languages" : langsOn.length ? `English + ${langsOn.map(cap).join(", ")}` : "English only";
  patch($("#rn-conds"), CONDS.map(([c, name]) =>
    `<label class="dd-item"><input type="checkbox" data-cond="${c}" ${w.condOff.has(c) ? "" : "checked"}> ${name}<span class="num">${c}</span></label>`).join(""));
  const condsOn = CONDS.map(([c]) => c).filter(c => !w.condOff.has(c));
  $("#cond-dd-label").textContent = condsOn.length === CONDS.length ? "All conditions" : condsOn.length ? condsOn.join(", ") : "None: every listing is dropped";
  // graded slabs: one tick per tool, left out unless ticked
  $$("[data-graded]").forEach(b => b.checked = w.graded[b.dataset.graded]);
  $("#rn-grouped").checked = w.grouped;
  $("#etb-email-always").checked = !!w.emailEvery;
  $("#etb-email-every").value = w.emailEvery || $("#etb-email-every").value;
  $("#etb-email-every").classList.toggle("hidden", !w.emailEvery);
  $("#cond-dd-btn").classList.toggle("none", !condsOn.length);
  renderPricesAge();
  renderPromos();
}
// what eBay adds at checkout, on the item and its shipping (card_hunter.sales_tax)
const taxOn = (price, ship) => Math.round((price + (ship || 0)) * (shared().tax || 0)) / 100;
$("#rn-tax").addEventListener("change", e => {
  const v = e.target.value.trim() === "" ? 0 : num(e.target.value);
  if (v == null || v < 0 || v > 20) { toast("Sales tax must be 0 to 20%", "", "bad"); e.target.value = shared().tax || ""; return; }
  if (v === shared().tax) return;
  changeShared(w => { w.tax = v; }, v ? `sales tax ${v}%` : "leave out sales tax");
  RS.key = null;                        // the Reports tab's prices include it
});
$("#rn-zip").addEventListener("change", e => {
  const v = e.target.value.trim();
  if (v && !/^\d{5}$/.test(v)) { toast("ZIP must be 5 digits", "", "bad"); e.target.value = shared().zip; return; }
  if (v !== shared().zip) changeShared(w => { w.zip = v; }, v ? `ship to ${v}` : "clear the ship-to ZIP");
});
$("#rn-langs").addEventListener("change", e => {
  const l = e.target.dataset.lang; if (!l) return;
  changeShared(w => { if (e.target.checked) w.off.delete(l); else w.off.add(l); }, "languages");
});
$("#rn-conds").addEventListener("change", e => {
  const c = e.target.dataset.cond; if (!c) return;
  changeShared(w => { if (e.target.checked) w.condOff.delete(c); else w.condOff.add(c); }, "conditions");
});
$$("[data-graded]").forEach(b => b.addEventListener("change", e => {
  const key = e.target.dataset.graded, tool = key === "include_graded" ? "Card Hunter" : "ETB Scanner";
  changeShared(w => { w.graded[key] = e.target.checked; },
    `${tool}: ${e.target.checked ? "include" : "leave out"} graded slabs`);
}));
const EMAIL_EVERY_NOTE = {hourly: "every hour", full: "every full scan", pass: "every scan"};
$("#etb-email-always").addEventListener("change", e => {
  const v = e.target.checked ? $("#etb-email-every").value : "";
  changeShared(w => { w.emailEvery = v; },
    `ETB Scanner: ${v ? "email " + EMAIL_EVERY_NOTE[v] + ", even when nothing's found" : "email only when something's found"}`);
});
$("#etb-email-every").addEventListener("change", e => {
  changeShared(w => { w.emailEvery = e.target.value; },
    `ETB Scanner: email ${EMAIL_EVERY_NOTE[e.target.value]}, even when nothing's found`);
});
$("#rn-grouped").addEventListener("change", e => {
  changeShared(w => { w.grouped = e.target.checked; },
    `Card Hunter: ${e.target.checked ? "grouped searches" : "one search per query"}`);
});
for (const id of ["lang", "cond"]) $(`#${id}-dd-btn`).onclick = () => {
  const open = $(`#${id}-dd-panel`).classList.toggle("hidden") === false;
  $(`#${id}-dd-btn`).setAttribute("aria-expanded", open);
};

// ETB promos: every one is on unless it's in settings.json's etb_off
function renderPromos() {
  const list = S.promos, off = shared().etbOff, on = list.filter(p => !off.has(p.key)).length;
  $("#etb-dd-label").textContent = !list.length ? "Couldn't load promos.json" : on === list.length ? `All ${list.length} promos` :
    on === 0 ? "No promos selected: the ETB Scanner will search nothing" : `${on} of ${list.length} promos`;
  $("#etb-dd-btn").classList.toggle("none", list.length > 0 && on === 0);
  $("#etb-dd-count").textContent = `${on} of ${list.length} on`;
  let html = "", set = null;
  for (const p of list) {
    if (p.set !== set) { set = p.set; html += `<div class="dd-set">${esc(set)}</div>`; }
    html += `<label class="dd-item"><input type="checkbox" data-promo="${esc(p.key)}" ${off.has(p.key) ? "" : "checked"}>
      <span>${esc(p.name)}</span><span class="num">${esc(p.number)}</span></label>`;
  }
  const el = $("#etb-dd-list"), top = el.scrollTop;
  patch(el, html);
  el.scrollTop = top;
}
$("#etb-dd-btn").onclick = () => {
  const open = $("#etb-dd-panel").classList.toggle("hidden") === false;
  $("#etb-dd-btn").setAttribute("aria-expanded", open);
};
$("#etb-dd-list").addEventListener("change", e => {
  const k = e.target.dataset.promo; if (!k) return;
  changeShared(w => { if (e.target.checked) w.etbOff.delete(k); else w.etbOff.add(k); }, "ETB promos");
});
$("#etb-all").onclick = () => changeShared(w => { w.etbOff.clear(); }, "ETB promos");
$("#etb-none").onclick = () => changeShared(w => { w.etbOff = new Set(S.promos.map(p => p.key)); }, "ETB promos");

// card picker
function renderChips() {
  const rows = cardRows(false);
  $("#rn-chips").innerHTML = RN.cards.map(k => {
    const c = rows.find(r => r.key === k);
    return `<span class="chip">${esc(c ? c.label : k)}<button data-unpick="${esc(k)}" title="Remove">×</button></span>`;
  }).join("");
  $("#rn-card-input").placeholder = RN.cards.length ? "Add another card…" :
    `All ${enabledCards().length} cards switched on — type to pick specific ones`;
  renderRunCost();
}
function renderSuggest() {
  const q = $("#rn-card-input").value.trim().toLowerCase();
  const box = $("#rn-suggest");
  if (!q) { box.classList.add("hidden"); return; }
  const words = q.split(/\s+/);
  const hits = cardRows(false).filter(c => !RN.cards.includes(c.key) &&
    words.every(w => (c.label + " " + c.key).toLowerCase().includes(w))).slice(0, 12);
  RN.sel = Math.min(RN.sel, hits.length - 1);
  box.innerHTML = hits.map((c, i) => `<div data-pick="${esc(c.key)}" class="${i === RN.sel ? "on" : ""}">${esc(c.label)}<small>${c.enabled ? "" : "off"}</small></div>`).join("")
    || `<div class="muted">No card matches</div>`;
  box.classList.remove("hidden");
}
function pick(key) { if (key && !RN.cards.includes(key)) RN.cards.push(key); $("#rn-card-input").value = ""; RN.sel = -1; renderSuggest(); renderChips(); }
$("#rn-card-input").addEventListener("input", () => { RN.sel = 0; renderSuggest(); });
$("#rn-card-input").addEventListener("keydown", e => {
  const items = $$("#rn-suggest [data-pick]");
  if (e.key === "ArrowDown") { RN.sel = Math.min(items.length - 1, RN.sel + 1); renderSuggest(); e.preventDefault(); }
  else if (e.key === "ArrowUp") { RN.sel = Math.max(0, RN.sel - 1); renderSuggest(); e.preventDefault(); }
  else if (e.key === "Enter" && items[RN.sel]) { pick(items[RN.sel].dataset.pick); e.preventDefault(); }
  else if (e.key === "Escape") { $("#rn-suggest").classList.add("hidden"); }
});
$("#rn-card-input").addEventListener("blur", () => setTimeout(() => $("#rn-suggest").classList.add("hidden"), 150));
$("#rn-suggest").addEventListener("mousedown", e => { const d = e.target.closest("[data-pick]"); if (d) { e.preventDefault(); pick(d.dataset.pick); } });
$("#rn-chips").onclick = e => { const b = e.target.closest("[data-unpick]"); if (b) { RN.cards = RN.cards.filter(k => k !== b.dataset.unpick); renderChips(); } };

$("#rn-go").onclick = async () => {
  const active = S.actions.find(r => r.status !== "completed");
  if (active && !confirm("A run is already going. Start another? It will wait until that one finishes.")) return;
  const btn = $("#rn-go");
  btn.disabled = true; btn.textContent = "Starting…";
  const clicked = Date.now(), known = new Set(S.actions.map(r => r.id));
  try {
    await gh(runPath(`/actions/workflows/${WORKFLOW}/dispatches`), {method: "POST", body: {ref: "main", inputs: {
      etb: String($("#rn-etb").checked), hunter: String($("#rn-hunter").checked),
      email: String($("#rn-email").checked), hunter_args: runArgs().join(" "),
    }}});
    // GitHub doesn't say which run it started; watch for it to appear
    let found = null;
    for (let i = 0; i < 12 && !found; i++) {
      await sleep(i ? 2500 : 1500);
      await loadActions();
      found = S.actions.find(r => !known.has(r.id) && r.event === "workflow_dispatch" && !isPricesRun(r) && Date.parse(r.created_at) > clicked - 60000);
    }
    if (found) { S.selectedRun = found.id; toast("Run started", "Watch it here, or close the page — it runs on GitHub either way.", "good"); }
    else toast("Run requested", "GitHub hasn't listed it yet; it'll appear here shortly.");
    renderRun(); schedulePoll(1000);
  } catch (e) {
    if (e.status !== 401) toast("Couldn't start the run", e.message, "bad");
  } finally {
    btn.textContent = "Run now"; renderRunCost();
  }
};

function runDot(r) {
  if (r.status !== "completed") return "run";
  return r.conclusion === "success" ? "ok" : r.conclusion === "cancelled" ? "stop" : "fail";
}
const runLabel = r => isPricesRun(r) ? "Refresh prices" : r.event === "workflow_dispatch" ? "Manual" : r.event === "schedule" ? "Scheduled" : r.event === "push" ? "Hourly" : r.event;
const runTime = r => new Date(r.run_started_at || r.created_at);
const resultFor = r => (S.results || []).find(x => x.run_id === r.id);

function typicalSeconds(prices = false) {
  const done = S.actions.filter(r => isPricesRun(r) === prices && r.status === "completed" && r.conclusion === "success" && r.run_started_at).slice(0, 8);
  if (!done.length) return prices ? 120 : 420;
  return done.reduce((n, r) => n + (Date.parse(r.updated_at) - Date.parse(r.run_started_at)) / 1000, 0) / done.length;
}

function renderRun() {
  initRunForm();
  renderRunShared();
  syncRunForm();
  renderNext();
  const runs = S.actions;
  const running = runs.filter(r => r.status !== "completed").length;
  const badge = $("#nav-running");
  badge.classList.toggle("hidden", !running); badge.textContent = running;
  if (!runs.length) {
    patch($("#runs-pills"), "");
    patch($("#run-status"), `<span class="muted">No runs yet</span>`);
    patch($("#run-steps"), `<div class="empty"><div>No runs yet. Press <b>Run now</b>, or wait for the schedule.</div></div>`);
    return;
  }
  if (!runs.some(r => r.id === S.selectedRun)) S.selectedRun = (runs.find(r => r.status !== "completed") || runs[0]).id;
  patch($("#runs-pills"), runs.slice(0, 15).map(r => {
    const t = runTime(r);
    return `<button class="job-pill ${r.id === S.selectedRun ? "active" : ""}" data-run="${r.id}" title="${esc(runLabel(r))} run #${r.run_number}">
      <span class="dot ${runDot(r)}"></span>${esc(fmtDay(t) === "Today" ? fmtClock(t) : fmtDay(t) + " " + fmtClock(t))}</button>`;
  }).join(""));
  renderRunDetail();
}
$("#runs-pills").onclick = e => {
  const b = e.target.closest("[data-run]"); if (!b) return;
  S.selectedRun = +b.dataset.run; renderRun();
  const r = S.actions.find(x => x.id === S.selectedRun);
  if (r && !S.jobs[r.id]) loadJobs(r).then(renderRunDetail);
  // stacked layout: the details are far below the Run now box, so go to them
  if (matchMedia("(max-width: 900px)").matches) $(".console").scrollIntoView({behavior: "smooth", block: "start"});
};
$("#runs-refresh").onclick = () => pollTick(true);

async function loadJobs(r) {
  try { S.jobs[r.id] = await gh(runPath(`/actions/runs/${r.id}/jobs`)); } catch (e) {}
}

const ICON = {
  ok: `<svg viewBox="0 0 24 24" fill="none" stroke="var(--good)" stroke-width="2.5"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`,
  fail: `<svg viewBox="0 0 24 24" fill="none" stroke="var(--bad)" stroke-width="2.5"><path d="M6 6l12 12M18 6L6 18"/></svg>`,
  skip: `<svg viewBox="0 0 24 24" fill="none" stroke="var(--faint)" stroke-width="2"><path d="M6 12h12"/></svg>`,
  run: `<svg class="spin" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2.5"><path d="M12 3a9 9 0 1 0 9 9"/></svg>`,
  wait: `<svg viewBox="0 0 24 24" fill="none" stroke="var(--faint)" stroke-width="2"><circle cx="12" cy="12" r="7"/></svg>`,
};
// GitHub's own housekeeping steps; only ours are worth showing
const HIDDEN_STEPS = /^(Set up job|Complete job|Post |Run actions\/|pip install|Run pip install)/;

function renderRunDetail() {
  const r = S.actions.find(x => x.id === S.selectedRun);
  if (!r) return;
  const t = runTime(r), active = r.status !== "completed";
  const elapsed = ((active ? Date.now() : Date.parse(r.updated_at)) - t) / 1000;
  const state = active ? (r.status === "queued" || r.status === "waiting" ? "Waiting to start" : "Running") :
    {success: "Finished", failure: "Failed", cancelled: "Cancelled", timed_out: "Timed out"}[r.conclusion] || r.conclusion;
  const res = resultFor(r);
  const typical = typicalSeconds(isPricesRun(r));
  const bar = active && r.status === "in_progress"
    ? `<div class="meter"><div style="width:${Math.min(95, 100 * elapsed / typical).toFixed(0)}%"></div></div>` : "";
  patch($("#run-status"), `<span class="dot ${runDot(r)}"></span>
    <span class="title">${esc(runLabel(r))}${isPricesRun(r) ? "" : " run"} #${r.run_number} · ${esc(fmtDay(t))} ${esc(fmtClock(t))}</span>
    <span class="muted">${esc(state)} · ${fmtDur(elapsed)}${active && r.status === "in_progress" ? ` of ~${fmtDur(typical)}` : ""}</span>
    ${bar}
    <span class="actions">
      ${active ? `<button class="btn sm danger" id="run-cancel">Cancel</button>` : ""}
      ${res ? `<button class="btn sm" data-open-result="${esc(res.id)}">View report</button>` : ""}
      <a class="btn sm" href="${esc(safeUrl(r.html_url))}" target="_blank" rel="noopener">Log on GitHub ↗</a>
    </span>`);
  const cancel = $("#run-cancel");
  if (cancel) cancel.onclick = async () => {
    if (!confirm("Cancel this run? Anything it already found stays marked as seen only if it got that far.")) return;
    try { await gh(runPath(`/actions/runs/${r.id}/cancel`), {method: "POST"}); toast("Cancelling…"); schedulePoll(1500); }
    catch (e) { toast("Couldn't cancel", e.message, "bad"); }
  };

  const job = (S.jobs[r.id]?.jobs || [])[0];
  let html = "";
  if (res) {
    const bits = [];
    if (res.stamped) bits.push(`<span class="badge stamped">${res.stamped} stamped</span>`);
    bits.push(`<span class="badge ${res.matches ? "cards" : "quiet"}">${plural(res.matches, "match", "matches")}</span>`);
    if (res.deals) bits.push(`<span class="badge deal">${res.deals} at ≤60% of market</span>`);
    if (res.failures?.length) bits.push(`<span class="badge fail">${esc(res.failures.join(" & "))} failed</span>`);
    bits.push(`<span class="muted">${res.emailed ? "Emailed" : res.email_error ? "Email failed: " + esc(res.email_error) : (res.matches || res.stamped) ? "Not emailed" : "Nothing new, no email"}</span>`);
    if (res.api_used != null) bits.push(`<span class="muted">· ${res.api_used} eBay calls</span>`);
    html += `<div class="run-sum">${bits.join("")}</div>`;
  } else if (!active && r.conclusion === "success" && isPricesRun(r)) {
    html += `<div class="run-sum muted">Today's prices are in: Card Hunter, Card Counter and the Cards tab use them now.</div>`;
  } else if (!active && r.conclusion === "success") {
    html += `<div class="run-sum muted">This run finished before the dashboard existed, or its report isn't published yet.</div>`;
  }
  if (job) {
    const steps = job.steps.filter(s => !HIDDEN_STEPS.test(s.name));
    html += steps.map(s => {
      const st = s.status !== "completed" ? (s.status === "in_progress" ? "run" : "wait") :
        s.conclusion === "success" ? "ok" : s.conclusion === "skipped" ? "skip" : "fail";
      const cls = st === "run" ? "active" : st === "wait" ? "pending" : st === "fail" ? "failed" : "";
      const dur = s.started_at ? ((s.completed_at ? Date.parse(s.completed_at) : Date.now()) - Date.parse(s.started_at)) / 1000 : null;
      return `<div class="step ${cls}"><span class="ico">${ICON[st]}</span><span class="nm">${esc(stepName(s.name))}</span>
        <span class="tm">${dur != null && st !== "skip" ? fmtDur(dur) : ""}</span></div>`;
    }).join("");
  } else if (r.status === "queued" || r.status === "waiting") {
    html += `<div class="empty"><div>Waiting for GitHub to start it. Usually under a minute; longer if another run is still going.</div></div>`;
  } else {
    html += `<div class="empty"><div class="muted">Loading steps…</div></div>`;
  }
  patch($("#run-steps"), html);
}
function stepName(n) {
  return {"Run": "Scan eBay, check photos, email", "Publish": "Publish results for this dashboard",
          "Load state": "Load the seen lists", "Save state": "Save the seen lists", "Prices": "Fetch today's market prices",
          "Catalog": "Refresh the card catalog", "First run": "Start from the PC's seen lists", "Get code": "Get the code",
          "Scan and email": "Scan eBay, check photos, email", "Publish results for the dashboard": "Publish results for this dashboard",
          "Restore seen lists from the last run": "Load the seen lists", "Save seen lists for the next run": "Save the seen lists",
          "Keep the reports and logs for 14 days": "Keep the reports and logs", "Refresh market prices": "Fetch today's market prices"}[n] || n;
}
document.addEventListener("click", e => {
  const b = e.target.closest("[data-open-result]");
  if (b) { RS.sel = b.dataset.openResult; show("results"); }
});

/* ---- next scheduled run (Run tab card) */
function renderNext() {
  const sch = curSchedule();
  const s = $("#nx-summary"), n = $("#nx-next");
  if (!sch.ok) { s.textContent = "Couldn't read the schedule"; n.textContent = ""; return; }
  if (sch.paused) { s.textContent = "Paused — only Run now starts runs."; n.textContent = ""; return; }
  s.textContent = sch.every ? describeEvery(sch) : "Custom schedule";
  const next = nextRun(sch);
  n.textContent = next ? `Next: ${fmtDay(next)} ${fmtClock(next)} (${fmtIn(next - Date.now())})${sch.hourly ? "" : ", if GitHub is on time"}.` : "";
}

/* ================================================================== RESULTS */
// pct: hide listings over this % of market (0 = any); starts at 100
const RS = {sel: null, list: "", filter: "finds", q: "", sort: "deal", pct: 100, items: [], shown: [], limit: 240};
Object.assign(RS, store.get("results", {}), {sel: null, q: "", limit: 240});

function runBadges(r) {
  const b = [];
  if (r.failures?.length) b.push(`<span class="badge fail" title="${esc(r.failures.join(", "))} failed">failed</span>`);
  if (r.stamped) b.push(`<span class="badge stamped">${r.stamped} stamped</span>`);
  if (r.matches) b.push(`<span class="badge cards">${plural(r.matches, "match", "matches")}</span>`);
  if (r.deals) b.push(`<span class="badge deal">${r.deals} deal${r.deals === 1 ? "" : "s"}</span>`);
  if (!b.length) b.push(`<span class="badge quiet">nothing new</span>`);
  return b.join("");
}
// "scheduled", "manual" (both GitHub) or "PC · Card Hunter"
const runKind = r => r.event === "workflow_dispatch" ? "manual" : r.event === "schedule" ? "scheduled" : r.event === "push" ? "hourly"
  : r.event === "pc" ? `PC · ${r.tool || "run"}` : r.event;
function recentRuns(hours = 24) { return (S.results || []).filter(r => Date.now() - Date.parse(r.started) < hours * 3600e3); }

function renderResultList() {
  $$("#rl-filters button").forEach(b => b.classList.toggle("active", b.dataset.f === RS.list));
  if (S.results == null) {
    patch($("#rl-body"), `<div class="empty"><div>No published runs yet.<br><span class="hint">Each run publishes here once it finishes.</span></div></div>`);
    return;
  }
  const recent = recentRuns();
  const agg = recent.reduce((a, r) => ({stamped: a.stamped + r.stamped, matches: a.matches + r.matches, deals: a.deals + r.deals}), {stamped: 0, matches: 0, deals: 0});
  let html = `<div class="ritem ${RS.sel === "__24h" ? "active" : ""}" data-res="__24h">
      <div class="r1"><b>Last 24 hours</b>${runBadges(agg)}</div>
      <div class="r2">${plural(recent.length, "run")} combined</div></div>`;
  let day = null;
  for (const r of S.results) {
    if (RS.list === "finds" && !(r.matches || r.stamped)) continue;
    if (RS.list === "stamped" && !r.stamped) continue;
    const t = new Date(r.started), d = fmtDay(t);
    if (d !== day) { html += `<div class="rdate">${esc(d)}</div>`; day = d; }
    html += `<div class="ritem ${RS.sel === r.id ? "active" : ""}" data-res="${esc(r.id)}">
      <div class="r1"><b>${esc(fmtClock(t))}</b><span class="muted">${esc(runKind(r))}</span>${runBadges(r)}</div>
      <div class="r2" title="${esc(r.info)}">${esc(r.info || "")}</div></div>`;
  }
  patch($("#rl-body"), html);
}
$("#rl-filters").onclick = e => { const b = e.target.closest("[data-f]"); if (b) { RS.list = b.dataset.f; saveRS(); renderResultList(); } };
$("#rl-body").onclick = e => { const d = e.target.closest("[data-res]"); if (d) { RS.sel = d.dataset.res; RS.limit = 240; renderResults(); } };
function saveRS() { store.set("results", {list: RS.list, filter: RS.filter, sort: RS.sort, pct: RS.pct}); }

/* One shape for Card Hunter matches and ETB listings */
function normalize(kind, r, runId) {
  const it = r.item || {};
  const price = num(it.price?.value) ?? num(it.currentBidPrice?.value);
  const ships = (it.shippingOptions || []).map(o => num(o.shippingCost?.value)).filter(v => v != null);
  const ship = ships.length ? Math.min(...ships) : null;
  const tax = price == null ? 0 : taxOn(price, ship);
  const total = price == null ? null : Math.round((price + (ship || 0) + tax) * 100) / 100;
  // an ETB listing has one only when it's stamped: the stamped card's price
  const market = num(r.market);
  const pct = total != null && market ? Math.round(100 * total / market) : null;
  const opts = it.buyingOptions || [];
  const auction = opts.includes("AUCTION");
  const img = it.image?.imageUrl || "";
  const minScore = num(r.min_score) ?? 55;
  return {
    kind, runId, id: it.itemId || Math.random().toString(36), title: it.title || "(no title)",
    url: safeUrl(it.itemWebUrl), img: img.replace(/s-l\d+/, "s-l500"),
    photo: kind === "hunt" && r.photo ? r.photo : img.replace(/s-l\d+/, "s-l1600"),
    card: kind === "hunt" ? (r.label || r.card) : r.card, key: kind === "hunt" ? r.card : null,
    score: num(r.score), strong: kind === "hunt" && (num(r.score) || 0) >= Math.min(95, minScore + 15),
    verdict: kind === "etb" ? (r.verdict || {}) : null,
    stamped: kind === "etb" && r.verdict?.verdict === "stamped",
    price, ship, tax, shipKnown: ships.length > 0, total, market, pct, auction,
    bestOffer: opts.includes("BEST_OFFER"), bids: it.bidCount, end: auction && it.itemEndDate ? Date.parse(it.itemEndDate) : null,
    seller: it.seller?.username, feedback: it.seller?.feedbackPercentage, condition: it.condition,
    // the card condition Card Hunter priced it by (NM ... DMG), when it read one
    cond: kind === "hunt" ? r.condition || null : null,
    // "PSA 9" for a graded slab, which has no market price to compare
    grade: kind === "hunt" ? r.grade || null : null,
    // what it cost when it was found before, when the seller has since cut the price or shipping
    priceWas: kind === "hunt" ? num(r.price_was) : null,
  };
}
const FILTERS = [
  ["finds", "Finds", x => x.kind === "hunt" || x.stamped],
  ["stamped", "Stamped", x => x.stamped],
  ["strong", "Strong matches", x => x.strong],
  ["auction", "Auctions", x => x.auction && (x.kind === "hunt" || x.stamped)],
  ["bin", "Buy It Now", x => !x.auction && (x.kind === "hunt" || x.stamped)],
  ["etb", "All ETB listings", x => x.kind === "etb"],
];
const SORTS = {
  deal: (a, b) => (b.stamped - a.stamped) || ((a.pct ?? 1e4) - (b.pct ?? 1e4)) || ((a.total ?? 1e9) - (b.total ?? 1e9)),
  price: (a, b) => (a.total ?? 1e9) - (b.total ?? 1e9),
  score: (a, b) => (b.stamped - a.stamped) || ((b.score ?? 0) - (a.score ?? 0)),
  ending: (a, b) => (a.end ?? 9e15) - (b.end ?? 9e15),
};

async function renderResults() {
  // "deals" (≤60%) was a filter before the market % slider replaced it
  if (!FILTERS.some(x => x[0] === RS.filter)) RS.filter = "finds";
  if (!(RS.pct === 0 || (RS.pct >= 10 && RS.pct < PCT_ANY))) RS.pct = 100;
  renderResultList();
  if (S.results == null) {
    $("#rv-title").textContent = "Reports";
    $("#rv-sub").textContent = "";
    patch($("#rv-filters"), "");
    patch($("#rv-grid"), `<div class="empty" style="grid-column:1/-1"><div>Nothing published yet. The next run puts its report here.</div></div>`);
    return;
  }
  if (!RS.sel) RS.sel = "__24h";
  const runs = RS.sel === "__24h" ? recentRuns() : S.results.filter(r => r.id === RS.sel);
  const want = runs.map(r => r.id);
  const key = want.join("|");
  if (RS.key !== key) {
    RS.key = key;
    patch($("#rv-grid"), `<div class="empty" style="grid-column:1/-1"><div class="muted">Loading…</div></div>`);
    const data = await Promise.all(want.map(id => runData(id).then(d => ({id, d}))));
    if (RS.key !== key) return;       // clicked something else meanwhile
    RS.items = data.flatMap(({id, d}) => [...d.etb.map(e => normalize("etb", e, id)), ...d.hits.map(h => normalize("hunt", h, id))]);
  }
  if (RS.sel === "__24h") {
    $("#rv-title").textContent = "Last 24 hours";
    $("#rv-sub").textContent = `${plural(runs.length, "run")} combined`;
  } else {
    const r = runs[0], t = new Date(r.started);
    $("#rv-title").textContent = `${fmtDay(t)} ${fmtClock(t)} · ${r.event === "pc" ? runKind(r) : runKind(r) + " run"}`;
    $("#rv-sub").textContent = [r.info, r.emailed ? "emailed" : "", r.failures?.length ? r.failures.join(" & ") + " failed" : ""].filter(Boolean).join(" · ");
  }
  patch($("#rv-filters"), FILTERS.map(([k, t, f]) => {
    const n = RS.items.filter(f).length;
    return k === "stamped" && !n && RS.filter !== k ? "" :
      `<button data-rf="${k}" class="${RS.filter === k ? "active" : ""}">${esc(t)}<span class="n">${n}</span></button>`;
  }).join(""));
  $("#rv-sort").value = RS.sort;
  const f = (FILTERS.find(x => x[0] === RS.filter) || FILTERS[0])[2];
  const words = RS.q.toLowerCase().split(/\s+/).filter(Boolean);
  // a listing with no market price has nothing to compare, so it stays;
  // so does a stamped one, the rarest find there is
  const underPct = x => !RS.pct || x.pct == null || x.stamped || x.pct <= RS.pct;
  renderPctSlider();
  RS.shown = RS.items.filter(f).filter(underPct)
    .filter(x => words.every(w => (x.card + " " + x.title).toLowerCase().includes(w))).sort(SORTS[RS.sort]);
  if (!RS.shown.length) {
    patch($("#rv-grid"), `<div class="empty" style="grid-column:1/-1"><div>${RS.items.length ? "Nothing matches these filters." : "This run found nothing new."}</div></div>`);
    return;
  }
  const more = RS.shown.length > RS.limit
    ? `<div style="grid-column:1/-1;text-align:center;padding:8px"><button class="btn" id="rv-more">Show all ${RS.shown.length}</button></div>` : "";
  patch($("#rv-grid"), RS.shown.slice(0, RS.limit).map((x, i) => listingCard(x, i)).join("") + more);
  const m = $("#rv-more"); if (m) m.onclick = () => { RS.limit = 1e9; renderResults(); };
}
function priceBits(x) {
  const head = x.total == null ? "?" : money(x.total);
  // the same breakdown as card_hunter.price_text
  const tax = x.tax ? ` + ${money(x.tax)} tax` : "";
  const sub = x.price == null ? "" :
    !x.shipKnown ? (tax ? `${money(x.price)}${tax} + shipping ?` : "+ shipping ?") :
    x.ship === 0 ? (tax ? `${money(x.price)}${tax} · free shipping` : "free shipping") : `${money(x.price)} + ${money(x.ship)} ship${tax}`;
  let mk = "", cls = "", pcts = null;
  if (x.market) {
    mk = `${x.stamped ? "Stamped market" : COND_NAMES[x.cond] ? COND_NAMES[x.cond] + " market" : "Market"} ${money(x.market)}`;
    cls = x.pct == null ? "" : x.pct <= 60 ? "deal" : x.pct <= 90 ? "good" : x.pct > 100 ? "over" : "";
    // the same three as card_hunter.market_pcts: all-in, item + shipping, the item alone
    const of = v => `${Math.round(100 * v / x.market)}%`;
    if (x.price != null) pcts = [[x.pct + "%" + (x.shipKnown ? "" : "+"), "all-in"],
      [x.shipKnown ? of(x.price + x.ship) : "?", "w/ ship"], [of(x.price), "item only"]];
  } else if (x.grade) {
    mk = `${x.grade} slab · no graded price`;
  }
  return {head, sub, mk, cls, pcts};
}
const PCT_TIP = () => `% of market: all-in = item + shipping${shared().tax ? ` + ${shared().tax}% sales tax` : " (no sales tax set)"}; w/ ship = item + shipping; item only = the price alone`;
const pctRow = p => p.pcts ? `<div class="mpct" title="${esc(PCT_TIP())}">${p.pcts.map(([v, l]) => `<span><b>${esc(v)}</b>${esc(l)}</span>`).join("")}</div>` : "";
function kindText(x) {
  const was = x.priceWas != null ? ` · was $${x.priceWas.toFixed(2)}` : "";
  if (!x.auction) return "Buy It Now" + (x.bestOffer ? " · offers" : "") + was;
  let s = "Auction";
  if (x.end) {
    const h = (x.end - Date.now()) / 3600e3;
    s += h <= 0 ? " · ended" : h < 1 ? ` · ${Math.round(h * 60)}m left` : ` · ${Math.floor(h)}h ${Math.round(h % 1 * 60)}m left`;
  }
  if (x.bids != null) s += ` · ${plural(x.bids, "bid")}`;
  return s + was;
}
function scoreBadge(x) {
  if (x.kind === "etb") return x.stamped ? `<span class="sbadge stamp">Stamped ${(x.verdict.score || 0).toFixed(2)}</span>`
    : `<span class="sbadge plain">${esc({no_stamp: "No stamp", unclear: "Unclear"}[x.verdict.verdict] || "Unchecked")}</span>`;
  return `<span class="sbadge ${x.strong ? "strong" : "ok"}">${x.strong ? "Strong" : "Art"} match ${x.score ?? ""}</span>`;
}
function listingCard(x, i) {
  const p = priceBits(x);
  return `<div class="lcard ${x.stamped ? "stamped" : ""}" data-i="${i}">
    <div class="ph"><img loading="lazy" src="${esc(safeUrl(x.img))}" alt="" referrerpolicy="no-referrer"></div>
    <div class="bd">
      <div class="cd">${esc(x.card)}</div>
      <div class="tt" title="${esc(x.title)}">${esc(x.title)}</div>
      <div class="pr"><b>${esc(p.head)}</b><small>${esc(p.sub)}</small></div>
      ${p.mk ? `<div class="mk ${p.cls}">${esc(p.mk)}</div>` : ""}
      ${pctRow(p)}
      <div class="ft">${scoreBadge(x)}<span>${esc(kindText(x))}</span></div>
    </div></div>`;
}
$("#rv-filters").onclick = e => { const b = e.target.closest("[data-rf]"); if (b) { RS.filter = b.dataset.rf; RS.limit = 240; saveRS(); renderResults(); } };
$("#rv-sort").onchange = e => { RS.sort = e.target.value; saveRS(); renderResults(); };
const PCT_ANY = 160;                  // the slider's far right = any
function renderPctSlider() {
  $("#rv-pct").value = String(RS.pct || PCT_ANY);
  $("#rv-pct-v").textContent = RS.pct ? `≤ ${RS.pct}%` : "any";
}
$("#rv-pct").addEventListener("input", e => {
  const v = +e.target.value;
  RS.pct = v >= PCT_ANY ? 0 : v; RS.limit = 240;
  saveRS(); renderResults();
});
$("#rv-search").addEventListener("input", e => { RS.q = e.target.value; renderResults(); });
$("#rv-grid").onclick = e => { const c = e.target.closest("[data-i]"); if (c) openReview(+c.dataset.i); };

/* ---- review mode: listing photo next to the card it should be */
const RV = {i: 0};
function refImage(x) {
  if (x.kind !== "hunt") return "";
  const p = S.prices?.cards?.[x.key];
  return p?.tcgplayer_id ? tcgImg(p.tcgplayer_id, "in_1000x1000") : "";
}
function openReview(i) { RV.i = i; renderReview(); $("#rv").classList.remove("hidden"); }
function closeReview() { $("#rv").classList.add("hidden"); $("#rv-photo").src = ""; }
function renderReview() {
  const list = RS.shown, x = list[RV.i];
  if (!x) return closeReview();
  const p = priceBits(x);
  $("#rv-count").textContent = `${RV.i + 1} / ${list.length}`;
  $("#rv-ttl").textContent = x.card;
  $("#rv-photo").src = safeUrl(x.photo);
  const ref = refImage(x), refImg = $("#rv-ref");
  $("#rv-ref-fig").classList.toggle("hidden", !ref);
  refImg.dataset.try = "0";
  refImg.src = ref;
  $("#rv-info").innerHTML = `<span class="pr"><b>${esc(p.head)}</b> <span style="color:#8e96a6">${esc(p.sub)}</span></span>
    ${p.mk ? `<span class="mk ${p.cls}">${esc(p.mk)}</span>` : ""}
    ${p.pcts ? `<span style="color:#8e96a6">${p.pcts.map(([v, l]) => `<b style="color:#e7e9ee">${esc(v)}</b> ${esc(l)}`).join(" · ")}</span>` : ""}
    ${scoreBadge(x)}<span style="color:#8e96a6">${esc(kindText(x))}</span>
    ${x.seller ? `<span style="color:#8e96a6">Seller ${esc(x.seller)}${x.feedback ? ` (${esc(x.feedback)}%)` : ""}</span>` : ""}
    <span style="flex-basis:100%;color:#c9ced8">${esc(x.title)}</span>
    ${x.verdict?.reason ? `<span style="flex-basis:100%;color:#8e96a6">${esc(x.verdict.reason)}</span>` : ""}
    <a class="btn primary" href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">Open on eBay ↗</a>`;
}
// TCGplayer's big image isn't there for every product; step down a size
$("#rv-ref").addEventListener("error", e => {
  const img = e.target, tries = ["in_1000x1000", "400w", "200w"], n = +img.dataset.try + 1;
  if (n < tries.length && img.src) { img.dataset.try = n; img.src = img.src.replace(/_(in_1000x1000|400w|200w)\.jpg$/, `_${tries[n]}.jpg`); }
  else $("#rv-ref-fig").classList.add("hidden");
});
$("#rv-close").onclick = closeReview;
$("#rv-prev").onclick = () => { RV.i = (RV.i - 1 + RS.shown.length) % RS.shown.length; renderReview(); };
$("#rv-next").onclick = () => { RV.i = (RV.i + 1) % RS.shown.length; renderReview(); };
document.addEventListener("keydown", e => {
  if ($("#rv").classList.contains("hidden")) return;
  if (e.key === "Escape") closeReview();
  else if (e.key === "ArrowLeft") $("#rv-prev").click();
  else if (e.key === "ArrowRight") $("#rv-next").click();
  else if (e.key === "Enter") { const x = RS.shown[RV.i]; if (x && x.url !== "#") window.open(x.url, "_blank", "noopener"); }
});
(function swipe() {
  let x0 = null;
  $("#rv").addEventListener("touchstart", e => { x0 = e.touches[0].clientX; }, {passive: true});
  $("#rv").addEventListener("touchend", e => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0; x0 = null;
    if (dx < -50) $("#rv-next").click(); else if (dx > 50) $("#rv-prev").click();
  });
})();

/* ================================================================== CARDS */
// pending: key -> on/off, not saved yet. adds: catalog cards being switched
// on that aren't in cards.json yet, as the entries Save will add.
const Cd = {q: "", set: "", status: "", sort: "set", pending: new Map(), adds: new Map()};
Object.assign(Cd, store.get("cardsView", {}), {q: "", pending: new Map(), adds: new Map()});
const cardNum = c => parseInt(String(c.number).split("/")[0], 10) || 0;

function visibleCards() {
  const words = Cd.q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = cardRows().filter(c =>
    (!Cd.set || c.set === Cd.set) && (!Cd.status || (Cd.status === "on") === mineOn(c)) &&
    words.every(w => [c.name, c.number, c.set, c.rarity, c.key].join(" ").toLowerCase().includes(w)));
  const by = {
    set: (a, b) => a.set.localeCompare(b.set) || cardNum(a) - cardNum(b),
    name: (a, b) => a.name.localeCompare(b.name) || cardNum(a) - cardNum(b),
    "market-desc": (a, b) => (b.market ?? -1) - (a.market ?? -1),
    "market-asc": (a, b) => (a.market ?? 1e9) - (b.market ?? 1e9),
  }[Cd.sort] || (() => 0);
  return list.sort(by);
}
function cardRow(c) {
  const img = c.tcg ? `<img class="thumb" loading="lazy" src="${esc(tcgImg(c.tcg))}" alt="">` : `<div class="thumb"></div>`;
  const cap = money(c.cap) + (c.source === "manual" ? `<span class="tag" title="Fixed by hand in cards.json">fixed</span>` :
                              c.source === "default" ? `<span class="tag" title="No market price found; using the default cap">default</span>` : "");
  const noRef = c.hasRef ? "" : `<span class="tag warn" title="No reference image in references/${esc(c.key)}/ — Card Hunter skips it">no art</span>`;
  const link = c.tcg ? ` <a href="https://www.tcgplayer.com/product/${esc(c.tcg)}" target="_blank" rel="noopener">↗</a>` : "";
  const on = mineOn(c);
  return `<tr class="${on ? "" : "off"} ${!PE && c.enabled !== c.saved ? "changed" : ""}">
    <td><input type="checkbox" data-card="${esc(c.key)}" ${on ? "checked" : ""}></td>
    <td>${img}</td>
    <td>${esc(c.name)}${noRef}<div class="sub">${esc(c.key)}</div></td>
    <td class="num">${esc(c.number)}</td><td class="hide-sm">${esc(c.set)}</td><td class="hide-sm">${esc(c.rarity)}</td>
    <td class="money">${money(c.market)}${link}</td><td class="money">${cap}</td></tr>`;
}
function renderCards() {
  if (!S.cfg) return;
  const all = cardRows(), list = visibleCards();
  const sets = [...new Set(all.map(c => c.set))].sort();
  $("#c-sets").innerHTML = [["", "All sets"], ...sets.map(s => [s, s])].map(([v, t]) =>
    `<button data-set="${esc(v)}" class="${Cd.set === v ? "active" : ""}">${esc(t)}</button>`).join("");
  $$("#c-status button").forEach(b => b.classList.toggle("active", b.dataset.status === Cd.status));
  $("#c-sort").value = Cd.sort;
  const on = all.filter(c => c.enabled);
  $("#c-count").textContent = `${on.length} of ${all.length} cards hunting` + (list.length !== all.length ? ` · ${list.length} shown` : "");
  const perDay = runsPerDay(curSchedule());
  const daily = scheduledCalls(on) * perDay;
  $("#c-budget").innerHTML = perDay
    ? `≈ ${scheduledCalls(on).toLocaleString()} eBay calls a run · <span class="${daily > EBAY_DAILY ? "bad-t" : daily > EBAY_DAILY * .8 ? "warn-t" : ""}">${Math.round(daily).toLocaleString()} a day</span> of ${EBAY_DAILY.toLocaleString()}`
    : `≈ ${callsPerRun(on).toLocaleString()} eBay calls a run (schedule paused)`;
  let html = "", group = null;
  for (const c of list) {
    if (Cd.sort === "set" && c.set !== group) {
      group = c.set;
      const inSet = list.filter(x => x.set === group), setOn = inSet.filter(mineOn).length;
      html += `<tr class="grp"><td><input type="checkbox" data-set-toggle="${esc(group)}" ${setOn === inSet.length ? "checked" : ""}
                 ${setOn && setOn < inSet.length ? "data-mixed" : ""} title="Turn the whole set on or off"></td>
               <td colspan="7">${esc(group)}<span class="hint">${plural(inSet.length, "card")} · ${setOn} hunting</span></td></tr>`;
    }
    html += cardRow(c);
  }
  $("#c-rows").innerHTML = html || `<tr><td colspan="8" class="empty">No cards match.</td></tr>`;
  $$("[data-mixed]").forEach(el => el.indeterminate = true);
  $("#c-mine-n").textContent = on.length;
  renderCatalog();
  const n = Cd.pending.size;
  $("#c-savebar").classList.toggle("hidden", !n);
  $("#c-pending").textContent = n ? `${plural(n, "unsaved change")}` : "";
  renderPresets();
}
function setEnabled(keys, enabled) {
  const saved = new Map(cardRows(false).map(c => [c.key, c.enabled]));
  for (const k of keys) {
    if (Cd.adds.has(k) && !enabled) { Cd.adds.delete(k); Cd.pending.delete(k); }   // never saved: just drop it
    else if (saved.get(k) === enabled) Cd.pending.delete(k); else Cd.pending.set(k, enabled);
  }
  renderCards();
}
function saveCardsView() { store.set("cardsView", {set: Cd.set, status: Cd.status, sort: Cd.sort}); }
$("#c-search").addEventListener("input", e => { Cd.q = e.target.value; renderCards(); });
$("#c-sort").onchange = e => { Cd.sort = e.target.value; saveCardsView(); renderCards(); };
$("#c-sets").onclick = e => { const b = e.target.closest("[data-set]"); if (b) { Cd.set = b.dataset.set; saveCardsView(); renderCards(); } };
$("#c-status").onclick = e => { const b = e.target.closest("[data-status]"); if (b) { Cd.status = b.dataset.status; saveCardsView(); renderCards(); } };
$("#c-rows").addEventListener("change", e => {
  const t = e.target;
  const turn = PE ? presetPick : setEnabled;
  if (t.dataset.card) turn([t.dataset.card], t.checked);
  else if (t.dataset.setToggle != null) turn(visibleCards().filter(c => c.set === t.dataset.setToggle).map(c => c.key), t.checked);
});
$("#c-on").onclick = () => PE ? presetPick(visibleCards().map(c => c.key), true)
                             : setEnabled(visibleCards().filter(c => !c.enabled).map(c => c.key), true);
$("#c-off").onclick = () => {
  if (PE) return presetPick(visibleCards().map(c => c.key), false);
  const keys = visibleCards().filter(c => c.enabled).map(c => c.key);
  if (keys.length > 10 && !confirm(`Turn off all ${keys.length} cards shown?`)) return;
  setEnabled(keys, false);
};
$("#c-discard").onclick = () => { Cd.pending.clear(); Cd.adds.clear(); renderCards(); };
$("#c-save").onclick = () => saveCards([...Cd.pending.keys()]);
// Saves the pending changes to these cards (all of them from the Save
// button, a preset's from its tick) and leaves any others pending.
async function saveCards(keys) {
  const changes = new Map(keys.filter(k => Cd.pending.has(k)).map(k => [k, Cd.pending.get(k)])), btn = $("#c-save");
  if (!changes.size) return renderCards();
  const adds = [...Cd.adds.values()].filter(c => changes.get(c.key));
  const added = adds.length, on = [...changes.values()].filter(Boolean).length - added, off = changes.size - added - on;
  const msg = "Dashboard: " + [added && `add ${plural(added, "card")}`, on && `turn on ${plural(on, "card")}`,
                               off && `turn off ${plural(off, "card")}`].filter(Boolean).join(", ");
  btn.disabled = true; btn.textContent = "Saving…";
  try {
    const r = await saveFile("cards.json", text => {
      const cfg = JSON.parse(text);
      const have = new Set();
      for (const c of cfg.cards) {
        have.add(c.key);
        if (c.tcgplayer_id) have.add("#" + c.tcgplayer_id);
        if (!changes.has(c.key)) continue;
        if (changes.get(c.key)) delete c.enabled; else c.enabled = false;
      }
      for (const a of adds) {
        if (have.has(a.key) || have.has("#" + a.tcgplayer_id)) continue;     // added elsewhere meanwhile
        cfg.cards.push(Object.fromEntries(Object.entries(a).filter(([k]) => !k.startsWith("_"))));
      }
      return JSON.stringify(cfg, null, 2) + "\n";
    }, msg);
    S.cfg = JSON.parse(r.text); S.cfgSha = r.sha;
    for (const k of changes.keys()) { Cd.pending.delete(k); Cd.adds.delete(k); }
    toast("Saved", "The next run uses these cards.", "good");
  } catch (e) {
    if (e.status !== 401) toast("Couldn't save", e.message, "bad");
  } finally {
    btn.disabled = false; btn.textContent = "Save";
    renderCards(); renderChips();
  }
}
window.addEventListener("beforeunload", e => { if (Cd.pending.size || SC.dirty || ST.dirty || SV.timer) { e.preventDefault(); e.returnValue = ""; } });

/* ------------------------------------------------------------------ presets */
// Named groups of cards, kept in cards.json as "presets".
// Ticking one saves its cards straight away: left for the Save button, a phone closed without it lost them all,
// and the tick looked done. Making, editing or deleting one saves too.
const presetList = () => S.cfg?.presets || [];
const presetCards = () => cardRows();
async function catalogReady() {
  loadCatalog();
  while (!CAT.sets) await sleep(100);
}
// cards not in My cards yet are added, like ticking them in a set
async function turnCards(keys, on) {
  const have = new Set(cardRows().map(c => c.key));
  const missing = on ? keys.filter(k => !have.has(k)) : [];
  if (missing.length) {
    await catalogReady();
    const want = new Set(missing);
    const sets = await loadSets([...new Set(missing.map(setOfKey).filter(Boolean))]);
    for (const d of sets) if (d) for (const c of d.cards)
      if (want.has(c.key)) { Cd.adds.set(c.key, catalogEntry(c, d.name)); Cd.pending.set(c.key, true); }
  }
  const flip = keys.filter(k => have.has(k));
  if (flip.length) setEnabled(flip, on); else renderCards();
}
// off: cards to turn off in the same save
async function putPresets(list, note, off = []) {
  const btn = $("#pe-save");
  if (btn) btn.disabled = true;
  try {
    const r = await saveFile("cards.json", text => {
      const cfg = JSON.parse(text);
      if (list.length) cfg.presets = list; else delete cfg.presets;
      for (const c of cfg.cards) if (off.includes(c.key)) c.enabled = false;
      return JSON.stringify(cfg, null, 2) + "\n";
    }, "Dashboard: " + note);
    S.cfg = JSON.parse(r.text); S.cfgSha = r.sha;
    for (const k of off) { Cd.pending.delete(k); Cd.adds.delete(k); }
  } catch (e) {
    if (e.status !== 401) toast("Couldn't save", e.message, "bad");
    return false;
  } finally {
    if (btn) btn.disabled = false;
  }
  renderPresets();
  return true;
}
// A preset is ticked when all its cards are on and half-ticked when only
// some are. Ticking turns them all on (adding any that aren't in My cards
// yet); unticking turns them off, except cards that are also in another
// preset that's ticked. Several can be on at once. Cards not in any preset
// are left as they are.
const PENCIL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4"/></svg>`;

// The preset being made or edited: {i, name, keys}, or null. While there is
// one, the Cards tab picks cards for it: a card's tick means "in the
// preset", and clicking a card (or an "all shown" button) adds it or takes
// it out instead of hunting it. Every view, search and filter works as usual.
let PE = null;
const catKey = (c, row) => row ? row.key : c.key;
const catOn = (c, row) => PE ? PE.keys.has(catKey(c, row)) : !!(row && row.enabled);
const mineOn = c => PE ? PE.keys.has(c.key) : c.enabled;
function shownPresetKeys() {
  const m = mine();
  return (CS.shown || []).map(c => catKey(c, rowFor(c, m)));
}
function presetPick(keys, add) {
  for (const k of keys) if (add) { PE.keys.add(k); PE.page.add(k); } else PE.keys.delete(k);
  renderCards();
}
// the buttons and filters say what they do while picking
const PICK_LABELS = {
  "#cs-on": "Add all shown", "#cs-off": "Remove all shown", "#c-on": "Add all shown", "#c-off": "Remove all shown",
  '#cs-status [data-status="on"]': "In preset", '#cs-status [data-status="off"]': "Not in preset",
  '#c-status [data-status="on"]': "In preset", '#c-status [data-status="off"]': "Not in preset",
};
function pickLabels() {
  for (const [sel, alt] of Object.entries(PICK_LABELS)) {
    const el = $(sel);
    if (!el) continue;
    if (el.dataset.label == null) el.dataset.label = el.textContent;
    el.textContent = PE ? alt : el.dataset.label;
  }
}

const cardsOn = () => new Map(presetCards().map(c => [c.key, c.enabled]));
function presetState(p, on = cardsOn()) {
  const n = p.cards.filter(k => on.get(k)).length;
  return {keys: p.cards, on: n, full: p.cards.length > 0 && n === p.cards.length};
}
function renderPresets() {
  const box = $("#c-presets");
  if (!box) return;
  $("#view-cards").classList.toggle("picking", !!PE);
  pickLabels();
  if (PE) {
    // built once, so typing in the name box isn't interrupted
    if (!$("#pe-name", box)) box.innerHTML = `<span class="pe-tag">${PE.i >= 0 ? "Editing preset" : "New preset"}</span>
      <input type="text" id="pe-name" placeholder="Preset name" maxlength="60" autocomplete="off" value="${esc(PE.name)}">
      <button class="btn ghost sm" id="pe-show" title="Show just the cards in this preset, to search them or take some out"><span id="pe-count"></span></button>
      <span class="spacer"></span>
      ${PE.i >= 0 ? `<button class="btn danger sm" id="pe-delete">Delete</button>` : ""}
      <button class="btn sm" id="pe-cancel">Cancel</button>
      <button class="btn primary sm" id="pe-save">Save preset</button>
      <span class="hint pe-help">Pick cards below: selecting one adds it to the preset or takes it out. A card you take out stops being hunted when you save. Browse sets and Pokémon, search and filter as usual. The card count shows just the cards in it.</span>`;
    const n = PE.keys.size;
    $("#pe-count").textContent = `${n} card${n === 1 ? "" : "s"} in it`;
    return;
  }
  const list = presetList(), on = cardsOn();
  box.innerHTML = `<span class="hint">Presets</span>` + list.map((p, i) => {
    const s = presetState(p, on);
    return `<span class="preset${s.full ? " on" : ""}">
      <label title="${s.full ? "Turn these cards off" : "Turn all of these cards on"}"><input type="checkbox" data-preset="${i}"
        ${s.full ? "checked" : ""} ${s.on && !s.full ? "data-mixed" : ""} ${s.keys.length ? "" : "disabled"}>
        ${esc(p.name)} <span class="pn">${s.on}/${s.keys.length}</span></label><button class="pe" data-preset-edit="${i}" title="Edit ${esc(p.name)}">${PENCIL}</button></span>`;
  }).join("") + `<button class="btn ghost sm" data-preset-new>+ New preset</button>` +
    (list.length ? "" : `<span class="hint">Group cards to turn them on and off together.</span>`);
  $$("#c-presets [data-mixed]").forEach(el => el.indeterminate = true);
}
function togglePreset(i, want) {
  const list = presetList(), on = cardsOn();
  const s = presetState(list[i], on);
  if (want) {
    const keys = s.keys.filter(k => !on.get(k));
    return turnCards(keys, true).then(() => saveCards(keys));
  }
  const keep = new Set();
  list.forEach((q, j) => { if (j !== i) { const t = presetState(q, on); if (t.full) t.keys.forEach(k => keep.add(k)); } });
  const kept = s.keys.filter(k => on.get(k) && keep.has(k)).length;
  if (kept) toast(`${kept} card${kept === 1 ? "" : "s"} kept on`, "They're also in another preset that's ticked.");
  const keys = s.keys.filter(k => on.get(k) && !keep.has(k));
  return turnCards(keys, false).then(() => saveCards(keys));
}
function startPreset(i) {
  const p = presetList()[i];
  PE = {i: p ? i : -1, name: p ? p.name : "", keys: new Set(p ? p.cards : [])};
  // the cards its page shows: a card taken out stays there, so it can go back in
  PE.page = new Set(PE.keys);
  $("#c-presets").innerHTML = "";
  if (p) return openPresetPage();      // editing one starts on its own cards
  renderCards();
  $("#pe-name").focus();
}
function stopPreset() {
  PE = null;
  if (CS.mode === "preset") CS.mode = "sets";
  renderCards();
}
// Cards taken out of preset i that are being hunted: they stop being hunted
// when it's saved, except ones also in another preset that's ticked.
function presetDropped(list, i, keys, on = cardsOn()) {
  const gone = list[i].cards.filter(k => !keys.has(k) && on.get(k));
  const keep = new Set(list.filter((q, j) => j !== i && presetState(q, on).full).flatMap(q => q.cards));
  return {off: gone.filter(k => !keep.has(k)), kept: gone.filter(k => keep.has(k))};
}
async function savePreset() {
  const name = $("#pe-name").value.trim().replace(/\s+/g, " ");
  if (!name) { toast("Give the preset a name"); return $("#pe-name").focus(); }
  const list = presetList().map(p => ({name: p.name, cards: [...p.cards]}));
  if (list.some((p, j) => j !== PE.i && p.name.toLowerCase() === name.toLowerCase()))
    return toast("Name taken", `There's already a preset called ${name}.`, "bad");
  const cards = [...PE.keys];
  if (!cards.length) return toast("Pick some cards", "Select the cards this preset should turn on.");
  const {off, kept} = PE.i >= 0 ? presetDropped(presetList(), PE.i, PE.keys) : {off: [], kept: []};
  if (PE.i >= 0) list[PE.i] = {name, cards}; else list.push({name, cards});
  const note = `${PE.i >= 0 ? "edit" : "add"} preset ${name}` + (off.length ? `, turn off ${plural(off.length, "card")}` : "");
  if (!await putPresets(list, note, off)) return;
  const label = keys => { const by = new Map(cardRows().map(c => [c.key, `${c.name} ${c.number}`]));
    return keys.slice(0, 5).map(k => by.get(k) || k).join(", ") + (keys.length > 5 ? ` +${keys.length - 5} more` : ""); };
  if (off.length) toast(`${plural(off.length, "card")} turned off`, `No longer hunted: ${label(off)}.`, "good");
  if (kept.length) toast(`${plural(kept.length, "card")} kept on`, `Also in another preset that's ticked: ${label(kept)}.`);
  stopPreset();
}
async function deletePreset() {
  const list = presetList().map(p => ({name: p.name, cards: [...p.cards]}));
  const [gone] = list.splice(PE.i, 1);
  if (!gone || !confirm(`Delete the preset "${gone.name}"? Its cards stay as they are.`)) return;
  if (await putPresets(list, `delete preset ${gone.name}`)) stopPreset();
}
$("#c-presets").addEventListener("change", e => {
  const t = e.target.closest("[data-preset]");
  if (t) togglePreset(+t.dataset.preset, t.checked);
});
$("#c-presets").addEventListener("click", e => {
  const ed = e.target.closest("[data-preset-edit]");
  if (ed) startPreset(+ed.dataset.presetEdit);
  else if (e.target.closest("[data-preset-new]")) startPreset(-1);
  else if (e.target.closest("#pe-show")) openPresetPage();
  else if (e.target.closest("#pe-save")) savePreset();
  else if (e.target.closest("#pe-cancel")) stopPreset();
  else if (e.target.closest("#pe-delete")) deletePreset();
});
$("#c-presets").addEventListener("input", e => { if (e.target.id === "pe-name" && PE) PE.name = e.target.value; });
$("#c-presets").addEventListener("keydown", e => { if (e.target.id === "pe-name" && e.key === "Enter") savePreset(); });

/* ================================================================== CATALOG */
// catalog/ on main, built by catalog.py: eras -> sets -> every card, from
// Base Set through Mega Evolution. Loaded on first visit to Cards.
// market: the catalog's price per key, for cards added since the last run.
// today: every catalog card's price from today, by TCGplayer product id
// (catalog_prices.json on the results branch, refreshed daily by the runs)
const CAT = {sets: null, bySlug: new Map(), data: new Map(), ready: new Map(), all: null, allDone: null, error: "", market: new Map(), today: {}, todayAt: null};
// modes: sets (every set) -> set (one), dex (every Pokemon) -> mon (one), mine
const CS = {mode: "sets", slug: null, dex: null, q: "", gq: "", dq: "", gen: 0, rarity: "", status: "", variants: false, ntl: false, reprints: false, sort: "number", monSort: "number", shown: []};
Object.assign(CS, store.get("catalogView", {}), {q: "", gq: "", dq: "", slug: null, dex: null, shown: []});
const saveCatalogView = () => store.set("catalogView", {mode: {set: "sets", mon: "dex", preset: "sets"}[CS.mode] || CS.mode, gen: CS.gen, variants: CS.variants, ntl: CS.ntl, reprints: CS.reprints, sort: CS.sort, monSort: CS.monSort});
const TICK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
const fmtRelease = iso => new Date(iso + "T12:00:00").toLocaleDateString([], {month: "long", day: "numeric", year: "numeric"});

async function loadCatalog() {
  if (CAT.sets || CAT.loading) return;
  CAT.loading = true;
  try {
    const [setsText, today] = await Promise.all([getRaw("catalog/sets.json", "main"),
      getRaw("catalog_prices.json", "results").then(JSON.parse).catch(() => null)]);
    CAT.sets = JSON.parse(setsText);
    if (today && today.prices) { CAT.today = today.prices; CAT.todayAt = today.updated; CAT.todaySrc = today.source_updated; }
    for (const era of CAT.sets.eras || []) for (const st of era.sets) CAT.bySlug.set(st.slug, {...st, era: era.name});
    // prices for cards added since the last run live in their set's file
    const table = S.prices?.cards || {};
    const sets = new Set((S.cfg?.cards || []).filter(c => c.tcgplayer_id && !table[c.key]).map(c => setOfKey(c.key)).filter(Boolean));
    Promise.all([...sets].map(sl => loadSet(sl).catch(() => null))).then(() => sets.size && renderCards());
  } catch (e) {
    CAT.error = e.status === 404 ? "none" : e.message;
    CAT.sets = {eras: []};
  } finally { CAT.loading = false; }
  renderCatalog();
  renderPricesAge();             // Card Counter's "Prices updated" is the catalog's
}
async function loadSet(slug) {
  if (!CAT.data.has(slug)) CAT.data.set(slug, getRaw(`catalog/sets/${slug}.json`, "main").then(JSON.parse)
    .then(d => {
      for (const c of d.cards) {
        c.market = CAT.today[c.id] ?? c.market;
        if (c.market != null) CAT.market.set(c.key, c.market);
      }
      CAT.ready.set(slug, d);
      return d;
    })
    .catch(e => { CAT.data.delete(slug); throw e; }));
  return CAT.data.get(slug);
}
// a few at a time: 150 files at once is rude to GitHub and slow on a phone
async function loadSets(slugs) {
  const out = new Array(slugs.length);
  let next = 0;
  await Promise.all(Array.from({length: 6}, async () => {
    while (next < slugs.length) { const i = next++; out[i] = await loadSet(slugs[i]).catch(() => null); }
  }));
  return out;
}
async function loadAllSets() {
  if (!CAT.bySlug.size) return [];                     // sets.json not loaded yet
  if (!CAT.all) CAT.all = loadSets([...CAT.bySlug.keys()]).then(out => (CAT.allDone = out));
  return CAT.all;
}
// The set a cards.json key belongs to: the longest slug it ends with, since
// "-promo" (Scarlet & Violet) is also the end of "-me-promo"
function setOfKey(key) {
  let best = "";
  for (const slug of CAT.bySlug.keys()) if (slug.length > best.length && key.endsWith("-" + slug)) best = slug;
  return best;
}
function mine() {
  const byKey = new Map(), byId = new Map();
  for (const c of cardRows()) { byKey.set(c.key, c); if (c.tcg) byId.set(+c.tcg, c); }
  return {byKey, byId};
}
// the cards.json row a catalog card is, if any; the product id catches a card
// added by hand under a different key
const rowFor = (c, m) => m.byKey.get(c.key) || m.byId.get(+c.id);

// A catalog card as a cards.json entry: its label and two searches
const NOTES_RX = /\(([^)]*)\)|\[([^\]]*)\]/g;
const slugify = t => t.normalize("NFKD").replace(/[^\x00-\x7f]/g, "").toLowerCase().replace(/['’`.]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const searchName = n => n.replace(NOTES_RX, "").replace(/\s+/g, " ").trim().toLowerCase();
function numberKey(n) { const h = String(n).split("/")[0].trim(); return /^\d+$/.test(h) ? (h.replace(/^0+/, "") || "0") : slugify(h); }
function catalogEntry(c, setName) {
  const num = c.number ? numberKey(c.number) : "", full = searchName(c.name);
  const bare = full.replace(/\s+(ex|gx|v|vmax|vstar|v-union|break|lv\.?\s*x)$/i, "");
  return {key: c.key, label: [c.name, num.toUpperCase()].filter(Boolean).join(" ") + " — " + setName,
          queries: [bare, ...(num ? [`${full} ${num}`] : [])], tcgplayer_id: c.id, tcgplayer_group: c.group,
          _new: true, _market: c.market};
}

function renderCatalog() {
  if (!$("#cs-sets")) return;
  $$("#c-mode button").forEach(b => b.classList.toggle("active", b.dataset.mode === ({set: "sets", mon: "dex"}[CS.mode] || CS.mode)));
  // searching every set keeps the search box and shows the results below it
  const searching = CS.mode === "sets" && !!CS.gq;
  $("#cm-sets").classList.toggle("hidden", CS.mode !== "sets");
  $("#cm-sets").classList.toggle("searching", searching);
  $("#cs-sets").classList.toggle("hidden", searching);
  $("#cm-dex").classList.toggle("hidden", CS.mode !== "dex");
  const page = CS.mode === "set" || CS.mode === "mon" || CS.mode === "preset";
  $("#cm-set").classList.toggle("hidden", !(page || searching));
  $("#cm-set").classList.toggle("global", searching);
  $("#cm-mine").classList.toggle("hidden", CS.mode !== "mine");
  $("#cs-back-t").textContent = CS.mode === "mon" ? "All Pokémon" : "All sets";
  if (CS.mode === "sets" && !searching) renderSetTiles();
  else if (CS.mode === "dex") renderDexTiles();
  else if (page || searching) renderSetCards();
}

function renderSetTiles() {
  if (!CAT.sets) { $("#cs-sets").innerHTML = `<div class="empty">Loading sets…</div>`; return; }
  const eras = CAT.sets.eras || [];
  if (!eras.length) {
    $("#cs-sets").innerHTML = `<div class="empty"><div>${CAT.error === "none" || !CAT.error
      ? "No card catalog in the repo yet.<br><span class=\"muted\">Run <span class=\"mono\">python catalog.py</span> on the PC, then Push to GitHub.</span>"
      : "Couldn't load the card catalog: " + esc(CAT.error)}</div></div>`;
    return;
  }
  const counts = new Map();
  for (const c of cardRows()) if (c.enabled) { const sl = setOfKey(c.key); counts.set(sl, (counts.get(sl) || 0) + 1); }
  const nSets = eras.reduce((n, e) => n + e.sets.length, 0);
  const at = CAT.todayAt || CAT.sets.updated;
  $("#cs-summary").textContent = `${(CAT.sets.cards || 0).toLocaleString()} cards in ${nSets} sets` +
    (at ? ` · prices from ${fmtDay(new Date(at))}` : "");
  const tile = st => {
    const n = counts.get(st.slug) || 0;
    return `<button class="stile" data-slug="${esc(st.slug)}">
      ${st.logo ? `<div class="slogo"><img src="${esc(safeUrl(st.logo))}" alt="" loading="lazy"></div>` : ""}
      <div class="sinfo"><div class="sname">${esc(st.name)}</div><div class="sdate">${esc(fmtRelease(st.date))}</div>
        <div class="sfoot"><span>${plural(st.count, "card")}</span>${n ? `<span class="hunting">${n} hunting</span>` : ""}
          ${st.code ? `<span class="code">${esc(st.code)}</span>` : ""}</div></div></button>`;
  };
  // sets with a logo by era; the ones without (McDonald's, trainer kits,
  // reprint groups) together at the bottom, still by era
  const main = eras.map(era => [era, era.sets.filter(st => st.logo)]).filter(([, sets]) => sets.length);
  const more = eras.map(era => [era, era.sets.filter(st => !st.logo)]).filter(([, sets]) => sets.length);
  patch($("#cs-sets"), main.map(([era, sets]) => `<div class="era"><h3>${esc(era.name)}</h3><div class="sgrid">${sets.map(tile).join("")}</div></div>`).join("") +
    (more.length ? `<div class="era more"><h3>More sets<span class="hint">promos, trainer kits and reprints</span></h3>${more.map(([era, sets]) =>
      `<h4>${esc(era.name)}</h4><div class="sgrid bare">${sets.map(tile).join("")}</div>`).join("")}</div>` : ""));
}

/* ------------------------------------------------------------------ pokemon: generations -> pokemon -> cards */
// catalog/pokemon.json (catalog.py) lists all 1,025; each catalog card's
// "dex" says which Pokemon are on it. Pictures are PokeAPI's sprites.
const DEX = {data: null, byDex: new Map(), loading: null};
const SPRITES = "https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon";
const sprite = n => `${SPRITES}/${n}.png`;
const artwork = n => `${SPRITES}/other/official-artwork/${n}.png`;
const dexNo = n => "#" + String(n).padStart(4, "0");
const ROMAN = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI"];
const genName = g => `Generation ${ROMAN[g.gen] || g.gen}${g.region ? " · " + g.region : ""}`;
const foldName = s => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/’/g, "'").toLowerCase();

function loadPokemon() {
  if (!DEX.loading) DEX.loading = getRaw("catalog/pokemon.json", "main").then(JSON.parse).then(d => {
    for (const g of d.generations || []) for (const p of g.pokemon) DEX.byDex.set(p.dex, {...p, gen: g.gen, region: g.region});
    DEX.data = d;
  }).catch(e => { DEX.loading = null; throw e; });
  return DEX.loading;
}
// Dex number -> cards being hunted, once the sets they're in are loaded
// (null till then). Only those sets: every set is 150 files.
const huntSlugs = () => [...new Set(cardRows().map(c => setOfKey(c.key)).filter(Boolean))];
function huntingByDex() {
  const slugs = huntSlugs();
  if (!slugs.every(s => CAT.ready.has(s))) return null;
  const m = mine(), out = new Map();
  for (const d of slugs.map(s => CAT.ready.get(s))) for (const c of d.cards) {
    if (!c.dex) continue;
    const r = rowFor(c, m);
    if (r && r.enabled) for (const n of c.dex) out.set(n, (out.get(n) || 0) + 1);
  }
  return out;
}

async function renderDexTiles() {
  const el = $("#cs-dex");
  if (!DEX.data) {
    el.innerHTML = `<div class="empty">Loading Pokémon…</div>`; el._html = null;
    try { await loadPokemon(); } catch (e) {
      el.innerHTML = e.status === 404
        ? `<div class="empty"><div>No Pokémon list in the repo yet.<br><span class="muted">Run <span class="mono">python catalog.py</span> on the PC, then Push to GitHub.</span></div></div>`
        : e.status === 401 ? "" : `<div class="empty">Couldn't load the Pokémon: ${esc(e.message)}</div>`;
      return;
    }
    if (CS.mode !== "dex") return;
  }
  const gens = DEX.data.generations || [];
  const hunting = huntingByDex();
  if (!hunting && CAT.bySlug.size && !DEX.huntLoading) {
    DEX.huntLoading = true;                          // once: a set that won't load mustn't loop
    loadSets(huntSlugs()).then(() => CS.mode === "dex" && renderDexTiles());
  }
  if (!gens.some(g => g.gen === CS.gen)) CS.gen = 0;
  patch($("#cs-gens"), [[0, "All"], ...gens.map(g => [g.gen, ROMAN[g.gen] || g.gen])].map(([v, t]) =>
    `<button data-gen="${v}" class="${CS.gen === v ? "active" : ""}" title="${v ? esc(genName(gens.find(g => g.gen === v))) : "Every generation"}">${t}</button>`).join(""));
  $("#cs-dsummary").textContent = `${(DEX.data.count || 0).toLocaleString()} Pokémon · ${(DEX.data.with_cards || 0).toLocaleString()} have cards`;
  const q = foldName(CS.dq.trim().replace(/^#/, ""));
  const isNum = /^\d+$/.test(q);
  const match = p => !q || (isNum ? String(p.dex).startsWith(String(+q)) : foldName(p.name).includes(q));
  patch(el, gens.filter(g => !CS.gen || g.gen === CS.gen).map(g => {
    const list = g.pokemon.filter(match);
    return list.length ? `<div class="era"><h3>${esc(genName(g))}</h3><div class="pgrid">${list.map(p => {
      const n = hunting ? hunting.get(p.dex) || 0 : 0;
      const title = p.cards ? `${p.name}: ${plural(p.cards, "card")}` : `No ${p.name} cards yet`;
      return `<button class="ptile ${p.cards ? "" : "none"}" data-dex="${p.dex}" title="${esc(title)}">
        <div class="psprite"><img src="${sprite(p.dex)}" alt="" loading="lazy"></div>
        <div class="pnum">${dexNo(p.dex)}</div><div class="pname">${esc(p.name)}</div>
        <div class="pfoot"><span>${plural(p.cards, "card")}</span>${n ? `<span class="hunting">${n} hunting</span>` : ""}</div></button>`;
    }).join("")}</div></div>` : "";
  }).join("") || `<div class="empty">No Pokémon match.</div>`);
}

// every card with this Pokemon on it, oldest first: by its set's release
// date, or its own for promos (catalog.py estimates those from the number).
// pokemon.json says which sets it's in, so only those are loaded.
function monSlugs(p) {
  const all = [...CAT.bySlug.keys()];
  if (!p.in || !DEX.data.sets) return all;
  const want = new Set(p.in.map(i => DEX.data.sets[i]));
  return all.filter(s => want.has(s));                // sets.json's order: newest first
}
async function monCards(p) {
  const sets = await loadSets(monSlugs(p));
  const out = [];
  for (const d of [...sets].reverse()) {
    if (!d) continue;
    const released = (CAT.bySlug.get(d.slug) || {}).date || "";
    for (const c of d.cards) if (c.dex && c.dex.includes(p.dex)) out.push({...c, _set: d.name, _date: c.date || released});
  }
  return out.sort((a, b) => a._date.localeCompare(b._date));      // stable: same day keeps set order
}

const catNum = c => { const m = /(\d+)/.exec(String(c.number)); return m ? +m[1] : 0; };
// A set's cards with their Prize Pack, League and other stamped reprints
// (catalog.py's "of") slotted in after the card they reprint and its own
// pattern variants
function withReprints(own, sets) {
  const at = new Map(own.map((c, i) => [c.key, i])), after = new Map();
  for (const d of sets) if (d) for (const c of d.cards) {
    if (!at.has(c.of)) continue;
    let i = at.get(c.of);
    while (i + 1 < own.length && own[i + 1].number === own[i].number) i++;
    if (!after.has(i)) after.set(i, []);
    after.get(i).push({...c, _set: d.name, _rep: true});
  }
  return own.flatMap((c, i) => [c, ...(after.get(i) || [])]);
}
async function renderSetCards() {
  const global = CS.mode === "sets" && !!CS.gq, mon = CS.mode === "mon", pre = CS.mode === "preset";
  let cards, st = null;
  if (global) {
    if (!CAT.all) $("#cs-cards").innerHTML = `<div class="empty">Loading every set…</div>`;
    const sets = await loadAllSets();
    if (!(CS.mode === "sets" && CS.gq)) return;            // changed while loading
    cards = sets.filter(Boolean).flatMap(d => d.cards.map(c => ({...c, _set: d.name})));
  } else if (mon) {
    const p = DEX.byDex.get(CS.dex);
    if (!p) { CS.mode = "dex"; return renderCatalog(); }
    $("#cs-title").innerHTML = `<img class="mon" src="${artwork(p.dex)}" alt="">` +
      `<div><b>${esc(p.name)}</b><div class="hint">${dexNo(p.dex)} · ${esc(genName(p))} · ${plural(p.cards, "card")}</div></div>`;
    if (!monSlugs(p).every(s => CAT.ready.has(s))) { $("#cs-cards").innerHTML = `<div class="empty">Loading every ${esc(p.name)} card…</div>`; $("#cs-cards")._html = null; }
    cards = await monCards(p);
    if (CS.mode !== "mon" || CS.dex !== p.dex) return;
  } else if (pre) {
    if (!PE) { CS.mode = "sets"; return renderCatalog(); }
    const n = PE.keys.size;
    $("#cs-title").innerHTML = `<div><b>${esc(PE.name.trim() || "New preset")}</b><div class="hint">${plural(n, "card")} in this preset · untick one to take it out · All sets or Pokémon to add more</div></div>`;
    const sig = [...PE.page].join(" ");
    if (CS.preset?.sig !== sig) {
      $("#cs-cards").innerHTML = `<div class="empty">Loading the cards in it…</div>`; $("#cs-cards")._html = null;
      const found = await presetCatalogCards([...PE.page]);
      if (!found) return;                                  // the catalog isn't loaded yet
      CS.preset = {sig, cards: found};
    }
    if (CS.mode !== "preset" || !PE) return;
    cards = CS.preset.cards;
  } else {
    st = CAT.bySlug.get(CS.slug);
    if (!st) { CS.mode = "sets"; return renderCatalog(); }
    $("#cs-title").innerHTML = (st.logo ? `<img src="${esc(safeUrl(st.logo))}" alt="">` : "") +
      `<div><b>${esc(st.name)}</b><div class="hint">${esc(st.era)} · ${esc(fmtRelease(st.date))} · ${plural(st.count, "card")}${st.code ? " · " + esc(st.code) : ""}</div></div>`;
    if (!CAT.data.has(CS.slug)) $("#cs-cards").innerHTML = `<div class="empty">Loading ${esc(st.name)}…</div>`;
    let data;
    try { data = await loadSet(CS.slug); } catch (e) {
      if (e.status !== 401) $("#cs-cards").innerHTML = `<div class="empty">Couldn't load this set: ${esc(e.message)}</div>`;
      return;
    }
    if (CS.mode !== "set" || CS.slug !== st.slug) return;
    cards = data.cards.map(c => ({...c, _set: data.name}));
    if (CS.reprints && (st.reprinted_in || []).length) {
      const more = await loadSets(st.reprinted_in);
      if (CS.mode !== "set" || CS.slug !== st.slug) return;
      cards = withReprints(cards, more);
    }
  }
  const m = mine();
  const words = (global ? CS.gq : CS.q).toLowerCase().split(/\s+/).filter(Boolean);
  const nVariants = cards.filter(c => c.variant).length;
  $("#cs-variants-l").classList.toggle("hidden", !nVariants);
  $("#cs-variants").checked = CS.variants;
  $("#cs-variants-t").textContent = `Variants (${nVariants.toLocaleString()})`;
  const nNtl = cards.filter(c => c.ntl && (CS.variants || !c.variant)).length;
  $("#cs-ntl-l").classList.toggle("hidden", !nNtl);
  $("#cs-ntl").checked = CS.ntl;
  $("#cs-ntl-t").textContent = `Not tournament legal (${nNtl.toLocaleString()})`;
  // on a set's page, the reprints of its cards from other groups; elsewhere
  // every reprint. A reprint group's own page always shows its cards.
  const isRep = c => st ? c._rep : !!c.of;
  const nRep = st && !CS.reprints ? st.reprints || 0 : cards.filter(c => isRep(c) && (CS.variants || !c.variant) && (CS.ntl || !c.ntl)).length;
  $("#cs-rep-l").classList.toggle("hidden", !nRep);
  $("#cs-rep").checked = CS.reprints;
  if (pre) for (const id of ["#cs-variants-l", "#cs-ntl-l", "#cs-rep-l"]) $(id).classList.add("hidden");
  $("#cs-rep-t").textContent = `Reprints (${nRep.toLocaleString()})`;
  const rarities = [...new Set(cards.map(c => c.rarity).filter(Boolean))];
  if (CS.rarity && !rarities.includes(CS.rarity)) CS.rarity = "";
  $("#cs-rarity").innerHTML = [["", "All rarities"], ...rarities.map(r => [r, r])].map(([v, t]) =>
    `<option value="${esc(v)}" ${CS.rarity === v ? "selected" : ""}>${esc(t)}</option>`).join("");
  $$("#cs-status button").forEach(b => b.classList.toggle("active", b.dataset.status === CS.status));
  $("#cs-search").placeholder = pre ? "Search this preset: name, number, set…" : mon ? "Search these cards…" : "Search this set…";
  // a Pokemon's cards come from every set, so "number" is release order there
  const sorts = [...(mon ? [["number", "Oldest first"], ["newest", "Newest first"]] : [["number", pre ? "Set, then number" : "Number"]]),
    ["market-desc", "Market price, high → low"], ["market-asc", "Market price, low → high"], ["name", "Name"]];
  const want = mon ? CS.monSort : CS.sort;            // a Pokemon keeps its own: release order unless changed
  const sort = sorts.some(([v]) => v === want) ? want : "number";
  patch($("#cs-sort"), sorts.map(([v, t]) => `<option value="${v}">${t}</option>`).join(""));
  $("#cs-sort").value = sort;

  let list = cards.filter(c => {
    const row = rowFor(c, m), on = catOn(c, row);
    return (pre || ((CS.variants || !c.variant) && (CS.ntl || !c.ntl) && (CS.reprints || !isRep(c)))) && (!CS.rarity || c.rarity === CS.rarity) && (!CS.status || (CS.status === "on") === on) &&
      words.every(w => [c.name, c.number, c.rarity, c.variant || "", global || mon || pre ? c._set : ""].join(" ").toLowerCase().includes(w));
  });
  const by = {
    name: (a, b) => a.name.localeCompare(b.name) || catNum(a) - catNum(b),
    "market-desc": (a, b) => (b.market ?? -1) - (a.market ?? -1),
    "market-asc": (a, b) => (a.market ?? 1e9) - (b.market ?? 1e9),
  }[sort];                                      // "number": the catalog is already in set order
  if (by) list = [...list].sort(by);
  else if (sort === "newest") list = [...list].reverse();
  const shown = global ? list.slice(0, 300) : list;
  const onHere = list.filter(c => catOn(c, rowFor(c, m))).length;
  $("#cs-count").textContent = `${plural(list.length, "card")}${shown.length < list.length ? ` (first ${shown.length} shown)` : ""} · ${onHere} ${PE ? "in the preset" : "hunting"}`;
  CS.shown = list;
  patch($("#cs-cards"), shown.map(c => {
    const row = rowFor(c, m), on = catOn(c, row), changed = !PE && !!row && row.enabled !== row.saved;
    const tip = PE ? (on ? "In the preset. Tap to take it out." : "Tap to add it to the preset.") : on ? "Hunting. Tap to stop." : "Tap to hunt this card.";
    return `<button class="ccard ${on ? "on" : ""} ${changed ? "changed" : ""}" data-key="${esc(c.key)}" data-id="${esc(c.id)}"
        title="${esc(`${c.name} ${c.number}${c.variant ? " · " + c.variant : ""} · ${c.rarity}\nTap for a close-up with its prices by condition.`)}">
      <div class="art"><img loading="lazy" src="${esc(tcgImg(c.id))}" alt=""></div>
      <span class="tick" title="${esc(tip)}">${TICK}</span>
      <div class="nm">${esc(c.name)}</div>
      <div class="meta"><span>${esc(c.number)}</span><span class="rar">${esc(c.rarity)}</span><span class="mk">${money(c.market)}</span></div>
      ${c.variant ? `<div class="var">${esc(c.variant)}</div>` : ""}
      ${global || mon || pre || c._rep ? `<div class="from">${esc(c._set)}</div>` : ""}</button>`;
  }).join("") || `<div class="empty">${mon && !cards.length ? "No cards of this Pokémon yet."
    : pre && !cards.length ? "Nothing in this preset yet. Go back to All sets or Pokémon and pick some cards." : "No cards match."}</div>`);
}

// Tick or untick catalog cards: ones already in cards.json flip like the
// table's checkboxes; new ones queue up as entries to add on Save
function huntCatalog(cards, on) {
  const m = mine();
  const flip = [];
  for (const c of cards) {
    const row = rowFor(c, m);
    if (row && !Cd.adds.has(row.key)) { flip.push(row.key); continue; }
    if (on) { Cd.adds.set(c.key, catalogEntry(c, c._set)); Cd.pending.set(c.key, true); }
    else { Cd.adds.delete(c.key); Cd.pending.delete(c.key); }
  }
  if (flip.length) setEnabled(flip, on); else renderCards();
}
// A preset's own page: just its cards, from every set they're in, to search
// and untick. Only the sets they're from get loaded (a card's key ends in
// its set); every set only if some card's isn't in the one its key says.
async function presetCatalogCards(keys) {
  if (!CAT.bySlug.size) return null;
  const m = mine(), want = new Set(keys), order = [...CAT.bySlug.keys()];
  const pick = sets => {
    const out = [], found = new Set();
    for (const d of sets) if (d) for (const c of d.cards) {
      const k = catKey(c, rowFor(c, m));
      if (want.has(k) && !found.has(k)) { found.add(k); out.push({...c, _set: d.name, _slug: d.slug}); }
    }
    return out;
  };
  const slugs = [...new Set(keys.map(setOfKey).filter(Boolean))].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const out = pick(await loadSets(slugs));
  return out.length < want.size ? pick(await loadAllSets()) : out;
}
function openPresetPage() {
  CS.mode = "preset"; CS.q = ""; CS.rarity = ""; CS.status = ""; CS.gq = "";
  $("#cs-search").value = ""; $("#cs-gsearch").value = "";
  renderCards(); window.scrollTo(0, 0); $("#cm-set .cdb-body").scrollTop = 0;
}
function openSet(slug) {
  CS.mode = "set"; CS.slug = slug; CS.q = ""; CS.rarity = ""; CS.status = ""; $("#cs-search").value = "";
  renderCatalog(); window.scrollTo(0, 0); $("#cm-set .cdb-body").scrollTop = 0;
}
function openMon(dex) {
  CS.dexScroll = [$("#cs-dex").scrollTop, window.scrollY];     // hidden, it forgets; back puts it back
  CS.mode = "mon"; CS.dex = dex; CS.q = ""; CS.rarity = ""; CS.status = ""; $("#cs-search").value = "";
  renderCatalog(); window.scrollTo(0, 0); $("#cm-set .cdb-body").scrollTop = 0;
}
$("#cs-dex").onclick = e => { const t = e.target.closest("[data-dex]"); if (t) openMon(+t.dataset.dex); };
$("#cs-gens").onclick = e => {
  const b = e.target.closest("[data-gen]");
  if (b) { CS.gen = +b.dataset.gen; saveCatalogView(); renderDexTiles(); $("#cs-dex").scrollTop = 0; }
};
$("#cs-dsearch").addEventListener("input", e => { CS.dq = e.target.value; renderDexTiles(); });
$("#c-mode").onclick = e => {
  const b = e.target.closest("[data-mode]");
  if (!b) return;
  CS.mode = b.dataset.mode; CS.gq = ""; $("#cs-gsearch").value = "";
  saveCatalogView(); renderCatalog();
};
$("#cs-sets").onclick = e => { const t = e.target.closest("[data-slug]"); if (t) openSet(t.dataset.slug); };
$("#cs-back").onclick = () => {
  if (CS.mode === "mon") {
    const [top, y] = CS.dexScroll || [0, 0];
    CS.mode = "dex"; renderCatalog(); $("#cs-dex").scrollTop = top; window.scrollTo(0, y);
    return;
  }
  CS.mode = "sets"; CS.gq = ""; $("#cs-gsearch").value = ""; renderCatalog();
};
let gsTimer = null;
$("#cs-gsearch").addEventListener("input", e => {
  clearTimeout(gsTimer);
  gsTimer = setTimeout(() => { const v = e.target.value.trim(); CS.gq = v.length >= 2 ? v : ""; renderCatalog(); }, 250);
});
$("#cs-search").addEventListener("input", e => { CS.q = e.target.value; renderSetCards(); });
$("#cs-rarity").onchange = e => { CS.rarity = e.target.value; renderSetCards(); };
$("#cs-sort").onchange = e => { CS[CS.mode === "mon" ? "monSort" : "sort"] = e.target.value; saveCatalogView(); renderSetCards(); };
$("#cs-variants").onchange = e => { CS.variants = e.target.checked; saveCatalogView(); renderSetCards(); };
$("#cs-ntl").onchange = e => { CS.ntl = e.target.checked; saveCatalogView(); renderSetCards(); };
$("#cs-rep").onchange = e => { CS.reprints = e.target.checked; saveCatalogView(); renderSetCards(); };
$("#cs-status").onclick = e => { const b = e.target.closest("[data-status]"); if (b) { CS.status = b.dataset.status; renderSetCards(); } };
// the tick hunts a card (or picks it for the preset); anywhere else on it opens the close-up
$("#cs-cards").onclick = e => {
  const t = e.target.closest("[data-key]");
  if (!t) return;
  const c = CS.shown.find(x => x.key === t.dataset.key);
  if (!c) return;
  if (!e.target.closest(".tick")) openCard(c);
  else if (PE) presetPick([catKey(c, rowFor(c, mine()))], !t.classList.contains("on"));
  else huntCatalog([c], !t.classList.contains("on"));
};

// --- a card close up: TCGplayer's big picture and its prices by condition,
// from conditions/<set>.json on the results branch (catalog.py's CONDITION
// PRICES: each run refreshes the stalest, so none is more than a week old)
const NM_ONLY = new Set(["Mega Evolution", "Scarlet & Violet"]);     // catalog.NM_ONLY_ERAS
const CONDS = [["NM", "Near Mint"], ["LP", "Lightly Played"], ["MP", "Moderately Played"], ["HP", "Heavily Played"], ["DMG", "Damaged"]];
const COND_NAMES = Object.fromEntries(CONDS);
// card: the one open; i: where it is in the cards shown, which can change under it
const CD = {card: null, i: -1, shards: new Map()};
function cdSlug(c) { return c._slug || CS.slug; }
function cdIndex() {
  const at = CS.shown.findIndex(x => x.id === CD.card.id && x.key === CD.card.key);
  if (at >= 0) CD.i = at;
  return CD.i;
}
function cdPrices(c) {
  const slug = cdSlug(c);
  if (!CD.shards.has(slug)) CD.shards.set(slug, getRaw(`conditions/${slug}.json`, "results").then(JSON.parse)
    .catch(e => {
      if (e.status === 404) return {cards: {}};           // none fetched for this set yet
      CD.shards.delete(slug);                             // try again next time
      return {error: e.message};
    }));
  return CD.shards.get(slug).then(d => d.error ? d : (d.cards || {})[c.id] || null);
}
function openCard(c) {
  CD.card = c; cdIndex();
  $("#cd").classList.remove("hidden");
  renderCardDetail();
}
function closeCard() { $("#cd").classList.add("hidden"); CD.card = null; }
function condTable(p) {
  if (p === undefined) return `<div class="cd-note">Loading prices by condition…</div>`;
  if (p === null) return `<div class="cd-note">No prices by condition for this card yet. Each run fetches a few thousand cards' worth, so it'll be here within a day.</div>`;
  if (p.error) return `<div class="cd-note">Couldn't load prices by condition: ${esc(p.error)}</div>`;
  const printings = Object.keys(p.v || {}).sort((a, b) => /reverse/i.test(a) - /reverse/i.test(b) || a.localeCompare(b));
  if (!printings.length) return `<div class="cd-note">TCGplayer has no sales of this card in the last month, so no prices by condition.</div>`;
  const rows = CONDS.map(([code, name]) => `<tr><td>${name}</td>${printings.map(v => {
    const x = (p.v[v] || {})[code];
    return x ? `<td><b>${money(x[0])}</b><span class="n">${Number(x[1]).toLocaleString()} sold</span></td>` : `<td class="none">—</td>`;
  }).join("")}</tr>`).join("");
  const at = new Date(p.at + "T12:00:00");
  return `<table class="cd-conds"><thead><tr><th>Condition</th>${printings.map(v => `<th>${esc(v)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table>
    <div class="cd-note">TCGplayer market price by condition, and copies sold there in the last 30 days · as of ${esc(isNaN(at) ? p.at : at.toLocaleDateString([], {year: "numeric", month: "short", day: "numeric"}))}</div>`;
}
async function renderCardDetail() {
  const c = CD.card;
  if (!c) return closeCard();
  const st = CAT.bySlug.get(cdSlug(c)) || {};
  const row = rowFor(c, mine()), on = catOn(c, row);
  const n = CS.shown.length, i = cdIndex();
  $("#cd-img").src = tcgImg(c.id, "in_1000x1000");
  const act = PE ? (on ? "Take out of the preset" : "Add to the preset") : on ? "Stop hunting" : "Hunt this card";
  const rule = NM_ONLY.has(st.era)
    ? `Card Hunter prices ${esc(st.era)} cards as Near Mint whatever their condition: almost every one goes straight from the pack into a sleeve.`
    : `Card Hunter compares each listing to the price for its condition, from the title or the condition the seller picked on eBay. A worn copy has to beat a worn copy's price.`;
  const draw = p => {
    if (CD.card !== c) return;                            // moved on meanwhile
    const own = ccOwned(c.key);
    $("#cd-info").innerHTML = `
      <h2 id="cd-name">${esc(c.name)}</h2>
      <div class="cd-sub">${[c.number, c.rarity, c.variant].filter(Boolean).map(esc).join(" · ")}</div>
      <div class="cd-sub">${esc(c._set || st.name || "")}${st.era ? " · " + esc(st.era) : ""}${st.date ? " · " + esc(fmtRelease(st.date)) : ""}</div>
      <div class="cd-mk"><b>${money(c.market)}</b><span class="muted">market${c.market != null ? " (Near Mint)" : ""}</span></div>
      ${condTable(p)}
      <div class="cd-note">${rule}</div>
      <div class="cd-actions">
        <button class="btn ${on ? "" : "primary"}" id="cd-hunt">${act}</button>
        ${isEtb(c.key) ? `<button class="btn" id="cd-own" title="${own ? "See it in Card Counter" : "Add it to Card Counter: the ETB promos you own, with what you paid"}">${own ? `In Card Counter · ${own.qty}` : "+ Card Counter"}</button>` : ""}
        <a class="btn ghost" href="https://www.tcgplayer.com/product/${esc(c.id)}" target="_blank" rel="noopener">TCGplayer ↗</a>
        <span class="spacer"></span>
        <button class="btn ghost icon" id="cd-prev" title="Previous card (←)" ${i > 0 ? "" : "disabled"}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M15 6l-6 6 6 6"/></svg></button>
        <span class="hint">${(i + 1).toLocaleString()} of ${n.toLocaleString()}</span>
        <button class="btn ghost icon" id="cd-next" title="Next card (→)" ${i < n - 1 ? "" : "disabled"}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 6l6 6-6 6"/></svg></button>
      </div>`;
  };
  draw(undefined);
  draw(await cdPrices(c));
}
function stepCard(d) {
  const j = cdIndex() + d;
  if (j >= 0 && j < CS.shown.length) { CD.card = CS.shown[j]; CD.i = j; renderCardDetail(); }
}
$("#cd-close").onclick = closeCard;
$("#cd").addEventListener("click", e => {
  if (e.target.id === "cd") return closeCard();
  if (e.target.closest("#cd-prev")) return stepCard(-1);
  if (e.target.closest("#cd-next")) return stepCard(1);
  if (e.target.closest("#cd-own")) {
    const c = CD.card;
    if (ccOwned(c.key)) { closeCard(); show("counter"); return loadCounter().then(() => ccFocus(c.key)); }
    return ccAdd({...c, _set: c._set || CAT.bySlug.get(cdSlug(c))?.name}, false).then(renderCardDetail);
  }
  if (e.target.closest("#cd-hunt")) {
    const c = CD.card, row = rowFor(c, mine()), on = catOn(c, row);
    if (PE) presetPick([catKey(c, row)], !on); else huntCatalog([c], !on);
    renderCardDetail();
  }
});
document.addEventListener("keydown", e => {
  if ($("#cd").classList.contains("hidden")) return;
  if (e.key === "Escape") closeCard();
  else if (e.key === "ArrowLeft") stepCard(-1);
  else if (e.key === "ArrowRight") stepCard(1);
});
(function swipe() {
  let x0 = null;
  $("#cd").addEventListener("touchstart", e => { x0 = e.touches[0].clientX; }, {passive: true});
  $("#cd").addEventListener("touchend", e => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0; x0 = null;
    if (Math.abs(dx) > 60) stepCard(dx < 0 ? 1 : -1);
  }, {passive: true});
})();
function shownWhere(on) {
  const m = mine();
  return CS.shown.filter(c => { const r = rowFor(c, m); return !!(r && r.enabled) === on; });
}
$("#cs-on").onclick = () => {
  if (PE) return presetPick(shownPresetKeys(), true);
  const cards = shownWhere(false);
  const perDay = runsPerDay(curSchedule()) || 1;
  if (cards.length > 25 && !confirm(`Hunt all ${cards.length} cards shown? That's about ${(cards.length * 2 * perDay).toLocaleString()} more eBay calls a day (you get ${EBAY_DAILY.toLocaleString()}).`)) return;
  huntCatalog(cards, true);
};
$("#cs-off").onclick = () => {
  if (PE) return presetPick(shownPresetKeys(), false);
  const cards = shownWhere(true);
  if (cards.length > 10 && !confirm(`Stop hunting all ${cards.length} cards shown?`)) return;
  huntCatalog(cards, false);
};

/* ================================================================== CARD COUNTER */
// The ETB promos you own, in collection.json on main. Cardex syncs
// the same file:
//   {"show_pct": 80, "cards": [{"key": catalog key, "qty": 2, "paid": 11.38,
//                               "copies": [12.76, 10]}]}
// "copies" is what each copy cost, shipping included (null: not entered).
// Names, sets and today's market prices come from the catalog; a card show
// dealer would likely pay market x show_pct. Newest added first in the file.
// Cardex keeps every other card you own in there too: others counts them, and
// a save leaves them alone.
// info: key -> {card: the catalog's card, set: its set's name}
// removed: taken out here since the last save
const CC = {data: null, others: 0, removed: new Set(), error: "", loading: null, info: new Map(), sort: store.get("ccSort", "added"),
            hits: [], idx: 0, flat: null, all: [], timer: null, saving: false, again: false, note: ""};
const ccPct = () => (CC.data?.show_pct ?? 80) / 100;
const ccOwned = key => (CC.data?.cards || []).find(c => c.key === key);
const cents = v => Math.round(v * 100) / 100;
// A saved card, with what each copy cost (null: not entered). qty and paid
// (the average) are worked out from the copies; an older file has only those.
const MAX_COPIES = 999;
function ccSet(c, copies) {
  const known = copies.filter(v => v != null);
  return Object.assign(c, {copies, qty: copies.length,
    paid: known.length ? cents(known.reduce((t, v) => t + v, 0) / known.length) : null});
}
function ccCopiesOf(c) {
  const price = v => v == null || v === "" || !(+v >= 0) ? null : +v;
  if (Array.isArray(c.copies) && c.copies.length) return c.copies.slice(0, MAX_COPIES).map(price);
  return Array(Math.min(MAX_COPIES, Math.max(1, Math.floor(+c.qty) || 1))).fill(price(c.paid));
}
// The ETB promos: the Pokemon Center stamped versions in the two promo sets
const ETB_SETS = ["me-promo", "promo"];
const isEtb = key => /-pokemon-center(-exclusive)?(-me)?-promo$/.test(key);
// "Destined Rivals ETB", from promos.json; the promo set's name if it's not there yet
function etbSet(c, set) {
  const p = S.promos.find(p => p.key === `${c.name.replace(/ \(.*/, "")} #${catNum(c)}`);
  return p ? p.set + " ETB" : set || "";
}
const XMARK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>`;
function signed(v) {
  if (v == null) return "—";
  const r = cents(v);
  return `<span class="${r > 0 ? "up" : r < 0 ? "down" : ""}">${r > 0 ? "+" : r < 0 ? "−" : ""}$${Math.abs(r).toFixed(2)}</span>`;
}
// what's saved plus what the catalog says about it (found: null = not looked up yet)
function ccCard(o) {
  const i = CC.info.get(o.key), c = i?.card;
  return {...o, found: i ? !!c : null, name: c?.name || o.key, number: c?.number || "", rarity: c?.rarity || "",
          variant: c?.variant, set: i?.set || "", id: c?.id, market: c ? num(c.market) : null};
}
function ccCalc(c) {
  const show = c.market != null ? cents(c.market * ccPct()) : null;
  // profit is on the copies with a price paid; the rest are counted as missing it
  const known = c.copies.filter(v => v != null), n = known.length;
  const paid = n ? known.reduce((t, v) => t + v, 0) : null;
  return {show, paid, unpaid: c.qty - n,
    value: c.market != null ? c.market * c.qty : null,
    showValue: show != null ? show * c.qty : null,
    gain: show != null && n ? show * n - paid : null,
    mgain: c.market != null && n ? c.market * n - paid : null};
}
async function loadCounter() {
  if (CC.data) return CC.data;
  if (!CC.loading) CC.loading = (async () => {
    try {
      const text = await getRaw("collection.json", "main").catch(e => { if (e.status === 404) return ""; throw e; });
      const d = text ? JSON.parse(text) : {};
      const all = (Array.isArray(d.cards) ? d.cards : []).filter(c => c && typeof c.key === "string");
      const etb = all.filter(c => isEtb(c.key));
      CC.others = all.length - etb.length;
      CC.data = {show_pct: num(d.show_pct) ?? 80, cards: etb.map(c => ccSet({key: c.key}, ccCopiesOf(c)))};
      CC.error = "";
    } catch (e) {
      CC.error = e.message;
    } finally {
      CC.loading = null;
    }
    if (S.view === "counter") renderCounter();
    if (S.view === "trades") renderTrades();
    if (CC.data) ccLookup();
    return CC.data;
  })();
  return CC.loading;
}
// each card's name, set and price, from its set's file in the catalog
async function ccLookup() {
  const keys = (CC.data?.cards || []).map(c => c.key).filter(k => !CC.info.has(k));
  if (!keys.length) return;
  await catalogReady();
  const slugs = [...new Set(keys.map(setOfKey).filter(Boolean))];
  const sets = await loadSets(slugs);
  const byKey = new Map(), loaded = new Set();
  sets.forEach((d, i) => { if (d) { loaded.add(slugs[i]); for (const c of d.cards) byKey.set(c.key, {card: c, set: d.name}); } });
  // a set that didn't load is tried again next time, not called "not found"
  for (const k of keys) if (byKey.has(k) || !loaded.has(setOfKey(k))) CC.info.set(k, byKey.get(k) || {card: null, set: ""});
  if (S.view === "counter") renderCounter();
  if (S.view === "trades") renderTrades();
}
function ccNums(c) {
  const x = ccCalc(c), pct = Math.round(ccPct() * 1000) / 10;
  const profit = c.paid == null ? `<span class="sub">Enter what you paid</span>`
    : x.gain == null ? "<b>—</b>" : `<b>${signed(x.gain)}</b><span class="sub">at market ${signed(x.mgain)}</span>${x.unpaid ? `<span class="sub">${x.unpaid} with no price paid</span>` : ""}`;
  return `<div title="TCGplayer market price, Near Mint"><span class="l">Market each</span><b>${money(c.market)}</b></div>
    <div class="show" title="What a card show dealer would likely pay: market × ${pct}%"><span class="l">Card show each</span><b>${money(x.show)}</b></div>
    <div title="Market price × how many you have"><span class="l">Total value</span><b>${money(x.value)}</b>${c.qty > 1 && x.showValue != null ? `<span class="sub">show ${money(x.showValue)}</span>` : ""}</div>
    <div title="Selling at the card show price, minus what you paid. Copies with no price paid aren't counted."><span class="l">Profit at a show</span>${profit}</div>`;
}
// one price box per copy
function ccCopies(c) {
  const many = c.copies.length > 1;
  return c.copies.map((v, i) => `<span class="cc-copy"><label class="cc-paid" title="What you paid for ${many ? "this copy" : "it"}, shipping included"><span>$</span><input type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00" value="${v ?? ""}" data-copy="${i}" aria-label="What you paid for copy ${i + 1}"></label>${
    many ? `<button class="cc-x" data-copy-del="${i}" title="Take out this copy" aria-label="Take out copy ${i + 1}">${XMARK}</button>` : ""}</span>`).join("")
    + `<button class="btn ghost sm" data-copy-add title="Got another one? Add it with what that one cost">+ Add another</button>`;
}
const ccSum = c => c.qty > 1 && c.paid != null ? `${money(ccCalc(c).paid)} total · ${money(c.paid)} average` : "";
function ccRow(c) {
  const img = c.id ? `<img loading="lazy" src="${tcgImg(c.id)}" alt="">` : `<div class="noimg"></div>`;
  const sub = [c.number, etbSet(c, c.set)].filter(Boolean).map(esc).join(" · ");
  const link = c.id ? `${sub ? " · " : ""}<a href="https://www.tcgplayer.com/product/${esc(c.id)}" target="_blank" rel="noopener">TCGplayer ↗</a>` : "";
  return `<div class="cc-row" data-cc="${esc(c.key)}">${img}
    <div class="cc-main">
      <div class="cc-name">${esc(c.found === null ? "Loading…" : c.name)}${c.qty > 1 ? ` <span class="tag">×${c.qty}</span>` : ""}${c.found === false ? ` <span class="tag" title="This card isn't in the catalog any more, so it has no price">not found</span>` : ""}</div>
      <div class="cc-sub">${sub}${link}</div>
      <div class="cc-edit">
        <span class="cc-lead">Paid</span>${ccCopies(c)}<span class="cc-lead" data-sum>${ccSum(c)}</span>
      </div>
    </div>
    <div class="cc-nums" data-nums>${ccNums(c)}</div>
    <button class="btn ghost icon" data-cc-del title="Take out of Card Counter">${XMARK}</button></div>`;
}
function ccSorted() {
  const list = CC.data.cards.map(ccCard);
  const by = {
    added: null,
    name: (a, b) => a.name.localeCompare(b.name) || catNum(a) - catNum(b),
    set: (a, b) => (a.set || "").localeCompare(b.set || "") || catNum(a) - catNum(b),
    "value-desc": (a, b) => (ccCalc(b).value ?? -1) - (ccCalc(a).value ?? -1),
    "gain-desc": (a, b) => (ccCalc(b).gain ?? -1e9) - (ccCalc(a).gain ?? -1e9),
    "gain-asc": (a, b) => (ccCalc(a).gain ?? 1e9) - (ccCalc(b).gain ?? 1e9),
  }[CC.sort];
  return by ? list.sort(by) : list;
}
function renderCounterStats() {
  const cards = CC.data.cards.map(ccCard), pct = Math.round(ccPct() * 1000) / 10;
  let copies = 0, paid = 0, value = 0, show = 0, gain = 0, mgain = 0, noPaid = 0, noMarket = 0, compared = 0;
  for (const c of cards) {
    const x = ccCalc(c);
    copies += c.qty; noPaid += x.unpaid;
    if (x.paid != null) paid += x.paid;
    if (x.value != null) { value += x.value; show += x.showValue; } else noMarket++;
    if (x.gain != null) { gain += x.gain; mgain += x.mgain; compared += c.qty - x.unpaid; }
  }
  const stat = (label, v, sub, cls = "") => `<div class="cc-stat ${cls}"><div class="l">${label}</div><div class="v">${v}</div><div class="s">${sub}</div></div>`;
  patch($("#cc-stats"), cards.length ? [
    stat("ETB promos", copies.toLocaleString(), `${cards.length.toLocaleString()} different`),
    stat("Paid", money(paid), noPaid ? `${plural(noPaid, "card")} with no price paid yet` : "on eBay, all copies"),
    stat("Market value", money(value), noMarket ? `${plural(noMarket, "card")} with no market price` : "TCGplayer, Near Mint"),
    stat(`At a card show (${pct}%)`, money(show), "what a dealer would likely pay", "show"),
    stat("Profit at a show", compared ? signed(gain) : "—",
      compared ? `at market ${signed(mgain)}${compared < copies ? ` · ${compared} of ${copies} cards` : ""}` : "enter what you paid to see it"),
  ].join("") : "");
}
function renderCounter() {
  renderPricesAge();
  if (!CC.data) {
    patch($("#cc-rows"), CC.error ? `<div class="empty">Couldn't load Card Counter: ${esc(CC.error)}</div>`
                                  : `<div class="empty"><div class="muted">Loading…</div></div>`);
    return;
  }
  const pct = Math.round(ccPct() * 1000) / 10;
  if (document.activeElement !== $("#cc-pct")) $("#cc-pct").value = pct;
  $("#cc-sort").value = CC.sort;
  $("#cc-others").textContent = CC.others ? `${plural(CC.others, "other card")} you own ${CC.others === 1 ? "is" : "are"} in Cardex. Only ETB promos show here.` : "";
  renderCounterStats();
  // mid-edit (typing a price), only the numbers redraw, so the box keeps its place
  if (document.activeElement?.matches("#cc-rows input")) {
    for (const row of $$("#cc-rows [data-cc]")) { const c = ccOwned(row.dataset.cc); if (c) $("[data-nums]", row).innerHTML = ccNums(ccCard(c)); }
    return;
  }
  patch($("#cc-rows"), ccSorted().map(ccRow).join("") ||
    `<div class="empty"><div>No ETB promos yet.<br><span class="muted">Search above for one you own, then put in what you paid.</span></div></div>`);
}
function ccSaving(text, bad) {
  const el = $("#cc-saving");
  el.textContent = text; el.classList.toggle("bad-t", !!bad);
}
// a burst of changes (typing a price, tapping + a few times) is one commit
function ccSave(note = "Card Counter") {
  CC.note = CC.note && CC.note !== note ? "Card Counter" : note;
  clearTimeout(CC.timer);
  ccSaving("Saving…");
  CC.timer = setTimeout(ccFlush, 1500);
}
// This page's cards laid over GitHub's copy: a card there that this page
// neither has nor took out stays, like the ones only Cardex shows
function ccMerge(text, cards, removed) {
  const saved = (text ? JSON.parse(text).cards : null) || [], mine = new Map(cards.map(c => [c.key, c]));
  const have = new Set(saved.map(c => c.key));
  return [...cards.filter(c => !have.has(c.key)),
          ...saved.filter(c => mine.has(c.key) || !removed.includes(c.key)).map(c => mine.get(c.key) || c)];
}
async function ccFlush() {
  clearTimeout(CC.timer); CC.timer = null;
  if (!CC.data) return;
  if (CC.saving) { CC.again = true; return; }       // one at a time; the latest goes next
  const pct = CC.data.show_pct, removed = [...CC.removed];
  const cards = CC.data.cards.map(({key, qty, paid, copies}) => ({key, qty, paid, copies}));
  const note = CC.note || "Card Counter";
  CC.note = ""; CC.saving = true;
  try {
    await saveFile("collection.json", text => JSON.stringify({show_pct: pct, cards: ccMerge(text, cards, removed)}, null, 2) + "\n",
      `Dashboard: ${note}`);
    for (const k of removed) CC.removed.delete(k);
    if (!CC.timer && !CC.again) ccSaving("Saved to GitHub");
  } catch (e) {
    if (e.status !== 401) toast("Couldn't save Card Counter", e.message, "bad");
    ccSaving("Not saved", true);
  } finally {
    CC.saving = false;
    if (CC.again) { CC.again = false; ccFlush(); }
  }
}
document.addEventListener("visibilitychange", () => { if (document.hidden && CC.timer) ccFlush(); });
const ccRowOf = key => $$("#cc-rows [data-cc]").find(t => t.dataset.cc === key);
// copy: the price box to put the cursor in, if any
function ccFocus(key, copy) {
  const row = ccRowOf(key);
  if (!row) return;
  row.scrollIntoView({block: "nearest"});
  row.classList.remove("flash"); void row.offsetWidth; row.classList.add("flash");
  const el = copy != null && $(`[data-copy="${copy}"]`, row);
  if (el) { el.focus({preventScroll: true}); el.select(); }
}
// another copy of a card you have, ready for its price
function ccAddCopy(c) {
  if (c.qty >= MAX_COPIES) return;
  ccSet(c, [...c.copies, null]);
  const row = ccRowOf(c.key);
  if (row) row.outerHTML = ccRow(ccCard(c));
  renderCounterStats(); ccSave(`add another ${ccCard(c).name}`);
  ccFocus(c.key, c.qty - 1);
}
// c: a catalog card (with _set); focus: jump to its row afterwards
async function ccAdd(c, focus = true) {
  if (!CC.data) await loadCounter();
  if (!CC.data) return toast("Couldn't load Card Counter", CC.error, "bad");
  const have = ccOwned(c.key);
  if (have) return ccAddCopy(have);
  const card = CAT.ready.get(setOfKey(c.key))?.cards.find(x => x.key === c.key) || c;
  CC.info.set(c.key, {card, set: c._promos || c._set || CAT.bySlug.get(setOfKey(c.key))?.name || ""});
  CC.data.cards.unshift(ccSet({key: c.key}, [null]));
  CC.removed.delete(c.key);
  if (S.view === "counter") renderCounter();
  ccSave(`add ${c.name}`);
  if (focus) ccFocus(c.key, 0);
  else toast("Added to Card Counter", c.name, "good");
}

// --- adding: search the ETB promos, or pick from all of them
const ccSearch = $("#cc-search"), ccSug = $("#cc-suggest");
async function ccFind() {
  const q = foldName(ccSearch.value.trim());
  if (!CC.flat) {
    ccSug.innerHTML = `<div class="muted" style="cursor:default">Loading the ETB promos…</div>`; ccSug.classList.remove("hidden");
    await catalogReady();
    const sets = await loadSets(ETB_SETS);
    const flat = sets.filter(Boolean).flatMap(d => d.cards.filter(c => isEtb(c.key))
      .sort((a, b) => catNum(b) - catNum(a)).map(c => ({...c, _set: etbSet(c, d.name), _promos: d.name})));
    CC.all = flat;
    if (sets.every(Boolean)) CC.flat = flat;               // else try again next time
    else if (!flat.length) return ccSug.innerHTML = `<div class="muted" style="cursor:default">Couldn't load the ETB promos. Try again in a moment.</div>`;
    if (foldName(ccSearch.value.trim()) !== q) return;     // typed on meanwhile
  }
  const words = q.split(/\s+/);
  // names starting with what was typed first; with nothing typed, every promo, newest first
  const rank = c => foldName(c.name).startsWith(words[0]) ? 0 : 1;
  CC.hits = CC.all.filter(c => { const t = foldName([c.name, c.number, c._set, c._promos].join(" ")); return words.every(w => t.includes(w)); })
    .sort((a, b) => rank(a) - rank(b));
  CC.idx = 0;
  ccSuggest();
}
function ccSuggest() {
  if (document.activeElement !== ccSearch) return ccSug.classList.add("hidden");       // left meanwhile
  ccSug.innerHTML = CC.hits.length ? CC.hits.map((c, i) => {
    const have = ccOwned(c.key);
    return `<div class="cc-hit ${i === CC.idx ? "on" : ""}" data-cc-pick="${i}">
      <img loading="lazy" src="${tcgImg(c.id)}" alt="">
      <span class="t"><b>${esc(c.name)}</b><small>${[c.number, c._set].filter(Boolean).map(esc).join(" · ")}</small></span>
      ${have ? `<span class="tag" title="Picking it adds another copy">have ${have.qty}</span>` : ""}<span class="mk">${money(c.market)}</span></div>`;
  }).join("") : `<div class="muted" style="cursor:default">No ETB promo matches “${esc(ccSearch.value)}”</div>`;
  ccSug.classList.remove("hidden");
  $(".cc-hit.on", ccSug)?.scrollIntoView({block: "nearest"});
}
function ccPick(i) {
  const c = CC.hits[i];
  if (!c) return;
  ccSearch.value = ""; CC.hits = []; ccSug.classList.add("hidden");
  ccAdd(c);
}
let ccTimer = null;
ccSearch.addEventListener("input", () => { clearTimeout(ccTimer); ccTimer = setTimeout(ccFind, 200); });
ccSearch.addEventListener("keydown", e => {
  if (e.key === "ArrowDown") { CC.idx = Math.min(CC.hits.length - 1, CC.idx + 1); ccSuggest(); e.preventDefault(); }
  else if (e.key === "ArrowUp") { CC.idx = Math.max(0, CC.idx - 1); ccSuggest(); e.preventDefault(); }
  else if (e.key === "Enter") { ccPick(CC.idx); e.preventDefault(); }
  else if (e.key === "Escape") ccSug.classList.add("hidden");
});
ccSearch.addEventListener("focus", ccFind);
ccSearch.addEventListener("blur", () => setTimeout(() => ccSug.classList.add("hidden"), 150));
ccSug.addEventListener("mousedown", e => { const d = e.target.closest("[data-cc-pick]"); if (d) { e.preventDefault(); ccPick(+d.dataset.ccPick); } });

// --- editing a row: only its own numbers redraw, so typing isn't interrupted
const ccRowCard = el => { const row = el.closest("[data-cc]"); return row && [row, ccOwned(row.dataset.cc)]; };
const ccRedraw = (row, c) => { $("[data-nums]", row).innerHTML = ccNums(ccCard(c)); $("[data-sum]", row).textContent = ccSum(ccCard(c)); renderCounterStats(); };
$("#cc-rows").addEventListener("input", e => {
  const i = e.target.dataset.copy, hit = i != null && ccRowCard(e.target);
  if (!hit || !hit[1]) return;
  const [row, c] = hit, v = e.target.value.trim(), n = v === "" ? null : parseFloat(v);
  if (n != null && !(n >= 0)) return;
  ccSet(c, c.copies.map((old, j) => j === +i ? (n == null ? null : cents(n)) : old));
  ccRedraw(row, c); ccSave();
});
// nonsense: back to what it was
$("#cc-rows").addEventListener("change", e => {
  const i = e.target.dataset.copy, hit = i != null && ccRowCard(e.target);
  if (hit && hit[1]) e.target.value = hit[1].copies[+i] ?? "";
});
$("#cc-rows").addEventListener("keydown", e => { if (e.key === "Enter" && e.target.dataset.copy != null) e.target.blur(); });
$("#cc-rows").addEventListener("click", e => {
  const hit = ccRowCard(e.target);
  if (!hit || !hit[1]) return;
  const [row, c] = hit, del = e.target.closest("[data-copy-del]"), name = ccCard(c).name;
  if (e.target.closest("[data-copy-add]")) return ccAddCopy(c);
  if (del) {
    const i = +del.dataset.copyDel, paid = c.copies[i];
    if (paid != null && !confirm(`Take out the ${name} you paid ${money(paid)} for?`)) return;
    ccSet(c, c.copies.filter((_, j) => j !== i));
    row.outerHTML = ccRow(ccCard(c)); renderCounterStats(); ccSave();
  } else if (e.target.closest("[data-cc-del]")) {
    if (!confirm(`Take ${name}${c.qty > 1 ? ` (all ${c.qty})` : ""} out of Card Counter?`)) return;
    CC.data.cards = CC.data.cards.filter(x => x !== c);
    CC.removed.add(c.key);
    renderCounter(); ccSave(`take out ${name}`);
  }
});
$("#cc-pct").addEventListener("input", e => {
  const n = parseFloat(e.target.value);
  if (!(n >= 1 && n <= 200) || !CC.data) return;
  CC.data.show_pct = n;
  renderCounter(); ccSave(`card show price ${n}%`);
});
$("#cc-pct").addEventListener("change", e => { if (CC.data) e.target.value = Math.round(ccPct() * 1000) / 10; });
$("#cc-sort").onchange = e => {
  CC.sort = e.target.value;
  store.set("ccSort", CC.sort);
  renderCounter();
};

/* ================================================================== TRADES */
// Cards and cash you traded, in trades.json on main, newest first:
//   {"trades": [{"id", "date": "2026-12-19", "note", "counter": true, "pct": 80,
//                "gave": {"cards": [card], "cash": 0}, "got": {"cards": [card], "cash": 0}}]}
//   card: {"name", "number", "set", "key", "id", "market", "paid", "from", "copy"}
// "pct": the share of market the vendor took your cards at (theirs go at full
// market). Prices are kept as they were at the trade. "from": picked from Card Counter;
// "counter": the trade changed Card Counter (took those out, put in the ETB
// promos you got), and "copy" is the price that copy has or had in there.
// "photos": your pictures of it, each a path in trade_photos/ on main.
const TR = {pics: new Map(), adding: "", open: new Set(store.get("tradeOpen", [])), rates: new Map(), was: new Map(), rating: false, data: null, error: "", loading: null, draft: store.get("tradeDraft", null), all: null, saving: false,
            find: {gave: {hits: [], idx: 0, busy: false}, got: {hits: [], idx: 0, busy: false}}};
const SIDES = ["gave", "got"];
const trDay = iso => new Date(iso + "T12:00:00").toLocaleDateString([], {month: "short", day: "numeric", year: "numeric"});
const trToday = () => { const d = new Date(), p = n => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
const trSum = (cards, k) => cards.reduce((t, c) => t + (c[k] ?? 0), 0);

// What a trade comes to. A total with a price missing is still added up, but
// what's compared to it is null.
function trCalc(t) {
  const {gave, got} = t, missing = (s, k) => s.cards.filter(c => c[k] == null).length;
  const x = {
    paid: trSum(gave.cards, "paid") + (gave.cash || 0), noPaid: missing(gave, "paid"),
    gave: trSum(gave.cards, "market") + (gave.cash || 0), got: trSum(got.cards, "market") + (got.cash || 0),
    noGave: missing(gave, "market"), noGot: missing(got, "market"),
  };
  // your cards at the vendor's rate, cash at face value: what you got is
  // measured against that. rate: the share of market you really got for them
  const cards = trSum(gave.cards, "market");
  x.pct = t.pct ?? 100;
  x.credit = cents(cards * x.pct / 100) + (gave.cash || 0);
  x.diff = x.noGave || x.noGot ? null : x.got - x.credit;
  x.rate = x.diff == null || !cards || !trHas(got) ? null : Math.round((x.got - (gave.cash || 0)) / cards * 100);
  x.ahead = x.noPaid || x.noGot ? null : x.got - x.paid;
  // what each card you got cost you: what you'd paid for your side, less any
  // cash you got back, split by what the cards are worth
  const cost = x.noPaid ? null : Math.max(0, cents(x.paid - (got.cash || 0))), worth = trSum(got.cards, "market");
  let left = cost;
  x.cost = got.cards.map((c, i, all) => {
    if (cost == null || (all.length > 1 && (x.noGot || !worth))) return null;
    const v = i === all.length - 1 ? cents(left) : cents(cost * c.market / worth);
    left -= v;
    return v;
  });
  return x;
}
const trHas = s => s.cards.length > 0 || s.cash > 0;

function trClean(d) {
  const side = s => ({cards: (Array.isArray(s?.cards) ? s.cards : []).filter(c => c && c.name), cash: num(s?.cash) || 0});
  const photos = (Array.isArray(d.photos) ? d.photos : []).filter(p => /^trade_photos\/[\w-]+\.jpg$/.test(p));
  return {...d, photos: photos.length ? photos : undefined, pct: num(d.pct) ?? 100, gave: side(d.gave), got: side(d.got)};
}
const trParse = text => ((text ? JSON.parse(text).trades : null) || []).filter(t => t && t.id).map(trClean);
async function loadTrades() {
  if (TR.data) return TR.data;
  if (!TR.loading) TR.loading = (async () => {
    try {
      TR.data = trParse(await getRaw("trades.json", "main").catch(e => { if (e.status === 404) return ""; throw e; }));
      TR.error = "";
    } catch (e) { TR.error = e.message; }
    finally { TR.loading = null; }
    if (S.view === "trades") renderTrades();
    return TR.data;
  })();
  return TR.loading;
}

// --- Card Counter: what a trade takes out of it and puts in
const trOps = t => !t?.counter ? [] : [
  ...t.gave.cards.filter(c => c.from).map(c => ({key: c.key, price: c.copy ?? null, n: -1})),
  ...t.got.cards.filter(c => c.key && isEtb(c.key)).map(c => ({key: c.key, price: c.copy ?? null, n: 1}))];
// going from one version of a trade to another (null: there isn't one). What's
// in both is left alone.
function trChange(from, to) {
  const ops = trOps(to);
  for (const o of trOps(from)) {
    const i = ops.findIndex(p => p.key === o.key && p.price === o.price && p.n === o.n);
    if (i >= 0) ops.splice(i, 1); else ops.push({...o, n: -o.n});
  }
  return ops;
}
const trChangeText = (ops, done) => {
  const out = ops.filter(o => o.n < 0).length, back = ops.length - out;
  return [out && `${done ? "took" : "take"} out ${plural(out, "card")}`, back && `${done ? "added" : "add"} ${plural(back, "card")}`].filter(Boolean).join(", ");
};
function trApply(ops, note = "a trade") {
  if (!ops.length) return;
  for (const {key, price, n} of ops) {
    const c = ccOwned(key);
    if (n > 0) {
      if (c) ccSet(c, [...c.copies, price]);
      else { CC.data.cards.unshift(ccSet({key}, [price])); CC.removed.delete(key); }
    } else if (c) {
      const i = c.copies.indexOf(price), at = i >= 0 ? i : c.copies.length - 1;
      if (c.copies.length > 1) ccSet(c, c.copies.filter((_, j) => j !== at));
      else { CC.data.cards = CC.data.cards.filter(x => x !== c); CC.removed.add(key); }
    }
  }
  ccLookup();
  ccSave(note); ccFlush();
}

// --- pictures: private like the rest, so each is fetched with the token and
// shown from memory (TR.pics: path -> its blob: address, or null while it's coming)
const PHOTO_MAX = 1600;       // px, the long side
// Drawn again as a JPEG: smaller, turned the right way up, and without what the
// camera wrote into the file (where it was taken, which phone).
async function photoJpeg(file) {
  const img = new Image(), url = URL.createObjectURL(file);
  try {
    img.src = url;
    await img.decode().catch(() => { throw new Error(`This browser can't open ${file.name || "that file"}. Try a JPEG or PNG.`); });
    const k = Math.min(1, PHOTO_MAX / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
    const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise(r => c.toBlob(r, "image/jpeg", .85));
    if (!blob) throw new Error("Couldn't read that picture.");
    return blob;
  } finally { URL.revokeObjectURL(url); }
}
async function photoUpload(id, file) {
  const blob = await photoJpeg(file), content = b64bytes(new Uint8Array(await blob.arrayBuffer()));
  const path = `trade_photos/${String(id).replace(/[^\w-]/g, "")}-${crypto.randomUUID().slice(0, 8)}.jpg`;
  for (let attempt = 0; ; attempt++) {
    try {
      await gh(contentsPath(path), {method: "PUT", body: {message: "Dashboard: a trade's picture", content, branch: "main"}});
      break;
    } catch (e) { if (e.status !== 409 || attempt > 1) throw e; }      // something else saved at that moment
  }
  TR.pics.set(path, URL.createObjectURL(blob));
  return path;
}
// Pictures no trade has any more. One that can't be deleted is only left behind.
async function photoDrop(paths) {
  for (const path of paths) for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const {sha} = await gh(contentsPath(path, "main"));
      await gh(contentsPath(path), {method: "DELETE", body: {message: "Dashboard: remove a trade's picture", sha, branch: "main"}});
      break;
    } catch (e) { if (e.status !== 409) break; }
  }
}
function photoLoad(root) {
  for (const el of $$("[data-photo]", root)) {
    const path = el.dataset.photo;
    if (TR.pics.has(path)) continue;
    TR.pics.set(path, null);
    gh(contentsPath(path, "main"), {raw: "blob"}).then(b => {
      const url = URL.createObjectURL(new Blob([b], {type: "image/jpeg"}));
      TR.pics.set(path, url);
      for (const x of $$("[data-photo]")) if (x.dataset.photo === path) x.innerHTML = photoImg(path);
    }).catch(() => {
      TR.pics.delete(path);           // tried again the next time it's drawn
      for (const x of $$("[data-photo]")) if (x.dataset.photo === path) x.textContent = "Couldn't load";
    });
  }
}
const photoImg = path => TR.pics.get(path) ? `<img src="${TR.pics.get(path)}" alt="">` : "";
const photoRow = (t, edit) => `${(t.photos || []).map((p, i) => `<div class="tr-photo"><button data-photo="${p}" title="See it bigger" aria-label="Picture ${i + 1}, see it bigger">${photoImg(p)}</button>${
    edit ? `<button class="cc-x" data-photo-out="${i}" title="Remove this picture" aria-label="Remove picture ${i + 1}">${XMARK}</button>` : ""}</div>`).join("")}
  <button class="btn sm" data-photo-add ${TR.adding ? "disabled" : ""}>${TR.adding === t.id ? "Adding…" : "Add picture"}</button>`;
let photoFor = null;          // the trade the file picker is open for
function photoPick(t) { photoFor = t.id; $("#tr-file").value = ""; $("#tr-file").click(); }
$("#tr-file").addEventListener("change", async e => {
  const id = photoFor, files = [...e.target.files], added = [];
  if (!files.length || !id || TR.adding) return;
  const drafting = TR.draft?.id === id;
  TR.adding = id; renderTrades();
  try {
    let bad = null;
    for (const f of files) try { added.push(await photoUpload(id, f)); } catch (err) { bad = err; if (err.status != null) break; }
    if (added.length && drafting) {
      // kept with the draft; saved with the trade, or deleted if it's cancelled
      if (TR.draft?.id === id) {
        TR.draft.photos = [...(TR.draft.photos || []), ...added]; TR.draft.uploaded = [...(TR.draft.uploaded || []), ...added];
        trKeep();
      } else photoDrop(added);
    } else if (added.length) {
      const r = await saveFile("trades.json", text => {
        const list = trParse(text), t = list.find(x => x.id === id);
        if (!t) throw new Error("That trade isn't there any more.");
        t.photos = [...new Set([...(t.photos || []), ...added])];
        return JSON.stringify({trades: list}, null, 2) + "\n";
      }, "Dashboard: a trade's picture").catch(err => { photoDrop(added); throw err; });
      TR.data = trParse(r.text); trRatesOn();
      toast(added.length === 1 ? "Picture added" : `${added.length} pictures added`, "", "good");
    }
    if (bad) throw bad;
  } catch (err) {
    if (err.status !== 401) toast("Couldn't add the picture", err.message, "bad");
  } finally { TR.adding = ""; renderTrades(); }
});
function photoOpen(path) {
  if (!TR.pics.get(path)) return;
  clearTimeout(PH.timer); PH.drag = null; PH.moved = false; photoMove(0);
  $("#ph-img").src = TR.pics.get(path);
  $("#ph").classList.remove("hidden"); $("#ph-close").focus();
}
const photoClose = () => { clearTimeout(PH.timer); $("#ph").classList.add("hidden"); };
// Swiping: the picture follows the finger (or mouse) up and down. Let go far
// enough along, or with a flick, and it slides off the screen; else it goes back.
const PH = {drag: null, moved: false, timer: 0};
function photoMove(y, slide = false) {
  const img = $("#ph-img"), box = $("#ph");
  img.style.transition = slide ? "transform .2s ease-out" : "none";
  box.style.transition = slide ? "background-color .2s ease-out" : "none";
  img.style.transform = y ? `translateY(${y}px)` : "";
  box.style.backgroundColor = y ? `rgba(0,0,0,${(.5 * Math.max(0, 1 - Math.abs(y) / innerHeight)).toFixed(3)})` : "";
}
function photoLetGo(e, cancelled) {
  const d = PH.drag;
  if (!d || e.pointerId !== d.id) return;
  PH.drag = null;
  if (!PH.moved) return;
  const y = d.y - d.from, flick = e.timeStamp - d.t < 100 && Math.abs(d.v) > .5 && Math.sign(d.v) === Math.sign(y);
  if (cancelled || !(Math.abs(y) > innerHeight * .15 || flick)) return photoMove(0, true);
  photoMove(Math.sign(y) * innerHeight, true);
  PH.timer = setTimeout(photoClose, 200);
}
$("#ph").addEventListener("pointerdown", e => {
  if (!e.isPrimary) {                       // a second finger: that's a pinch, not a swipe
    if (PH.drag) { PH.drag = null; photoMove(0, true); }
    return;
  }
  PH.moved = false;
  if (e.button || e.target.closest("button")) return;
  PH.drag = {id: e.pointerId, from: e.clientY, y: e.clientY, t: e.timeStamp, v: 0};
});
$("#ph").addEventListener("pointermove", e => {
  const d = PH.drag;
  if (!d || e.pointerId !== d.id) return;
  if (!e.buttons) return photoLetGo(e, true);     // let go outside the window
  if (e.timeStamp > d.t) d.v = (e.clientY - d.y) / (e.timeStamp - d.t);     // px per ms
  d.y = e.clientY; d.t = e.timeStamp;
  if (Math.abs(d.y - d.from) > 8) PH.moved = true;
  if (PH.moved) photoMove(d.y - d.from);
});
$("#ph").addEventListener("pointerup", e => photoLetGo(e));
$("#ph").addEventListener("pointercancel", e => photoLetGo(e, true));
$("#ph").addEventListener("click", e => { if (!PH.moved || e.target.closest("button")) photoClose(); });     // not the end of a swipe
document.addEventListener("keydown", e => { if (e.key === "Escape") photoClose(); });

// --- the list
function trLine(c, side, cost) {
  const img = c.id ? `<img loading="lazy" src="${tcgImg(c.id)}" alt="">` : `<div class="noimg"></div>`;
  const sub = [c.number, c.set].filter(Boolean).map(esc).join(" · ");
  const bits = side === "gave" ? [`paid ${money(c.paid)}`, `market ${money(c.market)}`]
                               : [`market ${money(c.market)}`, cost != null ? `cost you ${money(cost)}` : ""];
  return `<div class="tr-line">${img}<div><b>${esc(c.name)}</b>${sub ? `<small>${sub}</small>` : ""}<small class="n">${bits.filter(Boolean).join(" · ")}</small></div></div>`;
}
const trCashLine = v => v > 0 ? `<div class="tr-line"><div class="noimg cash">$</div><div><b>${money(v)} cash</b></div></div>` : "";
// the numbers under a trade, and under the one being written
function trNums(t) {
  const x = trCalc(t), miss = (n, what) => n ? `<span class="sub">${plural(n, "card")} with no ${what}</span>` : "";
  const cell = (l, v, sub, tip, cls = "") => `<div class="${cls}" title="${tip}"><span class="l">${l}</span><b>${v}</b>${sub}</div>`;
  return cell("You paid", money(x.paid), miss(x.noPaid, "price paid"), "What the cards you gave had cost you, plus any cash you put in")
    + cell("Gave, at market", money(x.gave), miss(x.noGave, "market price"), "Market value of the cards you gave, plus any cash you put in")
    + (x.pct === 100 ? "" : cell(`Trade value (${x.pct}%)`, money(x.credit), "", `Your cards at the ${x.pct}% of market the vendor gave you, plus any cash you put in`))
    + cell("Got, at market", money(x.got), miss(x.noGot, "market price"), "Market value of the cards you got, plus any cash you got")
    + cell("Difference", signed(x.diff), x.rate == null ? "" : `<span class="sub">you got ${x.rate}% of market</span>`,
      `Market value you got, minus ${x.pct === 100 ? "market value you gave" : "the trade value of what you gave"}`)
    + cell("Profit", signed(x.ahead), "", "Market value you got, minus what you had paid", "show");
}
// the vendor's rate on a saved trade, changed right there
const trRateRow = pct => `<div class="cdb-row" title="The share of market price the vendor took your cards at. Cash counts in full, and what you got is at full market.">
      <span class="hint">Vendor took your cards at</span>
      <div class="seg">${[70, 80, 85, 90, 100].map(p => `<button data-rate="${p}" class="${p === pct ? "active" : ""}">${p === 100 ? "Full market" : p + "%"}</button>`).join("")}</div>
      <label class="suffix">or <input type="number" data-rate-in min="1" max="200" step="1" inputmode="decimal" value="${pct}" style="width:66px" aria-label="Vendor's rate, % of market"> %</label></div>`;
// one side in a few words: "Tornadus, Pecharunt", "Naganadel & Guzzlord GX +5 more"
function trShort(side) {
  const names = side.cards.map(c => c.name.replace(/ \(.*/, "")), some = names.length > 3 ? names.slice(0, 2) : names;
  return [some.join(", ") + (names.length > some.length ? ` +${names.length - some.length} more` : ""), side.cash > 0 ? `${money(side.cash)} cash` : ""].filter(Boolean).join(" + ");
}
// a line for each trade; tapping it opens the rest (TR.open, kept in this browser)
function trRow(t) {
  const x = trCalc(t), open = TR.open.has(t.id);
  const head = `<button class="tr-fold" data-tr-fold aria-expanded="${open}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>
      <b>${esc(trDay(t.date))}</b><span class="what">${esc(trShort(t.gave))} → ${esc(trShort(t.got))}</span>
      <span class="won" title="Profit: market value you got, minus what you had paid">${signed(x.ahead)}</span></button>`;
  if (!open) return `<div class="tr-row" data-tr="${esc(t.id)}">${head}</div>`;
  return `<div class="tr-row open" data-tr="${esc(t.id)}">${head}
    <div class="tr-top"><span class="hint">${esc(t.note || "")}</span><span class="spacer"></span>
      <button class="btn ghost sm" data-tr-edit>Edit</button><button class="btn ghost sm" data-tr-del>Delete</button></div>
    <div class="tr-sides">
      <div><span class="l">You gave</span>${t.gave.cards.map(c => trLine(c, "gave")).join("")}${trCashLine(t.gave.cash)}</div>
      <div><span class="l">You got</span>${t.got.cards.map((c, i) => trLine(c, "got", x.cost[i])).join("")}${trCashLine(t.got.cash)}</div>
    </div>
    <div class="tr-photos">${photoRow(t)}</div>
    ${t.gave.cards.length ? trRateRow(x.pct) : ""}
    <div class="cc-nums tr-nums">${trNums(t)}</div></div>`;
}
function renderTradeStats() {
  const all = TR.data.map(trCalc), sum = (k, L = all) => L.reduce((t, x) => t + x[k], 0);
  const known = all.filter(x => x.ahead != null), even = all.filter(x => x.diff != null), out = all.length - known.length;
  const stat = (label, v, sub, cls = "") => `<div class="cc-stat ${cls}"><div class="l">${label}</div><div class="v">${v}</div><div class="s">${sub}</div></div>`;
  patch($("#tr-stats"), all.length ? [
    stat("Trades", all.length.toLocaleString(), `${plural(TR.data.reduce((t, x) => t + x.gave.cards.length, 0), "card")} given, ${TR.data.reduce((t, x) => t + x.got.cards.length, 0).toLocaleString()} got`),
    stat("You paid", money(sum("paid")), "for what you gave, cash included"),
    stat("Gave, at market", money(sum("gave")), all.some(x => x.pct !== 100) ? `trade value ${money(sum("credit"))}` : "when you traded"),
    stat("Got, at market", money(sum("got")), "when you traded"),
    stat("Profit", known.length ? signed(sum("ahead", known)) : "—",
      [even.length ? `against trade value ${signed(sum("diff", even))}` : "", out ? `${plural(out, "trade")} left out: a price is missing` : ""].filter(Boolean).join(" · ") || "got at market, minus what you paid", "show"),
  ].join("") : "");
}
function renderTrades() {
  $("#tr-new").classList.toggle("hidden", !!TR.draft);
  renderDraft();
  if (!TR.data) {
    patch($("#tr-list"), TR.error ? `<div class="empty">Couldn't load your trades: ${esc(TR.error)}</div>` : `<div class="empty"><div class="muted">Loading…</div></div>`);
    return;
  }
  renderTradeStats();
  $("#tr-all").classList.toggle("hidden", TR.data.length < 2);
  $("#tr-all").textContent = TR.data.every(t => TR.open.has(t.id)) ? "Collapse all" : "Expand all";
  patch($("#tr-list"), TR.data.filter(t => t.id !== TR.draft?.id).map(trRow).join("") ||
    (TR.draft ? "" : `<div class="empty"><div>No trades yet.<br><span class="muted">New trade: pick what you gave from Card Counter, then what you got.</span></div></div>`));
  photoLoad($("#tr-list"));
}

// --- writing one
const trKeep = () => store.set("tradeDraft", TR.draft);
function renderDraft() {
  const d = TR.draft;
  $("#tr-edit").classList.toggle("hidden", !d);
  if (!d) return;
  renderDraftPhotos();
  // something finished loading while you're in it: leave the boxes alone
  if ($("#tr-edit").contains(document.activeElement)) {
    if (document.activeElement.id === "tr-gave-search") trFind("gave");
    return renderDraftSums();
  }
  $("#tr-date").value = d.date; $("#tr-note").value = d.note || "";
  for (const s of SIDES) { $(`#tr-${s}-cash`).value = d[s].cash || ""; renderDraftCards(s); }
  renderDraftSums();
}
function renderDraftPhotos() { patch($("#tr-photos"), photoRow(TR.draft, true)); photoLoad($("#tr-photos")); }
function renderDraftCards(side) {
  const box = (i, k, v, label) => `<label class="cc-paid">${label}<i><span>$</span><input type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00" value="${v ?? ""}" data-i="${i}" data-k="${k}"></i></label>`;
  $(`#tr-${side}-cards`).innerHTML = TR.draft[side].cards.map((c, i) => `<div class="tr-line">
    ${c.id ? `<img loading="lazy" src="${tcgImg(c.id)}" alt="">` : `<div class="noimg"></div>`}
    <div><b>${esc(c.name)}</b><small>${[c.number, c.set, c.from ? "from Card Counter" : ""].filter(Boolean).map(esc).join(" · ")}</small>
      <div class="cc-edit">${side === "gave" ? box(i, "paid", c.paid, "Paid") : ""}${box(i, "market", c.market, "Market")}</div></div>
    <button class="cc-x" data-tr-out="${i}" title="Take it out of the trade" aria-label="Take ${esc(c.name)} out of the trade">${XMARK}</button></div>`).join("");
}
// a draft as it'd be saved
function trFinal() {
  const {editing, uploaded, ...t} = TR.draft, cost = trCalc(t).cost;
  return {...t, date: t.date || trToday(), note: (t.note || "").trim(),
    got: {...t.got, cards: t.got.cards.map((c, i) => ({...c, copy: cost[i]}))}};
}
const trOld = () => TR.data?.find(t => t.id === TR.draft?.id) || null;
function renderDraftSums() {
  const d = TR.draft, ready = trHas(d.gave) && trHas(d.got);
  $("#tr-nums").innerHTML = trNums(d);
  const pct = d.pct ?? 100;
  for (const b of $$("#tr-pcts button")) b.classList.toggle("active", +b.dataset.pct === pct);
  if (document.activeElement !== $("#tr-pct")) $("#tr-pct").value = pct;
  const would = trChange(trOld(), {...trFinal(), counter: true}), any = trOps({...d, counter: true}).length > 0;
  $("#tr-counter-l").classList.toggle("hidden", !any);
  $("#tr-counter").checked = d.counter;
  $("#tr-counter-t").textContent = "Update Card Counter" + (would.length ? `: ${trChangeText(would)}` : "");
  const b = $("#tr-save");
  b.disabled = !ready || TR.saving || TR.adding === d.id || !TR.data || !CC.data;
  b.textContent = TR.saving ? "Saving…" : "Save trade";
  b.title = ready ? "" : "Put a card or cash on both sides first";
}
const trChanged = side => { trKeep(); if (side) renderDraftCards(side); renderDraftSums(); };
// pictures added to a draft that's thrown away go with it
const trDropDraft = () => { if (TR.draft?.uploaded) photoDrop(TR.draft.uploaded); };
function trOpen(t) {
  trDropDraft();
  TR.draft = t ? JSON.parse(JSON.stringify(t))
    : {id: Date.now().toString(36), date: trToday(), note: "", counter: true, pct: store.get("tradePct", 80), gave: {cards: [], cash: 0}, got: {cards: [], cash: 0}};
  trKeep(); renderTrades();
  $("#tr-edit").scrollIntoView({block: "nearest"});
}
function trClose() { trDropDraft(); TR.draft = null; trKeep(); renderTrades(); }
async function trWrite(id, t, message) {
  const r = await saveFile("trades.json", text => {
    const list = trParse(text).filter(x => x.id !== id);
    if (t) list.push(t);
    list.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    return JSON.stringify({trades: list}, null, 2) + "\n";
  }, `Dashboard: ${message}`);
  TR.data = trParse(r.text);
  trRatesOn();
}
// A new rate on a saved trade shows right away, then saves. Only the rate is
// written. TR.rates: picked but not saved yet, by trade id; TR.was: what those
// were, to go back to if saving fails.
const trRatesOn = (m = TR.rates) => { for (const t of TR.data || []) if (m.has(t.id)) t.pct = m.get(t.id); };
async function trRate(t, n) {
  if (!(n >= 1 && n <= 200)) { $("#tr-list")._html = null; return renderTrades(); }     // puts the old number back
  if (n === t.pct) return;
  if (!TR.was.has(t.id)) TR.was.set(t.id, t.pct);
  TR.rates.set(t.id, n); trRatesOn(); renderTrades();
  if (TR.rating) return;                      // the save that's going picks it up
  TR.rating = true;
  try {
    while (TR.rates.size) {
      const now = new Map(TR.rates);
      const r = await saveFile("trades.json", text => {
        const list = trParse(text);
        for (const x of list) if (now.has(x.id)) x.pct = now.get(x.id);
        return JSON.stringify({trades: list}, null, 2) + "\n";
      }, "Dashboard: a trade's rate");
      for (const [id, v] of now) { if (TR.rates.get(id) === v) TR.rates.delete(id); TR.was.set(id, v); }
      TR.data = trParse(r.text); trRatesOn();
    }
  } catch (e) {
    trRatesOn(TR.was); TR.rates.clear();
    if (e.status !== 401) toast("Couldn't save the rate", e.message, "bad");
  } finally {
    TR.was.clear(); TR.rating = false;
    renderTrades();
  }
}
async function trSave() {
  if (TR.saving || !TR.draft || TR.adding === TR.draft.id || !TR.data || !CC.data) return;
  const old = trOld(), t = trFinal(), ops = trChange(old, t);
  const gone = [...new Set([...(old?.photos || []), ...(TR.draft.uploaded || [])])].filter(p => !t.photos?.includes(p));
  TR.saving = true; renderDraftSums();
  try {
    await trWrite(t.id, t, old ? "edit a trade" : "add a trade");
    TR.draft = null; trKeep();
    trApply(ops);
    photoDrop(gone);
    toast("Trade saved", ops.length ? `Card Counter: ${trChangeText(ops, true)}` : "", "good");
  } catch (e) {
    if (e.status !== 401) toast("Couldn't save the trade", e.message, "bad");
  } finally {
    TR.saving = false;
    renderTrades();
  }
}
async function trDelete(t) {
  if (!confirm(`Delete the trade from ${trDay(t.date)}?`)) return;
  if (trOps(t).length && !CC.data) return toast("Couldn't load Card Counter", CC.error || "Try again in a moment.", "bad");
  const undo = trChange(t, null), back = undo.length > 0 && confirm(`Undo what it did to Card Counter too (${trChangeText(undo)})?\n\nCancel leaves Card Counter as it is.`);
  try {
    await trWrite(t.id, null, "delete a trade");
    if (back) trApply(undo);
    photoDrop(t.photos || []);
    toast("Trade deleted", back ? `Card Counter: ${trChangeText(undo, true)}` : "");
  } catch (e) { if (e.status !== 401) toast("Couldn't delete the trade", e.message, "bad"); }
  renderTrades();
}

// --- picking cards: your Card Counter copies first, then every card there is
function trCopies() {
  const pool = (CC.data?.cards || []).flatMap(o => o.copies.map(price => ({key: o.key, price})));
  const old = trOld();
  if (old?.counter) for (const c of old.gave.cards) if (c.from) pool.push({key: c.key, price: c.copy ?? null});
  for (const c of TR.draft.gave.cards) if (c.from) {
    const i = pool.findIndex(p => p.key === c.key && p.price === (c.copy ?? null));
    if (i >= 0) pool.splice(i, 1);
  }
  return pool.map(p => {
    const c = ccCard({key: p.key});
    return {name: c.name, number: c.number, set: etbSet(c, c.set), key: c.key, id: c.id, market: c.market, paid: p.price, copy: p.price, from: true};
  });
}
async function trCatalog() {
  if (TR.all) return TR.all;
  await catalogReady();
  const sets = await loadAllSets();
  const all = sets.filter(Boolean).flatMap(d => d.cards.map(c => {
    const set = isEtb(c.key) ? etbSet(c, d.name) : d.name;
    return {c, set, n: foldName(c.name), t: foldName([c.name, c.number, set, d.name].join(" "))};
  }));
  if (sets.length && sets.every(Boolean)) TR.all = all;      // else try the missing ones again next time
  else CAT.all = null;
  return all;
}
// names starting with what was typed first, then the most valuable
function trMatches(all, words) {
  const rank = x => x.n.startsWith(words[0]) ? 0 : 1;
  return all.filter(x => words.every(w => x.t.includes(w))).sort((a, b) => rank(a) - rank(b) || (b.c.market ?? -1) - (a.c.market ?? -1)).slice(0, 60)
    .map(({c, set}) => ({name: c.name, number: c.number || "", set, key: c.key, id: c.id, market: num(c.market), paid: null}));
}
const trHits = (hits, idx, custom) => hits.map((c, i) => c.custom
  ? `<div class="cc-hit ${i === idx ? "on" : ""}" data-pick="${i}"><span class="t"><b>Add “${esc(c.name)}”</b><small>something else: ${custom}</small></span></div>`
  : `<div class="cc-hit ${i === idx ? "on" : ""}" data-pick="${i}"><img loading="lazy" src="${tcgImg(c.id)}" alt="">
      <span class="t"><b>${esc(c.name)}</b><small>${[c.number, c.set].filter(Boolean).map(esc).join(" · ")}</small></span>
      ${c.from ? `<span class="tag">yours · paid ${money(c.paid)}</span>` : ""}<span class="mk">${money(c.market)}</span></div>`).join("");
async function trFind(side) {
  const F = TR.find[side], el = $(`#tr-${side}-search`), typed = el.value.trim(), q = foldName(typed), words = q.split(/\s+/).filter(Boolean);
  const has = t => words.every(w => t.includes(w));
  const own = side === "gave" ? trCopies().filter(c => has(foldName([c.name, c.number, c.set].join(" ")))) : [];
  const custom = typed ? [{name: typed, custom: true}] : [];
  F.idx = 0; F.hits = [...own, ...custom]; F.busy = typed.length >= 2 && !TR.all;
  if (typed.length >= 2) {
    if (F.busy) { trSuggest(side); }
    const all = await trCatalog();
    if (el.value.trim() !== typed || !TR.draft) return;      // typed on meanwhile
    F.hits = [...own, ...trMatches(all, words), ...custom]; F.busy = false;
  }
  trSuggest(side);
}
function trSuggest(side) {
  const F = TR.find[side], box = $(`#tr-${side}-suggest`);
  if (document.activeElement !== $(`#tr-${side}-search`)) return box.classList.add("hidden");     // left meanwhile
  const note = t => `<div class="muted" style="cursor:default">${t}</div>`;
  box.innerHTML = trHits(F.hits, F.idx, "put in its price yourself")
    + (F.busy ? note("Loading every card…") : "")
    || note(side === "gave" ? (CC.data ? "Nothing in Card Counter. Type to search every card." : "Loading Card Counter…") : "Type a card's name or number");
  box.classList.remove("hidden");
  $(".cc-hit.on", box)?.scrollIntoView({block: "nearest"});
}
function trPick(side, i) {
  const hit = TR.find[side].hits[i];
  if (!hit || !TR.draft) return;
  const {custom, ...c} = hit;
  TR.draft[side].cards.push(custom ? {name: c.name, number: "", set: "", key: "", id: null, market: null, paid: null} : c);
  $(`#tr-${side}-search`).value = ""; $(`#tr-${side}-suggest`).classList.add("hidden"); TR.find[side].hits = [];
  trChanged(side);
  // straight to the price that's missing, if one is
  const empty = $$(`#tr-${side}-cards .tr-line:last-child input`).find(el => el.value === "");
  if (empty) empty.focus(); else $(`#tr-${side}-search`).blur();
}
for (const side of SIDES) {
  const search = $(`#tr-${side}-search`), box = $(`#tr-${side}-suggest`), cards = $(`#tr-${side}-cards`), F = TR.find[side];
  let timer = null;
  search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => trFind(side), 200); });
  search.addEventListener("focus", () => trFind(side));
  search.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== search) box.classList.add("hidden"); }, 150));
  search.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") { F.idx = Math.min(F.hits.length - 1, F.idx + 1); trSuggest(side); e.preventDefault(); }
    else if (e.key === "ArrowUp") { F.idx = Math.max(0, F.idx - 1); trSuggest(side); e.preventDefault(); }
    else if (e.key === "Enter") { if (!F.busy) trPick(side, F.idx); e.preventDefault(); }
    else if (e.key === "Escape") box.classList.add("hidden");
  });
  box.addEventListener("mousedown", e => { const d = e.target.closest("[data-pick]"); e.preventDefault(); if (d) trPick(side, +d.dataset.pick); });
  const price = v => { const n = parseFloat(v); return v.trim() === "" ? null : n >= 0 ? cents(n) : undefined; };
  cards.addEventListener("input", e => {
    const c = TR.draft?.[side].cards[+e.target.dataset.i], v = price(e.target.value);
    if (!c || v === undefined) return;
    c[e.target.dataset.k] = v; trChanged();
  });
  cards.addEventListener("keydown", e => { if (e.key === "Enter") e.target.blur?.(); });
  cards.addEventListener("click", e => {
    const b = e.target.closest("[data-tr-out]");
    if (b) { TR.draft[side].cards.splice(+b.dataset.trOut, 1); trChanged(side); }
  });
  $(`#tr-${side}-cash`).addEventListener("input", e => {
    const v = price(e.target.value);
    if (v !== undefined && TR.draft) { TR.draft[side].cash = v || 0; trChanged(); }
  });
}
$("#tr-date").addEventListener("change", e => { if (TR.draft && e.target.value) { TR.draft.date = e.target.value; trKeep(); } });
$("#tr-note").addEventListener("input", e => { if (TR.draft) { TR.draft.note = e.target.value; trKeep(); } });
// the vendor's rate; the next trade starts at the last one picked
function trSetPct(n) {
  if (!TR.draft || !(n >= 1 && n <= 200)) return;
  TR.draft.pct = n; store.set("tradePct", n); trChanged();
}
$("#tr-pcts").addEventListener("click", e => { const b = e.target.closest("[data-pct]"); if (b) { trSetPct(+b.dataset.pct); $("#tr-pct").value = b.dataset.pct; } });
$("#tr-pct").addEventListener("input", e => trSetPct(parseFloat(e.target.value)));
$("#tr-pct").addEventListener("change", e => { e.target.value = TR.draft?.pct ?? 100; });
$("#tr-counter").addEventListener("change", e => { TR.draft.counter = e.target.checked; trChanged(); });
$("#tr-new").onclick = () => trOpen(null);
$("#tr-save").onclick = trSave;
$("#tr-cancel").onclick = () => {
  const d = TR.draft;
  if ((trOld() || trHas(d.gave) || trHas(d.got) || d.photos?.length) && !confirm(trOld() ? "Leave this trade as it was?" : "Throw this trade away?")) return;
  trClose();
};
$("#tr-photos").addEventListener("click", e => {
  const out = e.target.closest("[data-photo-out]"), pic = e.target.closest("[data-photo]");
  if (out) { TR.draft.photos.splice(+out.dataset.photoOut, 1); trKeep(); renderDraftPhotos(); }
  else if (pic) photoOpen(pic.dataset.photo);
  else if (e.target.closest("[data-photo-add]")) photoPick(TR.draft);
});
const trFolds = () => { store.set("tradeOpen", [...TR.open]); renderTrades(); };
$("#tr-all").onclick = () => {
  const all = (TR.data || []).map(t => t.id);
  TR.open = new Set(all.every(id => TR.open.has(id)) ? [] : all);
  trFolds();
};
$("#tr-list").addEventListener("click", e => {
  const t = TR.data?.find(x => x.id === e.target.closest("[data-tr]")?.dataset.tr);
  if (!t) return;
  if (e.target.closest("[data-tr-fold]")) {
    if (!TR.open.delete(t.id)) TR.open.add(t.id);
    trFolds();
    return $$("#tr-list [data-tr]").find(r => r.dataset.tr === t.id)?.querySelector("[data-tr-fold]").focus({preventScroll: true});
  }
  if (e.target.closest("[data-tr-edit]")) {
    if (TR.draft && !confirm("Throw away the trade you're writing?")) return;
    trOpen(t);
  } else if (e.target.closest("[data-tr-del]")) trDelete(t);
  else if (e.target.closest("[data-photo]")) photoOpen(e.target.closest("[data-photo]").dataset.photo);
  else if (e.target.closest("[data-photo-add]")) photoPick(t);
  else if (e.target.closest("[data-rate]")) trRate(t, +e.target.closest("[data-rate]").dataset.rate);
});
$("#tr-list").addEventListener("change", e => {
  const t = TR.data?.find(x => x.id === e.target.closest("[data-tr]")?.dataset.tr);
  if (t && e.target.matches("[data-rate-in]")) trRate(t, parseFloat(e.target.value));
});
$("#tr-list").addEventListener("keydown", e => { if (e.key === "Enter" && e.target.matches("[data-rate-in]")) e.target.blur(); });

/* =============================================================== PURCHASES */
// What you bought, in purchases.json on main, newest first:
//   {"purchases": [{"id", "date": "2026-12-22", "where", "note", "extra": 4.5, "counter": true,
//                   "cards": [{"name", "number", "set", "key", "id", "market", "paid", "copy"}],
//                   "ship": true, "carrier": "", "tracking": "", "steps": {"ordered": "2026-12-22", "shipped": …}}]}
// "extra": shipping and tax for the whole order, split over its cards by price.
// "ship": false = you had it right away. "steps": the day it got to each step; the
// last one there is where it is now. "carrier": "" = told from the number.
// "counter": the ETB promos went into Card Counter, "copy" being the price there.
// Ones ebay_purchases.py brought in have "ebay": the order's id, a card's "title":
// its listing's, and "item": the listing's number, and "about": delivered by about then, for mail eBay can't follow.
// Beside "purchases": "skip", orders deleted here so they don't come back, and
// "import_error" when eBay has to be signed in to again.
const PU = {importError: "", data: null, error: "", loading: null, draft: store.get("puDraft", null), filled: null, saving: false, busy: 0, chain: Promise.resolve(),
            open: new Set(store.get("puOpen", [])), shut: new Set(store.get("puShut", [])), by: store.get("puBy", "set"), set: "", stage: "", hits: [], idx: 0, finding: false};
const STEPS = [["ordered", "Ordered"], ["shipped", "Shipped"], ["transit", "In transit"], ["out", "Out for delivery"], ["delivered", "Delivered"]];
const NO_SET = "No set";
const puSetOf = c => c.set || NO_SET;
// the heading a card goes under: the stamped ETB promos together, the two Black
// & White sets with the promos that go with them, other promos, the rest by set
const PU_BW_PROMO = /^(thundurus-209|tornadus-210|gothitelle-211|reuniclus-212)-promo$/;
const PU_STAMPED = "Stamped promos", PU_BW = "Black Bolt / White Flare", PU_PROMOS = "Other promos";
const puGroupOf = c => isEtb(c.key || "") ? PU_STAMPED : PU_BW_PROMO.test(c.key || "") || /^(black bolt|white flare)$/i.test(c.set || "") ? PU_BW : /\bpromos?\b/i.test(c.set || "") ? PU_PROMOS : puSetOf(c);
// what's picked in the set box is a heading, or one of the sets under it
const puIn = c => !PU.set || puGroupOf(c) === PU.set || puSetOf(c) === PU.set;
const puStage = p => !p.ship ? "delivered" : STEPS.reduce((s, [k]) => p.steps[k] ? k : s, "ordered");
const puDay = iso => new Date(iso + "T12:00:00").toLocaleDateString([], {month: "short", day: "numeric"});

// --- who has the package, told from how its number looks
const trackClean = t => String(t || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const CARRIERS = {
  USPS: n => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`,
  UPS: n => `https://www.ups.com/track?tracknum=${n}`,
  FedEx: n => `https://www.fedex.com/fedextrack/?trknbr=${n}`,
  DHL: n => `https://www.dhl.com/en/express/tracking.html?AWB=${n}`,
  eBay: () => "https://www.ebay.com/mye/myebay/purchase",       // Standard Envelope: only shown there
  Amazon: () => "https://www.amazon.com/gp/css/order-history",
  Other: n => `https://t.17track.net/en#nums=${n}`,             // looks through every carrier
};
function carrierOf(n) {
  if (/^1Z[A-Z0-9]{16}$/.test(n)) return "UPS";
  if (/^ESUS\d+$/.test(n)) return "eBay";
  if (/^TBA\d+$/.test(n)) return "Amazon";
  if (/^(420\d{5}(\d{4})?)?9[1-5]\d{18,20}$/.test(n) || /^[A-Z]{2}\d{9}US$/.test(n) || /^82\d{8}$/.test(n)) return "USPS";
  if (/^(\d{12}|\d{15}|96\d{20})$/.test(n)) return "FedEx";
  if (/^\d{10}$/.test(n)) return "DHL";
  return "Other";
}
function puTrack(p) {
  if (!p.tracking) return null;
  const who = CARRIERS[p.carrier] ? p.carrier : carrierOf(p.tracking);
  return {who, url: CARRIERS[who](p.tracking), text: who === "Other" ? "Track it on 17TRACK" : who === "eBay" || who === "Amazon" ? `See it in your ${who} orders` : `Track it on ${who}`};
}

// What each card came to with its share of the shipping and tax, and the total.
function puCalc(p) {
  const base = trSum(p.cards, "paid"), n = p.cards.length;
  let left = p.extra || 0;
  const cost = p.cards.map((c, i) => {
    const part = i === n - 1 ? cents(left) : cents((p.extra || 0) * (base ? (c.paid ?? 0) / base : 1 / n));
    left -= part;
    return cents((c.paid ?? 0) + part);
  });
  return {cost, total: cents(base + (p.extra || 0)), missing: p.cards.filter(c => c.paid == null).length};
}
function puClean(d) {
  const steps = {}, day = v => /^\d{4}-\d\d-\d\d$/.test(v || "");
  for (const [k] of STEPS) if (day(d.steps?.[k])) steps[k] = d.steps[k];
  const date = day(d.date) ? d.date : trToday();
  return {...d, date, ship: d.ship !== false, extra: num(d.extra) || 0, tracking: trackClean(d.tracking), carrier: d.carrier || "",
    steps: {...steps, ordered: steps.ordered || date}, cards: (Array.isArray(d.cards) ? d.cards : []).filter(c => c && c.name)};
}
const puParse = text => ((text ? JSON.parse(text).purchases : null) || []).filter(p => p && p.id).map(puClean);
const puTake = text => { PU.importError = (text && JSON.parse(text).import_error) || ""; return puParse(text); };
// the file with one purchase changed; the rest of what's in it stays
function puText(text, id, change) {
  const d = text ? JSON.parse(text) : {}, list = puParse(text), old = list.find(p => p.id === id), purchases = puApply(list, id, change);
  if (old?.ebay && !purchases.some(p => p.id === id)) d.skip = [...new Set([...(d.skip || []), old.ebay])];
  return JSON.stringify({...d, purchases}, null, 2) + "\n";
}
async function loadPurchases() {
  if (PU.data) return PU.data;
  if (!PU.loading) PU.loading = (async () => {
    try {
      PU.data = puTake(await getRaw("purchases.json", "main").catch(e => { if (e.status === 404) return ""; throw e; }));
      PU.error = "";
    } catch (e) { PU.error = e.message; }
    finally { PU.loading = null; }
    if (S.view === "purchases") renderPurchases();
    return PU.data;
  })();
  return PU.loading;
}
// change(purchase or undefined) gives the new version of it, or null to delete it
function puApply(list, id, change) {
  const next = change(list.find(p => p.id === id)), out = list.filter(p => p.id !== id);
  if (next) out.push(next);
  return out.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
}
// one save after another, each on top of what's on GitHub by then
async function puWrite(id, change, message) {
  PU.busy++;
  const job = PU.chain.then(() => saveFile("purchases.json", text => puText(text, id, change), `Dashboard: ${message}`));
  PU.chain = job.catch(() => {});
  try {
    const r = await job;
    if (PU.busy === 1) PU.data = puTake(r.text);
  } finally { PU.busy--; }
}
// a small change on a saved purchase: shown right away, saved behind it
async function puTweak(id, change, message) {
  const safe = p => p ? change(p) : null;
  PU.data = puApply(PU.data, id, safe);
  renderPurchases(true);
  try { await puWrite(id, safe, message); }
  catch (e) {
    if (e.status !== 401) toast("Couldn't save that", e.message, "bad");
    PU.data = null; await loadPurchases();           // back to what's really saved
  }
  if (S.view === "purchases") renderPurchases();
}
// moved to a step: the ones after it are undone
function puToStep(p, step, day) {
  const at = STEPS.findIndex(([k]) => k === step), steps = {};
  STEPS.forEach(([k], i) => { if (i < at && p.steps[k]) steps[k] = p.steps[k]; });
  steps[step] = step === "ordered" ? p.steps.ordered : p.steps[step] || day;
  return {...p, about: undefined, steps: {ordered: p.steps.ordered, ...steps}};
}
function puTracked(p, number, day) {
  const next = {...p, tracking: number, carrier: ""};
  return number && puStage(p) === "ordered" ? puToStep(next, "shipped", day) : next;
}

// --- the list
const puSteps = p => {
  const at = STEPS.findIndex(([k]) => k === puStage(p));
  return `<div class="pu-steps">${STEPS.map(([k, label], i) => `<button data-step="${k}" class="${i < at ? "done" : i === at ? "done now" : ""}" ${i === at ? 'aria-current="step"' : ""} title="${i === at ? "It's here now" : `Set it to ${label}`}">
    <i></i><b>${label}</b><small>${p.steps[k] && i <= at ? (k === "delivered" && p.about ? "by about " : "") + esc(puDay(p.steps[k])) : ""}</small></button>`).join("")}</div>`;
};
function puTrackRow(p) {
  const t = puTrack(p);
  return t ? `<div class="cdb-row"><span class="hint">${t.who === "Other" ? "Tracking" : esc(t.who)}</span><span class="pu-num">${esc(p.tracking)}</span>
      <a class="btn sm" href="${esc(t.url)}" target="_blank" rel="noopener noreferrer">${esc(t.text)} ↗</a><button class="btn ghost sm" data-pu-copy>Copy number</button></div>`
    : puStage(p) === "delivered" ? "" : `<div class="cdb-row"><input type="text" data-pu-track placeholder="Paste the tracking number…" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="60" aria-label="Tracking number" style="flex:0 1 320px"></div>`;
}
// group: the set heading it's under, where it shows that heading's cards of the order
function puRow(p, group) {
  const x = puCalc(p), open = PU.open.has(p.id), stage = puStage(p), mine = c => puIn(c) && (!group || puGroupOf(c) === group);
  const names = p.cards.filter(mine).map(c => c.name.replace(/ \(.*/, "")), some = names.length > 3 ? names.slice(0, 2) : names;
  const share = puShare(p, mine), label = STEPS.find(([k]) => k === stage)[1];
  const head = `<button class="tr-fold" data-pu-fold aria-expanded="${open}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>
      <b>${esc(trDay(p.date))}</b><span class="what">${esc(some.join(", ") + (names.length > some.length ? ` +${names.length - some.length} more` : ""))}${stage === "delivered" ? "" : ` <span class="tag warn">${label}</span>`}${share === x.total ? "" : ` <small>part of a ${money(x.total)} order</small>`}</span>
      <span class="won" title="${share === x.total ? "What it cost, shipping and tax included" : "This set's part of the order, shipping and tax included"}">${money(share)}</span></button>`;
  if (!open) return `<div class="tr-row" data-pu="${esc(p.id)}">${head}</div>`;
  const line = (c, i) => `<div class="tr-line">${c.id ? `<img loading="lazy" src="${tcgImg(c.id)}" alt="">` : `<div class="noimg"></div>`}<div><b${c.title ? ` title="${esc(c.title)}"` : ""}>${esc(c.name)}</b>
      <small>${[c.number, c.set].filter(Boolean).map(esc).join(" · ")}</small>
      <small class="n">paid ${money(c.paid)}${p.extra && c.paid != null ? ` · ${money(x.cost[i])} with shipping and tax` : ""}${c.market != null ? ` · market ${money(c.market)}` : ""}</small></div></div>`;
  return `<div class="tr-row open" data-pu="${esc(p.id)}">${head}
    <div class="tr-top"><span class="hint">${[p.where, p.note].filter(Boolean).map(esc).join(" · ")}</span><span class="spacer"></span>
      <button class="btn ghost sm" data-pu-edit>Edit</button><button class="btn ghost sm" data-pu-del>Delete</button></div>
    ${p.ship ? puSteps(p) + puTrackRow(p) : ""}
    <div class="pu-items">${p.cards.map(line).join("")}</div>
    <div class="hint">${p.extra ? `Cards ${money(x.total - p.extra)} + shipping and tax ${money(p.extra)} = ` : "Total "}<b>${money(x.total)}</b>${x.missing ? ` · ${plural(x.missing, "item")} with no price` : ""}</div></div>`;
}
// what a purchase's cards that count came to: all of them, or the picked set's
function puShare(p, counts = puIn) {
  const x = puCalc(p);
  return p.cards.every(counts) ? x.total : cents(p.cards.reduce((t, c, i) => t + (counts(c) ? x.cost[i] : 0), 0));
}
// the purchases under a heading for each month, newest first, or for each set,
// the one you spent the most on first
const puMonth = ym => new Date(ym + "-15T12:00:00").toLocaleDateString([], {month: "long", year: "numeric"});
function puGroups(list, by = "set") {
  const groups = new Map();
  for (const p of list) {
    const cost = puCalc(p).cost, here = new Set();
    p.cards.forEach((c, i) => {
      if (!puIn(c)) return;
      const name = by === "month" ? p.date.slice(0, 7) : puGroupOf(c), g = groups.get(name) || {name, n: 0, sum: 0, rows: []};
      g.n++; g.sum += cost[i];
      if (!here.has(name)) { here.add(name); g.rows.push(p); }
      groups.set(name, g);
    });
  }
  if (by === "month") return [...groups.values()].sort((a, b) => b.name.localeCompare(a.name));
  return [...groups.values()].sort((a, b) => (a.name === NO_SET) - (b.name === NO_SET) || b.sum - a.sum);
}
function puGroup(g, by) {
  const shut = PU.shut.has(g.name);
  return `<section class="pu-group${shut ? "" : " open"}" data-group="${esc(g.name)}"><h3><button class="tr-fold" data-pu-group aria-expanded="${!shut}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>
      <b>${esc(by === "month" ? puMonth(g.name) : g.name)}</b><span class="what">${plural(g.n, "item")}</span><span class="won">${money(g.sum)}</span></button></h3>
    ${shut ? "" : g.rows.map(p => puRow(p, by === "set" ? g.name : "")).join("")}</section>`;
}
const puOnWay = p => puStage(p) !== "delivered";
function renderPurchases(force) {
  const d = PU.draft;
  $("#pu-new").classList.toggle("hidden", !!d);
  $("#pu-edit").classList.toggle("hidden", !d);
  if (d && PU.filled !== d) puFill();
  else if (d) puSums();
  if (!PU.data) {
    patch($("#pu-list"), PU.error ? `<div class="empty">Couldn't load your purchases: ${esc(PU.error)}</div>` : `<div class="empty"><div class="muted">Loading…</div></div>`);
    return;
  }
  // every heading, with what you've spent on it, and the sets it's made of when there are two
  const sets = new Map(), add = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
  for (const p of PU.data) { const x = puCalc(p); p.cards.forEach((c, i) => {
    const g = sets.get(puGroupOf(c)) || {sum: 0, sets: new Map()};
    g.sum += x.cost[i]; add(g.sets, puSetOf(c), x.cost[i]); sets.set(puGroupOf(c), g);
  }); }
  if (PU.set && !PU.data.some(p => p.cards.some(puIn))) PU.set = "";
  const option = (name, sum, pad = "") => `<option value="${esc(name)}">${pad}${esc(name)} (${money(sum)})</option>`, az = m => [...m].sort((a, b) => a[0].localeCompare(b[0]));
  patch($("#pu-set"), `<option value="">All sets</option>` + az(sets).map(([name, g]) => option(name, g.sum)
    + (name === PU_BW && g.sets.size > 1 ? az(g.sets).map(([n, v]) => option(n, v, "\u00a0\u00a0\u00a0")).join("") : "")).join(""));
  $("#pu-set").value = PU.set;
  const inSet = PU.data.filter(p => p.cards.some(puIn) || !p.cards.length), way = inSet.filter(puOnWay);
  for (const b of $$("#pu-by button")) b.classList.toggle("active", b.dataset.by === PU.by);
  for (const b of $$("#pu-stage button")) b.classList.toggle("active", b.dataset.stage === PU.stage);
  $("#pu-way").textContent = way.length ? ` (${way.length})` : "";
  $("#pu-tools").classList.toggle("hidden", !PU.data.length);
  $("#pu-import").classList.toggle("hidden", !PU.importError);
  const list = inSet.filter(p => !PU.stage || puOnWay(p) === (PU.stage === "way"));

  const sum = L => cents(L.reduce((t, p) => t + puShare(p), 0)), items = L => L.reduce((t, p) => t + p.cards.filter(puIn).length, 0);
  const n = items(list), total = sum(list), month = trToday().slice(0, 7), now = list.filter(p => p.date.startsWith(month));
  const noPrice = list.reduce((t, p) => t + p.cards.filter(c => c.paid == null && puIn(c)).length, 0);
  const stat = (label, v, sub, cls = "") => `<div class="cc-stat ${cls}"><div class="l">${label}</div><div class="v">${v}</div><div class="s">${sub}</div></div>`;
  patch($("#pu-stats"), PU.data.length ? [
    stat("Total spent", money(total), noPrice ? `${plural(noPrice, "item")} with no price` : PU.set ? `on ${esc(PU.set)}, shipping and tax included` : "shipping and tax included", "show"),
    stat("Bought", n.toLocaleString(), `${plural(list.length, "purchase")}${n > noPrice ? ` · ${money(total / (n - noPrice))} each on average` : ""}`),
    stat("This month", money(sum(now)), plural(now.length, "purchase")),
    stat("On the way", way.length.toLocaleString(), way.length ? `${money(sum(way))} worth` : "nothing being shipped"),
  ].join("") : "");
  if (!force && document.activeElement?.matches("#pu-list input")) return;       // typing a number in
  const rows = list.filter(p => p.id !== d?.id);
  patch($("#pu-list"), (PU.by === "date" ? rows.map(p => puRow(p)) : puGroups(rows, PU.by).map(g => puGroup(g, PU.by))).join("") ||
    (d ? "" : `<div class="empty"><div>${PU.data.length ? "Nothing here with these filters." : `No purchases yet.<br><span class="muted">Add purchase: pick the cards you bought, then what you paid.</span>`}</div></div>`));
}

// --- writing one
const puKeep = () => store.set("puDraft", PU.draft);
const puOld = () => PU.data?.find(p => p.id === PU.draft?.id) || null;
function puFill() {
  const d = PU.draft;
  PU.filled = d;
  $("#pu-date").value = d.date; $("#pu-where").value = d.where || ""; $("#pu-note").value = d.note || "";
  $("#pu-extra").value = d.extra || ""; $("#pu-track").value = d.tracking || ""; $("#pu-carrier").value = d.carrier || "";
  puCards(); puSums();
}
function puCards() {
  $("#pu-cards").innerHTML = PU.draft.cards.map((c, i) => `<div class="tr-line">
    ${c.id ? `<img loading="lazy" src="${tcgImg(c.id)}" alt="">` : `<div class="noimg"></div>`}
    <div><b>${esc(c.name)}</b>${c.key ? `<small>${[c.number, c.set, c.market != null ? `market ${money(c.market)}` : ""].filter(Boolean).map(esc).join(" · ")}</small>` : ""}
      <div class="cc-edit"><label class="cc-paid">Paid<i><span>$</span><input type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00" value="${c.paid ?? ""}" data-i="${i}" data-k="paid"></i></label>
      ${c.key ? "" : `<label class="cc-paid">Set <input type="text" list="pu-sets" placeholder="Which set? (optional)" value="${esc(c.set || "")}" data-i="${i}" data-k="set" autocomplete="off" maxlength="80"></label>`}</div></div>
    <button class="cc-x" data-pu-out="${i}" title="Take it out of the purchase" aria-label="Take ${esc(c.name)} out of the purchase">${XMARK}</button></div>`).join("");
}
// a draft as it'd be saved
function puFinal() {
  const d = PU.draft, cost = puCalc(d).cost;
  const p = {...d, date: d.date || trToday(), where: (d.where || "").trim(), note: (d.note || "").trim(), tracking: d.ship ? trackClean(d.tracking) : "",
    cards: d.cards.map((c, i) => ({...c, set: (c.set || "").trim(), copy: c.paid == null ? null : cost[i]}))};
  p.steps = {...p.steps, ordered: p.date};
  return puClean(p.ship && p.tracking && puStage(p) === "ordered" ? puToStep(p, "shipped", trToday()) : p);
}
// Card Counter sees a purchase as a trade where you only got something
const puAsTrade = p => p && {counter: p.counter, gave: {cards: []}, got: {cards: p.cards}};
function puSums() {
  const d = PU.draft, x = puCalc(d), n = d.cards.length;
  for (const b of $$("#pu-ship button")) b.classList.toggle("active", (b.dataset.ship === "1") === d.ship);
  $("#pu-shipping").classList.toggle("hidden", !d.ship);
  const num = trackClean(d.tracking);
  $("#pu-guess").textContent = num && !d.carrier ? (carrierOf(num) === "Other" ? "Can't tell the carrier: it'll be looked up on 17TRACK" : `Looks like ${carrierOf(num)}`) : "";
  $("#pu-total").innerHTML = n ? `Total <b>${money(x.total)}</b>${x.missing ? ` · ${plural(x.missing, "item")} with no price yet` : ""}` : "";
  const final = puFinal(), any = trOps(puAsTrade({...final, counter: true})).length > 0;
  const would = trChange(puAsTrade(puOld()), puAsTrade({...final, counter: true}));
  $("#pu-counter-l").classList.toggle("hidden", !any);
  $("#pu-counter").checked = d.counter;
  $("#pu-counter-t").textContent = "Update Card Counter" + (would.length ? `: ${trChangeText(would)}` : "");
  const b = $("#pu-save");
  b.disabled = !n || PU.saving || !PU.data || !CC.data;
  b.textContent = PU.saving ? "Saving…" : "Save purchase";
  b.title = n ? "" : "Add something you bought first";
}
const puChanged = () => { puKeep(); puSums(); };
function puOpen(p) {
  PU.draft = p ? JSON.parse(JSON.stringify(p))
    : {id: Date.now().toString(36), date: trToday(), where: store.get("puWhere", ""), note: "", extra: 0, counter: true, ship: true, carrier: "", tracking: "", steps: {}, cards: []};
  puKeep(); renderPurchases();
  $("#pu-edit").scrollIntoView({block: "nearest"});
}
async function puSave() {
  if (PU.saving || !PU.draft?.cards.length || !PU.data || !CC.data) return;
  const old = puOld(), p = puFinal(), ops = trChange(puAsTrade(old), puAsTrade(p));
  PU.saving = true; puSums();
  try {
    await puWrite(p.id, () => p, old ? "edit a purchase" : "add a purchase");
    PU.draft = null; puKeep(); store.set("puWhere", p.where);
    trApply(ops, "a purchase");
    toast("Purchase saved", ops.length ? `Card Counter: ${trChangeText(ops, true)}` : "", "good");
  } catch (e) {
    if (e.status !== 401) toast("Couldn't save the purchase", e.message, "bad");
  } finally {
    PU.saving = false;
    renderPurchases();
  }
}
async function puDelete(p) {
  if (!confirm(`Delete the purchase from ${trDay(p.date)} (${money(puCalc(p).total)})?`)) return;
  if (trOps(puAsTrade(p)).length && !CC.data) return toast("Couldn't load Card Counter", CC.error || "Try again in a moment.", "bad");
  const undo = trChange(puAsTrade(p), null), back = undo.length > 0 && confirm(`Undo what it did to Card Counter too (${trChangeText(undo)})?\n\nCancel leaves Card Counter as it is.`);
  try {
    await puWrite(p.id, () => null, "delete a purchase");
    if (back) trApply(undo, "a purchase");
    toast("Purchase deleted", back ? `Card Counter: ${trChangeText(undo, true)}` : "");
  } catch (e) { if (e.status !== 401) toast("Couldn't delete the purchase", e.message, "bad"); }
  renderPurchases();
}

// --- picking what you bought: any card there is, or something typed in
const puSearch = $("#pu-search"), puBox = $("#pu-suggest");
async function puFind() {
  const typed = puSearch.value.trim(), words = foldName(typed).split(/\s+/).filter(Boolean);
  const custom = typed ? [{name: typed, custom: true}] : [];
  PU.idx = 0; PU.hits = custom; PU.finding = typed.length >= 2 && !TR.all;
  if (typed.length >= 2) {
    if (PU.finding) puSuggest();
    const all = await trCatalog();
    if (puSearch.value.trim() !== typed || !PU.draft) return;      // typed on meanwhile
    PU.hits = [...trMatches(all, words), ...custom]; PU.finding = false;
  }
  puSuggest();
}
function puSuggest() {
  if (document.activeElement !== puSearch) return puBox.classList.add("hidden");
  const note = t => `<div class="muted" style="cursor:default">${t}</div>`;
  puBox.innerHTML = trHits(PU.hits, PU.idx, "put in its price yourself, like for a pack or a box") + (PU.finding ? note("Loading every card…") : "")
    || note("Type a card's name or number, or anything else you bought");
  puBox.classList.remove("hidden");
  $(".cc-hit.on", puBox)?.scrollIntoView({block: "nearest"});
}
function puPick(i) {
  const hit = PU.hits[i];
  if (!hit || !PU.draft) return;
  const {custom, ...c} = hit;
  // a typed-in thing starts with the set of the one before it
  PU.draft.cards.push(custom ? {name: c.name, number: "", set: PU.draft.cards.at(-1)?.set || "", key: "", id: null, market: null, paid: null} : c);
  puSearch.value = ""; PU.hits = []; puBox.classList.add("hidden");
  puCards(); puChanged();
  $("#pu-cards .tr-line:last-child input")?.focus();
}
{
  let timer = null;
  puSearch.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(puFind, 200); });
  puSearch.addEventListener("focus", puFind);
  puSearch.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== puSearch) puBox.classList.add("hidden"); }, 150));
  puSearch.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") { PU.idx = Math.min(PU.hits.length - 1, PU.idx + 1); puSuggest(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { PU.idx = Math.max(0, PU.idx - 1); puSuggest(); e.preventDefault(); }
    else if (e.key === "Enter") { if (!PU.finding) puPick(PU.idx); e.preventDefault(); }
    else if (e.key === "Escape") puBox.classList.add("hidden");
  });
  puBox.addEventListener("mousedown", e => { const d = e.target.closest("[data-pick]"); e.preventDefault(); if (d) puPick(+d.dataset.pick); });
}
const puPrice = v => { const n = parseFloat(v); return v.trim() === "" ? null : n >= 0 ? cents(n) : undefined; };
$("#pu-cards").addEventListener("input", e => {
  const c = PU.draft?.cards[+e.target.dataset.i], k = e.target.dataset.k;
  if (!c) return;
  const v = k === "paid" ? puPrice(e.target.value) : e.target.value;
  if (v !== undefined) { c[k] = v; puChanged(); }
});
$("#pu-cards").addEventListener("keydown", e => { if (e.key === "Enter") e.target.blur?.(); });
$("#pu-cards").addEventListener("click", e => {
  const b = e.target.closest("[data-pu-out]");
  if (b) { PU.draft.cards.splice(+b.dataset.puOut, 1); puCards(); puChanged(); }
});
for (const k of ["where", "note", "track", "carrier"]) $(`#pu-${k}`).addEventListener("input", e => {
  if (PU.draft) { PU.draft[k === "track" ? "tracking" : k] = e.target.value; puChanged(); }
});
$("#pu-date").addEventListener("change", e => { if (PU.draft && e.target.value) { PU.draft.date = e.target.value; puChanged(); } });
$("#pu-extra").addEventListener("input", e => { const v = puPrice(e.target.value); if (PU.draft && v !== undefined) { PU.draft.extra = v || 0; puChanged(); } });
$("#pu-ship").addEventListener("click", e => { const b = e.target.closest("[data-ship]"); if (b) { PU.draft.ship = b.dataset.ship === "1"; puChanged(); } });
$("#pu-counter").addEventListener("change", e => { PU.draft.counter = e.target.checked; puChanged(); });
$("#pu-new").onclick = () => puOpen(null);
$("#pu-save").onclick = puSave;
$("#pu-cancel").onclick = () => {
  if ((puOld() || PU.draft.cards.length) && !confirm(puOld() ? "Leave this purchase as it was?" : "Throw this purchase away?")) return;
  PU.draft = null; puKeep(); renderPurchases();
};
$("#pu-set").onchange = e => { PU.set = e.target.value; renderPurchases(); };
$("#pu-stage").addEventListener("click", e => { const b = e.target.closest("[data-stage]"); if (b) { PU.stage = b.dataset.stage; renderPurchases(); } });
$("#pu-by").addEventListener("click", e => { const b = e.target.closest("[data-by]"); if (b) { PU.by = b.dataset.by; store.set("puBy", PU.by); renderPurchases(); } });
const puRowOf = el => PU.data?.find(p => p.id === el.closest("[data-pu]")?.dataset.pu);
$("#pu-list").addEventListener("click", e => {
  const p = puRowOf(e.target), step = e.target.closest("[data-step]")?.dataset.step, group = e.target.closest("[data-group]")?.dataset.group;
  if (e.target.closest("[data-pu-group]")) {
    if (!PU.shut.delete(group)) PU.shut.add(group);
    store.set("puShut", [...PU.shut]); renderPurchases(true);
    return $$("#pu-list [data-group]").find(s => s.dataset.group === group)?.querySelector("[data-pu-group]").focus({preventScroll: true});
  }
  if (!p) return;
  if (e.target.closest("[data-pu-fold]")) {
    if (!PU.open.delete(p.id)) PU.open.add(p.id);
    store.set("puOpen", [...PU.open]); renderPurchases(true);
    return $$("#pu-list [data-pu]").find(r => r.dataset.pu === p.id && r.closest("[data-group]")?.dataset.group === group)?.querySelector("[data-pu-fold]").focus({preventScroll: true});
  }
  if (e.target.closest("[data-pu-edit]")) {
    if (PU.draft && !confirm("Throw away the purchase you're writing?")) return;
    puOpen(p);
  } else if (e.target.closest("[data-pu-del]")) puDelete(p);
  else if (e.target.closest("[data-pu-copy]")) navigator.clipboard.writeText(p.tracking).then(() => toast("Copied", p.tracking, "good"), () => toast("Couldn't copy it", "Press and hold the number to copy it.", "bad"));
  else if (step && step !== puStage(p)) { const day = trToday(); puTweak(p.id, x => puToStep(x, step, day), "where a package is"); }
});
$("#pu-list").addEventListener("change", e => {
  const p = puRowOf(e.target), n = trackClean(e.target.value), day = trToday();
  if (!p || !e.target.matches("[data-pu-track]") || !n) return;
  if (n.length < 8) return toast("That's too short for a tracking number", "Check it and paste it again.", "bad");
  puTweak(p.id, x => puTracked(x, n, day), "a tracking number");
});
$("#pu-list").addEventListener("keydown", e => { if (e.key === "Enter" && e.target.matches("[data-pu-track]")) e.target.blur(); });

/* ---- Refresh prices: a run of the scan workflow that only fetches today's
// prices (its prices_only input) and puts them on the results branch: Card
// Hunter's (prices.json, the Run tab's) and every catalog card's
// (catalog_prices.json: Card Counter and the Cards tab). It waits behind a
// scan that's going, like any run. TCGplayer's numbers change once a day. */
const PR = {starting: false};
const isPricesRun = r => r.display_title === "Refresh prices";
const pricesRun = () => S.actions.find(r => isPricesRun(r) && r.status !== "completed");
const fmtWhen = d => new Date(d).toLocaleString([], {month: "short", day: "numeric", hour: "numeric", minute: "2-digit"});
function agoText(d) { const s = (Date.now() - new Date(d)) / 1000; return s < 172800 ? fmtDur(s) + " ago" : Math.floor(s / 86400) + " days ago"; }
function renderPricesAge() {
  const run = pricesRun(), busy = !!run || PR.starting;
  for (const b of $$("[data-refresh-prices]")) { b.disabled = busy; b.textContent = busy ? "Refreshing…" : "Refresh prices"; }
  const line = (el, iso, src) => {
    if (busy) {
      el.textContent = run?.status === "in_progress" ? "Fetching today's prices on GitHub…" : "Waiting for GitHub to start the refresh…";
      el.title = ""; el.classList.remove("warn-t");
      return;
    }
    const at = iso ? new Date(iso) : null;
    if (!at || isNaN(at)) { el.textContent = "Prices never fetched"; el.title = ""; el.classList.add("warn-t"); return; }
    el.textContent = `Prices updated ${fmtWhen(at)} (${agoText(at)})`;
    el.title = (src ? `TCGplayer's prices as of ${fmtWhen(src)}. ` : "") + "TCGplayer market price via tcgcsv.com. Each day's first run refreshes them too.";
    el.classList.toggle("warn-t", Date.now() - at > 36 * 3600e3);
  };
  line($("#rn-prices-age"), S.prices?.updated);
  line($("#cc-prices-age"), CAT.todayAt, CAT.todaySrc);
}
setInterval(renderPricesAge, 60000);
document.addEventListener("click", async e => {
  if (!e.target.closest("[data-refresh-prices]") || PR.starting || pricesRun()) return;
  PR.starting = true; renderPricesAge();
  const clicked = Date.now(), known = new Set(S.actions.map(r => r.id));
  try {
    await gh(runPath(`/actions/workflows/${WORKFLOW}/dispatches`), {method: "POST", body: {ref: "main", inputs: {
      etb: "false", hunter: "false", email: "false", hunter_args: "", prices_only: "true"}}});
    for (let i = 0; i < 12; i++) {                // GitHub doesn't say which run it started
      await sleep(i ? 2500 : 1500);
      await loadActions();
      if (S.actions.some(r => !known.has(r.id) && isPricesRun(r) && Date.parse(r.created_at) > clicked - 60000)) break;
    }
    toast("Refreshing prices", "On GitHub, a minute or two. They update here when it's done.");
    schedulePoll(1000);
  } catch (err) {
    if (err.status !== 401) toast("Couldn't refresh prices", err.message, "bad");
  } finally {
    PR.starting = false;
    renderPricesAge(); if (S.view === "run") renderRun(); else renderRunBadge();
  }
});
// the refresh finished: today's prices into everything that shows one
async function pricesRefreshed(r) {
  if (r.conclusion !== "success") return toast("Couldn't refresh prices", "Open it on the Run tab for details.", "bad");
  const [hunt, cat] = await Promise.all([
    getRaw("prices.json", "results").then(JSON.parse).catch(() => null),
    getRaw("catalog_prices.json", "results").then(JSON.parse).catch(() => null)]);
  if (hunt) S.prices = hunt;
  if (cat?.prices) {
    CAT.today = cat.prices; CAT.todayAt = cat.updated; CAT.todaySrc = cat.source_updated;
    for (const d of CAT.ready.values()) for (const c of d.cards) {
      c.market = CAT.today[c.id] ?? c.market;
      if (c.market != null) CAT.market.set(c.key, c.market);
    }
    CC.flat = null;                               // search results carry copies
  }
  if (cat?.updated && Date.parse(cat.updated) < Date.parse(r.run_started_at || r.created_at))
    toast("Already up to date", "TCGplayer hasn't put out newer prices yet. They update once a day, about 4pm Eastern.");
  else toast("Prices refreshed", "Today's TCGplayer market prices, for every card.", "good");
  if (S.view === "counter") renderCounter(); else if (S.view === "cards") { renderCards(); renderCatalog(); }
  renderPricesAge();
}

/* ================================================================== SCHEDULE */
const SCHED_RE = /(  # --- schedule start ---\r?\n)([\s\S]*?)(  # --- schedule end ---)/;
const EVERY = [2, 3, 4, 6, 8, 12, 24];
/* "Every hour" isn't GitHub's schedule: the always-on server starts those
   runs, while settings.json has "hourly_hunter": true (hourly_hunter.py) */
const HOURLY = {ok: true, paused: false, hourly: true, every: 1, startLocal: 0, minute: 0, hoursUtc: [...Array(24).keys()], crons: []};
const curSchedule = () => S.settings?.hourly_hunter === true ? HOURLY : parseSchedule(S.yml);

function expandHours(h) {
  if (h === "*") return [...Array(24).keys()];
  let m = /^\*\/(\d+)$/.exec(h);
  if (m) { const n = +m[1]; return [...Array(24).keys()].filter(x => x % n === 0); }
  const out = new Set();
  for (const part of h.split(",")) {
    m = /^(\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const a = +m[1], b = m[2] != null ? +m[2] : a, step = m[3] ? +m[3] : 1;
    for (let x = a; x <= b; x += step) if (x < 24) out.add(x);
  }
  return [...out].sort((a, b) => a - b);
}
/* The workflow's schedule, as {ok, paused, custom, minute, hoursUtc, every, startLocal} */
function parseSchedule(yml) {
  const m = SCHED_RE.exec(yml || "");
  if (!m) return {ok: false};
  const crons = [...m[2].matchAll(/^\s*-\s*cron:\s*["']([^"']+)["']/gm)].map(x => x[1].trim());
  if (!crons.length) return {ok: true, paused: true, crons};
  if (crons.length === 1) {
    const f = crons[0].split(/\s+/);
    if (f.length === 5 && /^\d+$/.test(f[0]) && f.slice(2).every(x => x === "*")) {
      const hoursUtc = expandHours(f[1]);
      if (hoursUtc && hoursUtc.length) {
        const sch = {ok: true, paused: false, minute: +f[0], hoursUtc, crons};
        // Evenly spaced in local time? Then it's "every N hours from H"
        const local = localTimes(sch).map(d => d.getHours() * 60 + d.getMinutes()).sort((a, b) => a - b);
        const n = 24 / local.length;
        const even = local.every((t, i) => i === 0 || t - local[i - 1] === n * 60);
        if (EVERY.includes(n) && even) { sch.every = n; sch.startLocal = Math.floor(local[0] / 60); }
        else sch.custom = true;
        return sch;
      }
    }
  }
  return {ok: true, custom: true, crons};
}
/* Today's run times as local Dates */
function localTimes(sch) {
  const now = new Date();
  return (sch.hoursUtc || []).map(h => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, sch.minute)));
}
function nextRun(sch) {
  if (!sch.ok || sch.paused || !sch.hoursUtc) return null;
  const now = Date.now();
  for (let day = 0; day < 2; day++)
    for (const d of localTimes(sch).map(d => new Date(+d + day * 864e5)).sort((a, b) => a - b))
      if (+d > now) return d;
  return null;
}
function runsPerDay(sch) { return !sch.ok || sch.paused ? 0 : sch.hoursUtc ? sch.hoursUtc.length : 6; }
function describeEvery(sch) {
  if (sch.hourly) return "Every hour, on the hour";
  const first = localTimes(sch).sort((a, b) => a.getHours() * 60 + a.getMinutes() - (b.getHours() * 60 + b.getMinutes()))[0];
  return sch.every === 24 ? `Once a day at ${fmtClock(first)}` : `Every ${sch.every} hours, from ${fmtClock(first)}`;
}
/* Everything between the markers for the chosen schedule */
function scheduleBlock(every, startLocal, minute = 17) {
  if (every === 1) return "  # Off: runs start every hour another way (see push below). Pick another schedule on the dashboard to change it.\n";
  if (!every) return "  # Paused on the dashboard. Pick a schedule there to turn it back on.\n";
  const off = new Date().getTimezoneOffset();          // minutes to add to local for UTC
  const hours = new Set();
  let min = null;
  for (let h = startLocal; h < startLocal + 24; h += every) {
    const utc = ((h % 24) * 60 + minute + off + 1440 * 2) % 1440;
    hours.add(Math.floor(utc / 60)); min = utc % 60;
  }
  const sorted = [...hours].sort((a, b) => a - b);
  const tz = -off / 60;
  const desc = every === 24 ? "once a day" : `every ${every} hours`;
  return `  schedule:\n` +
    `    # Set on the dashboard: ${desc} from ${fmtClock(new Date(2000, 0, 1, startLocal, minute))} (UTC${tz >= 0 ? "+" : ""}${tz}).\n` +
    `    # Hours below are UTC. Change it on the dashboard's Schedule tab.\n` +
    `    - cron: "${min} ${sorted.join(",")} * * *"\n`;
}
const SC = {every: null, start: 0, dirty: false};

function scheduleFromForm() {
  const block = scheduleBlock(SC.every, SC.start);
  const m = SCHED_RE.exec(S.yml);
  return m ? S.yml.replace(SCHED_RE, `$1${block}$3`) : null;
}
function renderSchedule() {
  const cur = curSchedule();
  if (!SC.dirty) {
    SC.every = cur.paused ? 0 : cur.every ?? null;
    SC.start = cur.startLocal ?? 0;
  }
  $$("#sc-every button").forEach(b => b.classList.toggle("active", +b.dataset.v === SC.every));
  const custom = $("#sc-custom");
  custom.classList.toggle("hidden", !(cur.custom && !SC.dirty));
  if (cur.custom) custom.textContent = `The workflow file has a custom schedule (${(cur.crons || []).join("; ")}). Pick one above to replace it.`;
  if (!cur.ok) { custom.classList.remove("hidden"); custom.textContent = "Couldn't find the schedule markers in the workflow file."; }

  const every = SC.every;
  const picksStart = every > 1;
  $("#sc-start-row").classList.toggle("hidden", !picksStart);
  if (picksStart) {
    $("#sc-start-label").textContent = every === 24 ? "Time" : "Runs start from";
    const opts = [...Array(every === 24 ? 24 : every).keys()];
    $("#sc-start").innerHTML = opts.map(h => {
      const times = every === 24 ? fmtClock(new Date(2000, 0, 1, h, 17)) :
        [0, 1].map(k => fmtClock(new Date(2000, 0, 1, h + k * every, 17))).join(", ") + ", …";
      return `<option value="${h}" ${h === SC.start ? "selected" : ""}>${esc(times)}</option>`;
    }).join("");
  }
  const preview = every === 1 ? HOURLY : every ? parseSchedule(scheduleFromForm() || "") : every === 0 ? {ok: true, paused: true} : cur;
  const times = preview.ok && preview.hoursUtc ? localTimes(preview).sort((a, b) => (a.getHours() * 60 + a.getMinutes()) - (b.getHours() * 60 + b.getMinutes())) : [];
  $("#sc-times").innerHTML = preview.paused ? `<span>Paused — only Run now starts runs</span>` :
    times.map(d => `<span>${esc(fmtClock(d))}</span>`).join("") || `<span class="muted">—</span>`;

  const perDay = runsPerDay(preview);
  const cards = enabledCards();
  const calls = scheduledCalls(cards) * perDay;
  const mins = Math.ceil(minutesPerRun()) * perDay * 30;
  $("#sc-calls").innerHTML = `${Math.round(calls).toLocaleString()} <small>of ${EBAY_DAILY.toLocaleString()}</small>`;
  meter($("#sc-calls-m"), calls / EBAY_DAILY, true);
  const what = [scheduledOn("hunter") && plural(cards.length, "card"), scheduledOn("etb") && "ETB promos"].filter(Boolean).join(" + ") || "nothing ticked in Settings";
  $("#sc-calls-h").textContent = `${plural(perDay, "run")} × ~${scheduledCalls(cards).toLocaleString()} calls (${what})`;
  $("#sc-mins").innerHTML = S.runnerPublic ? `${Math.round(mins).toLocaleString()} <small>free, no limit</small>`
    : `${Math.round(mins).toLocaleString()} <small>of ${ACTIONS_MONTHLY.toLocaleString()}</small>`;
  meter($("#sc-mins-m"), S.runnerPublic ? 0 : mins / ACTIONS_MONTHLY, true);
  $("#sc-mins-h").textContent = S.runnerPublic ? `~${Math.ceil(minutesPerRun())} min a run, free: the runner repo is public`
    : `~${Math.ceil(minutesPerRun())} min a run, rounded up the way GitHub bills it`;
  $("#sc-window").textContent = every
    ? `Auctions get reported once they're within ${every + 1} hours of ending (the gap between runs plus an hour, so none close unseen). Saving updates that too.`
    : "";
  const over = calls > EBAY_DAILY || (!S.runnerPublic && mins > ACTIONS_MONTHLY);
  $("#sc-state").innerHTML = over ? `<span class="bad-t">Over a limit — runs would start failing partway.</span>` : SC.dirty ? "Unsaved changes" : "";
  $("#sc-save").disabled = !SC.dirty || SC.every == null || !cur.ok;
}
$("#sc-every").onclick = e => {
  const b = e.target.closest("[data-v]"); if (!b) return;
  const v = +b.dataset.v;
  if (v && SC.every && v !== SC.every) SC.start = SC.start % Math.min(v, 24);
  SC.every = v; SC.dirty = true; renderSchedule();
};
$("#sc-start").onchange = e => { SC.start = +e.target.value; SC.dirty = true; renderSchedule(); };
$("#sc-save").onclick = async () => {
  const btn = $("#sc-save"), every = SC.every, start = SC.start;
  btn.disabled = true; btn.textContent = "Saving…";
  try {
    const desc = every ? (every === 24 ? "once a day" : every === 1 ? "every hour" : `every ${every} hours`) : "paused";
    const r = await saveFile(WORKFLOW_PATH, text => {
      if (!SCHED_RE.test(text)) throw new Error("The workflow file has no schedule markers.");
      return text.replace(SCHED_RE, `$1${scheduleBlock(every, start)}$3`);
    }, `Dashboard: schedule ${desc}`, S.runner || S.repo);
    S.yml = r.text; S.ymlSha = r.sha;
    if (every || S.settings?.hourly_hunter) {
      const s = await saveFile("settings.json", text => {
        const d = JSON.parse(text || "{}");
        d.hourly_hunter = every === 1;
        if (every) d.cloud = {...(d.cloud || {}), auction_hours: every + 1};
        return JSON.stringify(d, null, 2) + "\n";
      }, `Dashboard: schedule ${desc}` + (every ? `, auctions ending within ${every + 1}h` : ""));
      S.settings = JSON.parse(s.text); S.settingsSha = s.sha; ST.dirty = false;
    }
    SC.dirty = false;
    toast("Schedule saved", every === 1 ? "The server starts a run every hour, on the hour." : every ? "GitHub can take a few minutes to pick up a new schedule." : "Automatic runs are off until you pick a schedule.", "good");
  } catch (e) {
    if (e.status !== 401) toast("Couldn't save the schedule", e.message, "bad");
  } finally {
    btn.textContent = "Save schedule"; renderSchedule(); renderNext();
  }
};

/* ================================================================== SETTINGS */
const ST = {dirty: false, form: null};
function settingsForm() {
  const s = S.settings || {}, c = s.cloud || {};
  return {type: c.type || "both", hours: c.auction_hours ?? 5, newh: c.new_hours ?? "", pct: c.price_pct ?? "",
          etb: c.etb !== false, hunter: c.hunter !== false};
}
function renderSettings() {
  if (!ST.dirty || !ST.form) ST.form = settingsForm();
  const f = ST.form;
  $$("#st-type button").forEach(b => b.classList.toggle("active", b.dataset.v === f.type));
  if (document.activeElement?.id !== "st-hours") $("#st-hours").value = f.hours;
  if (document.activeElement?.id !== "st-new") $("#st-new").value = f.newh;
  $("#st-new").disabled = f.type === "auction";
  $("#st-hours").disabled = f.type === "buy-now";
  if (document.activeElement?.id !== "st-pct") $("#st-pct").value = f.pct;
  $("#st-etb").checked = f.etb; $("#st-hunter").checked = f.hunter;
  $("#st-hunter-card").classList.toggle("off", !f.hunter);
  $("#st-tools-hint").textContent = !f.etb && !f.hunter
    ? "Both off: scheduled runs still start but scan nothing. To stop them, pause the schedule on the Schedule tab."
    : !f.hunter ? "Card Hunter is off, so these options below don't apply until it's back on." : "";
  $("#st-save").disabled = !ST.dirty;
  $("#st-state").textContent = ST.dirty ? "Unsaved changes" : "";
  $("#st-account").innerHTML = `Signed in to <b>${esc(S.repo)}</b>${S.runner && S.runner !== S.repo ? `, scans run in <b>${esc(S.runner)}</b>` : ""}${DEMO ? " (demo data)" : ""}. The token is saved in this browser only.
    To use the dashboard on another device, sign in there with the same token.`;
}
function stDirty() { ST.dirty = true; renderSettings(); }

$("#st-type").onclick = e => { const b = e.target.closest("[data-v]"); if (b) { ST.form.type = b.dataset.v; stDirty(); } };
$("#st-hours").addEventListener("input", e => { ST.form.hours = e.target.value; stDirty(); });
$("#st-new").addEventListener("input", e => { ST.form.newh = e.target.value; stDirty(); });
$("#st-pct").addEventListener("input", e => { ST.form.pct = e.target.value; stDirty(); });
$("#st-etb").addEventListener("change", e => { ST.form.etb = e.target.checked; stDirty(); });
$("#st-hunter").addEventListener("change", e => { ST.form.hunter = e.target.checked; stDirty(); });
$("#st-save").onclick = async () => {
  const f = ST.form;
  const hours = num(f.hours), pct = f.pct === "" ? null : num(f.pct);
  const newh = String(f.newh).trim() === "" ? null : num(f.newh);
  if (hours == null || hours < 1) return toast("Auction window must be at least 1 hour", "", "bad");
  if (newh != null && !(newh >= 1)) return toast("Buy It Now window must be at least 1 hour, or blank for any age", "", "bad");
  if (f.pct !== "" && (pct == null || pct <= 0)) return toast("Price cap must be a positive %", "", "bad");
  const btn = $("#st-save");
  btn.disabled = true; btn.textContent = "Saving…";
  try {
    const r = await saveFile("settings.json", text => {
      const d = JSON.parse(text || "{}");
      d.cloud = {...(d.cloud || {}), auction_hours: hours, new_hours: newh, price_pct: pct === 100 ? null : pct, type: f.type,
                 etb: f.etb, hunter: f.hunter};
      return JSON.stringify(d, null, 2) + "\n";
    }, "Dashboard: update settings");
    S.settings = JSON.parse(r.text); S.settingsSha = r.sha;
    ST.dirty = false;
    toast("Settings saved", "The next run uses them.", "good");
  } catch (e) {
    if (e.status !== 401) toast("Couldn't save settings", e.message, "bad");
  } finally {
    btn.textContent = "Save settings"; renderSettings(); renderCards(); RN.ready = false; renderRun();
  }
};
$("#st-signout").onclick = () => { if (confirm("Sign out on this device? You'll need the token to sign back in.")) signOut(); };

/* ================================================================== POLLING */
let pollTimer = null;
function schedulePoll(ms) {
  clearTimeout(pollTimer);
  const active = S.actions.some(r => r.status !== "completed");
  pollTimer = setTimeout(pollTick, ms ?? (document.hidden ? 120000 : active ? 6000 : 60000));
}
async function pollTick(manual) {
  try {
    let finished = await loadActions();
    const sel = S.actions.find(r => r.id === S.selectedRun);
    const active = S.actions.filter(r => r.status !== "completed");
    await Promise.all([...new Set([sel, ...active].filter(Boolean))].map(loadJobs));
    for (const r of finished.filter(isPricesRun)) await pricesRefreshed(r);
    finished = finished.filter(r => !isPricesRun(r));
    if (finished.length) {
      await loadResults();
      RS.key = null;
      for (const r of finished) {
        const res = resultFor(r);
        if (r.conclusion === "success") toast("Run finished", res ? `${res.stamped ? res.stamped + " stamped · " : ""}${plural(res.matches, "match", "matches")}` : "", "good");
        else toast("Run " + (r.conclusion || "ended"), "Open it on the Run tab for details.", r.conclusion === "cancelled" ? "warn" : "bad");
      }
      renderQuota();
      if (S.view === "results") renderResults();
    } else {
      // a report from the PC (sync_reports.py) arrives without a GitHub run
      const had = S.results?.[0]?.id;
      await loadResults();
      const now = S.results?.[0]?.id;
      if (now && had && now !== had) {
        const r = S.results[0];
        if (r.event === "pc") toast("New report from the PC", `${r.tool || ""}${r.matches || r.etb_listings ? " · " + (r.tool === "ETB Scanner" ? plural(r.etb_listings, "listing") : plural(r.matches, "match", "matches")) : ""}`);
        RS.key = null;
        if (S.view === "results") renderResults();
      }
    }
    if (manual === true) toast("Up to date");
  } catch (e) {
    if (e.status === 401) return;
    if (manual === true) toast("Couldn't refresh", e.message, "bad");
  }
  if (S.view === "run") renderRun(); else renderRunBadge();
  renderPricesAge();
  schedulePoll();
}
function renderRunBadge() {
  const running = S.actions.filter(r => r.status !== "completed").length;
  $("#nav-running").classList.toggle("hidden", !running); $("#nav-running").textContent = running;
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && S.token) schedulePoll(300); });
setInterval(() => { if (S.view === "run" && S.actions.some(r => r.status !== "completed")) renderRunDetail(); }, 1000);

/* ---- Page updates. Browsers keep the page for a while after a new one is
 * published (the version beside the name comes from the repo, so it can be
 * newer than the page). The copy this page came from is compared with what's
 * published: an old copy just opened reloads itself, and one that turns old
 * while it's open shows "Update ready". Asking also renews the browser's copy,
 * so the reload gets the new one. */
const PG = {files: [location.pathname + location.search, document.currentScript.src], was: null, at: 0, busy: false};
const pageText = cache => Promise.all(PG.files.map(async u => {
  const r = await fetch(u, {cache});
  if (!r.ok) throw new Error(`${u}: ${r.status}`);
  return r.text();
})).then(t => t.join("\n"));
const midEdit = () => !!(SV.timer || CC.timer || CC.saving || TR.saving || TR.rating || PU.busy ||
  (document.activeElement?.matches("input, textarea, select") && document.activeElement.value));
async function checkPage(opening) {
  if (PG.busy || (!opening && Date.now() - PG.at < 60000)) return;
  PG.busy = true; PG.at = Date.now();
  try {
    PG.was ??= await pageText("force-cache");
    if (await pageText("no-cache") === PG.was) return;
    // once a minute at most, so it can never go round and round
    const last = +(sessionStorage.getItem("ps_reloaded") || 0);
    if (opening && !midEdit() && Date.now() - last > 60000) {
      sessionStorage.setItem("ps_reloaded", Date.now());
      return location.reload();
    }
    $("#upd").classList.remove("hidden");
  } catch (e) { /* offline, or mid-publish: next time */ }
  finally { PG.busy = false; }
}
$("#upd").onclick = async () => {
  $("#upd").disabled = true;
  if (SV.timer) await flushShared();
  if (CC.timer) await ccFlush();
  location.reload();
};
checkPage(true);
document.addEventListener("visibilitychange", () => { if (!document.hidden) checkPage(); });
setInterval(() => { if (!document.hidden) checkPage(); }, 300000);

/* ================================================================== SIGN IN */
function showSignin(err) {
  $("#signin").classList.remove("hidden");
  $("#hdr").classList.add("hidden"); $("#app").classList.add("hidden");
  $("#si-error").classList.toggle("hidden", !err);
  $("#si-error").textContent = err || "";
  $("#si-repo").value = store.get("repo", "giraffeo182/PokeSniper");
  setTimeout(() => $("#si-token").focus(), 50);
}
function signOut(reason) {
  store.del("token"); S.token = "";
  clearTimeout(pollTimer);
  showSignin(reason);
}
async function signIn(token, repo) {
  S.token = token.trim(); S.repo = repo.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/$/, "");
  const r = await gh(repoPath(""));
  if (!r.permissions?.push) throw new GhError("This token can read the repo but not change it. Give it Contents, Actions and Workflows: Read and write.", 403);
  if (!r.private && !DEMO) toast("Heads up: this repo is public", "Anyone can see its cards and results.", "warn");
  store.set("token", S.token); store.set("repo", S.repo);
  await findRunner();
}
/* settings.json's runner_repo: a public repo that runs the scans (free
 * minutes) while the code and results stay here. None = this repo. */
async function findRunner() {
  S.runner = S.repo; S.runnerPublic = false;
  if (DEMO) return;
  let want = "";
  try { want = (JSON.parse(await getRaw("settings.json", "main")).runner_repo || "").trim(); } catch (e) {}
  if (!want || want === S.repo) return;
  try {
    const r = await gh(`/repos/${want}`);
    S.runner = want; S.runnerPublic = !r.private;
  } catch (e) {
    toast("Can't reach the runner repo", `${want}: give this token access to it too (Actions, Contents and Workflows: Read and write). Showing runs from ${S.repo} meanwhile.`, "bad");
  }
}
$("#si-go").onclick = async () => {
  const token = $("#si-token").value, repo = $("#si-repo").value;
  if (!token.trim()) return showSignin("Paste your token first.");
  const btn = $("#si-go");
  btn.disabled = true; btn.textContent = "Checking…";
  try { await signIn(token, repo); $("#si-token").value = ""; await start(); }
  catch (e) {
    showSignin(e.status === 404 ? `Can't see ${S.repo}. Check the name, and that the token has access to that repo.` :
               e.status === 401 ? "GitHub didn't accept that token. Copy it again — it starts with github_pat_." : e.message);
  } finally { btn.disabled = false; btn.textContent = "Sign in"; }
};
$("#si-token").addEventListener("keydown", e => { if (e.key === "Enter") $("#si-go").click(); });

async function start() {
  $("#signin").classList.add("hidden");
  $("#hdr").classList.remove("hidden"); $("#app").classList.remove("hidden");
  patch($("#run-status"), `<span class="muted">Loading from GitHub…</span>`);
  const [cfg, acts, res] = await Promise.allSettled([loadConfig(), loadActions(), loadResults()]);
  for (const x of [cfg, acts, res]) if (x.status === "rejected" && x.reason?.status !== 401) toast("Couldn't load everything", x.reason?.message || String(x.reason), "bad");
  if (cfg.status === "rejected" && cfg.reason?.status === 401) return;
  renderVersion(); renderQuota(); renderChips();
  loadCounter();                 // the card close-up says which you own
  show(store.get("view", "run"));
  const sel = S.actions.find(r => r.status !== "completed") || S.actions[0];
  if (sel) { S.selectedRun = sel.id; await loadJobs(sel); if (S.view === "run") renderRunDetail(); }
  schedulePoll();
}

(async function boot() {
  if (DEMO) {
    await new Promise((ok, fail) => { const s = document.createElement("script"); s.src = "demo.js"; s.onload = ok; s.onerror = fail; document.head.appendChild(s); });
    await window.PS_DEMO.ready;
    S.token = "demo"; S.repo = "demo/PokeSniper";
    return start();
  }
  const token = store.get("token", "");
  if (!token) return showSignin();
  try { await signIn(token, store.get("repo", "giraffeo182/PokeSniper")); await start(); }
  catch (e) { if (e.status !== 401) showSignin(e.message); }
})();
