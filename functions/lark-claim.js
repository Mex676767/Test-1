import { adapt } from "./_lib/adapt.js";
import { isTrainingWrite } from "./_lib/training.js";
import { updateRecord, getRecord, toDisplay, inspectedToday, TABLE_REDEEM_CODE, TABLE_SPECIAL_RELOAD, TABLE_TELEGRAM28, TABLE_CHRISTMAS } from "./_lib/lark.js";
import { isPositiveBonusStatus, isUnavailableBonusStatus } from "./_lib/bonus-status.js";

// Says why the row cannot be claimed, so the agent knows what to look for in Lark.
function refusal(fields, statusOk, status) {
  const tail = " Press Look Up again.";
  if (!fields) return "This bonus row no longer exists in Lark." + tail;
  if (!statusOk) return (/^claimed$/i.test(status) ? "This bonus was already claimed."
    : status ? `This bonus's status in Lark is now "${status.slice(0, 60)}".` : "This bonus's status in Lark is now blank.") + tail;
  return "This bonus's inspection date in Lark is still in the future." + tail;
}

export async function handler(event) {
  try {
    const { source, recordId, chatLink, reclaim } = JSON.parse(event.body || "{}");
    if (isTrainingWrite({ recordId })) return { statusCode: 200, body: JSON.stringify({ ok: true, training: true }) };
    if (!source || !recordId) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "source and recordId are required" }) };
    }

    const tables = { telegram28: TABLE_TELEGRAM28, redeemCode: TABLE_REDEEM_CODE, specialReload: TABLE_SPECIAL_RELOAD, christmas: TABLE_CHRISTMAS };
    const table = Object.hasOwn(tables, source) ? tables[source] : null;
    if (!table) return { statusCode: 400, body: JSON.stringify({ ok: false, error: "Unknown or unconfigured bonus source." }) };
    const record = await getRecord(table, recordId);
    const fields = record?.fields;
    const status = toDisplay(fields?.Status).trim();
    const eligible = source === 'redeemCode' || source === 'christmas' ? !!status && !isUnavailableBonusStatus(status) : isPositiveBonusStatus(status);
    // An agent who claimed this row, then unclaimed it, may claim it again: unclaiming leaves the source row as Claimed.
    const ownReclaim = reclaim === true && /^claimed$/i.test(status);
    // Same rule as the lookup: only a future inspection date blocks it, never the expiry date.
    if (!fields || !(eligible || ownReclaim) || !inspectedToday(fields, 0)) {
      return { statusCode: 409, body: JSON.stringify({ ok: false, error: refusal(fields, eligible || ownReclaim, status) }) };
    }

    const liveChatLinkField = chatLink ? { link: chatLink, text: chatLink } : null;

    if (source === "telegram28") {
      await updateRecord(TABLE_TELEGRAM28, recordId, { "Status": "Claimed" });
    } else if (source === "redeemCode") {
      await updateRecord(TABLE_REDEEM_CODE, recordId, { "Status": "Claimed" });
    } else if (source === "christmas") {
      await updateRecord(TABLE_CHRISTMAS, recordId, { "Status": "Claimed" });
    } else if (source === "specialReload") {
      await updateRecord(TABLE_SPECIAL_RELOAD, recordId, {
        "Live Chat Link": liveChatLinkField,
        "Status": "Claimed",
      });
    } else {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "Unknown source: " + source }) };
    }

    return { statusCode: 200, body: JSON.stringify({ ok: true }) };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ ok: false, error: err.message }) };
  }
}

export const onRequest = adapt(handler);
