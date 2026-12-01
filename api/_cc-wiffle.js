// api/_cc-wiffle.js — the WIFFLE® view of the Command Center.
//
// WIFFLE® is tracked apart from the BLW team pages. Instead of one row per
// team, every connected social account (Instagram, TikTok, Facebook, X,
// LinkedIn, YouTube, Threads) is its own row with its own follower, views and
// interactions series.
//
// Which Metricool brand(s) count as WIFFLE®:
//   1. WIFFLE_BLOG_IDS env var (comma-separated), if set
//   2. otherwise any brand whose label contains "wiffle" that is not one of
//      the BLW teams or the BLW league page

import { dedupeLists, ledgerPosts } from './_cc-ledger.js';
import { detectCollabViews, igPostsFromLedger, adjustDaily, appliedOverlap } from './_cc-collab.js';
import {
  TZ, TEAMS, BLW_BRAND, round, sum, sumVals, sumPairs, lastVal, nonEmpty,
  makeApi, dsum, diffs, mergeDicts, carrySum, slist, fmtPairs, loadProfiles,
  pickMetric, SAVE_KEYS, SHARE_KEYS, fixFollowerResets,
} from './_cc-core.js';

export const WIFFLE_NETS = ["instagram", "tiktok", "facebook", "twitter", "linkedin", "youtube", "threads"];
export const NET_COLOR = { instagram: "#FF6FCF", tiktok: "#5CE0E0", facebook: "#5B8DEF", twitter: "#D7D9DE", linkedin: "#4FA3FF", youtube: "#FF5A5A", threads: "#B8A6FF" };
export const NET_LABEL = { instagram: "Instagram", tiktok: "TikTok", facebook: "Facebook", twitter: "X", linkedin: "LinkedIn", youtube: "YouTube", threads: "Threads" };
const NET_ALIAS = { x: "twitter", twitter: "twitter", linkedincompany: "linkedin", linkedin: "linkedin", instagram: "instagram", tiktok: "tiktok", facebook: "facebook", youtube: "youtube", threads: "threads" };
const normNet = n => NET_ALIAS[String(n || "").toLowerCase()] || String(n || "").toLowerCase();

export function findWiffleBrands(profiles) {
  const list = profiles._list || [];
  const envIds = String(process.env.WIFFLE_BLOG_IDS || "").split(/[,\s]+/).map(Number).filter(Boolean);
  if (envIds.length) {
    return envIds.map(id => {
      const b = list.find(x => Number(x.id) === id);
      // Unknown networks: try them all and drop the ones with no data.
      return b ? { ...b, guessNetworks: !Object.keys(b.networks || {}).length } : { id, label: "WIFFLE®", picture: null, networks: {}, guessNetworks: true };
    });
  }
  const exclude = new Set([...TEAMS.map(t => t.blogId), BLW_BRAND.blogId]);
  const teamWords = /big league|\bblw\b|wiffle club|saguaro|baller|harbor hawk|bats|panda|scorpion|naturals|mirage|green apple|orcas/i;
  return list.filter(b => !exclude.has(Number(b.id)) && /wiffle/i.test(b.label || "") && !teamWords.test(b.label || ""));
}

// Saves and shares from account timelines, the same sources the team pages
// use. Metricool's per-post payload for these accounts carries neither, so
// without this the BLW page and WIFFLE® always showed 0 saves + shares.
async function accountSavesShares(mc, b, net, from, to) {
  const { timeline: tl, firstTimeline: ft } = mc;
  const tot = d => Object.values(d || {}).reduce((a, v) => a + (Number(v) || 0), 0);
  try {
    if (net === "instagram") {
      const [sp, sr, hp, hr] = await Promise.all([
        ft(b, net, [["saves", "posts"], ["saved", "posts"]], from, to), tl(b, net, "saved", from, to, "reels"),
        tl(b, net, "shares", from, to, "posts"), tl(b, net, "shares", from, to, "reels"),
      ]);
      return { saves: tot(sp.data) + tot(sr), shares: tot(hp) + tot(hr) };
    }
    if (net === "tiktok") { const s = await ft(b, net, [["shares", "video"], ["shares", undefined]], from, to); return { saves: 0, shares: tot(s.data) }; }
    if (net === "facebook") { const s = await tl(b, net, "shares", from, to, "posts"); return { saves: 0, shares: tot(s) }; }
  } catch (e) { /* fall through */ }
  return { saves: 0, shares: 0 };
}

async function accountSeries(mc, b, net, from, to) {
  const { timeline: tl, firstTimeline: ft, legacyTimeline: lt } = mc;
  switch (net) {
    case "instagram": {
      const [f, v] = await Promise.all([ft(b, net, [["Followers", "account"], ["followers", "account"]], from, to), tl(b, net, "views", from, to, "account")]);
      return { followers: f.data, views: v };
    }
    case "tiktok": {
      const [f, v] = await Promise.all([tl(b, net, "followers_count", from, to, "account"), ft(b, net, [["views", "video"], ["views", undefined]], from, to)]);
      return { followers: f, views: v.data };
    }
    case "facebook": {
      const [f, v] = await Promise.all([tl(b, net, "pageFollows", from, to, "account"), tl(b, net, "page_media_view", from, to, "account")]);
      let views = v;
      if (!nonEmpty(v)) { const [r, i] = await Promise.all([tl(b, net, "blue_reels_play_count", from, to, "reels"), tl(b, net, "page_posts_impressions", from, to, "account")]); views = dsum(r, i); }
      return { followers: f, views };
    }
    case "twitter": {
      const [f, v] = await Promise.all([lt(b, net, "twitterFollowers", from, to), lt(b, net, "twImpressions", from, to)]);
      return { followers: f, views: v };
    }
    case "linkedin": {
      const [f, v] = await Promise.all([
        tl(b, net, "followers", from, to, undefined, { metricType: "account" }),
        tl(b, net, "companyImpressions", from, to, undefined, { metricType: "account" }),
      ]);
      return { followers: f, views: v };
    }
    case "youtube": {
      const [f, v] = await Promise.all([lt(b, net, "yttotalSubscribers", from, to), tl(b, net, "views", from, to, undefined, { postsType: "publishedInRange" })]);
      return { followers: f, views: v };
    }
    case "threads": {
      const [f, v] = await Promise.all([tl(b, net, "followers_count", from, to, "account"), tl(b, net, "views", from, to, "posts")]);
      return { followers: f, views: v };
    }
    default: return { followers: {}, views: {} };
  }
}

// The BLW league page (@blwwiffleball) as its own brand view: one row per
// connected account (Instagram, TikTok, ...), same layout as WIFFLE®.
export function findBLWBrand(profiles) {
  const b = (profiles._list || []).find(x => Number(x.id) === BLW_BRAND.blogId);
  return [b ? { ...b, label: b.label || BLW_BRAND.name, guessNetworks: !Object.keys(b.networks || {}).length }
            : { id: BLW_BRAND.blogId, label: BLW_BRAND.name, picture: null, networks: {}, guessNetworks: true }];
}

export function buildWiffle(win, token, userId, opts) { return buildBrandAccounts(win, token, userId, findWiffleBrands, opts); }
export function buildBLWPage(win, token, userId, opts) { return buildBrandAccounts(win, token, userId, findBLWBrand, opts); }

async function buildBrandAccounts(win, token, userId, pickBrands, opts = {}) {
  const { from, to, label } = win;
  const mc = makeApi(token, userId);
  const profiles = await loadProfiles(mc.api);
  const brands = pickBrands(profiles);
  const base = { generatedAt: new Date().toISOString(), from, to, label, timezone: TZ };
  if (!brands.length) {
    return { ...base, configured: false, accounts: [], brandsSeen: (profiles._list || []).map(b => ({ id: b.id, label: b.label })) };
  }

  const accounts = [];
  const followerResets = [];
  // Posts first, for every brand, so a post shared by two of these brands
  // (a collab) is counted once. The BLW page uses the shared BLW ledger, which
  // also settles collabs with the team accounts.
  const fetched = await Promise.all(brands.map(async br => {
    const nets = br.guessNetworks ? WIFFLE_NETS : WIFFLE_NETS.filter(n => br.networks && br.networks[n]);
    const owned = ledgerPosts(opts.ledger, br.id);
    const [resp, ...series] = await Promise.all([
      owned ? { data: owned } : mc.api("/v2/analytics/brand-summary/posts", br.id, { from, to, timezone: TZ }),
      ...nets.map(n => accountSeries(mc, br.id, n, from, to)),
    ]);
    const ss = await Promise.all(nets.map(n => accountSavesShares(mc, br.id, n, from, to)));
    return { br, nets, posts: (resp && Array.isArray(resp.data)) ? resp.data : [], series, ss, fromLedger: !!owned };
  }));
  if (fetched.length > 1) {
    const { postsByBlog } = dedupeLists(Object.fromEntries(fetched.map(f => [f.br.id, f.posts])), { manual: opts.manual || {} });
    fetched.forEach(f => { f.posts = postsByBlog[f.br.id] || postsByBlog[String(f.br.id)] || f.posts; });
  }
  await Promise.all(fetched.map(async ({ br, nets, posts, series, ss }) => {
    const byNet = {};
    for (const p of posts) (byNet[normNet(p.network)] = byNet[normNet(p.network)] || []).push(p);
    nets.forEach((net, i) => {
      const s = series[i];
      const list = byNet[net] || [];
      if (br.guessNetworks && !nonEmpty(s.followers) && !list.length) return;
      // Metricool reconnects show up as one-day follower jumps; take them out.
      const fr = fixFollowerResets(s.followers, s.views);
      fr.resets.forEach(x => followerResets.push({ name: `${br.label || "WIFFLE®"} ${NET_LABEL[net] || net}`, network: net, ...x }));
      s.followers = fr.series;
      let inter = 0, imp = 0, engSum = 0, saves = 0, shares = 0;
      const interDaily = {}; const ranked = []; const fmt = {};
      for (const p of list) {
        const m = p.metrics || {};
        const x = Math.round(m.INTERACTIONS || 0), im = Math.round(m.IMPRESSIONS || 0), e = Number(m.ENGAGEMENT) || 0;
        const ty = String(p.type || "OTHER").toUpperCase();
        const dt = (p.publicationDate || {}).dateTime || "";
        inter += x; imp += im; engSum += e;
        saves += pickMetric(m, SAVE_KEYS).v; shares += pickMetric(m, SHARE_KEYS).v;
        const day = dt.slice(0, 10); if (day) interDaily[day] = (interDaily[day] || 0) + x;
        fmt[ty] = fmt[ty] || { count: 0, inter: 0, imp: 0, engSum: 0 };
        fmt[ty].count += 1; fmt[ty].inter += x; fmt[ty].imp += im; fmt[ty].engSum += e;
        ranked.push({ network: net, type: ty, text: (p.text || "").slice(0, 140), link: p.link, picture: p.picture || null, date: dt, interactions: x, impressions: im, engagement: round(e, 2) });
      }
      ranked.sort((a, b) => (b.interactions - a.interactions) || (b.impressions - a.impressions));
      const netNewSeries = diffs(s.followers);
      const followersNow = Math.round(lastVal(s.followers));
      const netNew = Math.round(sumVals(netNewSeries));
      // Facebook pages and YouTube channels come back as numeric / channel IDs,
      // which mean nothing on screen; show the brand name for those instead.
      let handle = br.networks && typeof br.networks[net] === "string" ? br.networks[net] : "";
      if ((net === "facebook" && /^\d+$/.test(handle)) || (net === "youtube" && /^UC[\w-]{16,}$/.test(handle))) handle = "";
      // Per-post saves/shares when the payload has them, else the account timeline.
      const tlss = (ss && ss[i]) || { saves: 0, shares: 0 };
      accounts.push({
        key: `${br.id}:${net}`, blogId: br.id, brandLabel: br.label || "WIFFLE®", network: net,
        name: NET_LABEL[net] || net, handle, color: NET_COLOR[net] || "#C4C9D2", picture: br.picture || null,
        followersNow, netNew, mom: followersNow ? round(netNew / followersNow * 100, 1) : 0,
        views: Math.round(sumVals(s.views)), interactions: inter, impressions: imp,
        engagementRate: list.length ? round(engSum / list.length, 2) : 0,
        saves: Math.round(saves || tlss.saves), shares: Math.round(shares || tlss.shares),
        ssSource: { saves: saves ? "per-post" : (tlss.saves ? "timeline" : "none"), shares: shares ? "per-post" : (tlss.shares ? "timeline" : "none") },
        contentCount: list.length,
        series: { followers: slist(s.followers), netNew: slist(netNewSeries), views: slist(s.views), interactions: slist(interDaily) },
        formats: fmt,
        topPosts: ranked.slice(0, 6).map(p => ({ ...p, accountKey: `${br.id}:${net}`, accent: NET_COLOR[net], account: NET_LABEL[net] })),
      });
    });
  }));
  accounts.sort((a, b) => b.followersNow - a.followersNow);

  // Collab views go to the original poster: take views that came from another
  // BLW account's collab post off this account's Instagram views.
  let collab = null;
  if (opts.ledger) {
    const igAccts = accounts.filter(a => a.network === "instagram");
    collab = detectCollabViews(igAccts.map(a => ({ blogId: a.blogId, name: opts.names && opts.names[a.blogId] || a.brandLabel, daily: a.series.views })),
      igPostsFromLedger(opts.ledger), opts.flags || {}, opts.names || {});
    for (const a of igAccts) {
      const f = collab.filter(x => x.blogId === Number(a.blogId)); if (!f.length) continue;
      a.collabIn = f;
      const cut = appliedOverlap(f); if (!cut) continue;
      a.viewsReported = a.views; a.views = Math.max(0, a.views - cut);
      a.series.views = adjustDaily(a.series.views, f);
    }
  }

  const dict = (a, k) => Object.fromEntries(a.series[k].map(p => [p.d, p.v]));
  const fmtAll = {};
  for (const a of accounts) for (const [ty, f] of Object.entries(a.formats)) {
    const o = fmtAll[ty] || (fmtAll[ty] = { count: 0, inter: 0, imp: 0, engSum: 0 });
    o.count += f.count; o.inter += f.inter; o.imp += f.imp; o.engSum += f.engSum;
  }
  const fmtTotal = sum(Object.values(fmtAll).map(f => f.count)) || 1;
  const formatBreakdown = Object.entries(fmtAll).map(([type, f]) => ({
    type, count: f.count, share: round(f.count / fmtTotal * 100, 1), enough: f.count >= 2,
    avgInteractions: round(f.inter / f.count, 1), avgEngagement: round(f.engSum / f.count, 2),
  })).sort((a, b) => b.avgInteractions - a.avgInteractions);
  accounts.forEach(a => { delete a.formats; });

  const leaderboard = accounts.flatMap(a => a.topPosts).filter(p => p.interactions > 0 || p.impressions > 0)
    .sort((a, b) => (b.interactions - a.interactions) || (b.impressions - a.impressions)).slice(0, 12);

  return {
    ...base, configured: true,
    brands: brands.map(b => ({ blogId: b.id, label: b.label || "WIFFLE®", picture: b.picture || null })),
    accounts,
    totals: {
      followers: sum(accounts.map(a => a.followersNow)), netNew: sum(accounts.map(a => a.netNew)),
      views: sum(accounts.map(a => a.views)), interactions: sum(accounts.map(a => a.interactions)),
      impressions: sum(accounts.map(a => a.impressions)), content: sum(accounts.map(a => a.contentCount)),
      saves: sum(accounts.map(a => a.saves)), shares: sum(accounts.map(a => a.shares)),
    },
    network: {
      followers: fmtPairs(carrySum(accounts.map(a => dict(a, "followers")))),
      netNew: fmtPairs(mergeDicts(accounts.map(a => dict(a, "netNew")), "sum")),
      views: fmtPairs(mergeDicts(accounts.map(a => dict(a, "views")), "sum")),
    },
    leaderboard, formatBreakdown,
    dataAudit: { metrics: Object.entries(mc.audit).map(([key, a]) => ({ key, calls: a.calls, withData: a.withData })).sort((a, b) => a.key.localeCompare(b.key)), collab, followerResets },
  };
}

export function redactAccounts(src) { return redactWiffle(src); }
export function redactWiffle(src) {
  const d = structuredClone(src);
  if (d.totals) delete d.totals.content;
  (d.accounts || []).forEach(a => { delete a.contentCount; });
  d.formatBreakdown = (d.formatBreakdown || []).map(({ count, ...f }) => f);
  delete d.dataAudit;
  delete d.brandsSeen;
  d.viewer = { isMaster: false };
  return d;
}
