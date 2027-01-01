// api/_cc-headshots.js — player headshots for the Players page.
//
// Same choice BLW Studio makes on a player page (src/media-store.js,
// resolvePlayerAvatar): the photo an admin pinned (manual_players.
// profile_media_id) first, otherwise the best player photo whose filename
// matches the player — same team before other teams, first initial + jersey
// number before first initial alone, HEADSHOT before PORTRAIT before action
// shots. Returns { [playerName]: signedUrl }. Any failure returns {} so the
// page falls back to initials.

import { norm } from './_cc-players.js';

const TYPES = ['HEADSHOT', 'PORTRAIT', 'HITTING', 'ACTION', 'PITCHING', 'ACTION2'];
const SIGN_SECONDS = 12 * 3600;
const memo = { at: 0, map: null };

async function allRows(q, pageSize = 1000, max = 20000) {
  const out = [];
  for (let from = 0; from < max; from += pageSize) {
    const { data, error } = await q().range(from, from + pageSize - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return out;
}

export async function playerHeadshots(sb, dir, { fresh = false } = {}) {
  if (!sb) return {};
  if (!fresh && memo.map && Date.now() - memo.at < 60 * 60 * 1000) return memo.map;
  try {
    const media = await allRows(() => sb.from('media')
      .select('id, storage_path, player, first_initial, num, team, asset_type, scope')
      .or('scope.eq.player,scope.is.null').not('storage_path', 'is', null));
    let pins = [];
    try {
      const { data } = await sb.from('manual_players').select('first_name, last_name, team, profile_media_id').not('profile_media_id', 'is', null);
      pins = data || [];
    } catch { pins = []; }
    const byId = new Map(media.map(m => [m.id, m]));
    const missing = pins.map(p => p.profile_media_id).filter(id => id && !byId.has(id));
    if (missing.length) {
      const { data } = await sb.from('media').select('id, storage_path, player, first_initial, num, team, asset_type, scope').in('id', missing.slice(0, 500));
      for (const m of data || []) byId.set(m.id, m);
    }
    const pinOf = new Map(pins.map(p => [norm(`${p.first_name || ''} ${p.last_name || ''}`), p.profile_media_id]));

    // Roster collisions that make a loose match unsafe.
    const lastKey = p => `${p.team}|${norm(p.name).split(' ').pop().toUpperCase()}`;
    const lastCount = {}, fiCount = {};
    for (const p of dir) {
      const k = lastKey(p); lastCount[k] = (lastCount[k] || 0) + 1;
      const fk = k + '|' + (p.name.trim()[0] || '').toUpperCase(); fiCount[fk] = (fiCount[fk] || 0) + 1;
    }

    const pad = n => String(n || '').replace(/\D/g, '').padStart(2, '0');
    const chosen = {};
    for (const p of dir) {
      const pinned = pinOf.get(norm(p.name));
      let hit = pinned ? byId.get(pinned) : null;
      if (!hit) {
        const LN = norm(p.name).split(' ').pop().toUpperCase().replace(/\s+/g, '');
        const FI = (p.name.trim()[0] || '').toUpperCase();
        const NUM = p.num ? pad(p.num) : '';
        const k = lastKey(p);
        const lastnameUnique = lastCount[k] === 1, fiUnique = fiCount[k + '|' + FI] === 1;
        const byLast = media.filter(m => String(m.player || '').toUpperCase().replace(/[^A-Z]/g, '') === LN.replace(/[^A-Z]/g, ''));
        const same = byLast.filter(m => String(m.team || '').toUpperCase() === String(p.team || '').toUpperCase());
        const pool = same.length ? same : byLast;
        const isT = (m, t) => String(m.asset_type || '').toUpperCase() === t;
        const fiOk = m => String(m.first_initial || '').toUpperCase() === FI;
        const pick = test => { for (const t of TYPES) { const m = pool.find(x => test(x) && isT(x, t)); if (m) return m; } return null; };
        if (FI && NUM) hit = pick(m => fiOk(m) && pad(m.num) === NUM);
        if (!hit && FI && fiUnique) hit = pick(fiOk);
        if (!hit && lastnameUnique) hit = pick(m => !m.first_initial);
        if (!hit && lastnameUnique) hit = pick(() => true);
      }
      if (hit && hit.storage_path) chosen[p.name] = hit.storage_path;
    }
    const paths = [...new Set(Object.values(chosen))];
    const urlOf = new Map();
    for (let i = 0; i < paths.length; i += 500) {
      const { data, error } = await sb.storage.from('media').createSignedUrls(paths.slice(i, i + 500), SIGN_SECONDS);
      if (error) throw error;
      for (const s of data || []) if (s.signedUrl) urlOf.set(s.path, s.signedUrl);
    }
    const map = {};
    for (const [name, path] of Object.entries(chosen)) if (urlOf.has(path)) map[name] = urlOf.get(path);
    memo.map = map; memo.at = Date.now();
    return map;
  } catch {
    return memo.map || {};
  }
}
