// Game Tips (Knowledge tab): games and provider names the admin adds on top of the built-in list in
// knowledge/game-tips/data.json. Kept in one small KV record, no expiry:
//   gametips:config -> JSON { games: [{ brand, name, provider, type, familiar, from, addedAt }], providers: { CODE: name } }
// No player, chat or agent data is stored here.
export const GAME_TIPS_KEY = 'gametips:config';
export const GAME_TIPS_BRANDS = ['TC', 'Zyra'];
export const GAME_TIPS_TYPES = ['M', 'A', 'S', 'C', 'R', 'W', 'J'];
const MAX_GAMES = 300;
const MAX_PROVIDERS = 100;
const CODE = /^[A-Z0-9]{1,8}$/;
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} '&:+!.,()-]{0,59}$/u;

export class GameTipsInputError extends Error {}

const clean = (value) => String(value ?? '').trim().replace(/\s+/g, ' ');

// The Malaysia (UTC+8) day after `now`, as YYYY-MM-DD: a new game joins the rotation from the next day.
export function nextMytDay(now = Date.now()) {
  return new Date(now + 8 * 3600e3 + 864e5).toISOString().slice(0, 10);
}

export async function readConfig(kv) {
  let stored = null;
  try { stored = JSON.parse((await kv.get(GAME_TIPS_KEY)) || 'null'); } catch (_) { }
  return {
    games: Array.isArray(stored?.games) ? stored.games : [],
    providers: stored?.providers && typeof stored.providers === 'object' ? stored.providers : {},
  };
}

// Applies one admin change and returns the new config (not yet saved).
export function applyChange(config, body, now = Date.now()) {
  const action = clean(body?.action);
  const games = [...config.games];
  const providers = { ...config.providers };
  if (action === 'add') {
    const brand = GAME_TIPS_BRANDS.find((b) => b.toLowerCase() === clean(body.brand).toLowerCase());
    const name = clean(body.name);
    const provider = clean(body.provider).toUpperCase();
    const type = clean(body.type).toUpperCase();
    if (!brand) throw new GameTipsInputError('Choose TC or Zyra.');
    if (!NAME.test(name)) throw new GameTipsInputError('Enter the game name (up to 60 letters, numbers or simple punctuation).');
    if (!CODE.test(provider)) throw new GameTipsInputError('Choose a provider.');
    if (!GAME_TIPS_TYPES.includes(type)) throw new GameTipsInputError('Choose the game type.');
    if (games.some((g) => g.brand === brand && g.name.toLowerCase() === name.toLowerCase())) throw new GameTipsInputError(`${name} is already added for ${brand}.`);
    if (games.length >= MAX_GAMES) throw new GameTipsInputError('The list of added games is full.');
    games.push({ brand, name, provider, type, familiar: body.familiar === true, from: nextMytDay(now), addedAt: new Date(now).toISOString() });
  } else if (action === 'remove') {
    const brand = clean(body.brand), name = clean(body.name).toLowerCase();
    const index = games.findIndex((g) => g.brand === brand && g.name.toLowerCase() === name);
    if (index < 0) throw new GameTipsInputError('That game is not in the added list.');
    games.splice(index, 1);
  } else if (action === 'provider') {
    const code = clean(body.code).toUpperCase(), name = clean(body.name);
    if (!CODE.test(code)) throw new GameTipsInputError('The provider code must be 1 to 8 capital letters or numbers.');
    if (!NAME.test(name) || name.length > 40) throw new GameTipsInputError('Enter the provider name (up to 40 letters).');
    if (!(code in providers) && Object.keys(providers).length >= MAX_PROVIDERS) throw new GameTipsInputError('The provider list is full.');
    providers[code] = name;
  } else {
    throw new GameTipsInputError('Unknown change.');
  }
  return { games, providers };
}
