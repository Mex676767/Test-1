// Missed chat (VR-MC-01): decides from one archived LiveChat conversation whether an agent missed it. Pure: no
// network, no clock. Rules as given by the owner on 24 December 2026.
//
// Counts:
//   archive     the customer is still waiting (no real answer after their message) and the chat was closed 5 or more
//               DISPLAYED minutes later. Follow-ups, "never replied" and "only greeted" are all this case.
//   autoAssign  "Chat assigned to B because A hasn't replied in 1 minutes": missed for A. B is judged separately.
// A slow first reply is NOT a missed chat (paused since 16 December 2026).
//
// Only agents named "R.…" are counted (owner, 24 December 2026).
//
// The rules are about meaning and this file only sees words, so a case that is not clear is answered as "check" (a
// person decides) and never counted as missed.
import { klDay, klTime } from "./transcripts.js";

export const MISSED_MINUTES = 5;
export const MAINTENANCE_FROM = "2026-12-19"; // the payment maintenance period; no end date yet

export const NOT_COUNTED = {
  answered: "The agent had the last word",
  holding: "Last agent message is a holding line (follow-up case)",
  closed: "Full closing sent, customer only replied ok / thanks",
  tooSoon: "Customer wrote less than 5 displayed minutes before the chat closed",
  maintenance: "Maintenance chat (deposit or withdrawal problem)",
  invalid: "Invalid Chat (hi, thanks, picture or one unclear message only)",
  nonVvip: "Non-VVIP",
  noId: "No ID given",
  account: "Asked to close, delete, lock or block the account, or to stop contacting",
  otherTeam: "Transferred to another team, the end is their part",
  noCustomer: "The customer never wrote (outreach)",
  noAgent: "No agent in the chat (bot only)",
  open: "No closing line in the archive",
  otherAgent: "The agent's name does not start with R.",
};

const clean = (value) => String(value ?? "").trim();
const COUNTED_AGENT = /^r\s*\./i;
const squash = (value) => clean(value).normalize("NFKC").replace(/[’‘`]/g, "'").replace(/\s+/g, " ").toLowerCase();
const minuteOf = (ms) => Math.floor(ms / 60_000); // displayed minutes: 10:07:59 to 10:12:01 is 5
const displayedMinutes = (from, to) => minuteOf(to) - minuteOf(from);

// ---- what a message is ----

const FILLER = /^(ok+|oka+y+|oke+y*|okok|okie|k|baik(lah)?|noted|alright|sure|yes|ya+|ye+|yup|thanks?|thank|you|u|tq+|ty|tqsm|terima|kasih|trima|kasi|tima|makasih|very|much|so|a|lot|got|it|faham|boleh|bole|can|good|great|nice|best|xpe|takpe|done|bye|see|boss+|bos+|bosku|bossku|sis|kak|akak|bro|abang|bang|sir|miss|dear|moi|amoi|oo+h?|ouhh?|oh|ah|haha+|hehe+|la+h?|yer?|lo+r?|2|好的?|好滴|谢谢你?|謝謝|多谢|收到|行|可以|明白|了|老板)$/;
const GREET_WORD = /^(h+i+|hel+o+|hal+o+|hey+|hai+|helo|morning|good|afternoon|evening|night|selamat|pagi|petang|malam|tengah ?hari|assalamualaikum|salam|w?slm|p|boss+|bos+|bossku|bosku|sis|kak|akak|bro|abang|bang|sir|miss|moi|amoi|dear|there|admin|cs|team|你好|您好|哈喽|嗨|早|早安|早上好|晚上好|在吗|老板)$/;
const words = (text) => squash(text).replace(/\btak ?(pe|apa)\b/g, "takpe").replace(/[^\p{L}\p{N}'\s?]/gu, " ").replace(/\?/g, " ? ").split(" ").filter(Boolean);
// Nothing but emoji, stickers or punctuation other than a question mark.
const isBlank = (text) => words(text).length === 0;
const hasYesNoOnly = (list) => list.every((word) => FILLER.test(word));
export const isAcknowledgement = (text) => { const list = words(text); return !list.includes("?") && hasYesNoOnly(list); };
const isGreetingWord = (text) => { const list = words(text); return list.length > 0 && list.every((word) => GREET_WORD.test(word)); };
const isTrivial = (text) => isBlank(text) || isAcknowledgement(text) || isGreetingWord(text);

const BANNER = /welcome to .{1,30}(priority support|live ?chat)\s*!|live chat upgraded|live chat experience just leveled up/i;
const BOT_ACCOUNT = /^\w+ support$/i; // the brand's own account ("ONG66 SUPPORT"), nobody types there
const GREETING = [
  /\b(here|sini)\b.{0,40}\b(assist|help|vvip|support|bantu)|\b(assist|help|assisting|helping) (you|u)\b/,
  /welcome (back|to)\b/, /\b(i'?m|i am|saya|im)\b.{0,30}\b(here|sini)\b/, /^(h+i+|hel+o+|hai+|hey)\b.{0,30}\b(here|sini)\b/,
  /how (can|may) i (help|assist)/, /(apa|ape|ada apa).{0,25}(bantu|tolong)/, /有什么.{0,8}(帮|协助)/, /(为您|帮您)服务/,
  /(chat|line).{0,30}(transfer|take ?over|terputus)|take ?over chat/,
];
const isGreeting = (text) => text.length <= 260 && !/any ?thing else|other (question|inquir)|apa-?apa lagi|lain lagi|还有/.test(text) && (GREETING.some((re) => re.test(text)) || isGreetingWord(text));

const HOLDING = /\b(please|kindly|pls|plz)\b.{0,20}\bwait\b|\bwait\b.{0,15}\b(moment|a while|sec|sekejap|ya|boss?)\b|\b(one|a|1) (moment|min(ute)?s?|sec(ond)?s?)\b|just a (moment|sec)|give me (a|one|some)|(let me|allow me|i'?ll|i will).{0,25}\bcheck|\b(tunggu|tggu|tgu|jap|kejap|sekejap|sebentar|seketika)\b|\b(saya|sy|amoi|moi|team|kami).{0,20}\b(check|cek|semak)\b|\b(checking|follow(ing)? up)\b|(稍等|等一下|等等|查一下|帮您查|请等)/;
const THANKS = /\b(thank(s| you)?|tq+|terima ?kasih?|trima kasih|appreciate)\b|谢谢|感谢|多谢/;
const INVITE_BACK = /\b(contact|reach|text|message|msg|chat|pm|find|cari|hubungi|roger|tanya|dm)\b.{0,45}\b(us|me|again|any ?time|sini|kami|saya|amoi|lagi|semula|bila ?bila|yaa*)\b|\b(any ?time|bila-?bila masa)\b|\b(if|kalau|jika|sekiranya)\b.{0,45}\b(inquir(y|ies)|enquir(y|ies)|question|anything|help|apa|bantuan|pertanyaan|soalan)\b|see you|jumpa lagi|(随时|再)(来|联系|找)|欢迎.{0,6}(再|随时)/;

const TOPIC = /withdr\w*|withdrew|with draw\w*|wi[td]h?dr?aw\w*|witdaw|\bwd\b|\bcuci\w*|pengeluaran|\bkeluar(kan)? (duit|wang)|cash ?(out|in)|\bdep(o|osit)\w*|\btop ?up\b|\b(duit|duet|wang|money|fund)\b|payment|transaction|transaksi|refund|提款|出款|取款|提現|提现|充值|存款|到账|到帳|入账|钱/;
const PROBLEM = /\b(pending|reject\w*|delay\w*|slow|lambat|lmbt|stuck|fail\w*|gagal|cancel\w*|batal\w*|problem|masalah|error|not (yet|received|credited|in)|ha(ve|s)n'?t|belum|blm|blom|cannot|can'?t|cant|unable|still|masih|lama|lame|lembab|bila|when|berapa (jam|hari|lama)|how long|kenapa|knp|why|mana)\b|\b(belum|blm|blom|bila|tak|tk|x|xde|tiada|tidak|tdk) ?(\w+ )?(masuk|msuk|msk|terima|dapat|dpt|sampai|settle|bayar|boleh|bole|lepas)|没到|沒到|未到|未收|问题|問題|拿不|等了|还没|還沒|没收到|不到|不能|不出|几时|幾時|失败|拒绝|多久|什么时候|慢/;
const NOT_IN = /\b(belum|blm|blom|tak|tk|x) ?(masuk|msuk|msk)\b|not credited|没到账|未到账|还没到/;
const UNDER_MAINTENANCE = /maint[ea]i?n\w*|penyelenggaraan|payment gateway|\bpg\b|维护|維護|维修|維修/;
const BANK_DELAY = /(withdraw\w*|deposit\w*|transaction|transaksi|pengeluaran|\bwd\b|cuci).{0,60}(delay|lambat|unstable|tidak stabil|tak stabil|finance|bank|lewat)|(finance|bank|payment) team/;
const LONG_WAIT = /\d+ ?(jam|hours?|hrs?|hari|days?|小时|天)|(dah|sudah|berapa|brp) (lama|lame|hari|jam)/;
const BONUS = /bonus|ang ?pa[ou]w?|ang ?pow|redeem|cash ?back|rebate|free ?(spin|credit|kredit)|\bclaim|红包|紅包|优惠|奖金/;

const ACCOUNT = /\b(tutup|delete|del|padam|close|lock|block|blok|buang|hapus|deactivate|remove|terminate|ban)\b.{0,30}\b(akaun|akaunt|account|acc|acct|id|username)\b|\b(stop|jangan|berhenti|dont|don't|do not|tak payah|no need)\b.{0,20}\b(contact|call|text|msg|message|mesej|whatsapp|wasap|hubungi|kacau|ganggu)|(关闭|注销|删除|封).{0,6}(账号|账户|户口|帳號)|不要.{0,4}(联系|打扰|打给)/;
const NON_VVIP_NOTE = /\bnon[- ]*v?vip\b|\b(not|bukan)\b.{0,6}\bv?vip\b/;

// ---- the system lines, worded as LiveChat's archive has them ----

const CLOSED_LINE = /^chat archived\b|\barchived the chat$|\bleft the chat$/i;
const ASSIGNED_LINE = /^chat (?:re-?)?assigned to (.+?)(?: because (.+?) (hasn't replied|had .+|has .+|.*))?$/i;
const TRANSFER_LINE = /^(.+?) transferred the chat to (.+?)$/i;
const OUR_GROUP = /priority|\bvvip\b|retention/i;

function fill(event) {
  const vars = event.text_vars && typeof event.text_vars === "object" ? event.text_vars : {};
  return clean(event.text).replace(/[’‘]/g, "'").replace(/%(\w+)%/g, (all, name) => clean(Array.isArray(vars[name]) ? vars[name].join(", ") : vars[name]) || all).replace(/\s*\.$/, "");
}

function readEvents(thread, users) {
  const people = new Map((users || []).map((user) => [clean(user.id), user]));
  const list = [];
  for (const [index, event] of (Array.isArray(thread.events) ? thread.events : []).entries()) {
    const at = Date.parse(event?.created_at || "");
    if (!Number.isFinite(at)) continue;
    const author = people.get(clean(event.author_id));
    if (event.type === "system_message") { list.push({ kind: "system", at, index, text: fill(event) }); continue; }
    if (!["message", "file", "rich_message", "filled_form"].includes(event.type) || !author) continue;
    const text = event.type === "message" ? clean(event.text) : "";
    if (author.type === "customer") {
      // The pre-chat form is asked by LiveChat, it is not a message.
      if (event.type !== "filled_form") list.push({ kind: "customer", at, index, text, file: event.type === "file" });
    } else if (event.visibility === "agents") {
      list.push({ kind: "note", at, index, text });
    } else {
      const automatic = event.type === "rich_message" || event.properties?.lc2?.welcome_message === true || BANNER.test(text);
      list.push({ kind: "agent", at, index, text, file: event.type === "file", automatic, greeting: automatic || BOT_ACCOUNT.test(clean(author.name)) || /^frt-/.test(clean(event.custom_id)), name: clean(author.name) || clean(author.id) });
    }
  }
  return list.sort((a, b) => (a.at - b.at) || (a.index - b.index));
}

// Every agent message that is not a greeting is a real answer. A greeting only counts as one while that agent has
// said nothing else yet; a banner and the auto greeting never are.
function markGreetings(events) {
  const spoke = new Set();
  for (const event of events) {
    if (event.kind !== "agent" || event.greeting) continue;
    const text = squash(event.text);
    if (!spoke.has(event.name) && !event.file && isGreeting(text) && !HOLDING.test(text)) event.greeting = true;
    else spoke.add(event.name);
  }
}

const isFullClosing = (agentRun) => { const text = agentRun.map((event) => squash(event.text)).join(" \n "); return THANKS.test(text) && INVITE_BACK.test(text); };

// "yes" = a maintenance chat, "maybe" = a person should look, "" = not one.
function maintenanceState(customerText, agentText) {
  const problem = NOT_IN.test(customerText) || UNDER_MAINTENANCE.test(customerText) || (TOPIC.test(customerText) && PROBLEM.test(customerText));
  const agentSaysSo = UNDER_MAINTENANCE.test(agentText) || BANK_DELAY.test(agentText);
  // A bonus chat is scored as normal, also on a maintenance day; with both in it a person decides.
  if (problem || agentSaysSo) return BONUS.test(customerText) ? "maybe" : "yes";
  if (/\bpending\b/.test(customerText) || LONG_WAIT.test(customerText)) return "maybe";
  return TOPIC.test(customerText) && !BONUS.test(customerText) ? "maybe" : "";
}

// Chat-wide reasons not to score at all. `soft` ones only turn a finding into "check".
function exclusionOf(events, day, options) {
  const customer = events.filter((event) => event.kind === "customer");
  const customerText = customer.map((event) => squash(event.text)).join(" \n ");
  const agentText = events.filter((event) => event.kind === "agent" && !event.automatic).map((event) => squash(event.text)).join(" \n ");
  if (events.some((event) => event.kind === "note" && NON_VVIP_NOTE.test(squash(event.text)))) return { reason: "nonVvip" };
  const inPeriod = Boolean(options.maintenanceFrom) && day >= options.maintenanceFrom && (!options.maintenanceTo || day <= options.maintenanceTo);
  const maintenance = inPeriod ? maintenanceState(customerText, agentText) : "";
  if (maintenance === "yes") return { reason: "maintenance" };
  const real = customer.filter((event) => !event.file && !isTrivial(event.text));
  if (!real.length) return { reason: "invalid" };
  const said = real.flatMap((event) => words(event.text)).filter((word) => word !== "?" && !GREET_WORD.test(word));
  const clear = said.length > 2 || (said.join("").match(/\p{Script=Han}/gu) || []).length >= 3 || (TOPIC.test(customerText) && PROBLEM.test(customerText)) || NOT_IN.test(customerText);
  if (!clear) return said.length <= 1 && customer.filter((event) => !event.file).length === 1 ? { reason: "invalid" } : { soft: "It is not clear what the customer wanted" };
  if (maintenance === "maybe") return { soft: "Possibly a maintenance chat (deposit or withdrawal)" };
  return {};
}

// chat: { id, users, thread: { id, created_at, events } } as LiveChat's archive answers it.
// Returns { findings: [{ verdict: "missed"|"check", kind, agent, ... }], notCounted } where notCounted is a key of
// NOT_COUNTED, or "" when there is a finding.
export function judgeChat(chat, options = {}) {
  const settings = { maintenanceFrom: MAINTENANCE_FROM, maintenanceTo: "", ...options };
  const thread = chat?.thread || {};
  const all = readEvents(thread, chat?.users);
  const agentNames = new Set((chat?.users || []).filter((user) => user?.type === "agent").map((user) => clean(user.name)).filter(Boolean));
  const endIndex = all.findIndex((event) => event.kind === "system" && CLOSED_LINE.test(event.text));
  if (endIndex < 0) return { findings: [], notCounted: "open" };
  const end = all[endIndex];
  const events = all.slice(0, endIndex);
  if (!events.some((event) => event.kind === "customer")) return { findings: [], notCounted: "noCustomer" };
  markGreetings(events);

  const day = klDay(Date.parse(thread.created_at || "") || events[0].at);
  const excluded = exclusionOf(events, day, settings);
  if (excluded.reason) return { findings: [], notCounted: excluded.reason };

  const findings = [];
  let skipped = false;
  const add = (verdict, kind, agent, from, to, why, waiting) => {
    // A group is kept (as "check"): the agent who had the chat is not known, it can be an R. agent.
    if (!COUNTED_AGENT.test(agent) && !(kind === "archive" && unnamedGroup)) { skipped = true; return; }
    findings.push({
      verdict: verdict === "missed" && excluded.soft ? "check" : verdict, kind, agent,
      customerAt: klTime(from), endAt: klTime(to), minutes: displayedMinutes(from, to),
      why: excluded.soft ? `${why}. ${excluded.soft}` : why,
      lastMessage: (waiting.filter((event) => event.text).at(-1)?.text || (waiting.length ? "[picture or file]" : "")).replace(/\s+/g, " ").slice(0, 160),
    });
  };

  // Walk the chat: who holds it, whether it is with another team, and which customer messages wait for an answer.
  let holder = "";
  let heldSince = events[0].at;
  let otherTeam = false;
  let unnamedGroup = false;
  let waiting = [];
  let lastRun = []; // the agent's messages in a row before the customer's waiting ones
  let runOpen = false;
  for (const event of events) {
    if (event.kind === "customer") { waiting.push(event); runOpen = false; continue; }
    if (event.kind === "agent") {
      if (!BOT_ACCOUNT.test(event.name) && (!holder || !event.automatic)) { holder = event.name; unnamedGroup = false; }
      if (event.greeting) continue;
      if (!runOpen) lastRun = [];
      lastRun.push(event); runOpen = true; waiting = [];
      continue;
    }
    if (event.kind !== "system") continue;
    const assigned = ASSIGNED_LINE.exec(event.text);
    const moved = assigned ? null : TRANSFER_LINE.exec(event.text);
    if (assigned) {
      const [, to, from, reason = ""] = assigned;
      if (from && /hasn't replied/i.test(reason) && !otherTeam) {
        const onlyAck = waiting.length > 0 && waiting.every((item) => !item.file && (isBlank(item.text) || isAcknowledgement(item.text)));
        if (!(onlyAck && isFullClosing(lastRun))) add("missed", "autoAssign", from, waiting[0]?.at ?? event.at, event.at, `Given to ${to} because ${from} had not replied for 1 minute`, waiting);
      }
      holder = to; heldSince = event.at; otherTeam = false; unnamedGroup = false;
    } else if (moved) {
      const to = clean(moved[2]);
      const isAgent = agentNames.has(to) || /^R\./.test(to);
      heldSince = event.at;
      otherTeam = !isAgent && !OUR_GROUP.test(to);
      unnamedGroup = !isAgent && !otherTeam;
      holder = to;
    }
  }

  const done = (reason) => ({ findings, notCounted: findings.length ? "" : skipped ? "otherAgent" : reason });
  if (!holder) return done("noAgent");
  if (otherTeam) return done("otherTeam");
  const lastAnswer = squash(lastRun.at(-1)?.text);
  if (!waiting.length) return done(HOLDING.test(lastAnswer) && !isFullClosing(lastRun) ? "holding" : "answered");

  const last = waiting.at(-1);
  const real = waiting.filter((event) => event.file || !(isBlank(event.text) || isAcknowledgement(event.text)));
  if (!real.length && isFullClosing(lastRun)) return done("closed");
  if (!real.length && HOLDING.test(lastAnswer)) return done("holding");
  const account = waiting.filter((event) => ACCOUNT.test(squash(event.text)));
  const besides = real.filter((event) => !account.includes(event) && (event.file || words(event.text).length > 2));
  if (account.length && !besides.length) return done("account");

  // An agent who took the chat over is judged on their own part, so their wait starts when they got it.
  const from = Math.max(last.at, heldSince);
  const minutes = displayedMinutes(from, end.at);
  const firstWait = displayedMinutes(Math.max(waiting[0].at, heldSince), end.at);
  const neverAnswered = !lastRun.length;
  const why = neverAnswered
    ? events.some((event) => event.kind === "agent" && !event.automatic) ? "Only a greeting, the request was never answered" : "The agent never replied"
    : real.length > 1 ? "Customer followed up and got no reply" : "Customer's last message got no reply";
  if (minutes < MISSED_MINUTES) {
    if (real.length && neverAnswered && minutes >= 1) add("check", "archive", holder, from, end.at, `${why}, but the chat closed in under ${MISSED_MINUTES} minutes`, waiting);
    else if (real.length > 1 && firstWait >= MISSED_MINUTES) add("check", "archive", holder, waiting[0].at, end.at, `Follow-ups unanswered for ${firstWait} minutes, the last one came just before the chat closed`, waiting);
    else return done("tooSoon");
  } else if (!real.length) add("check", "archive", holder, from, end.at, "Customer's last message is only ok / thanks, with no full closing before it", waiting);
  else if (account.length) add("check", "archive", holder, from, end.at, "Asked to close or block the account, together with another message", waiting);
  else if (unnamedGroup) add("check", "archive", holder, from, end.at, `${why}. Transferred to a group, the archive does not say which agent had it`, waiting);
  else add("missed", "archive", holder, from, end.at, why, waiting);
  return done("");
}
