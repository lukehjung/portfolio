import {
  RANKED_TFT_QUEUE_ID,
  appendSnapshotToKv,
  buildMatchLog,
  buildSnapshotFromRanked,
  extractRankedTft,
  loadSnapshotsFromKv,
  normalizeRankInput,
  shouldAppendSnapshot,
} from "./rankTracker.js";

const DEFAULT_TRACKED_ACCOUNTS = [
  { region: "na", gameName: "Hyun", tagLine: "JUNG" },
  { region: "na", gameName: "yunjin", tagLine: "downb" },
  { region: "na", gameName: "lenate", tagLine: "na2" },
  { region: "na", gameName: "rchow399", tagLine: "7432" },
  { region: "na", gameName: "randymountainpig", tagLine: "na1" },
];

const TRACKER_STATUS_KV_KEY = "rank_tracker_status";

function getRegionalRouting(region) {
  const regions = {
    'na': { platform: 'na1', cluster: 'americas' },
    'euw': { platform: 'euw1', cluster: 'europe' },
    'eune': { platform: 'eun1', cluster: 'europe' },
    'kr': { platform: 'kr', cluster: 'asia' },
    'jp': { platform: 'jp1', cluster: 'asia' },
    'br': { platform: 'br1', cluster: 'americas' },
    'lan': { platform: 'la1', cluster: 'americas' },
    'las': { platform: 'la2', cluster: 'americas' },
    'oce': { platform: 'oc1', cluster: 'sea' },
    'tr': { platform: 'tr1', cluster: 'europe' },
    'ru': { platform: 'ru', cluster: 'europe' },
    'ph': { platform: 'ph2', cluster: 'sea' },
    'sg': { platform: 'sg2', cluster: 'sea' },
    'th': { platform: 'th2', cluster: 'sea' },
    'tw': { platform: 'tw2', cluster: 'sea' },
    'vn': { platform: 'vn2', cluster: 'sea' }
  };
  return regions[String(region || 'na').toLowerCase()] || regions['na'];
}

function getTrackedAccounts(env) {
  if (env?.TRACKED_ACCOUNTS) {
    try {
      const parsed = JSON.parse(env.TRACKED_ACCOUNTS);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter((a) => a && a.gameName && a.tagLine);
      }
    } catch (e) {
      // Fall through to default squad list
    }
  }
  return DEFAULT_TRACKED_ACCOUNTS;
}

async function pollTrackedAccounts(env) {
  const startedAt = Date.now();
  if (!env?.TFT_CACHE || !env?.RIOT_API_KEY) {
    return { startedAt, finishedAt: Date.now(), error: "Missing TFT_CACHE or RIOT_API_KEY", results: [] };
  }

  const accounts = getTrackedAccounts(env);
  const headers = { "X-Riot-Token": env.RIOT_API_KEY };
  const results = [];

  for (let i = 0; i < accounts.length; i++) {
    const acc = accounts[i];
    const regionLower = String(acc.region || "na").toLowerCase();
    const gameNameLower = String(acc.gameName).toLowerCase();
    const tagLineLower = String(acc.tagLine).toLowerCase();
    const label = `${acc.gameName}#${acc.tagLine}`;
    const routing = getRegionalRouting(regionLower);
    const profileKey = `profile_${regionLower}_${gameNameLower}_${tagLineLower}`;

    try {
      let puuid = acc.puuid || null;

      // Reuse cached puuid from profile KV to avoid an extra account-v1 call
      if (!puuid) {
        const rawProfile = await env.TFT_CACHE.get(profileKey);
        if (rawProfile) {
          const parsedProfile = JSON.parse(rawProfile);
          puuid = parsedProfile?.account?.puuid || null;
        }
      }

      if (!puuid) {
        const accRes = await fetch(
          `https://${routing.cluster}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(acc.gameName)}/${encodeURIComponent(acc.tagLine)}`,
          { headers }
        );
        if (accRes.status === 429) {
          results.push({ account: label, region: regionLower, status: "rate_limited_account" });
          break;
        }
        if (!accRes.ok) {
          results.push({ account: label, region: regionLower, status: `account_error_${accRes.status}` });
          continue;
        }
        const accData = await accRes.json();
        puuid = accData?.puuid || null;
      }

      if (!puuid) {
        results.push({ account: label, region: regionLower, status: "missing_puuid" });
        continue;
      }

      const leagueRes = await fetch(
        `https://${routing.platform}.api.riotgames.com/tft/league/v1/by-puuid/${puuid}`,
        { headers }
      );
      if (leagueRes.status === 429) {
        results.push({ account: label, region: regionLower, puuid, status: "rate_limited_league" });
        break;
      }
      if (!leagueRes.ok) {
        results.push({ account: label, region: regionLower, puuid, status: `league_error_${leagueRes.status}` });
        continue;
      }

      const leagueData = await leagueRes.json();
      const candidate = buildSnapshotFromRanked(leagueData, regionLower, null);
      if (!candidate) {
        results.push({ account: label, region: regionLower, puuid, status: "unranked" });
        continue;
      }

      const existing = await loadSnapshotsFromKv(env.TFT_CACHE, puuid);
      const changed = shouldAppendSnapshot(existing, candidate);

      if (changed) {
        // Fetch the newest match ID only when rank/LP/W/L actually changed
        let latestMatchId = null;
        try {
          const idsRes = await fetch(
            `https://${routing.cluster}.api.riotgames.com/tft/match/v1/matches/by-puuid/${puuid}/ids?count=1`,
            { headers }
          );
          if (idsRes.ok) {
            const ids = await idsRes.json();
            if (Array.isArray(ids) && ids.length > 0) latestMatchId = ids[0];
          }
        } catch (e) {
          // Non-fatal: snapshot window matching still works via capturedAt
        }

        const updated = await appendSnapshotToKv(env.TFT_CACHE, puuid, leagueData, regionLower, latestMatchId);
        // Mark the cached profile entry expired so the next /profile load picks up the new game immediately
        try {
          const rawProfileForExpire = await env.TFT_CACHE.get(profileKey);
          if (rawProfileForExpire) {
            const parsedForExpire = JSON.parse(rawProfileForExpire);
            parsedForExpire.cacheUntil = 0;
            await env.TFT_CACHE.put(profileKey, JSON.stringify(parsedForExpire));
          }
        } catch (e) {
          // Non-fatal
        }
        results.push({
          account: label,
          region: regionLower,
          status: "snapshot_recorded",
          rank: `${candidate.tier}${candidate.division ? " " + candidate.division : ""} ${candidate.lp} LP`,
          totalGames: candidate.totalGames,
          latestMatchId,
          snapshotsCount: Array.isArray(updated) ? updated.length : existing.length,
        });
      } else {
        results.push({
          account: label,
          region: regionLower,
          status: "unchanged",
          rank: `${candidate.tier}${candidate.division ? " " + candidate.division : ""} ${candidate.lp} LP`,
          totalGames: candidate.totalGames,
          snapshotsCount: existing.length,
        });
      }
    } catch (e) {
      results.push({ account: label, region: regionLower, status: "error" });
    }

    if (i < accounts.length - 1) {
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  const summary = {
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    accountCount: accounts.length,
    recordedCount: results.filter((r) => r.status === "snapshot_recorded").length,
    results,
  };

  try {
    await env.TFT_CACHE.put(TRACKER_STATUS_KV_KEY, JSON.stringify(summary));
  } catch (e) {
    // Non-fatal
  }

  return summary;
}

export default {
  // v2.4.0 - Multi-region support with 2-minute sustained rate-limit protection,
  // shared KV TTL caching, Retry-After handling, capped incremental match fetching,
  // Phase 2 Rank Tracking Service (KV snapshots + retroactive MatchLog simulation),
  // and 15-minute Cron Trigger for automatic exact per-game LP snapshots
  async scheduled(event, env, ctx) {
    ctx.waitUntil(pollTrackedAccounts(env));
  },

  async fetch(request, env, ctx) {
    const PROFILE_TTL_MS = 5 * 60 * 1000; // 5 minutes so newly finished games appear quickly
    const PARTIAL_TTL_MS = 2 * 60 * 1000; // 2 minutes when capped or rate-limited
    const REFRESH_COOLDOWN_MS = 2 * 60 * 1000; // Prevent refresh=true spam
    const MAX_NEW_MATCHES_PER_REQUEST = 20; // Keeps uncached lookups well under 100 req / 2 min
    const MATCH_REQUEST_DELAY_MS = 100; // <= 10 req/s (burst limit is 20 req/s)

    const CORS_HEADERS = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const pathParts = url.pathname.split('/').filter(Boolean);

    // Read-only diagnostic endpoint showing last cron run and snapshot counts
    if (request.method === "GET" && pathParts[0] === 'api' && pathParts[1] === 'tft' && pathParts[2] === 'tracker-status') {
      let lastRun = null;
      if (env.TFT_CACHE) {
        try {
          const raw = await env.TFT_CACHE.get(TRACKER_STATUS_KV_KEY);
          if (raw) lastRun = JSON.parse(raw);
        } catch (e) {
          lastRun = null;
        }
      }
      return new Response(
        JSON.stringify({
          schedule: "*/15 * * * *",
          trackedAccounts: getTrackedAccounts(env).map((a) => `${a.gameName}#${a.tagLine} (${String(a.region || "na").toLowerCase()})`),
          lastRun,
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            ...CORS_HEADERS,
            "Cache-Control": "no-store",
          },
        }
      );
    }

    function getRateLimitInfo(res) {
      const rawRetryAfter = res.headers.get("Retry-After");
      const parsedRetryAfter = rawRetryAfter ? Number(rawRetryAfter) : NaN;
      return {
        retryAfter: Number.isFinite(parsedRetryAfter) && parsedRetryAfter > 0 ? parsedRetryAfter : null,
        rateLimitType: res.headers.get("X-Rate-Limit-Type") || null,
        appCount: res.headers.get("X-App-Rate-Limit-Count") || null,
        methodCount: res.headers.get("X-Method-Rate-Limit-Count") || null,
      };
    }

    function buildErrorResponse(status, message, rateLimitInfo = null) {
      const respHeaders = {
        "Content-Type": "application/json",
        ...CORS_HEADERS,
      };
      const body = { error: message };
      if (status === 429 && rateLimitInfo) {
        if (rateLimitInfo.retryAfter !== null) {
          respHeaders["Retry-After"] = String(rateLimitInfo.retryAfter);
          body.retryAfter = rateLimitInfo.retryAfter;
        }
        if (rateLimitInfo.rateLimitType) {
          body.rateLimitType = rateLimitInfo.rateLimitType;
        }
      }
      return new Response(JSON.stringify(body), { status, headers: respHeaders });
    }

    // Shared cache-first match hydrator used by both /profile and /rank-track
    async function hydrateMatchesByIds(matchIds, routing, headers, options = {}) {
      const {
        knownMatches = new Map(),
        fetchMissing = true,
        maxNewMatches = MAX_NEW_MATCHES_PER_REQUEST,
      } = options;

      const matches = [];
      const missingIds = [];
      const idsNeedingKvLookup = [];
      const seenIds = new Set();

      for (const id of matchIds) {
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        if (knownMatches.has(id)) {
          matches.push(knownMatches.get(id));
        } else {
          idsNeedingKvLookup.push(id);
        }
      }

      if (idsNeedingKvLookup.length > 0) {
        const kvResults = await Promise.all(
          idsNeedingKvLookup.map(async (id) => {
            if (!env.TFT_CACHE) return { id, data: null };
            try {
              const cached = await env.TFT_CACHE.get(`match_${id}`);
              return { id, data: cached ? JSON.parse(cached) : null };
            } catch (e) {
              return { id, data: null };
            }
          })
        );

        for (const result of kvResults) {
          if (result.data) {
            matches.push(result.data);
          } else {
            missingIds.push(result.id);
          }
        }
      }

      let rateLimited = false;
      let rateLimitRetryAfterMs = 0;
      let remainingMatches = missingIds.length;
      const unresolvedIds = [...missingIds];
      const logs = [];

      if (fetchMissing && missingIds.length > 0 && env.RIOT_API_KEY) {
        const idsToFetch = missingIds.slice(0, maxNewMatches);
        remainingMatches = missingIds.length - idsToFetch.length;
        logs.push(`Fetching ${idsToFetch.length} of ${missingIds.length} uncached matches`);
        unresolvedIds.length = 0;

        for (let i = 0; i < idsToFetch.length; i++) {
          const id = idsToFetch[i];
          try {
            const res = await fetch(`https://${routing.cluster}.api.riotgames.com/tft/match/v1/matches/${id}`, { headers });
            if (res.status === 429) {
              const rl = getRateLimitInfo(res);
              rateLimited = true;
              remainingMatches = missingIds.length - i;
              rateLimitRetryAfterMs = rl.retryAfter ? rl.retryAfter * 1000 : PARTIAL_TTL_MS;
              unresolvedIds.push(...missingIds.slice(i));
              logs.push(`Rate limited at match ${id} (type=${rl.rateLimitType || 'unknown'}, retryAfter=${rl.retryAfter ?? 'n/a'}, app=${rl.appCount || 'n/a'}, method=${rl.methodCount || 'n/a'})`);
              break;
            }
            if (res.ok) {
              const matchData = await res.json();
              matches.push(matchData);
              if (env.TFT_CACHE) {
                ctx.waitUntil(env.TFT_CACHE.put(`match_${id}`, JSON.stringify(matchData)));
              }
            } else {
              unresolvedIds.push(id);
              logs.push(`Failed match ${id} (${res.status})`);
            }
          } catch (e) {
            unresolvedIds.push(id);
            logs.push(`Failed match ${id}`);
          }

          if (i < idsToFetch.length - 1) {
            await new Promise((r) => setTimeout(r, MATCH_REQUEST_DELAY_MS));
          }
        }

        if (!rateLimited && missingIds.length > idsToFetch.length) {
          unresolvedIds.push(...missingIds.slice(idsToFetch.length));
        }
      }

      return {
        matches,
        rateLimited,
        rateLimitRetryAfterMs,
        remainingMatches,
        missingMatchIds: unresolvedIds,
        logs,
      };
    }

    // Phase 2 endpoint: GET /api/tft/rank-history/:region/:gameName/:tagLine
    // Computes a chronological MatchLog combining KV rank snapshots ("observed")
    // with pairwise-Elo retroactive simulation ("estimated").
    if (request.method === "GET" && pathParts[0] === 'api' && pathParts[1] === 'tft' && pathParts[2] === 'rank-history') {
      const region = pathParts[3];
      const gameName = pathParts[4];
      const tagLine = pathParts[5];

      if (!region || !gameName || !tagLine) {
        return buildErrorResponse(400, "Missing identifiers");
      }

      const regionLower = region.toLowerCase();
      const gameNameLower = gameName.toLowerCase();
      const tagLineLower = tagLine.toLowerCase();
      const kvKey = `profile_${regionLower}_${gameNameLower}_${tagLineLower}`;

      if (!env.TFT_CACHE) {
        return buildErrorResponse(503, "KV cache binding unavailable");
      }

      let cachedProfile = null;
      try {
        const raw = await env.TFT_CACHE.get(kvKey);
        if (raw) cachedProfile = JSON.parse(raw);
      } catch (e) {
        cachedProfile = null;
      }

      if (!cachedProfile || !cachedProfile.account?.puuid) {
        return buildErrorResponse(
          404,
          "Player profile not cached yet. Call /api/tft/profile/:region/:gameName/:tagLine first."
        );
      }

      const puuid = cachedProfile.account.puuid;
      const queueParam = url.searchParams.get("queue");
      const queueId = queueParam === "all"
        ? "all"
        : queueParam !== null && Number.isFinite(Number(queueParam))
          ? Number(queueParam)
          : RANKED_TFT_QUEUE_ID;

      const setParam = url.searchParams.get("set");
      const setNumber = setParam !== null && setParam !== "" && Number.isFinite(Number(setParam))
        ? Number(setParam)
        : undefined;

      const limitParam = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(limitParam) && limitParam > 0
        ? Math.min(100, Math.floor(limitParam))
        : 100;

      const kParam = Number(url.searchParams.get("kFactor"));
      const kFactor = Number.isFinite(kParam) && kParam > 0 ? kParam : undefined;

      const startRatingParam = url.searchParams.get("startRating");
      const startRating = startRatingParam !== null && Number.isFinite(Number(startRatingParam))
        ? Number(startRatingParam)
        : null;

      const startTierParam = url.searchParams.get("startTier");
      const startRankOverride = startTierParam
        ? normalizeRankInput({
            tier: startTierParam,
            division: url.searchParams.get("startDivision") || url.searchParams.get("startRank") || "IV",
            lp: url.searchParams.get("startLp") || 0,
          })
        : null;

      const matchIdsParam = url.searchParams.get("matchIds");
      let matchesSource = Array.isArray(cachedProfile.matchHistory) ? cachedProfile.matchHistory : [];
      let missingMatchIds = [];

      if (matchIdsParam) {
        const requestedIds = matchIdsParam.split(",").map((s) => s.trim()).filter(Boolean);
        const knownMatches = new Map();
        for (const m of matchesSource) {
          if (m?.metadata?.match_id) knownMatches.set(m.metadata.match_id, m);
        }
        const hydrated = await hydrateMatchesByIds(
          requestedIds,
          getRegionalRouting(regionLower),
          { "X-Riot-Token": env.RIOT_API_KEY },
          { knownMatches, fetchMissing: false }
        );
        matchesSource = hydrated.matches;
        missingMatchIds = hydrated.missingMatchIds;
      }

      const snapshots = await loadSnapshotsFromKv(env.TFT_CACHE, puuid);

      // Sync any newer match IDs recorded by the 15-min cron trigger that aren't yet in cachedProfile
      if (!matchIdsParam && snapshots.length > 0) {
        const presentIds = new Set(
          matchesSource.map((m) => m?.metadata?.match_id).filter(Boolean)
        );
        const unsyncedIds = snapshots
          .map((s) => s?.latestMatchId)
          .filter((id, idx, arr) => id && !presentIds.has(id) && arr.indexOf(id) === idx);
        if (unsyncedIds.length > 0) {
          const hydratedExtra = await hydrateMatchesByIds(
            unsyncedIds,
            getRegionalRouting(regionLower),
            { "X-Riot-Token": env.RIOT_API_KEY },
            { fetchMissing: true, maxNewMatches: 10 }
          );
          matchesSource = [...matchesSource, ...hydratedExtra.matches];
          missingMatchIds = [...missingMatchIds, ...hydratedExtra.missingMatchIds];
        }
      }

      const cachedRank = extractRankedTft(cachedProfile.ranked);
      const latestSnap = snapshots.length > 0 ? snapshots[snapshots.length - 1] : null;
      const currentRank =
        latestSnap && (!cachedRank || latestSnap.totalGames >= cachedRank.totalGames)
          ? {
              tier: latestSnap.tier,
              division: latestSnap.division,
              lp: latestSnap.lp,
              totalLp: latestSnap.totalLp,
              wins: latestSnap.wins,
              losses: latestSnap.losses,
              totalGames: latestSnap.totalGames,
            }
          : cachedRank;

      const report = buildMatchLog({
        puuid,
        matches: matchesSource,
        snapshots,
        startRank: startRankOverride,
        endRank: currentRank,
        startRating,
        queueId,
        setNumber,
        kFactor,
        limit,
      });

      return new Response(
        JSON.stringify({
          account: cachedProfile.account,
          region: regionLower,
          currentRank,
          snapshots,
          missingMatchIds,
          ...report,
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            ...CORS_HEADERS,
            "Cache-Control": "no-store",
          },
        }
      );
    }

    // Phase 2 endpoint: POST /api/tft/rank-track
    // Dedicated Rank Tracking Service accepting a batch of matchIds and optional starting/ending rank.
    if (request.method === "POST" && pathParts[0] === 'api' && pathParts[1] === 'tft' && pathParts[2] === 'rank-track') {
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return buildErrorResponse(400, "Invalid JSON request body");
      }

      const puuid = typeof body?.puuid === "string" ? body.puuid.trim() : "";
      const regionLower = typeof body?.region === "string" ? body.region.trim().toLowerCase() : "na";
      const matchIds = Array.isArray(body?.matchIds)
        ? body.matchIds.filter((id) => typeof id === "string" && id.trim().length > 0)
        : [];

      if (!puuid) {
        return buildErrorResponse(400, "Missing required field: puuid");
      }
      if (matchIds.length === 0) {
        return buildErrorResponse(400, "Missing required field: matchIds (non-empty array)");
      }
      if (matchIds.length > 100) {
        return buildErrorResponse(400, "matchIds exceeds maximum batch size of 100");
      }

      const routing = getRegionalRouting(regionLower);
      const headers = { "X-Riot-Token": env.RIOT_API_KEY };
      const fetchMissing = body?.fetchMissing !== false;

      const hydrated = await hydrateMatchesByIds(matchIds, routing, headers, {
        fetchMissing,
        maxNewMatches: MAX_NEW_MATCHES_PER_REQUEST,
      });

      const snapshots = await loadSnapshotsFromKv(env.TFT_CACHE, puuid);
      const queueId = body?.queueId === "all"
        ? "all"
        : body?.queueId !== undefined && body?.queueId !== null && Number.isFinite(Number(body.queueId))
          ? Number(body.queueId)
          : RANKED_TFT_QUEUE_ID;
      const setNumber = body?.setNumber !== undefined ? body.setNumber : undefined;
      const kFactor = Number.isFinite(Number(body?.kFactor)) && Number(body.kFactor) > 0
        ? Number(body.kFactor)
        : undefined;

      const report = buildMatchLog({
        puuid,
        matches: hydrated.matches,
        snapshots,
        startRank: body?.startRank || null,
        endRank: body?.endRank || null,
        startRating: body?.startRating ?? null,
        opponentRatings: body?.opponentRatings && typeof body.opponentRatings === "object" ? body.opponentRatings : {},
        queueId,
        setNumber,
        kFactor,
        limit: matchIds.length,
      });

      return new Response(
        JSON.stringify({
          region: regionLower,
          snapshots,
          missingMatchIds: hydrated.missingMatchIds,
          remainingMatches: hydrated.remainingMatches,
          rateLimited: hydrated.rateLimited,
          debugLogs: hydrated.logs,
          ...report,
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            ...CORS_HEADERS,
            "Cache-Control": "no-store",
          },
        }
      );
    }

    if (pathParts[0] === 'api' && pathParts[1] === 'tft' && pathParts[2] === 'profile') {
      const region = pathParts[3];
      const gameName = pathParts[4];
      const tagLine = pathParts[5];

      if (!region || !gameName || !tagLine) {
        return new Response("Missing identifiers", { status: 400, headers: CORS_HEADERS });
      }

      const regionLower = region.toLowerCase();
      const gameNameLower = gameName.toLowerCase();
      const tagLineLower = tagLine.toLowerCase();

      const routing = getRegionalRouting(regionLower);
      const forceRefresh = url.searchParams.get('refresh') === 'true';

      // 1. Initialize the normalized Cloudflare Edge Cache key (case-insensitive)
      const cacheUrl = new URL(
        `/api/tft/profile/${regionLower}/${gameNameLower}/${tagLineLower}`,
        url.origin
      );
      const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
      const cache = caches.default;

      // 2. Check edge cache first when not forcing a refresh
      if (!forceRefresh) {
        const edgeResponse = await cache.match(cacheKey);
        if (edgeResponse) {
          const newHeaders = new Headers(edgeResponse.headers);
          newHeaders.set("Access-Control-Allow-Origin", "*");
          newHeaders.set("X-Cache-Status", "HIT-EDGE");
          return new Response(edgeResponse.body, {
            status: edgeResponse.status,
            statusText: edgeResponse.statusText,
            headers: newHeaders,
          });
        }
      }

      const headers = { "X-Riot-Token": env.RIOT_API_KEY };
      const kvKey = `profile_${regionLower}_${gameNameLower}_${tagLineLower}`;
      const now = Date.now();
      let cachedKvPayload = null;

      // 3. Check shared KV cache (shared across Cloudflare PoPs) before calling Riot
      if (env.TFT_CACHE) {
        try {
          const cachedValue = await env.TFT_CACHE.get(kvKey);
          if (cachedValue) {
            cachedKvPayload = JSON.parse(cachedValue);
            const ageMs = typeof cachedKvPayload.fetchedAt === 'number'
              ? now - cachedKvPayload.fetchedAt
              : Infinity;
            const cacheUntil = typeof cachedKvPayload.cacheUntil === 'number'
              ? cachedKvPayload.cacheUntil
              : 0;
            const withinTtl = !forceRefresh && now < cacheUntil;
            const withinRefreshCooldown = forceRefresh && ageMs < REFRESH_COOLDOWN_MS;

            if (withinTtl || withinRefreshCooldown) {
              const remainingSeconds = Math.max(
                10,
                Math.floor(((withinTtl ? cacheUntil : (cachedKvPayload.fetchedAt + REFRESH_COOLDOWN_MS)) - now) / 1000)
              );
              const kvResponse = new Response(JSON.stringify(cachedKvPayload), {
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                  ...CORS_HEADERS,
                  "Cache-Control": `s-maxage=${remainingSeconds}`,
                  "X-Cache-Status": withinRefreshCooldown ? "HIT-KV-COOLDOWN" : "HIT-KV",
                },
              });
              ctx.waitUntil(cache.put(cacheKey, kvResponse.clone()));
              return kvResponse;
            }
          }
        } catch (e) {
          cachedKvPayload = null;
        }
      }

      const handleFallback = (errResp, status = 500, staleReason = "upstream_error") => {
        if (cachedKvPayload) {
          const fallbackPayload = {
            ...cachedKvPayload,
            isStale: true,
            staleReason,
          };
          return new Response(JSON.stringify(fallbackPayload), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              ...CORS_HEADERS,
              "X-Cache-Status": "STALE-KV",
            },
          });
        }
        if (errResp) return errResp;
        return buildErrorResponse(status, "Failed to fetch from Riot");
      };

      const checkUpstreamError = async (res, label) => {
        if (res.ok) return null;
        const errorData = await res.json().catch(() => ({}));
        const message = errorData.status?.message || `Riot API Error (${label})`;
        if (res.status === 429) {
          const rl = getRateLimitInfo(res);
          return handleFallback(buildErrorResponse(429, message, rl), 429, "rate_limited");
        }
        return handleFallback(buildErrorResponse(res.status, message), res.status, "upstream_error");
      };

      try {
        const accountRes = await fetch(`https://${routing.cluster}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${gameName}/${tagLine}`, { headers });
        const accountErr = await checkUpstreamError(accountRes, "account-v1");
        if (accountErr) return accountErr;
        const accountData = await accountRes.json();
        const puuid = accountData.puuid;

        const summonerRes = await fetch(`https://${routing.platform}.api.riotgames.com/tft/summoner/v1/summoners/by-puuid/${puuid}`, { headers });
        const summonerErr = await checkUpstreamError(summonerRes, "tft-summoner-v1");
        if (summonerErr) return summonerErr;
        const summonerData = await summonerRes.json();

        let leagueData = [];
        let debugLog = "Starting ranked fetch...";

        const puuidLeagueRes = await fetch(`https://${routing.platform}.api.riotgames.com/tft/league/v1/by-puuid/${puuid}`, { headers });
        if (puuidLeagueRes.ok) {
          leagueData = await puuidLeagueRes.json();
          debugLog = "Success using tft-league-v1/by-puuid";
        } else if (puuidLeagueRes.status === 429) {
          const rl = getRateLimitInfo(puuidLeagueRes);
          return handleFallback(
            buildErrorResponse(429, "Riot API rate limit exceeded (tft-league-v1)", rl),
            429,
            "rate_limited"
          );
        } else {
          const lolSummonerRes = await fetch(`https://${routing.platform}.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/${puuid}`, { headers });
          if (lolSummonerRes.status === 429) {
            const rl = getRateLimitInfo(lolSummonerRes);
            return handleFallback(
              buildErrorResponse(429, "Riot API rate limit exceeded (lol-summoner-v4)", rl),
              429,
              "rate_limited"
            );
          } else if (lolSummonerRes.ok) {
            const lolSummonerData = await lolSummonerRes.json().catch(() => ({}));
            const possibleId = lolSummonerData.id || lolSummonerData.summonerId || summonerData.id || summonerData.summonerId;

            if (possibleId) {
              const leagueRes = await fetch(`https://${routing.platform}.api.riotgames.com/tft/league/v1/entries/by-summoner/${possibleId}`, { headers });
              if (leagueRes.ok) {
                leagueData = await leagueRes.json();
                debugLog = "Success using legacy summonerId: " + possibleId;
              } else if (leagueRes.status === 429) {
                const rl = getRateLimitInfo(leagueRes);
                return handleFallback(
                  buildErrorResponse(429, "Riot API rate limit exceeded (tft-league-v1/by-summoner)", rl),
                  429,
                  "rate_limited"
                );
              } else {
                debugLog = "Failed fetching league by summonerId: " + leagueRes.status;
              }
            } else {
              debugLog = "Riot completely stripped the legacy 'id' from this account! LOL Payload: " + JSON.stringify(lolSummonerData);
            }
          } else {
            const errorData = await lolSummonerRes.json().catch(() => ({}));
            debugLog = "Missing LoL API Permissions: " + JSON.stringify(errorData);
          }
        }

        // 4. Fetch up to 100 recent match IDs; bail cleanly on error instead of overwriting KV with []
        const matchRes = await fetch(`https://${routing.cluster}.api.riotgames.com/tft/match/v1/matches/by-puuid/${puuid}/ids?count=100`, { headers });
        if (!matchRes.ok) {
          const matchErr = await checkUpstreamError(matchRes, "tft-match-v1/ids");
          if (matchErr) return matchErr;
        }
        const matchIds = await matchRes.json();

        let matchHistory = [];
        let rateLimited = false;
        let rateLimitRetryAfterMs = 0;
        let remainingMatches = 0;

        if (Array.isArray(matchIds) && matchIds.length > 0) {
          // Seed with matches already present in the cached profile payload to skip redundant KV reads
          const knownMatches = new Map();
          if (Array.isArray(cachedKvPayload?.matchHistory)) {
            for (const m of cachedKvPayload.matchHistory) {
              if (m?.metadata?.match_id) knownMatches.set(m.metadata.match_id, m);
            }
          }

          const hydrated = await hydrateMatchesByIds(matchIds, routing, headers, {
            knownMatches,
            fetchMissing: true,
            maxNewMatches: MAX_NEW_MATCHES_PER_REQUEST,
          });

          matchHistory = hydrated.matches;
          rateLimited = hydrated.rateLimited;
          rateLimitRetryAfterMs = hydrated.rateLimitRetryAfterMs;
          remainingMatches = hydrated.remainingMatches;

          for (const entry of hydrated.logs) {
            debugLog += ` | ${entry}`;
          }

          // Sort match history by game_datetime descending
          matchHistory.sort((a, b) => {
            const timeA = a.info?.game_datetime || 0;
            const timeB = b.info?.game_datetime || 0;
            return timeB - timeA;
          });
        }

        // Persist an observed rank snapshot in KV when ranked state or latest match changes
        if (env.TFT_CACHE) {
          const latestMatchId = Array.isArray(matchIds) && matchIds.length > 0 ? matchIds[0] : null;
          ctx.waitUntil(appendSnapshotToKv(env.TFT_CACHE, puuid, leagueData, regionLower, latestMatchId));
        }

        const isPartial = rateLimited || remainingMatches > 0;
        const completedAt = Date.now();
        const ttlMs = rateLimited
          ? Math.min(Math.max(rateLimitRetryAfterMs, 60 * 1000), 5 * 60 * 1000)
          : (isPartial ? PARTIAL_TTL_MS : PROFILE_TTL_MS);
        const ttlSeconds = Math.floor(ttlMs / 1000);

        const responsePayload = {
          account: accountData,
          summoner: summonerData,
          ranked: leagueData,
          recentMatches: matchIds,
          matchHistory: matchHistory,
          debugLog: debugLog,
          region: regionLower,
          fetchedAt: completedAt,
          cacheUntil: completedAt + ttlMs,
          ...(isPartial ? { isPartial: true, remainingMatches } : {}),
          ...(rateLimited ? { rateLimited: true } : {}),
        };

        // 6. Save response to edge cache and shared KV with appropriate TTL
        const response = new Response(JSON.stringify(responsePayload), {
          headers: {
            "Content-Type": "application/json",
            ...CORS_HEADERS,
            "Cache-Control": `s-maxage=${ttlSeconds}`,
            "X-Cache-Status": "MISS",
          }
        });

        ctx.waitUntil(cache.put(cacheKey, response.clone()));

        if (env.TFT_CACHE) {
          ctx.waitUntil(env.TFT_CACHE.put(kvKey, JSON.stringify(responsePayload)));
        }

        return response;
      } catch (err) {
        return handleFallback(null, 500, "unexpected_error");
      }
    }

    return new Response("Endpoint not found", { status: 404, headers: CORS_HEADERS });
  }
};
