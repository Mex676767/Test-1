// Keeps agents connected to LiveChat. A LiveChat login lasts 8 hours; LiveChat also gives a "refresh token" that fetches
// the next one without the agent. That one stays here, encrypted. The agent's browser only has a random key, which it
// shows to get a fresh 8-hour login. Greetings use the same login (greeter.js).
import { Vault, fingerprint, toHex } from "./secrets.js";

const LIVECHAT_TOKENS = "https://accounts.livechat.com/v2/token";
const REQUEST_TIMEOUT_MS = 8000;
// The widget asks 45 minutes before the end; greetings only need a login that still works for a few minutes.
const WIDGET_AHEAD_MS = 50 * 60_000;
const GREETING_AHEAD_MS = 5 * 60_000;
// Greetings go on for this long after the widget was last heard of (computer off or asleep).
const ACTIVE_MS = 8 * 60 * 60_000;
// Not heard of for this long: the login is ended at LiveChat and forgotten. Closing an incognito window loses the key.
const KEEP_MS = 3 * 24 * 60 * 60_000;
const SEEN_SAVE_MS = 30 * 60_000;
const PURGE_EVERY_MS = 60 * 60_000;
// Between two tries after a failure, and between two early renewals because LiveChat refused a login.
const TRY_GAP_MS = 50_000;
const MAX_REFUSED = 3;

export class LoginKeeper {
  constructor({ storage, secret, fetch, clientSecrets = {}, url = LIVECHAT_TOKENS, now = () => Date.now() }) {
    Object.assign(this, { storage, fetch, clientSecrets, url, now });
    this.vault = new Vault(secret, "livechat-renewal");
    this.logins = new Map();
    this.renewing = new Map();
    this.purgedAt = 0;
    this.loading = null;
  }
  ready() {
    this.loading ||= (async () => {
      for (const [key, login] of await this.storage.list({ prefix: "login:" })) this.logins.set(key.slice(6), login);
    })().catch((error) => { this.loading = null; throw error; });
    return this.loading;
  }
  async save(id, login) { this.logins.set(id, login); await this.storage.put(`login:${id}`, login); }
  async touch(id) {
    const login = this.logins.get(id);
    if (!login) return;
    login.seen = this.now();
    if (login.seen - (login.seenSaved || 0) > SEEN_SAVE_MS) { login.seenSaved = login.seen; await this.save(id, login); }
  }

  async ask(accountKey, clientId, params) {
    const secret = this.clientSecrets[accountKey];
    const response = await this.fetch(this.url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      body: new URLSearchParams({ ...params, client_id: clientId, ...(secret ? { client_secret: secret } : {}) }).toString() });
    const data = await response.json().catch(() => ({}));
    if (response.ok && data.access_token) return data;
    // Only LiveChat's own error word: nothing here may carry a login.
    const error = new Error(/^[a-z_]{1,60}$/.test(data.error) ? data.error : `HTTP ${response.status}`);
    error.refused = response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status);
    throw error;
  }
  lasts(data) { return Math.max(60, Number(data.expires_in) || 28_800) * 1000; }

  // The agent has just signed in: LiveChat's one-time code becomes a login that can be renewed.
  async connect({ accountKey, clientId, redirectUri, code, verifier }) {
    await this.ready();
    await this.purge();
    let data;
    try { data = await this.ask(accountKey, clientId, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri }); } catch (error) { return { failed: error.message }; }
    const token = String(data.access_token);
    const answer = { token, expiresIn: Math.round(this.lasts(data) / 1000) };
    if (!data.refresh_token) return answer; // still a good 8-hour login
    const key = toHex(crypto.getRandomValues(new Uint8Array(32)));
    await this.save(await fingerprint(key), { accountKey, clientId, refresh: await this.vault.seal(String(data.refresh_token)), access: await this.vault.seal(token), hash: await fingerprint(token),
      expiresAt: this.now() + this.lasts(data), seen: this.now(), seenSaved: this.now(), triedAt: 0, refused: 0 });
    return { ...answer, key };
  }

  // The widget asks for a login: a new one when the current one is nearly over, or when LiveChat has refused it.
  async renew({ key, refused = "" }) {
    await this.ready();
    await this.purge();
    const id = await fingerprint(String(key));
    if (!this.logins.has(id)) return { ended: true };
    await this.touch(id);
    const bad = Boolean(refused) && await fingerprint(String(refused)) === this.logins.get(id).hash;
    if (bad || this.logins.get(id).expiresAt - this.now() < WIDGET_AHEAD_MS) {
      try { await this.refresh(id); } catch (error) {
        const login = this.logins.get(id);
        if (!login) return { ended: true };
        if (bad || login.expiresAt <= this.now()) return { failed: error.message };
      }
    }
    const login = this.logins.get(id);
    const token = login && await this.read(login.access);
    if (!token) { await this.forget(id); return { ended: true }; }
    return { token, expiresIn: Math.floor((login.expiresAt - this.now()) / 1000) };
  }
  // "" = stored under another GREET_SECRET: the agent has to connect again.
  async read(box) { try { return await this.vault.open(box); } catch (_) { return ""; } }

  // One request at a time for a login: LiveChat may give a new refresh token each time and cancel the one before.
  refresh(id) {
    if (!this.renewing.has(id)) this.renewing.set(id, this.refreshNow(id).finally(() => this.renewing.delete(id)));
    return this.renewing.get(id);
  }
  async refreshNow(id) {
    const login = this.logins.get(id);
    if (this.now() - login.triedAt < TRY_GAP_MS) throw new Error("tried a moment ago");
    login.triedAt = this.now();
    const refreshToken = await this.read(login.refresh);
    if (!refreshToken) { await this.forget(id); throw new Error("unreadable"); }
    let data;
    try { data = await this.ask(login.accountKey, login.clientId, { grant_type: "refresh_token", refresh_token: refreshToken }); } catch (error) {
      if (error.refused && this.logins.has(id)) {
        login.refused += 1;
        if (login.refused >= MAX_REFUSED) await this.forget(id); else await this.save(id, login);
      }
      throw error;
    }
    const token = String(data.access_token);
    const next = { ...login, refresh: data.refresh_token ? await this.vault.seal(String(data.refresh_token)) : login.refresh, access: await this.vault.seal(token), hash: await fingerprint(token), before: login.hash,
      expiresAt: this.now() + this.lasts(data), refused: 0 };
    // Signed out while LiveChat was answering.
    if (!this.logins.has(id)) { await this.revoke(next); throw new Error("signed out"); }
    await this.save(id, { ...next, seen: this.logins.get(id).seen });
  }

  async forget(id) { this.logins.delete(id); await this.storage.delete(`login:${id}`); }
  async revoke(login) {
    try { await this.fetch(this.url, { method: "DELETE", headers: { Authorization: `Bearer ${await this.vault.open(login.refresh)}` }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }); } catch (_) { }
  }
  async end({ key }) {
    await this.ready();
    const id = await fingerprint(String(key));
    const login = this.logins.get(id);
    if (login) { await this.forget(id); await this.revoke(login); }
    return {};
  }
  async purge() {
    if (this.now() - this.purgedAt < PURGE_EVERY_MS) return;
    this.purgedAt = this.now();
    for (const [id, login] of [...this.logins]) if (this.now() - login.seen > KEEP_MS) { await this.forget(id); this.revoke(login); }
  }

  // ---- for the greetings ----

  // Which renewable login this is, by its current or its previous 8-hour login. "" = a normal one.
  async idOf(token) {
    if (!this.logins.size) return "";
    const hash = await fingerprint(token);
    for (const [id, login] of this.logins) if (login.hash === hash || login.before === hash) return id;
    return "";
  }
  alive(id) { const login = this.logins.get(id); return Boolean(login) && this.now() - login.seen < ACTIVE_MS; }
  async tokenFor(id, refused = "") {
    if (!this.alive(id)) return "";
    const bad = Boolean(refused) && await fingerprint(refused) === this.logins.get(id)?.hash;
    if (bad || this.logins.get(id)?.expiresAt - this.now() < GREETING_AHEAD_MS) { try { await this.refresh(id); } catch (_) { } }
    const login = this.logins.get(id);
    return login && login.expiresAt > this.now() ? this.read(login.access) : "";
  }
  count() { return [...this.logins.keys()].filter((id) => this.alive(id)).length; }
}
