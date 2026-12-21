// Turning LiveChat archive threads into transcript rows (one row per message). Pure: no network, no clock.
// Used by the /livechat-transcripts endpoint (admin page download) and by scripts/pull-transcripts.mjs.
const KL_OFFSET_MS = 8 * 3_600_000;
const clean = (value) => String(value ?? "").trim();

export const TRANSCRIPT_MAX_RANGE_DAYS = 92;
export const klDayStartMs = (day) => (/^\d{4}-\d{2}-\d{2}$/.test(clean(day)) ? Date.parse(`${clean(day)}T00:00:00+08:00`) : NaN);
export const klDay = (ms) => new Date(ms + KL_OFFSET_MS).toISOString().slice(0, 10);
export const klTime = (ms) => (Number.isFinite(ms) ? new Date(ms + KL_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ") : "");
export const rfc3339 = (ms) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1000+00:00");

// The archive is filtered by when the conversation started. toMs is the first moment after the range.
export const archiveFilter = (fromMs, toMs) => ({ filters: { from: rfc3339(fromMs), to: rfc3339(toMs - 1) }, limit: 100, sort_order: "asc" });

export function threadRecord(license, chat, thread) {
  return {
    license, chatId: clean(chat.id), threadId: clean(thread.id), createdAt: clean(thread.created_at || thread.events?.[0]?.created_at),
    groupIds: thread.access?.group_ids || [], tags: thread.tags || [],
    users: (chat.users || []).map((user) => ({ id: clean(user.id), name: clean(user.name), email: clean(user.email), type: clean(user.type) })),
    events: Array.isArray(thread.events) ? thread.events : [],
  };
}

function eventText(event) {
  const text = clean(event.text);
  if (event.type === "file") return `[file] ${clean(event.name)} ${clean(event.url)}`.trim();
  if (event.type === "filled_form") return (event.fields || []).map((field) => `${clean(field.label)}: ${clean(field.answer?.label ?? field.answer ?? (field.answers || []).map((a) => a.label).join(", "))}`).join(" | ");
  if (event.type === "rich_message") return (event.elements || []).map((element) => [element.title, element.subtitle].map(clean).filter(Boolean).join(" - ")).filter(Boolean).join(" | ") || "[rich message]";
  return text || (["message", "system_message"].includes(event.type) ? "" : `[${clean(event.type)}]`);
}

export const TRANSCRIPT_HEAD = ["license", "chat_id", "thread_id", "chat_started_kl", "time_kl", "author_type", "author_name", "author_id", "event_type", "visibility", "text"];

export function messageRows(record) {
  const users = new Map(record.users.map((user) => [user.id, user]));
  return record.events.map((event) => {
    const author = users.get(clean(event.author_id));
    const system = event.type === "system_message" && !author;
    return [
      record.license, record.chatId, record.threadId, klTime(Date.parse(record.createdAt)), klTime(Date.parse(event.created_at || "")),
      system ? "system" : author?.type || "", system ? "" : author?.name || "", clean(event.author_id), clean(event.type), clean(event.visibility), eventText(event),
    ];
  });
}
