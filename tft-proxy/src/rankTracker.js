// Phase 2 Rank Tracking Service for tft-proxy
// Combines exact forward-looking KV rank snapshot diffs ("observed") with
// transparent retroactive pairwise-Elo simulation ("estimated").

export const RANKED_TFT_QUEUE_ID = 1100;
export const DEFAULT_K_FACTOR = 96;
export const DEFAULT_START_RATING = 1200;
export const MAX_SNAPSHOTS_PER_PLAYER = 1000;
export const SNAPSHOT_KV_PREFIX = "rank_snapshots_";

export const TIER_ORDER = [
  "IRON",
  "BRONZE",
  "SILVER",
  "GOLD",
  "PLATINUM",
  "EMERALD",
  "DIAMOND",
];

export const DIVISION_ORDER = ["IV", "III", "II", "I"];
export const APEX_TIERS = new Set(["MASTER", "GRANDMASTER", "CHALLENGER"]);
const LP_PER_DIVISION = 100;
const LP_PER_TIER = LP_PER_DIVISION * DIVISION_ORDER.length; // 400
export const APEX_BASE_LP = TIER_ORDER.length * LP_PER_TIER; // 2800

/**
 * Normalize a rank object from Riot's tft-league-v1 payload or API request input.
 * Accepts `{ tier, rank, leaguePoints }` or `{ tier, division, lp }`.
 * Returns null if the input does not represent a valid ranked state.
 */
export function normalizeRankInput(input) {
  if (!input || typeof input !== "object") return null;

  const rawTier = typeof input.tier === "string" ? input.tier.trim().toUpperCase() : "";
  if (!rawTier || rawTier === "UNRANKED") return null;

  const rawLp =
    input.lp !== undefined
      ? input.lp
      : input.leaguePoints !== undefined
        ? input.leaguePoints
        : 0;
  const parsedLp = Number(rawLp);
  const lp = Number.isFinite(parsedLp) ? Math.max(0, Math.round(parsedLp)) : 0;

  if (APEX_TIERS.has(rawTier)) {
    const totalLp = APEX_BASE_LP + lp;
    return { tier: rawTier, division: "", lp, totalLp };
  }

  const tierIndex = TIER_ORDER.indexOf(rawTier);
  if (tierIndex === -1) return null;

  const rawDiv =
    typeof input.division === "string"
      ? input.division
      : typeof input.rank === "string"
        ? input.rank
        : "IV";
  const divUpper = rawDiv.trim().toUpperCase();
  const divIndex = DIVISION_ORDER.indexOf(divUpper);
  const safeDivIndex = divIndex === -1 ? 0 : divIndex;
  const division = DIVISION_ORDER[safeDivIndex];

  const boundedLp = Math.min(99, lp);
  const totalLp = tierIndex * LP_PER_TIER + safeDivIndex * LP_PER_DIVISION + boundedLp;

  return { tier: rawTier, division, lp: boundedLp, totalLp };
}

/**
 * Convert a normalized rank state to a numeric total LP coordinate.
 */
export function rankToTotalLp(input) {
  const normalized = normalizeRankInput(input);
  return normalized ? normalized.totalLp : null;
}

/**
 * Convert a numeric total LP value back into `{ tier, division, lp, totalLp }`.
 * For values >= 2800 (Master+), preserves `apexTierHint` when valid; otherwise
 * defaults to `"MASTER"` because GM/Challenger cutoffs are dynamic per server.
 */
export function totalLpToRank(totalLp, apexTierHint = "MASTER") {
  if (!Number.isFinite(totalLp)) return null;
  const clamped = Math.max(0, Math.round(totalLp));

  if (clamped >= APEX_BASE_LP) {
    const tier = APEX_TIERS.has(apexTierHint) ? apexTierHint : "MASTER";
    return {
      tier,
      division: "",
      lp: clamped - APEX_BASE_LP,
      totalLp: clamped,
    };
  }

  const tierIndex = Math.floor(clamped / LP_PER_TIER);
  const remainder = clamped % LP_PER_TIER;
  const divIndex = Math.floor(remainder / LP_PER_DIVISION);
  const lp = remainder % LP_PER_DIVISION;

  return {
    tier: TIER_ORDER[tierIndex],
    division: DIVISION_ORDER[divIndex],
    lp,
    totalLp: clamped,
  };
}

export function formatRankLabel(rankState) {
  if (!rankState || !rankState.tier) return "Unranked";
  if (APEX_TIERS.has(rankState.tier) || !rankState.division) {
    return `${rankState.tier} ${rankState.lp} LP`;
  }
  return `${rankState.tier} ${rankState.division} ${rankState.lp} LP`;
}

/**
 * Pull the standard `RANKED_TFT` entry from a Riot league array.
 */
export function extractRankedTft(rankedEntries) {
  if (!Array.isArray(rankedEntries)) return null;
  const entry = rankedEntries.find((r) => r && r.queueType === "RANKED_TFT");
  if (!entry) return null;
  const rank = normalizeRankInput(entry);
  if (!rank) return null;
  return {
    ...rank,
    wins: Number(entry.wins) || 0,
    losses: Number(entry.losses) || 0,
    totalGames: (Number(entry.wins) || 0) + (Number(entry.losses) || 0),
  };
}

/**
 * 8-player free-for-all pairwise Elo update.
 * In an even lobby (all opponents equal to `playerRating`) with K=96:
 *   1st: +48, 2nd: +34, 3rd: +21, 4th: +7, 5th: -7, 6th: -21, 7th: -34, 8th: -48
 */
export function computePairwiseEloDelta({
  puuid = null,
  playerRating,
  playerPlacement,
  participants,
  opponentRatings = {},
  kFactor = DEFAULT_K_FACTOR,
}) {
  const opponents = Array.isArray(participants)
    ? participants.filter((p) => p && Number.isFinite(p.placement))
    : [];

  let others = [];
  if (opponents.length > 1) {
    let removedSelf = false;
    for (const p of opponents) {
      if (!removedSelf && puuid && p.puuid === puuid) {
        removedSelf = true;
        continue;
      }
      others.push(p);
    }
    if (!removedSelf) {
      others = [];
      for (const p of opponents) {
        if (!removedSelf && p.placement === playerPlacement) {
          removedSelf = true;
          continue;
        }
        others.push(p);
      }
    }
  }

  if (others.length === 0) {
    // Construct synthetic 7 opponents representing placements 1..8 minus player's placement
    for (let pl = 1; pl <= 8; pl++) {
      if (pl !== playerPlacement) {
        others.push({ placement: pl, puuid: null });
      }
    }
  }

  let scoreDiffSum = 0;
  for (const opp of others) {
    const oppRating =
      opp.puuid && Number.isFinite(opponentRatings[opp.puuid])
        ? opponentRatings[opp.puuid]
        : playerRating;
    const expected = 1 / (1 + Math.pow(10, (oppRating - playerRating) / 400));
    const actual =
      playerPlacement < opp.placement
        ? 1
        : playerPlacement > opp.placement
          ? 0
          : 0.5;
    scoreDiffSum += actual - expected;
  }

  const normalizedDelta = (kFactor / others.length) * scoreDiffSum;
  return Math.round(normalizedDelta);
}

/**
 * Filter and sort raw Riot match payloads chronologically ascending.
 */
export function filterAndSortMatches(matches, puuid, options = {}) {
  const {
    queueId = RANKED_TFT_QUEUE_ID,
    setNumber = null,
    limit = 100,
  } = options;

  const deduped = new Map();
  for (const match of Array.isArray(matches) ? matches : []) {
    const matchId = match?.metadata?.match_id;
    if (!matchId || deduped.has(matchId)) continue;

    const info = match.info || {};
    if (queueId !== null && queueId !== "all" && Number(info.queue_id) !== Number(queueId)) {
      continue;
    }
    if (setNumber !== null && setNumber !== undefined && Number(info.tft_set_number) !== Number(setNumber)) {
      continue;
    }

    const participant = Array.isArray(info.participants)
      ? info.participants.find((p) => p && p.puuid === puuid)
      : null;
    if (!participant || !Number.isFinite(participant.placement)) continue;

    deduped.set(matchId, { match, participant });
  }

  const sorted = Array.from(deduped.values()).sort((a, b) => {
    const ta = Number(a.match.info?.game_datetime) || 0;
    const tb = Number(b.match.info?.game_datetime) || 0;
    return ta - tb;
  });

  if (Number.isFinite(limit) && limit > 0 && sorted.length > limit) {
    return sorted.slice(sorted.length - limit);
  }
  return sorted;
}

/**
 * Build a snapshot record from a player's current ranked TFT entry.
 */
export function buildSnapshotFromRanked(rankedEntries, region, latestMatchId = null, capturedAt = Date.now()) {
  const ranked = extractRankedTft(rankedEntries);
  if (!ranked) return null;
  return {
    capturedAt,
    region: String(region || "na").toLowerCase(),
    tier: ranked.tier,
    division: ranked.division,
    lp: ranked.lp,
    totalLp: ranked.totalLp,
    wins: ranked.wins,
    losses: ranked.losses,
    totalGames: ranked.totalGames,
    latestMatchId: latestMatchId || null,
  };
}

/**
 * Only append a snapshot when rank state, LP, W/L, or latest match changed.
 */
export function shouldAppendSnapshot(existingSnapshots, candidate) {
  if (!candidate) return false;
  if (!Array.isArray(existingSnapshots) || existingSnapshots.length === 0) {
    return true;
  }
  const prev = existingSnapshots[existingSnapshots.length - 1];
  return (
    prev.totalLp !== candidate.totalLp ||
    prev.tier !== candidate.tier ||
    prev.division !== candidate.division ||
    prev.wins !== candidate.wins ||
    prev.losses !== candidate.losses ||
    (candidate.latestMatchId && prev.latestMatchId !== candidate.latestMatchId)
  );
}

export async function loadSnapshotsFromKv(kv, puuid) {
  if (!kv || !puuid) return [];
  try {
    const raw = await kv.get(`${SNAPSHOT_KV_PREFIX}${puuid}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

export async function appendSnapshotToKv(kv, puuid, rankedEntries, region, latestMatchId = null) {
  if (!kv || !puuid) return null;
  const candidate = buildSnapshotFromRanked(rankedEntries, region, latestMatchId);
  if (!candidate) return null;

  const existing = await loadSnapshotsFromKv(kv, puuid);
  if (!shouldAppendSnapshot(existing, candidate)) {
    return existing;
  }

  const next = [...existing, candidate].slice(-MAX_SNAPSHOTS_PER_PLAYER);
  try {
    await kv.put(`${SNAPSHOT_KV_PREFIX}${puuid}`, JSON.stringify(next));
  } catch (e) {
    return existing;
  }
  return next;
}

/**
 * Pair consecutive snapshots into observed rank intervals keyed by the match IDs
 * completed during each interval (or timestamp window when match IDs were missed).
 */
export function buildObservedIntervals(snapshots, orderedEntries) {
  const byMatchId = new Map();
  if (!Array.isArray(snapshots) || snapshots.length < 2 || orderedEntries.length === 0) {
    return byMatchId;
  }

  for (let i = 1; i < snapshots.length; i++) {
    const prev = snapshots[i - 1];
    const curr = snapshots[i];
    const gameDiff = curr.totalGames - prev.totalGames;
    if (gameDiff <= 0) continue;

    // Match games whose completion timestamp fell between the two snapshots
    let inWindow = orderedEntries.filter(({ match }) => {
      const t = Number(match.info?.game_datetime) || 0;
      return t > prev.capturedAt && t <= curr.capturedAt;
    });

    // Deterministic fallback for slight clock skew when exactly one game finished
    if (inWindow.length === 0 && gameDiff === 1 && curr.latestMatchId) {
      inWindow = orderedEntries.filter(
        ({ match }) => match.metadata?.match_id === curr.latestMatchId
      );
    }

    if (inWindow.length === 0) continue;

    const batchSize = Math.max(gameDiff, inWindow.length);
    const lpDeltaTotal = curr.totalLp - prev.totalLp;

    const intervalInfo = {
      prev,
      curr,
      batchSize,
      lpDeltaTotal,
      exactSingleGame: batchSize === 1 && inWindow.length === 1,
    };

    for (const { match } of inWindow) {
      byMatchId.set(match.metadata.match_id, intervalInfo);
    }
  }

  return byMatchId;
}

/**
 * Run the Rank Tracking Service over a player's matches.
 * - Uses exact KV snapshot diffs ("observed") wherever snapshots bracket a match.
 * - Uses pairwise 8-player FFA Elo ("estimated") for retroactive history.
 * - When `startRank` is omitted and `endRank` is provided, anchors the simulated
 *   LP curve so it terminates at the player's actual current rank.
 */
export function buildMatchLog({
  puuid,
  matches,
  snapshots = [],
  startRank = null,
  endRank = null,
  startRating = null,
  opponentRatings = {},
  queueId = RANKED_TFT_QUEUE_ID,
  setNumber = undefined,
  kFactor = DEFAULT_K_FACTOR,
  limit = 100,
}) {
  const normalizedStart = normalizeRankInput(startRank);
  const normalizedEnd = normalizeRankInput(endRank);
  const safeK =
    kFactor !== null && kFactor !== undefined && Number.isFinite(Number(kFactor)) && Number(kFactor) > 0
      ? Number(kFactor)
      : DEFAULT_K_FACTOR;
  const hasExplicitStartRating =
    startRating !== null && startRating !== undefined && Number.isFinite(Number(startRating));

  // Determine default setNumber from newest ranked match if not explicitly provided
  let effectiveSet = setNumber;
  if (effectiveSet === undefined) {
    const allRanked = filterAndSortMatches(matches, puuid, { queueId, setNumber: null, limit: 100 });
    effectiveSet = allRanked.length > 0 ? allRanked[allRanked.length - 1].match.info?.tft_set_number ?? null : null;
  }

  const orderedEntries = filterAndSortMatches(matches, puuid, {
    queueId,
    setNumber: effectiveSet,
    limit,
  });

  if (orderedEntries.length === 0) {
    return {
      puuid,
      queueId,
      setNumber: effectiveSet,
      inferredStart: false,
      startingRank: normalizedStart || normalizedEnd || null,
      endingRank: normalizedEnd || normalizedStart || null,
      startingRating: hasExplicitStartRating ? Math.round(Number(startRating)) : (normalizedStart?.totalLp ?? normalizedEnd?.totalLp ?? DEFAULT_START_RATING),
      endingRating: hasExplicitStartRating ? Math.round(Number(startRating)) : (normalizedStart?.totalLp ?? normalizedEnd?.totalLp ?? DEFAULT_START_RATING),
      sourceSummary: {
        totalMatches: 0,
        observedExact: 0,
        observedBatched: 0,
        estimated: 0,
      },
      summary: {
        netLpDelta: 0,
        netRatingDelta: 0,
        avgPlacement: 0,
        top4Count: 0,
        winCount: 0,
        peakTotalLp: normalizedEnd?.totalLp ?? normalizedStart?.totalLp ?? null,
        lowestTotalLp: normalizedEnd?.totalLp ?? normalizedStart?.totalLp ?? null,
      },
      matchLog: [],
    };
  }

  const initialRating = hasExplicitStartRating
    ? Math.round(Number(startRating))
    : normalizedStart
      ? normalizedStart.totalLp
      : normalizedEnd
        ? normalizedEnd.totalLp
        : DEFAULT_START_RATING;

  // Pass 1: compute pairwise Elo / rating deltas chronologically for every game
  const rawSteps = [];
  let runningRating = initialRating;
  let totalRawDelta = 0;

  for (const { match, participant } of orderedEntries) {
    const ratingBefore = runningRating;
    const eloDelta = computePairwiseEloDelta({
      puuid,
      playerRating: ratingBefore,
      playerPlacement: participant.placement,
      participants: match.info?.participants || [],
      opponentRatings,
      kFactor: safeK,
    });
    const ratingAfter = Math.max(0, ratingBefore + eloDelta);
    runningRating = ratingAfter;
    totalRawDelta += eloDelta;

    rawSteps.push({
      match,
      participant,
      ratingBefore,
      ratingAfter,
      ratingDelta: ratingAfter - ratingBefore,
      rawLpDelta: eloDelta,
    });
  }

  // Overlay any observed KV snapshot intervals
  const observedByMatchId = buildObservedIntervals(snapshots, orderedEntries);

  // Decide the starting LP coordinate for the estimated trajectory.
  // When startRank is omitted, prefer anchoring pre-snapshot games backwards
  // from the first observed snapshot so the curve meets ground truth seamlessly.
  let inferredStart = false;
  let apexHint = normalizedEnd?.tier || normalizedStart?.tier || "MASTER";
  let startingTotalLp = null;

  if (normalizedStart) {
    startingTotalLp = normalizedStart.totalLp;
  } else {
    const firstObservedIdx = rawSteps.findIndex((s) =>
      observedByMatchId.has(s.match.metadata.match_id)
    );
    if (firstObservedIdx >= 0) {
      const firstObs = observedByMatchId.get(rawSteps[firstObservedIdx].match.metadata.match_id);
      const preObsDelta = rawSteps
        .slice(0, firstObservedIdx)
        .reduce((acc, s) => acc + s.rawLpDelta, 0);
      inferredStart = true;
      startingTotalLp = Math.max(0, firstObs.prev.totalLp - preObsDelta);
      apexHint = firstObs.prev.tier || apexHint;
    } else if (normalizedEnd) {
      inferredStart = true;
      startingTotalLp = Math.max(0, normalizedEnd.totalLp - totalRawDelta);
    }
  }

  // Pass 2: assemble structured MatchLog with both observed & estimated fields
  const matchLog = [];
  let runningTotalLp = startingTotalLp;
  let observedExact = 0;
  let observedBatched = 0;
  let estimated = 0;
  let sumPlacement = 0;
  let top4Count = 0;
  let winCount = 0;
  let peakTotalLp = runningTotalLp;
  let lowestTotalLp = runningTotalLp;

  for (const step of rawSteps) {
    const { match, participant, ratingBefore, ratingAfter, ratingDelta, rawLpDelta } = step;
    const matchId = match.metadata.match_id;
    const info = match.info || {};
    const observed = observedByMatchId.get(matchId) || null;

    let source = "estimated";
    let batchSize = 1;
    let rankBefore = null;
    let rankAfter = null;
    let lpDelta = null;
    let observedBatchDelta = null;

    if (observed && observed.exactSingleGame) {
      source = "observed";
      batchSize = 1;
      rankBefore = totalLpToRank(observed.prev.totalLp, observed.prev.tier);
      rankAfter = totalLpToRank(observed.curr.totalLp, observed.curr.tier);
      lpDelta = observed.lpDeltaTotal;
      runningTotalLp = observed.curr.totalLp;
      apexHint = observed.curr.tier;
      observedExact++;
    } else if (observed) {
      source = "observed";
      batchSize = observed.batchSize;
      observedBatchDelta = observed.lpDeltaTotal;
      if (runningTotalLp !== null) {
        rankBefore = totalLpToRank(runningTotalLp, apexHint);
        const estAfter = Math.max(0, runningTotalLp + rawLpDelta);
        rankAfter = totalLpToRank(estAfter, apexHint);
        runningTotalLp = estAfter;
      }
      observedBatched++;
    } else {
      source = "estimated";
      if (runningTotalLp !== null) {
        rankBefore = totalLpToRank(runningTotalLp, apexHint);
        const estAfter = Math.max(0, runningTotalLp + rawLpDelta);
        rankAfter = totalLpToRank(estAfter, apexHint);
        lpDelta = estAfter - runningTotalLp;
        runningTotalLp = estAfter;
      }
      estimated++;
    }

    if (runningTotalLp !== null) {
      peakTotalLp = peakTotalLp === null ? runningTotalLp : Math.max(peakTotalLp, runningTotalLp);
      lowestTotalLp = lowestTotalLp === null ? runningTotalLp : Math.min(lowestTotalLp, runningTotalLp);
    }

    sumPlacement += participant.placement;
    if (participant.placement <= 4) top4Count++;
    if (participant.placement === 1) winCount++;

    matchLog.push({
      puuid,
      matchId,
      queueId: Number(info.queue_id) || 0,
      setNumber: Number(info.tft_set_number) || 0,
      playedAt: info.game_datetime ? new Date(info.game_datetime).toISOString() : null,
      gameDatetime: Number(info.game_datetime) || 0,
      placement: participant.placement,
      level: participant.level || null,
      source,
      batchSize,
      rankBefore,
      rankAfter,
      lpDelta,
      observedBatchDelta,
      ratingBefore,
      ratingAfter,
      ratingDelta,
    });
  }

  const firstEntry = matchLog[0];
  const lastEntry = matchLog[matchLog.length - 1];
  const startingRank =
    firstEntry?.rankBefore || normalizedStart || (startingTotalLp !== null ? totalLpToRank(startingTotalLp, apexHint) : null);
  const endingRank =
    lastEntry?.rankAfter || normalizedEnd || (runningTotalLp !== null ? totalLpToRank(runningTotalLp, apexHint) : null);

  return {
    puuid,
    queueId,
    setNumber: effectiveSet,
    inferredStart,
    kFactor: safeK,
    startingRank,
    endingRank,
    startingRating: initialRating,
    endingRating: runningRating,
    sourceSummary: {
      totalMatches: matchLog.length,
      observedExact,
      observedBatched,
      estimated,
    },
    summary: {
      netLpDelta:
        startingRank && endingRank ? endingRank.totalLp - startingRank.totalLp : null,
      netRatingDelta: runningRating - initialRating,
      avgPlacement: Number((sumPlacement / matchLog.length).toFixed(2)),
      top4Count,
      winCount,
      peakTotalLp,
      lowestTotalLp,
    },
    matchLog,
  };
}
