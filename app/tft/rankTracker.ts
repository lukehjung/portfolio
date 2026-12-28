export interface RankState {
  tier: string;
  division: string;
  lp: number;
  totalLp: number;
}

export interface RankSnapshot {
  capturedAt: number;
  region: string;
  tier: string;
  division: string;
  lp: number;
  totalLp: number;
  wins: number;
  losses: number;
  totalGames: number;
  latestMatchId: string | null;
}

export type TrackingSource = 'observed' | 'estimated';

export interface MatchLogEntry {
  puuid: string;
  matchId: string;
  queueId: number;
  setNumber: number;
  playedAt: string | null;
  gameDatetime: number;
  placement: number;
  level: number | null;
  source: TrackingSource;
  batchSize: number;
  rankBefore: RankState | null;
  rankAfter: RankState | null;
  lpDelta: number | null;
  observedBatchDelta: number | null;
  ratingBefore: number;
  ratingAfter: number;
  ratingDelta: number;
}

export interface RankHistoryReport {
  puuid: string;
  queueId: number | 'all';
  setNumber: number | null;
  inferredStart: boolean;
  kFactor?: number;
  startingRank: RankState | null;
  endingRank: RankState | null;
  startingRating: number;
  endingRating: number;
  sourceSummary: {
    totalMatches: number;
    observedExact: number;
    observedBatched: number;
    estimated: number;
  };
  summary: {
    netLpDelta: number | null;
    netRatingDelta: number;
    avgPlacement: number;
    top4Count: number;
    winCount: number;
    peakTotalLp: number | null;
    lowestTotalLp: number | null;
  };
  snapshots?: RankSnapshot[];
  matchLog: MatchLogEntry[];
  isLocalFallback?: boolean;
}

export interface TrackableMatch {
  metadata: { match_id: string };
  info: {
    game_datetime: number;
    queue_id?: number;
    tft_set_number?: number;
    participants: Array<{
      puuid: string;
      placement: number;
      level?: number;
    }>;
  };
}

export const RANKED_TFT_QUEUE_ID = 1100;
export const DEFAULT_K_FACTOR = 96;
export const DEFAULT_START_RATING = 1200;

export const TIER_ORDER = [
  'IRON',
  'BRONZE',
  'SILVER',
  'GOLD',
  'PLATINUM',
  'EMERALD',
  'DIAMOND',
] as const;

export const DIVISION_ORDER = ['IV', 'III', 'II', 'I'] as const;
const APEX_TIERS = new Set(['MASTER', 'GRANDMASTER', 'CHALLENGER']);
const LP_PER_DIVISION = 100;
const LP_PER_TIER = 400;
const APEX_BASE_LP = TIER_ORDER.length * LP_PER_TIER; // 2800

export function normalizeRankState(
  input: { tier?: string; division?: string; rank?: string; lp?: number; leaguePoints?: number } | null | undefined
): RankState | null {
  if (!input || !input.tier) return null;
  const rawTier = input.tier.trim().toUpperCase();
  if (!rawTier || rawTier === 'UNRANKED') return null;

  const rawLp = input.lp !== undefined ? input.lp : input.leaguePoints ?? 0;
  const lp = Number.isFinite(Number(rawLp)) ? Math.max(0, Math.round(Number(rawLp))) : 0;

  if (APEX_TIERS.has(rawTier)) {
    return { tier: rawTier, division: '', lp, totalLp: APEX_BASE_LP + lp };
  }

  const tierIndex = TIER_ORDER.indexOf(rawTier as (typeof TIER_ORDER)[number]);
  if (tierIndex === -1) return null;

  const rawDiv = (input.division || input.rank || 'IV').trim().toUpperCase();
  const divIndex = Math.max(0, DIVISION_ORDER.indexOf(rawDiv as (typeof DIVISION_ORDER)[number]));
  const boundedLp = Math.min(99, lp);

  return {
    tier: rawTier,
    division: DIVISION_ORDER[divIndex],
    lp: boundedLp,
    totalLp: tierIndex * LP_PER_TIER + divIndex * LP_PER_DIVISION + boundedLp,
  };
}

export function totalLpToRank(totalLp: number, apexTierHint = 'MASTER'): RankState {
  const clamped = Math.max(0, Math.round(totalLp));
  if (clamped >= APEX_BASE_LP) {
    return {
      tier: APEX_TIERS.has(apexTierHint) ? apexTierHint : 'MASTER',
      division: '',
      lp: clamped - APEX_BASE_LP,
      totalLp: clamped,
    };
  }
  const tierIndex = Math.floor(clamped / LP_PER_TIER);
  const remainder = clamped % LP_PER_TIER;
  const divIndex = Math.floor(remainder / LP_PER_DIVISION);
  return {
    tier: TIER_ORDER[tierIndex],
    division: DIVISION_ORDER[divIndex],
    lp: remainder % LP_PER_DIVISION,
    totalLp: clamped,
  };
}

export function formatShortRank(rank: RankState | null): string {
  if (!rank) return 'Unranked';
  const titleTier = rank.tier.charAt(0) + rank.tier.slice(1).toLowerCase();
  if (APEX_TIERS.has(rank.tier) || !rank.division) {
    return `${titleTier} ${rank.lp} LP`;
  }
  return `${titleTier} ${rank.division} (${rank.lp} LP)`;
}

function computeEvenLobbyDelta(placement: number, kFactor = DEFAULT_K_FACTOR): number {
  const others = [1, 2, 3, 4, 5, 6, 7, 8].filter((p) => p !== placement);
  let sum = 0;
  for (const opp of others) {
    const actual = placement < opp ? 1 : 0;
    sum += actual - 0.5;
  }
  return Math.round((kFactor / others.length) * sum);
}

/**
 * Client-side fallback simulator mirroring `tft-proxy/src/rankTracker.js`.
 * Used when offline (sampleData) or if the deployed Worker does not yet expose
 * `/api/tft/rank-history` or `/api/tft/rank-track`.
 */
export function simulateLocalMatchLog({
  puuid,
  matches,
  startRank = null,
  endRank = null,
  queueId = RANKED_TFT_QUEUE_ID,
  kFactor = DEFAULT_K_FACTOR,
}: {
  puuid: string;
  matches: TrackableMatch[];
  startRank?: RankState | null;
  endRank?: RankState | null;
  queueId?: number | 'all';
  kFactor?: number;
}): RankHistoryReport {
  const rankedMatches = (matches || []).filter((m) => {
    if (!m?.metadata?.match_id) return false;
    if (queueId !== 'all' && m.info?.queue_id !== undefined && Number(m.info.queue_id) !== queueId) {
      return false;
    }
    return !!m.info?.participants?.find((p) => p.puuid === puuid);
  });

  // Restrict to the newest set present
  const sortedByTime = [...rankedMatches].sort(
    (a, b) => (a.info?.game_datetime || 0) - (b.info?.game_datetime || 0)
  );
  const latestSet =
    sortedByTime.length > 0 ? sortedByTime[sortedByTime.length - 1].info?.tft_set_number ?? null : null;
  const scoped = latestSet !== null
    ? sortedByTime.filter((m) => m.info?.tft_set_number === latestSet)
    : sortedByTime;

  const initialRating = startRank
    ? startRank.totalLp
    : endRank
      ? endRank.totalLp
      : DEFAULT_START_RATING;

  const steps = scoped.map((match) => {
    const participant = match.info.participants.find((p) => p.puuid === puuid)!;
    const delta = computeEvenLobbyDelta(participant.placement, kFactor);
    return { match, participant, delta };
  });

  const totalRawDelta = steps.reduce((acc, s) => acc + s.delta, 0);
  const inferredStart = !startRank && !!endRank;
  const apexHint = endRank?.tier || startRank?.tier || 'MASTER';
  let runningTotalLp: number | null = startRank
    ? startRank.totalLp
    : endRank
      ? Math.max(0, endRank.totalLp - totalRawDelta)
      : null;

  let runningRating = initialRating;
  let sumPlacement = 0;
  let top4Count = 0;
  let winCount = 0;
  let peakTotalLp = runningTotalLp;
  let lowestTotalLp = runningTotalLp;

  const matchLog: MatchLogEntry[] = steps.map(({ match, participant, delta }) => {
    const ratingBefore = runningRating;
    const ratingAfter = Math.max(0, ratingBefore + delta);
    runningRating = ratingAfter;

    let rankBefore: RankState | null = null;
    let rankAfter: RankState | null = null;
    let lpDelta: number | null = null;

    if (runningTotalLp !== null) {
      rankBefore = totalLpToRank(runningTotalLp, apexHint);
      const nextLp = Math.max(0, runningTotalLp + delta);
      rankAfter = totalLpToRank(nextLp, apexHint);
      lpDelta = nextLp - runningTotalLp;
      runningTotalLp = nextLp;

      peakTotalLp = peakTotalLp === null ? runningTotalLp : Math.max(peakTotalLp, runningTotalLp);
      lowestTotalLp = lowestTotalLp === null ? runningTotalLp : Math.min(lowestTotalLp, runningTotalLp);
    }

    sumPlacement += participant.placement;
    if (participant.placement <= 4) top4Count++;
    if (participant.placement === 1) winCount++;

    return {
      puuid,
      matchId: match.metadata.match_id,
      queueId: Number(match.info?.queue_id) || 0,
      setNumber: Number(match.info?.tft_set_number) || 0,
      playedAt: match.info?.game_datetime ? new Date(match.info.game_datetime).toISOString() : null,
      gameDatetime: Number(match.info?.game_datetime) || 0,
      placement: participant.placement,
      level: participant.level ?? null,
      source: 'estimated',
      batchSize: 1,
      rankBefore,
      rankAfter,
      lpDelta,
      observedBatchDelta: null,
      ratingBefore,
      ratingAfter,
      ratingDelta: ratingAfter - ratingBefore,
    };
  });

  const startingRank = matchLog[0]?.rankBefore || startRank || endRank || null;
  const endingRank = matchLog[matchLog.length - 1]?.rankAfter || endRank || startRank || null;

  return {
    puuid,
    queueId,
    setNumber: latestSet,
    inferredStart,
    kFactor,
    startingRank,
    endingRank,
    startingRating: initialRating,
    endingRating: runningRating,
    sourceSummary: {
      totalMatches: matchLog.length,
      observedExact: 0,
      observedBatched: 0,
      estimated: matchLog.length,
    },
    summary: {
      netLpDelta: startingRank && endingRank ? endingRank.totalLp - startingRank.totalLp : null,
      netRatingDelta: runningRating - initialRating,
      avgPlacement: matchLog.length ? Number((sumPlacement / matchLog.length).toFixed(2)) : 0,
      top4Count,
      winCount,
      peakTotalLp,
      lowestTotalLp,
    },
    snapshots: [],
    matchLog,
    isLocalFallback: true,
  };
}
