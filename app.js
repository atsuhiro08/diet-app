// DietApp — 完全クライアントサイド版。
// 計算ロジックは ~/.claude/skills/diet/scripts/diet.py と同じ式を移植（数値が食い違わないように）。
// データは全部この端末のlocalStorageに保存。サーバーには一切依存しない（初回読み込み後はMac不要）。

// 個人データはコードに置かない。初回に「データ取り込み」でlocalStorageへ投入する。

const KEY_PROFILE = "diet_profile";
const KEY_WEIGHT = "diet_weight";
const KEY_MEALS = "diet_meals";
const KEY_PRESETS = "diet_presets";     // ワンタップ登録の品目マスタ（Gist同期する）
const KEY_USES = "diet_preset_uses";    // {品目名: 使用回数} 並び順用。この端末だけ
const KEY_AIKEY = "diet_ai_key";        // 写真推定用のAnthropic APIキー。この端末だけ・同期しない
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
// 同期設定のJSONかどうか（貼る箱を間違えても拾えるように判定に使う）
function looksLikeSyncConf(obj) {
  return !!(obj && typeof obj === "object" && obj.token && obj.gist_id);
}
function importAll(json) {
  const data = JSON.parse(json);
  if (looksLikeSyncConf(data)) throw new Error("これは同期設定のJSON。下の「同期設定」に貼って");
  if (!data.profile || !data.profile.target_kcal) throw new Error("profileが見つからない/形式が違う");
  saveJSON(KEY_PROFILE, data.profile);
  saveJSON(KEY_WEIGHT, data.weight || []);
  saveJSON(KEY_MEALS, data.meals || []);
  saveJSON(KEY_PRESETS, data.presets || []);
  touch();
}
function exportAll() {
  return JSON.stringify({ profile: getProfile(), weight: getWeight(), meals: getMeals(), presets: getPresets() }, null, 1);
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

// 時刻から食事区分を決める。diet.py側の既定値と揃える（〜10時=朝, 〜15時=昼, 〜21時=夜, それ以外=間食）
function guessMeal() {
  const h = new Date().getHours();
  return h < 10 ? "朝" : h < 15 ? "昼" : h < 21 ? "夜" : "間食";
}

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
  return addMeals([{ meal, item, kcal, p, f, c }], date);
}
// 複数品目をまとめて1回で保存する（写真推定の結果をそのまま入れる用）
function addMeals(items, date) {
  const d = date || todayStr();
  const meals = getMeals();
  const n = (v) => (v === "" || v == null ? "" : Number(v));  // 空欄は空のまま、数字は数値で持つ
  for (const it of items) {
    meals.push({ date: d, meal: it.meal || guessMeal(), item: it.item,
                 kcal: Number(it.kcal), p: n(it.p), f: n(it.f), c: n(it.c) });
  }
  saveJSON(KEY_MEALS, meals);
  touch();
  return computeStatus(getProfile(), meals, d);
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

// ================= ワンタップ登録（プリセット） =================
// presetsはGist経由でチャット側とも共有する。並び順に使う使用回数だけこの端末に持つ。
function getPresets() { return loadJSON(KEY_PRESETS, []); }
function getUses() { return loadJSON(KEY_USES, {}); }
function bumpUse(name) {
  const u = getUses();
  u[name] = (u[name] || 0) + 1;
  saveJSON(KEY_USES, u);
}
function addPreset({ name, kcal, p, f, c }) {
  if (!name) throw new Error("品目名が空");
  const list = getPresets().filter((x) => x.name !== name);
  list.push({ name, kcal: Number(kcal), p: Number(p) || 0, f: Number(f) || 0, c: Number(c) || 0 });
  saveJSON(KEY_PRESETS, list);
  touch();
}
function removePreset(name) {
  saveJSON(KEY_PRESETS, getPresets().filter((x) => x.name !== name));
  touch();
}
// 履歴に何度も出てくる品目を、プリセット未登録なら候補として拾う（最後に記録した値を使う）
function historyCandidates() {
  const counts = {}, last = {};
  for (const r of getMeals()) {
    counts[r.item] = (counts[r.item] || 0) + 1;
    last[r.item] = r;
  }
  const known = new Set(getPresets().map((x) => x.name));
  return Object.keys(counts)
    .filter((n) => counts[n] >= 2 && !known.has(n))
    .sort((a, b) => counts[b] - counts[a])
    .slice(0, 6)
    .map((n) => ({ name: n, kcal: Number(last[n].kcal), p: Number(last[n].p) || 0,
                   f: Number(last[n].f) || 0, c: Number(last[n].c) || 0, fromHistory: true }));
}
// 表示順: よく押した順 → 登録順。履歴候補は末尾。
function chipList() {
  const uses = getUses();
  const presets = getPresets().slice().sort((a, b) => (uses[b.name] || 0) - (uses[a.name] || 0));
  return presets.concat(historyCandidates());
}

// ================= 写真からkcal推定 =================
// Anthropic Messages APIをブラウザから直接叩く（bring-your-own-key）。
// キーはこの端末のlocalStorageにだけ置き、Gistにもリポジトリにも出さない。
const AI_MODEL = "claude-opus-5";
const AI_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          item: { type: "string", description: "品目名と量。例: カツ丼(並), 白米180g" },
          kcal: { type: "number" },
          p: { type: "number", description: "タンパク質g" },
          f: { type: "number", description: "脂質g" },
          c: { type: "number", description: "炭水化物g" },
        },
        required: ["item", "kcal", "p", "f", "c"],
        additionalProperties: false,
      },
    },
    meal: { type: "string", enum: ["朝", "昼", "夜", "間食"] },
    note: { type: "string", description: "読み取りに迷った点。無ければ空文字" },
  },
  required: ["items", "meal", "note"],
  additionalProperties: false,
};
const AI_SYSTEM = [
  "あなたは日本の食事写真からカロリーとPFCを推定する栄養士です。",
  "ルール:",
  "1. パッケージや栄養成分表示、商品名が写っていればその公称値を最優先する。",
  "2. 品目は分けて出す（丼と味噌汁と漬物は3行）。1皿で完結する料理は1行でよい。",
  "3. 量の手がかり（器のサイズ、皿数、盛り）を使う。わからなければ一般的な1人前で推定する。",
  "4. 数値は日本食品標準成分表2020の水準に合わせる。四捨五入して整数〜小数1桁。",
  "5. 本人が食べた分だけ数える。取り分け皿があればそれを基準にする。",
  "6. 酒は必ず計上する。ゼロカロリー飲料・サプリ・水・ブラックコーヒーは items に入れない。",
  "7. mealは指定された現在時刻から妥当な区分を選ぶ。",
  "8. 迷った点があればnoteに1文で書く（「丼は並と見た」等）。断定できるなら空文字。",
].join("\n");

function getAiKey() { return localStorage.getItem(KEY_AIKEY) || ""; }
function setAiKey(k) {
  const v = (k || "").trim();
  if (!v) { localStorage.removeItem(KEY_AIKEY); return; }
  if (!v.startsWith("sk-ant-")) throw new Error("Anthropic APIキーの形式じゃない");
  localStorage.setItem(KEY_AIKEY, v);
}

// 長辺1024pxのJPEGに落としてbase64で返す（通信量とトークンを抑える）
async function fileToBase64Jpeg(file, maxSide = 1024) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * scale), h = Math.round(bitmap.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  canvas.getContext("2d").drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();
  const dataUrl = canvas.toDataURL("image/jpeg", 0.8);
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

async function estimateFromImage(file) {
  const key = getAiKey();
  if (!key) throw new Error("先に「写真推定の設定」でAPIキーを入れて");
  if (!navigator.onLine) throw new Error("オフラインだと写真推定は使えない");
  const b64 = await fileToBase64Jpeg(file);
  const now = new Date();
  const hint = `現在時刻: ${now.getHours()}時${String(now.getMinutes()).padStart(2, "0")}分`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model: AI_MODEL,
      max_tokens: 2000,
      system: AI_SYSTEM,
      output_config: { effort: "medium", format: { type: "json_schema", schema: AI_SCHEMA } },
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } },
          { type: "text", text: `${hint}\nこの食事を推定して。` },
        ],
      }],
    }),
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try { const e = await res.json(); detail = e?.error?.message || detail; } catch (_) {}
    if (res.status === 401) detail = "APIキーが無効";
    if (res.status === 429) detail = "レート制限。少し待って";
    throw new Error(`推定失敗: ${detail}`);
  }
  const msg = await res.json();
  if (msg.stop_reason === "refusal") throw new Error("推定できない画像だった");
  const text = (msg.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  if (!text) throw new Error("推定結果が空。撮り直して");
  const out = JSON.parse(text);
  if (!out.items || !out.items.length) throw new Error("食べ物が見つからなかった");
  return out;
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
// プリセットは日付を持たないので名前で寄せる（同名は自分側を残す）
function unionPresets(mine, theirs) {
  const out = [], seen = new Set();
  for (const r of [...(mine || []), ...(theirs || [])]) {
    if (!r || !r.name || seen.has(r.name)) continue;
    seen.add(r.name); out.push(r);
  }
  return out;
}
function localDoc() {
  return { profile: getProfile(), weight: getWeight(), meals: getMeals(), presets: getPresets(),
           updated_at: localStorage.getItem(KEY_UPDATED) || new Date().toISOString() };
}
function adoptDoc(doc) {
  saveJSON(KEY_PROFILE, doc.profile);
  saveJSON(KEY_WEIGHT, doc.weight || []);
  saveJSON(KEY_MEALS, doc.meals || []);
  saveJSON(KEY_PRESETS, doc.presets || []);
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
      presets: unionPresets(getPresets(), remote.presets),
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
