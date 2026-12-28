// The Role column of the Lark table "Livechat App Agent Logins", and who may use the QA tab: QA or Leader. Every check of
// the two roles goes through here. The app only reads Role; people set it in Lark.
import { searchPage, toDisplay, TABLE_AGENT_LOGINS } from "./lark.js";

const clean = (value) => String(value ?? "").trim();
const has = (role) => new RegExp(`(^|[\\s,;/|])${role}($|[\\s,;/|])`, "i");
const QA = has("qa"), LEADER = has("leader");

// `who` comes from identifyAgent (LiveChat's own answer about the login), never from the browser.
// QA matches by email or login, as it always did. Leader opens more, so it needs the row of this exact login on this account.
export async function readRoles(accountKey, who) {
  const identities = new Set(who.identities);
  const roles = { qa: false, leader: false };
  let pageToken = "";
  do {
    const page = await searchPage(TABLE_AGENT_LOGINS, [], { pageSize: 500, pageToken });
    for (const { fields = {} } of page.items) {
      const role = clean(toDisplay(fields.Role));
      const login = clean(toDisplay(fields["LiveChat Login"]));
      if (QA.test(role) && (identities.has(clean(toDisplay(fields["Livechat Email"])).toLowerCase()) || identities.has(login.toLowerCase()))) roles.qa = true;
      if (LEADER.test(role) && login && login === who.login && clean(toDisplay(fields["LiveChat Account"])).toLowerCase() === accountKey) roles.leader = true;
    }
    pageToken = page.next;
  } while (pageToken && !(roles.qa && roles.leader));
  return roles;
}

export const canUseQaTab = (roles) => roles?.qa === true || roles?.leader === true;
