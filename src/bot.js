// 微信 ClawBot 记账机器人（多账号版：支持双人记账）
// 所有可配置项均从 config.json 读取，见 config.json.example
import fs from "fs";
import crypto from "crypto";

const CONFIG_FILE = process.env.CONFIG_FILE ?? "/app/config.json";
const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));

const BASE_URL = cfg.wechat?.baseUrl ?? "https://ilinkai.weixin.qq.com";
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 记账人：可配置任意人数，第一个为默认账号；兼容旧字段名。
const persons = Array.isArray(cfg.persons) && cfg.persons.length ? cfg.persons : [
  { name: cfg.personNames?.[0] ?? "本人", tagId: cfg.myTagId ?? "" },
  { name: cfg.personNames?.[1] ?? "家人", tagId: cfg.wifeTagId ?? "" }
];
const primary = persons[0];
const ALL_NAMES = persons.map(p => p.name);

const EBK = {
  url: cfg.ezbookkeeping?.url ?? "http://ezbookkeeping:8080",
  loginName: cfg.ezbookkeeping?.loginName ?? "",
  password: cfg.ezbookkeeping?.password ?? "",
  sourceAccountId: cfg.ezbookkeeping?.sourceAccountId ?? "",
  timezone: cfg.ezbookkeeping?.timezone ?? "Asia/Shanghai",
  timezoneOffset: cfg.ezbookkeeping?.timezoneOffset ?? "-480",
};
const TZ_HEADERS = { "X-Timezone-Name": EBK.timezone, "X-Timezone-Offset": EBK.timezoneOffset };
const MESSAGES = cfg.messages ?? {};
// AI 接口（用于一句话多笔消费的拆分），可选；不配则按整句识别
const AI = cfg.ai ?? null;
// 本地识别优化配置
const LOCAL_OPT = cfg.localRecognition ?? {};
let ebkToken = null;
let categoryNameToId = {}; // 分类名 -> ID（启动时从账本拉取，供本地规则命中后构造结果）
let learnedRules = {}; // 用户纠错学到的规则：关键词 -> 分类名

// 多账号状态：accounts = [{ name, botToken, baseUrl, getUpdatesBuf, ownerOpenid }]
// 所有运行时数据放同一目录，由 compose 挂载持久化
const DATA_DIR = process.env.DATA_DIR ?? (fs.existsSync("/app/data") ? "/app/data" : "/app");
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}
const ACCOUNTS_FILE = `${DATA_DIR}/accounts.json`;
const PROCESSED_MSGS_FILE = `${DATA_DIR}/processed_msgs.json`;
const CONTACT_FILE = `${DATA_DIR}/contacts.json`;
const IMAGE_HASHES_FILE = `${DATA_DIR}/image_hashes.json`;
const RULES_FILE = `${DATA_DIR}/rules.json`; // 自学习规则持久化（纠错指令写入）
let processedMsgs = new Set();
let imageHashes = new Set(); // 图片内容指纹（SHA256），用于去重
let accounts = [];
let lastContact = { fromId: null, contextToken: null, botToken: null, baseUrl: BASE_URL };
const contactMap = {}; // 每个账号名 -> { fromId, contextToken, botToken, baseUrl }
const welcomedUsers = new Set();
const typingTicketCache = {}; // key = token + openid
const recentTexts = []; // 最近处理的记账文本（供纠错学习关联"刚才那笔"）

// ===== SCHEDULE_CMD_BEGIN =====
// 定时推送：优先用数据目录里的 schedule.json（微信对话改的），否则用 config.json
const SCHEDULE_FILE = `${DATA_DIR}/schedule.json`;
const DEFAULT_SCHEDULE = {
  dailyReport: { enabled: true, hour: 22, minute: 30 },
  reminders: [
    { enabled: true, hour: 13, minute: 0 },
    { enabled: true, hour: 19, minute: 0 }
  ]
};
const clone = (v) => JSON.parse(JSON.stringify(v));
let schedule = clone(cfg.schedule && (cfg.schedule.dailyReport || cfg.schedule.reminders) ? cfg.schedule : DEFAULT_SCHEDULE);
if (!schedule.dailyReport) schedule.dailyReport = clone(DEFAULT_SCHEDULE.dailyReport);
if (!Array.isArray(schedule.reminders)) schedule.reminders = clone(DEFAULT_SCHEDULE.reminders);
try {
  if (fs.existsSync(SCHEDULE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(SCHEDULE_FILE, "utf-8"));
    if (saved && typeof saved === "object") {
      if (saved.dailyReport && typeof saved.dailyReport === "object") schedule.dailyReport = { ...schedule.dailyReport, ...saved.dailyReport };
      if (Array.isArray(saved.reminders)) schedule.reminders = saved.reminders;
      console.log("[定时] 已加载微信设置的推送时间：" + scheduleSummary());
    }
  }
} catch (e) { console.log("[定时] 读取 schedule.json 失败：" + e?.message); }

function saveSchedule() {
  try { fs.writeFileSync(SCHEDULE_FILE, JSON.stringify(schedule, null, 2), "utf-8"); }
  catch (e) { console.log("[定时] 保存失败：" + e?.message); }
}

// 定时器唤醒：改时间后让正在 sleep 的循环提前返回，按新时间重排
const timerWakers = new Set();
function wakeTimerLoops() { for (const w of [...timerWakers]) w(); }
function sleepTimer(ms) {
  return new Promise(resolve => {
    if (ms <= 0) return resolve();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(id);
      timerWakers.delete(finish);
      resolve();
    };
    const id = setTimeout(finish, ms);
    timerWakers.add(finish);
  });
}

// 中文数字（用于「晚上十点半」这类说法；与本地金额识别的 CN_DIGITS 分开命名避免冲突）
const CLOCK_CN_DIGITS = { 零:0, 〇:0, 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9 };
function cnNum(s) {
  if (!s) return null;
  if (/^\d{1,2}$/.test(s)) return Number(s);
  if (s === "十") return 10;
  if (s.includes("十")) {
    const [a, b] = s.split("十");
    const hi = a ? CLOCK_CN_DIGITS[a] : 1;
    const lo = b ? CLOCK_CN_DIGITS[b] : 0;
    if (hi == null || lo == null) return null;
    return hi * 10 + lo;
  }
  return CLOCK_CN_DIGITS[s] ?? null;
}
function parseClock(str, ctx = "") {
  if (!str) return null;
  const s = String(str).trim();
  const context = ctx + s;
  let h = null, mi = 0;
  let m = s.match(/^(\d{1,2})\s*[:：]\s*(\d{1,2})$/);
  if (m) { h = +m[1]; mi = +m[2]; }
  else {
    m = s.match(/^([\d零〇一二两三四五六七八九十]{1,3})\s*[点时]\s*(半|一刻|三刻|[\d零〇一二三四五六七八九十]{1,3}\s*分?)?$/);
    if (!m) return null;
    h = cnNum(m[1]);
    if (h == null) return null;
    if (m[2]) {
      if (m[2] === "半") mi = 30;
      else if (m[2] === "一刻") mi = 15;
      else if (m[2] === "三刻") mi = 45;
      else mi = cnNum(m[2].replace(/分\s*$/, "")) ?? 0;
    }
  }
  if (h == null || h > 23 || mi > 59) return null;
  let period = null;
  if (/凌晨|早上|早晨|上午/.test(context)) period = "am";
  else if (/中午/.test(context)) period = "noon";
  else if (/下午|傍晚|晚上|夜里|今晚/.test(context)) period = "pm";
  let hour = h;
  if (period === "pm" && h < 12) hour = h + 12;
  if (period === "noon" && h < 11) hour = h + 12;
  if (hour > 23) hour -= 24;
  return { hour, minute: mi };
}
function extractClocks(str) {
  const out = [];
  const re = /(\d{1,2}\s*[:：]\s*\d{1,2})|([\d零〇一二两三四五六七八九十]{1,3}\s*[点时]\s*(?:半|一刻|三刻|[\d零〇一二三四五六七八九十]{1,3}\s*分?)?)/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    const prefix = str.slice(Math.max(0, m.index - 5), m.index);
    const c = parseClock(m[0], prefix);
    if (c && !out.some(x => x.hour === c.hour && x.minute === c.minute)) out.push(c);
  }
  return out;
}
function fmtClock(t) { return `${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}`; }
function scheduleSummary() {
  const rpt = schedule.dailyReport ?? DEFAULT_SCHEDULE.dailyReport;
  const rs = (schedule.reminders ?? []).filter(r => r.enabled !== false);
  return [
    "📅 当前推送时间",
    `每日简报：${rpt.enabled === false ? "已关闭" : fmtClock(rpt)}`,
    `记账提醒：${rs.length ? rs.map(fmtClock).join("、") : "已关闭"}`,
    "改时间：说「简报改到23:00」「提醒改成12:30和18:00」；再加一个提醒说「加个提醒8:00」"
  ].join("\n");
}

// 返回回复文本；不是定时指令返回 null（不吞掉记账消息）
function handleScheduleCommand(t, senderName) {
  const s = String(t).trim();
  if (!/(简报|提醒|推送|定时)/.test(s)) return null;

  // 立即广播简报：「现在发简报」「给我发简报」「发份简报」。
  // 「今日/本月简报、开销」属于查询，由 handleText 直接回给提问者，不在这里截获。
  const reportNow = /^(?:(?:现在|马上|立刻|立即)(?:给我)?(?:发|推|生成)?|(?:给我|发我|来)(?:发|推|生成)?|(?:发|推|生成))(?:一份|一个|个|下|份)?简报(?:吗|呢|吧)?[？?！!]*$/i.test(s);
  if (reportNow) {
    sendDailyReport();
    return "好的，正在生成今日简报…";
  }
  if (/^(?:现在|马上|立刻|立即)(?:给我)?(?:发|推)(?:一个|个|下)?提醒$/i.test(s)) {
    sendReminder();
    return "好的，提醒已发送";
  }

  if (/什么时候发|几点发|什么时间发|推送时间|定时时间|简报时间|提醒时间|推送设置|定时设置/.test(s) ||
      /^(?:(?:查看|查询|看看|现在|当前|我的)\s*)?(?:推送|定时)?\s*(?:简报和提醒|简报提醒|简报|提醒)\s*(?:时间|设置|状态|安排)?\s*[？?]?$/.test(s)) {
    return scheduleSummary();
  }

  const clocks = extractClocks(s);

  if (/(?:关闭|取消|不要|不用|别|停掉|关掉|停用)\s*(?:发)?\s*简报|简报\s*(?:关闭|取消|不用发|不要了|关掉|停掉)/.test(s)) {
    schedule.dailyReport.enabled = false;
    saveSchedule(); wakeTimerLoops();
    return "已关闭每日简报 ✅\n想恢复就说「开启简报」，或直接改时间「简报改到22:30」";
  }
  if (/(?:关闭|取消|不要|不用|别|停掉|关掉|停用)\s*(?:发)?\s*提醒|提醒\s*(?:关闭|取消|不用发|不要了|关掉|停掉)/.test(s)) {
    for (const r of schedule.reminders ?? []) r.enabled = false;
    saveSchedule(); wakeTimerLoops();
    return "已关闭全部记账提醒 ✅\n想恢复就说「开启提醒」，或直接改时间";
  }
  if (/(?:开启|恢复|打开|启用|重新启用)\s*简报|简报\s*(?:开启|恢复|打开|启用)/.test(s)) {
    schedule.dailyReport.enabled = true;
    saveSchedule(); wakeTimerLoops();
    return "已恢复每日简报 ✅\n" + scheduleSummary();
  }
  if (/(?:开启|恢复|打开|启用|重新启用)\s*提醒|提醒\s*(?:开启|恢复|打开|启用)/.test(s)) {
    if (!(schedule.reminders ?? []).some(r => r.enabled !== false)) schedule.reminders = clone(DEFAULT_SCHEDULE.reminders);
    else for (const r of schedule.reminders) r.enabled = true;
    saveSchedule(); wakeTimerLoops();
    return "已恢复记账提醒 ✅\n" + scheduleSummary();
  }

  if (/简报/.test(s) && clocks.length) {
    const c = clocks[0];
    schedule.dailyReport = { enabled: true, hour: c.hour, minute: c.minute };
    saveSchedule(); wakeTimerLoops();
    return `好嘞 ✅ 每日简报改到 ${fmtClock(c)}，下次到点就发\n${scheduleSummary()}`;
  }
  if (/提醒/.test(s) && clocks.length) {
    const addMode = /再加|加个|增加|新增|添一个|添加/.test(s);
    const list = addMode ? (schedule.reminders ?? []).filter(r => r.enabled !== false).map(r => clone(r)) : [];
    for (const c of clocks) list.push({ enabled: true, hour: c.hour, minute: c.minute });
    const seen = new Set();
    schedule.reminders = list.filter(r => {
      const k = fmtClock(r);
      if (seen.has(k)) return false;
      seen.add(k); return true;
    }).sort((a, b) => a.hour - b.hour || a.minute - b.minute);
    saveSchedule(); wakeTimerLoops();
    return `好嘞 ✅ 记账提醒${addMode ? "已增加" : "改为"} ${schedule.reminders.map(fmtClock).join("、")}\n${scheduleSummary()}`;
  }
  return null;
}
// ===== SCHEDULE_CMD_END =====

const COMMANDS_MSG = MESSAGES.help ?? "记账小助手已上线 ✅\n发一句话就能记账，比如「中午吃饭花了45」「打车28元」\n也可以直接甩付款截图或小票\n想查账就说「今天花了多少」";

function makeHeaders(token) {
  const uin = BigInt(Math.floor(Math.random() * 0xFFFFFFFF)).toString();
  return { "Content-Type": "application/json", "AuthorizationType": "ilink_bot_token", "X-WECHAT-UIN": Buffer.from(uin).toString("base64"), ...(token ? { "Authorization": `Bearer ${token}` } : {}) };
}
async function apiPost(path, body, token, baseUrl) {
  const res = await fetch(`${baseUrl}/${path}`, { method: "POST", headers: makeHeaders(token), body: JSON.stringify(body) });
  return res.json();
}

// ========== ezbookkeeping 集成 ==========
async function ebkLogin() {
  const res = await fetch(`${EBK.url}/api/authorize.json`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ loginName: EBK.loginName, password: EBK.password }) });
  const data = await res.json();
  ebkToken = data?.result?.token ?? null;
  if (ebkToken) console.log("[账本] 登录成功"); else console.log("[账本] 登录失败");
  return ebkToken;
}
function ebkHeaders() {
  return { "Content-Type": "application/json", "Authorization": `Bearer ${ebkToken}`, ...TZ_HEADERS };
}
// 统一调用账本 API（自动处理 token 过期重登）
async function ebkFetch(path, options = {}) {
  if (!ebkToken) await ebkLogin();
  const res = await fetch(`${EBK.url}${path}`, { ...options, headers: { ...ebkHeaders(), ...(options.headers ?? {}) } });
  const data = await res.json();
  // 如果是 token 失效错误，重登一次再试
  if (data?.errorCode === 201001 || data?.errorMessage?.includes("token")) {
    await ebkLogin();
    const retry = await fetch(`${EBK.url}${path}`, { ...options, headers: { ...ebkHeaders(), ...(options.headers ?? {}) } });
    return await retry.json();
  }
  return data;
}
// ========== 本地识别优化：金额 / 时间 / 规则表 ==========
// 目标：常见消费本地直接识别分类（零 AI 调用、秒级、AI 挂了也能记），只有本地没把握才调 AI。

const CN_DIGITS = { 零:0, 〇:0, 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9 };
const CN_UNITS = { 十:10, 百:100, 千:1000 };

// 中文数字串转数值（支持 两/十五/二十三/一百二十 等常见写法）
function cnToNumber(s) {
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return parseFloat(s); // 已经是阿拉伯数字
  let total = 0, section = 0, digit = 0;
  for (const ch of s) {
    if (CN_DIGITS[ch] !== undefined) digit = CN_DIGITS[ch];
    else if (CN_UNITS[ch]) {
      const u = CN_UNITS[ch];
      if (digit === 0) digit = 1; // "十五" = 15
      section += digit * u;
      digit = 0;
    } else return null;
  }
  total = section + digit;
  return total > 0 ? total : null;
}

// 从文本里解析金额，返回 { fen, matchedText, confident }（fen = 分）。解析不到返回 null。
// confident=true 表示带 ¥/元/块 等单位，把握大；裸数字为 false，不用于覆盖 AI 结果。
function parseLocalAmount(text) {
  if (!text) return null;
  // 1) 带符号/单位的阿拉伯数字：¥2 / ￥2 / 2元 / 2块钱 / 24.7元
  let m = text.match(/[¥￥]\s*(\d+(?:\.\d+)?)/);
  if (m) return { fen: Math.round(parseFloat(m[1]) * 100), matchedText: m[0], confident: true };
  m = text.match(/(\d+(?:\.\d+)?)\s*(?:块钱|元钱|块|元)/);
  if (m) return { fen: Math.round(parseFloat(m[1]) * 100), matchedText: m[0], confident: true };
  // 2) 中文数字 + 单位：两块 / 十五元 / 二十三块 / 两块五(2.5)
  m = text.match(/([零〇一二两三四五六七八九十百千]+)\s*(块钱|元钱|块|元)([零〇一二三四五六七八九])?/);
  if (m) {
    const n = cnToNumber(m[1]);
    if (n != null) {
      // 「两块五」= 2.5，「十五块三」= 15.3：单位后跟单个小数位
      let val = n;
      if (m[3] && CN_DIGITS[m[3]] !== undefined) val = n + CN_DIGITS[m[3]] / 10;
      const matched = m[3] ? m[1] + m[2] + m[3] : m[0];
      return { fen: Math.round(val * 100), matchedText: matched, confident: true };
    }
  }
  // 3) 裸数字（无单位）：如「打车28」「晚饭50」——仅一个数字时用，confident=false
  const nums = text.match(/\d+(?:\.\d+)?/g);
  if (nums && nums.length === 1) {
    const n = parseFloat(nums[0]);
    const ctx = text.replace(nums[0], "");
    if (!/[日号点月周]/.test(ctx) || n > 31) return { fen: Math.round(n * 100), matchedText: nums[0], confident: false };
  }
  return null;
}

// 从文本解析时间，返回秒级时间戳（兼容补记"昨天/前天/X号"）。解析不到返回 null（用当前时间）。
function parseLocalTime(text) {
  if (!text) return null;
  const now = new Date();
  const base = (y, mo, d, h = 12) => Math.floor(new Date(y, mo, d, h, 0, 0).getTime() / 1000);
  if (/昨天|昨日/.test(text)) return base(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (/前天/.test(text)) return base(now.getFullYear(), now.getMonth(), now.getDate() - 2);
  if (/今天|今日/.test(text)) return base(now.getFullYear(), now.getMonth(), now.getDate());
  // X月X日 / X号（补记当月某天）
  let m = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
  if (m) return base(now.getFullYear(), parseInt(m[1]) - 1, parseInt(m[2]));
  m = text.match(/(\d{1,2})\s*[日号]/);
  if (m) { const d = parseInt(m[1]); if (d >= 1 && d <= 31) return base(now.getFullYear(), now.getMonth(), d); }
  return null;
}

// 从账本 API 拉取分类，建立「分类名 -> ID」映射（供本地规则命中后构造结果）
async function loadCategoryMap() {
  try {
    if (!ebkToken) await ebkLogin();
    categoryNameToId = {};
    const data = await ebkFetch("/api/v1/transaction/categories/list.json", { method: "GET" });
    const groups = data?.result ?? {};
    const walk = (c) => {
      if (c?.name && c?.id) categoryNameToId[c.name] = String(c.id);
      for (const sub of c?.subCategories ?? []) walk(sub);
    };
    for (const list of Object.values(groups)) for (const c of list ?? []) walk(c);
    console.log(`[本地识别] 已加载 ${Object.keys(categoryNameToId).length} 个分类映射`);
  } catch (e) { console.log(`[本地识别] 分类映射加载失败: ${e?.message}`); }
}

// ===== CATEGORY_TAG_BEGIN =====
// 在账本里新建分类/标签。icon/color 沿用现有分类的取值，避免 API 必填项报错。
async function ebkAddCategory(name, type = 2, parentName = null) {
  try {
    if (!ebkToken) await ebkLogin();
    const data = await ebkFetch("/api/v1/transaction/categories/list.json", { method: "GET" });
    const groups = data?.result ?? {};
    const list = groups[String(type)] ?? [];
    const flat = [];
    for (const g of list) { flat.push(g); for (const s of g.subCategories ?? []) flat.push(s); }
    const exists = flat.find(c => c.name === name);
    if (exists) return { ok: true, existed: true, id: String(exists.id) };
    let parentId = "0", color = "FF9800";
    if (parentName) {
      const parent = flat.find(c => c.name === parentName);
      if (!parent) return { ok: false, error: `账本里没有父分类「${parentName}」` };
      parentId = String(parent.id);
      color = parent.color || color;
    } else if (list.length && list[0].color) {
      color = list[0].color;
    }
    const res = await ebkFetch("/api/v1/transaction/categories/add.json", {
      method: "POST",
      body: JSON.stringify({ name, type, parentId, icon: "1", iconType: 0, color, comment: "" })
    });
    if (res?.success && res?.result?.id) {
      await loadCategoryMap();
      return { ok: true, existed: false, id: String(res.result.id) };
    }
    return { ok: false, error: res?.errorMessage ?? "未知错误" };
  } catch (e) { return { ok: false, error: e?.message }; }
}

async function ebkAddTag(name) {
  try {
    if (!ebkToken) await ebkLogin();
    const data = await ebkFetch("/api/v1/transaction/tags/list.json", { method: "GET" });
    const tags = data?.result ?? [];
    const found = tags.find(t => t.name === name);
    if (found) return { ok: true, existed: true, id: String(found.id) };
    const res = await ebkFetch("/api/v1/transaction/tags/add.json", {
      method: "POST",
      body: JSON.stringify({ name, groupId: "0" })
    });
    if (res?.success && res?.result?.id) return { ok: true, existed: false, id: String(res.result.id) };
    return { ok: false, error: res?.errorMessage ?? "未知错误" };
  } catch (e) { return { ok: false, error: e?.message }; }
}
// ===== CATEGORY_TAG_END =====

// 加载自学习规则（持久化）
function loadLearnedRules() {
  try {
    if (fs.existsSync(RULES_FILE)) { learnedRules = JSON.parse(fs.readFileSync(RULES_FILE, "utf-8")); console.log(`[本地识别] 已加载 ${Object.keys(learnedRules).length} 条学习规则`); }
  } catch (e) {}
}
function saveLearnedRules() {
  try { fs.writeFileSync(RULES_FILE, JSON.stringify(learnedRules, null, 2)); } catch (e) {}
}

// 从一句话里提取"消费关键词"（去掉金额/动词/人名的核心名词），供纠错学习用
function extractKeywords(text) {
  let s = String(text)
    .replace(/[¥￥]\s*\d+(?:\.\d+)?/g, "")
    .replace(/\d+(?:\.\d+)?\s*(?:块钱|元钱|块|元|毛|角)?/g, "")
    .replace(/[零〇一二两三四五六七八九十百千万]+\s*(?:块钱|元钱|块|元)?/g, "")
    .replace(/花了|花销|买了|付了|支付|消费|一块|花了|支出|收入|昨天|今天|前天|上午|中午|下午|晚上|早上|号|日/g, "")
    .replace(/[\s，,。！!？?、～~]/g, "");
  // 去掉配置里的记账人关键词/名字
  for (const p of persons) for (const k of [...(p.keywords ?? []), p.name]) s = s.split(k).join("");
  return s.trim();
}

// 处理纠错学习指令，返回回复文本；不是纠错指令返回 null
async function handleCorrection(text) {
  if (LOCAL_OPT.learnEnabled === false) return null;
  const t = text.trim();
  // 格式1：明确指定「XX 归到/算作/属于 YY」，如「奶茶归到饮料」「充电算交通出行」
  // 不用"是"作动词（避免"午饭是25块"被误判）；关键词部分排除数字，排除记账动词短语
  let m = t.match(/^(把|将)?\s*([^\d，,。归算属记改应]{1,15}?)\s*(?:归到|归类到|算作|算成|属于|归为|记为|应为)\s*(?:「|"|')?([^\d]{1,12}?)(?:」|"|')?\s*(?:分类|类)?$/);
  if (m) {
    const kw = m[2].trim();
    const cat = m[3].trim();
    if (kw && cat) return applyLearn(kw, cat);
  }
  // 格式2：「刚才那笔/上一笔 改成 YY」——关联最近一笔的关键词
  m = t.match(/^(?:刚才那笔|上一笔|这笔|刚才的|最近的)\s*(?:改成|归到|算作|应为|是)\s*(?:「|"|')?(.{1,15}?)(?:」|"|')?\s*(?:分类|类)?$/);
  if (m) {
    const cat = m[1].trim();
    const lastText = recentTexts[recentTexts.length - 1];
    const kw = lastText ? extractKeywords(lastText) : "";
    if (!kw) return "我没记住刚才那笔是什么，你可以直接说「充电归到电瓶车充电」这种格式";
    return applyLearn(kw, cat);
  }
  return null;
}

// 写入一条学习规则（关键词 -> 分类名）；分类不存在时自动在账本新建
async function applyLearn(keyword, categoryName) {
  keyword = String(keyword).trim();
  categoryName = String(categoryName).trim().replace(/分类$|类$/, "");
  if (!keyword || !categoryName) return null;
  // 分类名模糊匹配（用户可能说简称）
  let cat = Object.keys(categoryNameToId).find(n => n === categoryName);
  if (!cat) cat = Object.keys(categoryNameToId).find(n => n.includes(categoryName) || categoryName.includes(n));
  let created = false;
  if (!cat) {
    const r = await ebkAddCategory(categoryName, 2);
    if (!r.ok) return `账本里没有「${categoryName}」这个分类，自动创建也失败了：${r.error}`;
    cat = categoryName;
    created = true;
  }
  learnedRules[keyword] = cat;
  saveLearnedRules();
  console.log(`[学习] 「${keyword}」-> ${cat}${created ? "（已自动建分类）" : ""}`);
  return `记住啦 ✅ 以后「${keyword}」都算作「${cat}」${created ? "（已在账本新建这个分类）" : ""}`;
}

// 默认规则表：关键词 -> 分类名（内置常见消费；玩家可在 config.localRecognition.rules 覆盖/补充）
const DEFAULT_RULES = {
  "电瓶车充电": "电瓶车充电", "充电": "电瓶车充电", "充电桩": "电瓶车充电",
  "加油": "汽车加油", "汽油": "汽车加油", "停车": "停车费", "停车费": "停车费",
  "打车": "打车租车", "滴滴": "打车租车", "出租": "打车租车", "网约车": "打车租车",
  "地铁": "公共交通", "公交": "公共交通", "高铁": "火车票", "火车": "火车票", "飞机": "飞机票", "机票": "飞机票",
  "外卖": "外卖", "饿了么": "外卖", "美团外卖": "外卖", "堂食": "堂食",
  "奶茶": "饮料", "咖啡": "饮料", "饮料": "饮料", "可乐": "饮料",
  "早餐": "食品", "午饭": "食品", "午饭花了": "食品", "晚餐": "食品", "晚饭": "食品", "吃饭": "食品", "夜宵": "食品", "水果": "水果零食",
  "电影": "电影演出", "会员": "会员订阅", "视频会员": "会员订阅",
  "药": "药品", "买药": "药品", "医院": "检查治疗",
  "快递": "快递费", "话费": "电话费", "流量": "上网费",
  "修图": "修图费用", "外包": "外包劳务", "道具": "道具服装", "场地": "场地租赁",
};

// 合并规则：默认 + config 自定义 + 自学习（后者优先级高）
function getRules() {
  return { ...DEFAULT_RULES, ...(LOCAL_OPT.rules ?? {}), ...learnedRules };
}

// 排除词：文本含这些"实物商品"信号时，即使命中关键词也不走本地规则（交给 AI 判别）。
// 防止「咖啡机3000元」因含"咖啡"被误判成饮料、「奶茶味充电宝」被误判成电瓶车充电。
const LOCAL_EXCLUDE = /(?:机|杯|宝|壶|锅|设备|机器|模型|玩具|摆件|周边|联名|味|款|套装|烤箱|保温杯)/;

// 尝试本地识别单笔文本，命中规则则返回构造好的 recog，否则返回 null。
// 规则命中要求：文本能匹配到关键词 + 能解析出金额 + 分类名能在账本找到 ID + 未命中排除词。
function localRecognize(text) {
  if (LOCAL_OPT.enabled === false) return null;
  const rules = getRules();
  const t = text.trim();
  // 排除词保护：含实物商品信号 → 交给 AI
  if (LOCAL_EXCLUDE.test(t)) return null;
  // 关键词匹配（长词优先）
  let hitCat = null, hitKw = null;
  for (const kw of Object.keys(rules).sort((a, b) => b.length - a.length)) {
    if (t.includes(kw)) { hitCat = rules[kw]; hitKw = kw; break; }
  }
  if (!hitCat) return null;
  const catId = categoryNameToId[hitCat];
  if (!catId) return null; // 玩家账本里没有这个分类名，交给 AI
  const amt = parseLocalAmount(t);
  if (!amt) return null; // 本地解析不出金额，交给 AI
  const time = parseLocalTime(t) ?? Math.floor(Date.now() / 1000);
  console.log(`[本地识别] 「${t}」命中「${hitKw}」-> ${hitCat} ${(amt.fen / 100).toFixed(2)}元（零AI）`);
  return {
    success: true,
    result: {
      type: 3, // 支出；本地规则仅处理支出（收入/转账场景少，交给 AI）
      categoryId: catId,
      sourceAmount: amt.fen,
      comment: t,
      time,
    },
    _local: true,
  };
}

// 统计句中的"金额词"数量（阿拉伯数字 / 中文数字+块元角分），只有 1 个就跳过拆分，省一次 AI 调用
const AMOUNT_TOKEN_RE = /\d+(?:\.\d+)?|[零一二三四五六七八九十百千万两]+(?=[块钱元角分])/g;
function countAmountTokens(s) {
  return (s.match(AMOUNT_TOKEN_RE) ?? []).length;
}

// 本地兜底拆分：按标点切成短句，保留含金额的短句（AI 超时/失败时用）
function localSplitExpenses(text) {
  const clauses = text.split(/[，,。；;、\n]+/).map(s => s.trim()).filter(Boolean);
  const parts = clauses.filter(c => countAmountTokens(c) >= 1);
  return parts.length > 1 ? parts : [text];
}

// 用 AI 把一句话拆成多笔独立消费（如「晚餐50打车20」-> ["晚餐花了50","打车花了20"]）
// AI 失败/超时时自动降级为本地按标点拆分，保证不回退到"整句合并记账"
async function aiSplitExpenses(text) {
  if (countAmountTokens(text) <= 1) return [text];
  if (!AI?.url) return [text];
  try {
    const body = {
      model: AI.model ?? "deepseek-chat",
      messages: [
        { role: "system", content: "你是记账助手。用户发来一段话，可能包含多笔消费/收入。请把每一笔独立拆成一条短句，必须保留原句中的金额数字和时间词（如昨天、上午），不得合并、改写或新增金额，也不得添加原句没有的信息。如果只有一笔或不是记账内容，就原样返回整句话。只输出一个 JSON 字符串数组，例如 [\"晚餐花了50\",\"打车花了20\"]，不要输出任何其他文字。" },
        { role: "user", content: text }
      ],
      temperature: 0
    };
    const res = await fetch(`${AI.url.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(AI.apiKey ? { "Authorization": `Bearer ${AI.apiKey}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45000)
    });
    const j = await res.json();
    const s = j?.choices?.[0]?.message?.content?.trim() ?? "";
    const m = s.match(/\[[\s\S]*\]/);
    if (!m) return localSplitExpenses(text);
    const arr = JSON.parse(m[0]);
    if (!Array.isArray(arr) || !arr.length) return localSplitExpenses(text);
    const parts = arr.map(x => String(x).trim()).filter(Boolean);
    // 防幻觉：拆分结果里至少要有金额词，否则本地拆分
    const valid = parts.filter(p => countAmountTokens(p) >= 1);
    if (!valid.length || valid.join("").length < text.length * 0.2) return localSplitExpenses(text);
    console.log(`[拆分] AI「${text}」-> ${valid.length} 笔: ${JSON.stringify(valid)}`);
    return valid;
  } catch (e) {
    console.log(`[拆分] AI失败，本地拆分: ${e?.message}`);
    return localSplitExpenses(text);
  }
}

async function ebkRecognize(text) {
  const res = await fetch(`${EBK.url}/api/v1/llm/transactions/recognize_text.json`, { method: "POST", headers: ebkHeaders(), body: JSON.stringify({ text }) });
  return await res.json();
}
async function ebkAddTransaction(recog, tagIds = []) {
  const r = recog?.result ?? {};
  const body = { type: r.type ?? 3, categoryId: String(r.categoryId ?? ""), sourceAmount: r.sourceAmount ?? 0, comment: r.comment ?? "", time: r.time ?? Math.floor(Date.now()/1000), sourceAccountId: EBK.sourceAccountId };
  if (tagIds.length > 0) body.tagIds = tagIds;
  const res = await fetch(`${EBK.url}/api/v1/transactions/add.json`, { method: "POST", headers: ebkHeaders(), body: JSON.stringify(body) });
  return await res.json();
}

// 按账号名找到对应记账人配置；找不到时回退到第一个人（兼容旧配置）
function findPerson(name) { return persons.find(p => p.name === name) ?? primary; }
function tagIdOf(name) { return findPerson(name).tagId; }

// 根据消息文本 + 发送人判断记账人标签（支持任意人数）
// senderName: 发消息的微信账号名，默认记到这个人；文本里明确提到谁就记到谁
function detectPerson(text, senderName) {
  const self = findPerson(senderName);
  for (const p of persons) {
    const kws = p.keywords?.length ? p.keywords : [p.name];
    if (kws.length && new RegExp(kws.map(escapeRe).join("|")).test(text || "")) {
      return { tagIds: p.tagId ? [p.tagId] : [], label: p.name };
    }
  }
  return { tagIds: self.tagId ? [self.tagId] : [], label: self.name };
}
function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

async function handleImage(item) {
  try {
    const imageItem = item?.image_item;
    if (!imageItem) return "图片信息缺失";
    const fullUrl = imageItem.media?.full_url;
    const aesKeyHex = imageItem.aeskey;
    if (!fullUrl || !aesKeyHex) return "图片下载信息缺失";
    const resp = await fetch(fullUrl);
    const encryptedBuf = Buffer.from(await resp.arrayBuffer());
    const key = Buffer.from(aesKeyHex, "hex");
    const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
    decipher.setAutoPadding(false);
    const decrypted = Buffer.concat([decipher.update(encryptedBuf), decipher.final()]);
    const isJpeg = decrypted[0]===0xFF && decrypted[1]===0xD8;
    const isPng = decrypted[0]===0x89 && decrypted[1]===0x50;
    if (!isJpeg && !isPng) return "不支持的图片格式";
    const ext = isJpeg ? "jpg" : "png";
    const mime = isJpeg ? "image/jpeg" : "image/png";
    const form = new FormData();
    form.append("image", new Blob([decrypted], { type: mime }), `receipt.${ext}`);
    const res = await fetch(`${EBK.url}/api/v1/llm/transactions/recognize_receipt_image.json`, { method: "POST", headers: { "Authorization": `Bearer ${ebkToken}`, ...TZ_HEADERS }, body: form });
    const recog = await res.json();
    if (!recog?.success) return "图片识别失败：" + (recog?.errorMessage ?? "未知错误");
    const r = recog.result;
    // 计算图片内容指纹（SHA256）
    const hash = crypto.createHash("sha256").update(decrypted).digest("hex");
    return { recog, yuan: (r.sourceAmount/100).toFixed(2), comment: r.comment ?? "图片账单", imageHash: hash };
  } catch (e) { return "图片处理出错：" + e?.message; }
}

async function handleText(text, senderName = primary.name) {
  const t = text.trim();
  if (t === "/help" || t === "帮助" || t === "菜单") {
    return COMMANDS_MSG + "\n\n💡 改推送时间：「简报改到23:00」「提醒改成12:30和18:00」「查看推送时间」\n💡 随时看简报：「今日简报」「本月开销」，问了就回你\n💡 建分类标签：「新建分类 摄影器材」「在食品饮料下建分类 坚果」「新建标签 孩子」";
  }

  // 定时任务设置（说一句就改，持久化并立即重排定时器）
  const schedReply = handleScheduleCommand(t, senderName);
  if (schedReply) return schedReply;

  // 新建分类/标签：机器人直接操作账本
  let cm = t.match(/^(?:新建|新增|添加|加个|加|建)(?:一个)?(?:支出|收入|转账)?分类\s*[：:]?\s*(.+)$/);
  let parentFromPrefix = null;
  if (!cm) {
    const pm0 = t.match(/^在\s*(.+?)\s*下(?:新建|新增|添加|加个|加|建)(?:一个)?(?:支出|收入|转账)?分类\s*[：:]?\s*(.+)$/);
    if (pm0) { parentFromPrefix = pm0[1].trim(); cm = [null, pm0[2]]; }
  }
  if (cm) {
    let name = cm[1].trim();
    let parent = parentFromPrefix;
    const pm = name.match(/^(.+?)\s*在\s*(.+?)\s*下$/);
    if (pm) { name = pm[1].trim(); parent = pm[2].trim(); }
    const type = /收入/.test(t) ? 1 : (/转账/.test(t) ? 3 : 2);
    const r = await ebkAddCategory(name, type, parent);
    if (!r.ok) return `新建分类失败：${r.error}`;
    return r.existed
      ? `分类「${name}」已经存在啦，不用重复建 ✅`
      : `已在账本新建${type === 1 ? "收入" : type === 3 ? "转账" : "支出"}分类「${name}」${parent ? `（在「${parent}」下）` : ""} ✅`;
  }
  cm = t.match(/^(?:新建|新增|添加|加个|加|建)(?:一个)?标签\s*[：:]?\s*(.+)$/);
  if (cm) {
    const name = cm[1].trim();
    const r = await ebkAddTag(name);
    if (!r.ok) return `新建标签失败：${r.error}`;
    return r.existed ? `标签「${name}」已经存在啦 ✅` : `已在账本新建标签「${name}」✅`;
  }

  // 寒暄/问候，友好回复
  if (/^(你好|您好|hi|hello|在吗|早上好|中午好|晚上好|晚安|谢谢|辛苦|ok|好的)[\s!！。.~～]*$/i.test(t)) {
    return MESSAGES.greeting ?? "你好呀～发句话就能记账，比如「吃饭花了45」，也可以直接甩付款截图 👋";
  }

  // 纠错学习：「奶茶归到饮料」「刚才那笔改成打车」等
  const correction = await handleCorrection(t);
  if (correction) return correction;

  // 撤销/删除指令
  if (/删掉最后一笔|删除最后一笔|撤销|撤回|删掉刚才|删除刚才|记错了|删错/.test(t)) {
    return await ebkDeleteLast(senderName);
  }

  // 今日/本月简报、开销：随时问，直接回给提问者（整本账，不按人过滤）
  if (/今日(?:的)?(?:收支|开销|消费|支出)?简报|今天(?:的)?(?:收支|开销|消费|支出)?简报|今日(?:的)?(?:开销|消费|支出)|今天(?:的)?(?:开销|消费|支出)/.test(t)) {
    return await buildReportText("today");
  }
  if (/(?:今月|本月|这个月|这月)(?:的)?(?:收支|开销|消费|支出)?简报|(?:今月|本月|这个月|这月)(?:的)?(?:开销|消费|支出)/.test(t)) {
    return await buildReportText("month");
  }

  // 查账指令
  if (/今天花了多少|今天花多少|今日支出|今天支出了|花了多少钱|今天花多少/.test(t)) {
    return await todaySummaryText(senderName);
  }
  if (/本月花了多少|这个月花了多少|本月支出|月支出/.test(t)) {
    return await ebkQueryRange(30, "本月", senderName);
  }
  if (/这周花了多少|本周花了多少|这周支出/.test(t)) {
    return await ebkQueryRange(7, "本周", senderName);
  }
  // 按人名查账（动态匹配配置里的记账人 + 关键词）
  for (const p of persons) {
    const kws = [...(p.keywords ?? []), p.name, `${p.name}花了多少`, `${p.name}支出`];
    if (kws.some(k => t.includes(k)) && /花多少|花了多少|支出|花费/.test(t)) {
      return await ebkQueryByPerson(p.name);
    }
  }

  // 判断是否含金额/记账相关关键词，没有则提示
  if (!/[0-9零一二三四五六七八九十百千万两]|元|块|钱|花|买|付|消费|支出|收入|工资|转账|还|充|购|缴|交/.test(t)) {
    return "我没看懂这是不是要记账 😅\n可以直接说「吃饭花了45」「打车28元」这种，或甩个付款截图";
  }

  if (!ebkToken) await ebkLogin();
  if (!ebkToken) return "账本连接失败";
  // 记录原文（供"刚才那笔改成XX"纠错关联）
  recentTexts.push(t);
  if (recentTexts.length > 10) recentTexts.shift();

  // 多笔消费拆分：一句话里有多笔时逐笔识别，各自正确分类
  const parts = await aiSplitExpenses(t);

  // 第一优先：本地规则命中（零 AI 调用、秒级）
  const localRecogs = parts.map(p => localRecognize(p));

  // 第二优先：本地没命中的笔，并行调 AI 识别（改造1：串行 -> 并行，3笔从24s压到约8s）
  const aiIdx = parts.map((p, i) => localRecogs[i] ? -1 : i).filter(i => i >= 0);
  let aiResults = [];
  if (aiIdx.length > 0) {
    aiResults = await Promise.all(aiIdx.map(async (i) => {
      try { return { i, recog: await ebkRecognize(parts[i]) }; }
      catch (e) { console.log(`[识别] 第${i+1}笔AI识别失败: ${e?.message}`); return { i, recog: null }; }
    }));
  }

  // 按原顺序组装结果
  const byIndex = {};
  for (const { i, recog } of aiResults) byIndex[i] = recog;
  const items = [];
  for (let i = 0; i < parts.length; i++) {
    let recog = localRecogs[i] ?? byIndex[i];
    if (!recog?.success) continue;
    const r = recog.result;
    if (!r || !r.sourceAmount) continue;
    // AI 结果也用本地解析的金额/时间校正（中文数字金额更准、补记时间更准）
    if (!recog._local) {
      const amt = parseLocalAmount(parts[i]);
      if (amt && amt.confident && amt.fen > 0 && amt.fen !== r.sourceAmount) {
        console.log(`[校正] 金额 ${r.sourceAmount} -> ${amt.fen} 分（本地高置信解析）`);
        r.sourceAmount = amt.fen;
      }
      const tLocal = parseLocalTime(parts[i]);
      if (tLocal) r.time = tLocal;
    }
    items.push({ recog, yuan: (r.sourceAmount/100).toFixed(2), comment: r.comment ?? parts[i] });
  }
  if (!items.length) return "没识别出金额，换个说法试试（如「吃饭花了50」）";
  return { items };
}

// 按人查账（按标签筛选）
async function ebkQueryByPerson(label) {
  try {
    if (!ebkToken) await ebkLogin();
    // 查标签 id
    const tagRes = await fetch(`${EBK.url}/api/v1/transaction/tags/list.json`, { method: "GET", headers: ebkHeaders() });
    const tagData = await tagRes.json();
    const tags = tagData?.result ?? [];
    const tag = tags.find(t => t.name === label);
    if (!tag) return `未找到「${label}」标签`;
    const tagId = String(tag.id);
    const res = await fetch(`${EBK.url}/api/v1/transactions/list.json?count=49`, { method: "GET", headers: ebkHeaders() });
    const data = await res.json();
    const items = data?.result?.items ?? [];
    const filtered = items.filter(t => (t.tagIds ?? []).map(String).includes(tagId));
    if (filtered.length === 0) return `「${label}」还没有记账记录`;
    let exp = 0, inc = 0;
    for (const t of filtered) {
      const amt = t.sourceAmount ?? 0;
      if (t.type === 3) exp += amt;
      else if (t.type === 2) inc += amt;
    }
    const yuan = (v) => (v/100).toFixed(2);
    let msg = `「${label}」共 ${filtered.length} 笔\n支出 ${yuan(exp)} 元`;
    if (inc > 0) msg += `，收入 ${yuan(inc)} 元`;
    return msg;
  } catch(e) { return "查询出错：" + e?.message; }
}

// 今日支出汇总（文字版，供"今天花了多少"查询）
async function todaySummaryText(senderName = primary.name) {
  try {
    if (!ebkToken) await ebkLogin();
    let txns = await ebkListToday();
    // 按当前说话人过滤（只查自己的账）
    const targetTagId = tagIdOf(senderName);
    txns = txns.filter(t => (t.tagIds ?? []).map(String).includes(String(targetTagId)));
    if (txns.length === 0) return "你今天还没有记账哦～";
    let totalExpense = 0, totalIncome = 0;
    const catMap = {};
    for (const t of txns) {
      const amt = t.sourceAmount ?? 0;
      if (t.type === 3) { totalExpense += amt; const cat = t.category?.name ?? "其他"; catMap[cat] = (catMap[cat] ?? 0) + amt; }
      else if (t.type === 2) totalIncome += amt;
    }
    const yuan = (v) => (v/100).toFixed(2);
    let msg = `今日共 ${txns.length} 笔，支出 ${yuan(totalExpense)} 元`;
    if (totalIncome > 0) msg += `，收入 ${yuan(totalIncome)} 元`;
    msg += "\n\n分类：\n";
    const sorted = Object.entries(catMap).sort((a,b)=>b[1]-a[1]);
    for (const [cat, amt] of sorted) msg += `  ${cat}：${yuan(amt)} 元\n`;
    return msg.trim();
  } catch(e) { return "查询出错：" + e?.message; }
}

// 删除最后一笔（撤销）
async function ebkDeleteLast(senderName) {
  try {
    if (!ebkToken) await ebkLogin();
    const res = await fetch(`${EBK.url}/api/v1/transactions/list.json?count=49`, { method: "GET", headers: ebkHeaders() });
    const data = await res.json();
    const items = data?.result?.items ?? [];
    // 目标标签：当前说话人的标签
    const targetTagId = tagIdOf(senderName);
    // 找该说话人最近的一笔记账（排除余额调整 type=1）
    const last = items.find(t => t.type !== 1 && (t.tagIds ?? []).map(String).includes(String(targetTagId)));
    if (!last) return "没有可删除的账（只删除你自己最近的一笔）";
    const del = await fetch(`${EBK.url}/api/v1/transactions/delete.json`, { method: "POST", headers: ebkHeaders(), body: JSON.stringify({ id: String(last.id) }) });
    const delResult = await del.json();
    if (delResult?.success) {
      const yuan = (last.sourceAmount/100).toFixed(2);
      return `已删除你最近的一笔：${last.comment ?? ""} ${yuan} 元 ✅`;
    }
    return "删除失败：" + (delResult?.errorMessage ?? "未知");
  } catch(e) { return "删除出错：" + e?.message; }
}

// 按时间范围 + 人查账（返回汇总）
async function ebkQueryRange(days, label, senderName = primary.name) {
  try {
    if (!ebkToken) await ebkLogin();
    const res = await fetch(`${EBK.url}/api/v1/transactions/list.json?count=49`, { method: "GET", headers: ebkHeaders() });
    const data = await res.json();
    const items = data?.result?.items ?? [];
    const now = Date.now()/1000;
    const start = now - days*86400;
    const targetTagId = tagIdOf(senderName);
    const filtered = items.filter(t => t.time >= start && t.type !== 1 && (t.tagIds ?? []).map(String).includes(String(targetTagId)));
    if (filtered.length === 0) return `${label}没有记账记录`;
    let exp = 0, inc = 0;
    const catMap = {};
    for (const t of filtered) {
      const amt = t.sourceAmount ?? 0;
      if (t.type === 3) { exp += amt; const cat = t.category?.name ?? "其他"; catMap[cat] = (catMap[cat] ?? 0) + amt; }
      else if (t.type === 2) inc += amt;
    }
    const yuan = (v) => (v/100).toFixed(2);
    let msg = `${label}：共 ${filtered.length} 笔\n支出 ${yuan(exp)} 元`;
    if (inc > 0) msg += `，收入 ${yuan(inc)} 元`;
    if (Object.keys(catMap).length > 0) {
      msg += "\n\n分类：\n";
      const sorted = Object.entries(catMap).sort((a,b)=>b[1]-a[1]);
      for (const [cat, amt] of sorted) msg += `  ${cat}：${yuan(amt)} 元\n`;
    }
    return msg.trim();
  } catch(e) { return "查询出错：" + e?.message; }
}

// ========== 每日简报 ==========
async function ebkListToday() {
  if (!ebkToken) await ebkLogin();
  const res = await fetch(`${EBK.url}/api/v1/transactions/list.json?count=49`, { method: "GET", headers: ebkHeaders() });
  const data = await res.json();
  const items = data?.result?.items ?? [];
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()/1000;
  return items.filter(t => t.time >= todayStart);
}

// ===== REPORT_QUERY_BEGIN =====
// 今日/本月简报：同一份文本既供定时推送，也供「随时问」直接回给提问者
async function ebkListByScope(scope) {
  if (!ebkToken) await ebkLogin();
  const res = await fetch(`${EBK.url}/api/v1/transactions/list.json?count=49`, { method: "GET", headers: ebkHeaders() });
  const data = await res.json();
  const items = data?.result?.items ?? [];
  const now = new Date();
  const start = scope === "month"
    ? new Date(now.getFullYear(), now.getMonth(), 1).getTime() / 1000
    : new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
  // type=1 是余额调整，不算开销
  return items.filter(t => t.time >= start && t.type !== 1);
}
async function buildReportText(scope = "today") {
  try {
    if (!ebkToken) await ebkLogin();
    const txns = await ebkListByScope(scope);
    const isMonth = scope === "month";
    const label = isMonth ? "本月" : "今日";
    if (txns.length === 0) return `${label}还没有记账哦～`;
    let totalExpense = 0, totalIncome = 0;
    const catMap = {};
    for (const t of txns) {
      const amt = t.sourceAmount ?? 0;
      if (t.type === 3) { totalExpense += amt; const cat = t.category?.name ?? "其他"; catMap[cat] = (catMap[cat] ?? 0) + amt; }
      else if (t.type === 2) totalIncome += amt;
    }
    const yuan = (v) => (v / 100).toFixed(2);
    let msg = `📊 ${label}收支简报\n━━━━━━━━━━\n总支出：${yuan(totalExpense)} 元\n`;
    if (totalIncome > 0) msg += `总收入：${yuan(totalIncome)} 元\n`;
    msg += `共 ${txns.length} 笔\n\n分类明细：\n`;
    const sorted = Object.entries(catMap).sort((a, b) => b[1] - a[1]);
    for (const [cat, amt] of sorted) msg += `  ${cat}：${yuan(amt)} 元\n`;
    msg += `\n单笔明细：\n`;
    for (const t of txns) {
      const cat = t.category?.name ?? "其他";
      const d = new Date(t.time * 1000);
      const ts = isMonth
        ? `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
        : d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      msg += `  ${ts} ${cat} ${yuan(t.sourceAmount)}元 ${t.comment ?? ""}\n`;
    }
    return msg.trim();
  } catch (e) { return "查询出错：" + e?.message; }
}
// ===== REPORT_QUERY_END =====

async function sendDailyReport() {
  try {
    const msg = await buildReportText("today");
    if (msg.includes("还没有记账哦")) { console.log("[简报] " + msg); return; }
    // 发给所有已绑定的账号
    let sent = 0;
    for (const [name, contact] of Object.entries(contactMap)) {
      if (contact.fromId && contact.contextToken) {
        await sendMsgWithToken(contact.fromId, contact.contextToken, msg, contact.botToken, contact.baseUrl);
        sent++;
      }
    }
    if (sent === 0 && lastContact.fromId && lastContact.contextToken) {
      await sendMsgWithToken(lastContact.fromId, lastContact.contextToken, msg, lastContact.botToken, lastContact.baseUrl);
      sent = 1;
    }
    console.log(`[简报] 已推送给 ${sent} 人`);
  } catch (e) { console.log("[简报] 出错：" + e?.message); }
}
async function dailyReportTimerLoop() {
  while (true) {
    const rpt = schedule.dailyReport ?? DEFAULT_SCHEDULE.dailyReport;
    if (rpt.enabled === false) { await sleepTimer(3600_000); continue; }
    const now = new Date();
    const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), rpt.hour ?? 22, rpt.minute ?? 30, 0);
    if (now >= target) target.setDate(target.getDate() + 1);
    console.log(`[简报] 下次推送：${target.toLocaleString('zh-CN')}`);
    await sleepTimer(target - now);
    await sendDailyReport();
  }
}

// 记账提醒：每天定时推送（时间可通过微信对话修改）
async function reminderTimerLoop() {
  while (true) {
    const all = schedule.reminders ?? DEFAULT_SCHEDULE.reminders;
    const times = all.filter(t => t.enabled !== false)
      .map(t => ({ h: t.hour ?? 13, m: t.minute ?? 0 }))
      .sort((a, b) => a.h - b.h || a.m - b.m);
    if (times.length === 0) { await sleepTimer(3600_000); continue; }
    const now = new Date();
    // 找下一个提醒时间（取所有未来时间里最早的一个）
    let nextTarget = null;
    for (const t of times) {
      const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), t.h, t.m, 0);
      if (target > now && (!nextTarget || target < nextTarget)) nextTarget = target;
    }
    // 今天的时间都过了，等明天的第一个
    if (!nextTarget) {
      nextTarget = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, times[0].h, times[0].m, 0);
    }
    console.log(`[提醒] 下次提醒：${nextTarget.toLocaleString('zh-CN')}`);
    await sleepTimer(nextTarget - now);
    await sendReminder();
  }
}

async function sendReminder() {
  try {
    const now = new Date();
    const hour = now.getHours();
    let msg;
    if (hour >= 12 && hour < 18) {
      msg = MESSAGES.reminderNoon ?? "⏰ 中午啦，记得记一笔今天的开销哦～\n发句话或甩张截图就行，比如「午饭花了25」";
    } else {
      msg = MESSAGES.reminderEvening ?? "⏰ 晚上好，今天的花销都记了吗？\n发句话或甩张截图就能记，比如「晚饭花了30」";
    }
    let sent = 0;
    for (const [name, contact] of Object.entries(contactMap)) {
      if (contact.fromId && contact.contextToken) {
        await sendMsgWithToken(contact.fromId, contact.contextToken, msg, contact.botToken, contact.baseUrl);
        sent++;
      }
    }
    if (sent === 0 && lastContact.fromId && lastContact.contextToken) {
      await sendMsgWithToken(lastContact.fromId, lastContact.contextToken, msg, lastContact.botToken, lastContact.baseUrl);
      sent = 1;
    }
    console.log(`[提醒] 已推送给 ${sent} 人`);
  } catch (e) { console.log("[提醒] 出错：" + e?.message); }
}

// ========== 消息发送 ==========
async function sendMsgWithToken(toId, contextToken, text, token, baseUrl) {
  if (!toId || !contextToken) { console.log("[通知] " + text); return; }
  try {
    const clientId = `openclaw-weixin-${Math.floor(Math.random()*0xFFFFFFFF).toString(16).padStart(8,"0")}`;
    await apiPost("ilink/bot/sendmessage", { msg: { from_user_id:"", to_user_id:toId, client_id:clientId, message_type:2, message_state:2, context_token:contextToken, item_list:[{type:1,text_item:{text}}] }, base_info:{channel_version:"1.0.2"} }, token, baseUrl);
  } catch(e) { console.log("[通知] 发送失败: " + e?.message); }
}

// ========== 单账号消息监听循环 ==========
async function listenAccount(acc) {
  console.log(`[${acc.name}] 开始监听...`);
  while (true) {
    try {
      const result = await apiPost("ilink/bot/getupdates", { get_updates_buf: acc.getUpdatesBuf, base_info:{channel_version:"1.0.2"} }, acc.botToken, acc.baseUrl);
      acc.getUpdatesBuf = result.get_updates_buf ?? acc.getUpdatesBuf;
      // 定期保存游标，防止重启后消息重放（每处理一批就保存一次）
      saveAccounts();
      for (const msg of result.msgs ?? []) {
        if (msg.message_type !== 1) continue;
        // 去重：同一 msg_id 不重复处理
        const msgId = msg.message_id ?? msg.item_list?.[0]?.msg_id ?? null;
        if (msgId && processedMsgs.has(msgId)) { continue; }
        if (msgId) { processedMsgs.add(msgId); saveProcessedMsgs(); }
        const item = msg.item_list?.[0];
        const itemType = item?.type;
        const fromId = msg.from_user_id, contextToken = msg.context_token;
        // 记录这个账号的 openid
        if (!acc.ownerOpenid) { acc.ownerOpenid = fromId; saveAccounts(); }
        lastContact = { fromId, contextToken, botToken: acc.botToken, baseUrl: acc.baseUrl };
        contactMap[acc.name] = { fromId, contextToken, botToken: acc.botToken, baseUrl: acc.baseUrl };
        saveContacts();
        const senderName = acc.name;

        // 图片
        if (itemType === 2) {
          console.log(`[${acc.name}] 收到图片`);
          const img = await handleImage(item);
          let reply;
          if (typeof img === "string") { reply = img; }
          else if (img.imageHash && imageHashes.has(img.imageHash)) {
            reply = "这张图刚刚已经记过账啦，不用重复发哦～";
          }
          else {
            if (img.imageHash) { imageHashes.add(img.imageHash); saveImageHashes(); }
            const person = detectPerson("", senderName);
            const added = await ebkAddTransaction(img.recog, person.tagIds);
            const imgTypeLabel = (img.recog?.result?.type ?? 3) === 2 ? "收入" : "支出";
            reply = added?.success ? `已记账 ✅\n${imgTypeLabel} ${img.yuan} 元${person.label ? `（${person.label}）` : ""}\n备注：${img.comment}` : "写入失败：" + (added?.errorMessage ?? "未知");
          }
          await sendMsgWithToken(fromId, contextToken, reply, acc.botToken, acc.baseUrl);
          continue;
        }
        // 语音
        if (itemType === 3) {
          await sendMsgWithToken(fromId, contextToken, "语音功能开发中，请发文字或图片", acc.botToken, acc.baseUrl);
          continue;
        }
        // 文字
        const text = item?.text_item?.text ?? "";
        console.log(`[${acc.name}] 收到消息: ${text}`);
        const result2 = await handleText(text, senderName);
        let reply;
        if (typeof result2 === "string") { reply = result2; }
        else {
          const person = detectPerson(text, senderName);
          const items = result2.items ?? [result2];
          if (items.length === 1) {
            const it = items[0];
            const added = await ebkAddTransaction(it.recog, person.tagIds);
            const typeLabel = (it.recog?.result?.type ?? 3) === 2 ? "收入" : "支出";
            reply = added?.success ? `已记账 ✅\n${typeLabel} ${it.yuan} 元${person.label ? `（${person.label}）` : ""}\n备注：${it.comment}` : "写入失败：" + (added?.errorMessage ?? "未知");
          } else {
            const lines = [];
            let okCount = 0;
            for (const it of items) {
              const added = await ebkAddTransaction(it.recog, person.tagIds);
              const typeLabel = (it.recog?.result?.type ?? 3) === 2 ? "收入" : "支出";
              if (added?.success) { okCount++; lines.push(`✅ ${typeLabel} ${it.yuan} 元 · ${it.comment}`); }
              else { lines.push(`❌ ${it.comment}：${added?.errorMessage ?? "未知错误"}`); }
            }
            reply = (okCount === items.length ? `已记账 ${okCount} 笔 ✅${person.label ? `（${person.label}）` : ""}\n` : `记账完成 ${okCount}/${items.length} 笔\n`) + lines.join("\n");
          }
        }
        await sendMsgWithToken(fromId, contextToken, reply, acc.botToken, acc.baseUrl);
      }
    } catch (e) {
      console.log(`[${acc.name}] 轮询出错: ${e?.message}，2秒后重试`);
      await sleep(2000);
    }
  }
}

// ========== 账号登录/加载 ==========
function saveAccounts() {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts.map(a => ({ name: a.name, botToken: a.botToken, baseUrl: a.baseUrl, getUpdatesBuf: a.getUpdatesBuf, ownerOpenid: a.ownerOpenid })), null, 2));
}
function saveProcessedMsgs() {
  fs.writeFileSync(PROCESSED_MSGS_FILE, JSON.stringify([...processedMsgs].slice(-500)));
}
function saveImageHashes() {
  fs.writeFileSync(IMAGE_HASHES_FILE, JSON.stringify([...imageHashes].slice(-200)));
}
function saveContacts() {
  fs.writeFileSync(CONTACT_FILE, JSON.stringify(contactMap, null, 2));
}

async function loginOneAccount(name) {
  console.log(`\n===== 请用「${name}」的微信扫码 =====`);
  const { qrcode, qrcode_img_content } = await fetch(`${BASE_URL}/ilink/bot/get_bot_qrcode?bot_type=3`).then(r=>r.json());
  if (qrcode_img_content) {
    const content = String(qrcode_img_content);
    if (content.startsWith("http")) { console.log(`${name} 二维码链接: ${content}`); }
    else { const p = `${DATA_DIR}/qrcode_${name}.png`; fs.writeFileSync(p, Buffer.from(content.startsWith("data:image/") ? content.split(",")[1] : content, "base64")); console.log(`${name} 二维码已保存 ${p}`); }
  }
  console.log(`等待「${name}」扫码...`);
  while (true) {
    const status = await fetch(`${BASE_URL}/ilink/bot/get_qrcode_status?qrcode=${qrcode}`).then(r=>r.json());
    if (status.status === "confirmed") {
      const acc = { name, botToken: status.bot_token, baseUrl: status.baseurl ?? BASE_URL, getUpdatesBuf: "", ownerOpenid: null };
      console.log(`「${name}」登录成功！`);
      return acc;
    }
    await sleep(1000);
  }
}

// ========== 启动 ==========
console.log("微信记账助手（多账号版）启动...");
await ebkLogin();
// 本地识别优化：加载分类映射 + 学习规则
await loadCategoryMap();
loadLearnedRules();

// 加载已处理的 msg_id（去重）
if (fs.existsSync(PROCESSED_MSGS_FILE)) {
  try { processedMsgs = new Set(JSON.parse(fs.readFileSync(PROCESSED_MSGS_FILE, "utf-8"))); }
  catch(e) { processedMsgs = new Set(); }
}
if (fs.existsSync(IMAGE_HASHES_FILE)) {
  try { imageHashes = new Set(JSON.parse(fs.readFileSync(IMAGE_HASHES_FILE, "utf-8"))); }
  catch(e) { imageHashes = new Set(); }
}
// 加载已保存的联系人（供简报推送用）
if (fs.existsSync(CONTACT_FILE)) {
  try { Object.assign(contactMap, JSON.parse(fs.readFileSync(CONTACT_FILE, "utf-8"))); console.log("已加载联系人"); }
  catch(e) {}
}

// 加载已保存的账号
if (fs.existsSync(ACCOUNTS_FILE)) {
  try { accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, "utf-8")); console.log(`已加载 ${accounts.length} 个账号`); }
  catch(e) { accounts = []; }
}

// 已绑定的账号立即开始监听（不阻塞）
const boundAccounts = accounts.filter(a => a.botToken);
const tasks = boundAccounts.map(a => listenAccount(a));
tasks.push(dailyReportTimerLoop());
tasks.push(reminderTimerLoop());

// 未绑定的账号异步扫码（不阻塞已绑定的监听）
const missingNames = ALL_NAMES.filter(n => !accounts.map(a => a.name).includes(n));
if (missingNames.length > 0) {
  console.log(`\n共 ${boundAccounts.length} 个账号在线，待扫码：${missingNames.join("、")}`);
  // 异步处理每个待扫码账号
  for (const name of missingNames) {
    (async () => {
      console.log(`===== 请用「${name}」的微信扫码 =====`);
      const acc = await loginOneAccount(name);
      accounts.push(acc);
      saveAccounts();
      console.log(`「${name}」扫码成功，开始监听`);
      await listenAccount(acc);
    })();
  }
} else {
  console.log(`\n共 ${accounts.length} 个账号在线：${accounts.map(a=>a.name).join("、")}`);
}

await Promise.all(tasks);
