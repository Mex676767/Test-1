import { adapt } from "./_lib/adapt.js";
import { isTrainingWrite } from "./_lib/training.js";
import { updateRecord, getRecord, toDisplay, bonusDatesEligible, TABLE_REDEEM_CODE, TABLE_SPECIAL_RELOAD, TABLE_TELEGRAM28 } from "./_lib/lark.js";
import { isPositiveBonusStatus, isUnavailableBonusStatus } from "./_lib/bonus-status.js";

export async function handler(event) {
  try {
    const { source, recordId, chatLink, reclaim } = JSON.parse(event.body || "{}");
    if (isTrainingWrite({ recordId })) return { statusCode: 200, body: JSON.stringify({ ok: true, training: true }) };
    if (!source || !recordId) {
      return { statusCode: 400, body: JSON.stringify({ ok: false, error: "source and recordId are required" }) };
    }

    const tables = { telegram28: TABLE_TELEGRAM28, redeemCode: TABLE_REDEEM_CODE, specialReload: TABLE_SPECIAL_RELOAD };
    const table = Object.hasOwn(tables, source) ? tables[source] : null;
    if (!table) return { statusCode: 400, body: JSON.stringify({ ok: false, error: "Unknown or unconfigured bonus source." }) };
    const record = await getRecord(table, recordId);
    const fields = record?.fields;
    const status = toDisplay(fields?.Status).trim();
    const eligible = source === 'redeemCode' ? !!status && !isUnavailableBonusStatus(status) : isPositiveBonusStatus(status);
    // An agent who claimed this row, then unclaimed it, may claim it again: unclaiming leaves the source row as Claimed.
    const ownReclaim = reclaim === true && /^claimed$/i.test(status);
    if (!fields || !(eligible || ownReclaim) || !bonusDatesEligible(fields)) {
      return { statusCode: 409, body: JSON.stringify({ ok: false, error: "This bonus is no longer eligible or has expired. Press Look Up again." }) };
    }

    const liveChatLinkField = chatLink ? { link: chatLink, text: chatLink } : null;

    if (source === "telegram28") {
      await updateRecord(TABLE_TELEGRAM28, recordId, { "Status": "Claimed" });
    } else if (source === "redeemCode") {
      await updateRecord(TABLE_REDEEM_CODE, recordId, { "Status": "Claimed" });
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
