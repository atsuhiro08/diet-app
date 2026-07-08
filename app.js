// DietApp — 完全クライアントサイド版。
// 計算ロジックは ~/.claude/skills/diet/scripts/diet.py と同じ式を移植（数値が食い違わないように）。
// データは全部この端末のlocalStorageに保存。サーバーには一切依存しない（初回読み込み後はMac不要）。

// 個人データはコードに置かない。初回に「データ取り込み」でlocalStorageへ投入する。

const KEY_PROFILE = "diet_profile";
const KEY_WEIGHT = "diet_weight";
const KEY_MEALS = "diet_meals";
const KEY_SYNC = "diet_sync";        // {token, gist_id}
const KEY_UPDATED = "diet_updated_at";
const KEY_DIRTY = "diet_dirty";

function loadJSON(key, fallback) {
  const raw = localStorage.getItem(key);
  return raw ? JSON.parse(raw) : fallback;
}
function saveJSON(key, val) {
  localStorage.setItem(key, JSON.stringify(val));
}
function hasProfile() { return localStorage.getItem(KEY_PROFILE) !== null; }
function importAll(json) {
  const data = JSON.parse(json);
  if (!data.profile || !data.profile.target_kcal) throw new Error("profileが見つからない/形式が違う");
  saveJSON(KEY_PROFILE, data.profile);
  saveJSON(KEY_WEIGHT, data.weight || []);
  saveJSON(KEY_MEALS, data.meals || []);
  touch();
}
function exportAll() {
  return JSON.stringify({ profile: getProfile(), weight: getWeight(), meals: getMeals() }, null, 1);
}

function getProfile() { return loadJSON(KEY_PROFILE, null); }
function getWeight() { return loadJSON(KEY_WEIGHT, []); }
function getMeals() { return loadJSON(KEY_MEALS, []); }

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function round2(v) { return Math.round(v * 100) / 100; }

// ---- diet.py の _compute_status を移植 ----
function computeStatus(prof, allMeals, d) {
  const rows = allMeals.filter((r) => r.date === d);
  const sum = (key) => rows.reduce((a, r) => a + (r[key] !== "" && r[key] != null ? Number(r[key]) : 0), 0);
  const kcal = sum("kcal"), p = sum("p"), f = sum("f"), c = sum("c");
  const target = prof.target_kcal;
  return {
    date: d,
    target_kcal: target,
    consumed_kcal: Math.round(kcal),
    remaining_kcal: Math.round(target - kcal),
    pfc_target: { p: prof.protein_g, f: prof.fat_g, c: prof.carb_g },
    pfc_consumed: { p: Math.round(p), f: Math.round(f), c: Math.round(c) },
    meals: rows.map((r) => ({ meal: r.meal, item: r.item, kcal: r.kcal !== "" && r.kcal != null ? Math.round(Number(r.kcal)) : null })),
  };
}

// ---- diet.py の _compute_progress を移植 ----
function computeProgress(prof, weightRows) {
  const byDate = {};
  for (const r of weightRows) {
    if (r.weight_kg !== "" && r.weight_kg != null) byDate[r.date] = Number(r.weight_kg);
  }
  const series = Object.entries(byDate).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const dates = series.map(([d]) => d);
  const vals = series.map(([, v]) => v);
  const ma = vals.map((_, i) => {
    const window = vals.slice(Math.max(0, i - 6), i + 1);
    return round2(window.reduce((a, b) => a + b, 0) / window.length);
  });

  const start = vals[0], latest = vals[vals.length - 1];
  const goal = prof.goal_weight;
  const lost = round2(start - latest);
  const toGo = round2(latest - goal);

  let weeklyPace = null;
  if (series.length >= 2) {
    const lastDate = new Date(dates[dates.length - 1]);
    const cutoff = new Date(lastDate);
    cutoff.setDate(cutoff.getDate() - 14);
    let baseI = 0;
    dates.forEach((d, i) => { if (new Date(d) <= cutoff) baseI = i; });
    const spanDays = Math.max(1, Math.round((lastDate - new Date(dates[baseI])) / 86400000));
    weeklyPace = round2(((ma[baseI] - ma[ma.length - 1]) / spanDays) * 7);
  }

  let projected = null;
  if (weeklyPace && weeklyPace > 0 && toGo > 0) {
    const weeksLeft = toGo / weeklyPace;
    const d = new Date(dates[dates.length - 1]);
    d.setDate(d.getDate() + Math.round(weeksLeft * 7));
    projected = d.toISOString().slice(0, 10);
  }

  const dl = prof.deadline;
  const onTrack = projected ? projected <= dl : null;

  return {
    start_weight: start, latest_weight: latest, latest_ma7: ma[ma.length - 1],
    goal_weight: goal, lost_kg: lost, to_go_kg: toGo,
    weekly_pace_kg: weeklyPace, deadline: dl, projected_goal_date: projected, on_track: onTrack,
    series: series.map(([d, v], i) => ({ date: d, kg: v, ma7: ma[i] })),
  };
}

// ---- 記録操作 ----
function addMeal({ meal, item, kcal, p, f, c, date }) {
  const meals = getMeals();
  meals.push({ date: date || todayStr(), meal, item, kcal: Number(kcal), p: p || "", f: f || "", c: c || "" });
  saveJSON(KEY_MEALS, meals);
  touch();
  return computeStatus(getProfile(), meals, date || todayStr());
}
function undoLastMeal(date) {
  const d = date || todayStr();
  const meals = getMeals();
  const idx = [];
  meals.forEach((r, i) => { if (r.date === d) idx.push(i); });
  if (!idx.length) throw new Error(`${d} の食事記録がありません`);
  meals.splice(idx[idx.length - 1], 1);
  saveJSON(KEY_MEALS, meals);
  touch();
  return computeStatus(getProfile(), meals, d);
}
function addWeight({ kg, fat, date }) {
  const weight = getWeight();
  weight.push({ date: date || todayStr(), weight_kg: Number(kg), body_fat: fat || "" });
  saveJSON(KEY_WEIGHT, weight);
  touch();
  return computeProgress(getProfile(), weight);
}


// ================= Gist同期 =================
// 非公開Gistを共有ストレージにして、アプリ⇔Claude(チャット側)を双方向同期する。
// 方針: 基本はupdated_atの新しい方が勝ち(LWW)。両方に変更がある時だけ行の和集合でマージして押し返す。
function touch() {
  localStorage.setItem(KEY_UPDATED, new Date().toISOString());
  localStorage.setItem(KEY_DIRTY, "1");
}
function getSyncConf() { return loadJSON(KEY_SYNC, null); }
function setSyncConf(json) {
  const c = JSON.parse(json);
  if (!c.token || !c.gist_id) throw new Error("tokenとgist_idが必要");
  saveJSON(KEY_SYNC, { token: c.token, gist_id: c.gist_id });
}
async function gistGet(conf) {
  const res = await fetch(`https://api.github.com/gists/${conf.gist_id}`, {
    headers: { Authorization: `Bearer ${conf.token}`, Accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`gist取得失敗 HTTP ${res.status}`);
  const g = await res.json();
  const file = g.files["diet-data.json"];
  if (!file) throw new Error("diet-data.jsonがGistにない");
  return JSON.parse(file.truncated ? await (await fetch(file.raw_url)).text() : file.content);
}
async function gistPut(conf, data) {
  const res = await fetch(`https://api.github.com/gists/${conf.gist_id}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${conf.token}`, Accept: "application/vnd.github+json" },
    body: JSON.stringify({ files: { "diet-data.json": { content: JSON.stringify(data, null, 1) } } }),
  });
  if (!res.ok) throw new Error(`gist書込失敗 HTTP ${res.status}`);
}
function unionRows(a, b) {
  const seen = new Set(); const out = [];
  for (const r of [...(a || []), ...(b || [])]) {
    const k = JSON.stringify(r);
    if (!seen.has(k)) { seen.add(k); out.push(r); }
  }
  out.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  return out;
}
function localDoc() {
  return { profile: getProfile(), weight: getWeight(), meals: getMeals(),
           updated_at: localStorage.getItem(KEY_UPDATED) || new Date().toISOString() };
}
function adoptDoc(doc) {
  saveJSON(KEY_PROFILE, doc.profile);
  saveJSON(KEY_WEIGHT, doc.weight || []);
  saveJSON(KEY_MEALS, doc.meals || []);
  localStorage.setItem(KEY_UPDATED, doc.updated_at || new Date().toISOString());
  localStorage.removeItem(KEY_DIRTY);
}
async function syncNow() {
  const conf = getSyncConf();
  if (!conf) return { state: "unconfigured" };
  if (!navigator.onLine) return { state: "offline" };
  const dirty = localStorage.getItem(KEY_DIRTY) === "1";
  const localUpd = localStorage.getItem(KEY_UPDATED) || "";
  const remote = await gistGet(conf);
  const remoteUpd = (remote && remote.updated_at) || "";
  if (remoteUpd > localUpd && !dirty) {           // 相手だけ新しい → 取り込む
    adoptDoc(remote);
    return { state: "pulled" };
  }
  if (remoteUpd > localUpd && dirty) {            // 両方に変更 → マージして押し返す
    const merged = {
      profile: remoteUpd > localUpd ? remote.profile : getProfile(),
      weight: unionRows(getWeight(), remote.weight),
      meals: unionRows(getMeals(), remote.meals),
      updated_at: new Date().toISOString(),
    };
    adoptDoc(merged);
    await gistPut(conf, merged);
    return { state: "merged" };
  }
  if (dirty || !remoteUpd) {                      // 自分だけ新しい → 送る
    const doc = localDoc();
    doc.updated_at = new Date().toISOString();
    await gistPut(conf, doc);
    localStorage.setItem(KEY_UPDATED, doc.updated_at);
    localStorage.removeItem(KEY_DIRTY);
    return { state: "pushed" };
  }
  return { state: "clean" };
}
