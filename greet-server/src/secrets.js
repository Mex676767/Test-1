// Keys and encryption for the greeting server. Everything is derived from GREET_SECRET, one key per purpose.
const bytes = (text) => new TextEncoder().encode(text);
const toBase64 = (data) => btoa(String.fromCharCode(...new Uint8Array(data)));
const fromBase64 = (text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
export const toHex = (data) => [...new Uint8Array(data)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function deriveSecret(secret, purpose) {
  const key = await crypto.subtle.importKey("raw", bytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(purpose)));
}
export const webhookSecret = async (secret) => toHex(await deriveSecret(secret, "livechat-webhook"));
export const fingerprint = async (text) => toHex(await crypto.subtle.digest("SHA-256", bytes(text)));
export function sameText(a, b) {
  const x = bytes(String(a ?? "")); const y = bytes(String(b ?? ""));
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ (y[i] ?? 0);
  return diff === 0;
}

// Encrypts the logins that are stored.
export class Vault {
  constructor(secret, purpose) { this.secret = secret; this.purpose = purpose; }
  key() {
    this.ready ||= deriveSecret(this.secret, this.purpose).then((raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]));
    return this.ready;
  }
  async seal(text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return { iv: toBase64(iv), data: toBase64(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.key(), bytes(text))) };
  }
  async open(box) {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(box.iv) }, await this.key(), fromBase64(box.data)));
  }
}
