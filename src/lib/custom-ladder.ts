import { CUSTOM_LADDER_MIN_GAMES } from "@/lib/custom-ladder-config";
import type { LadderRow } from "@/lib/relic";
import { raceIdToFaction } from "@/lib/race-utils";
import { supabase } from "@/lib/supabase";
import { getLevelFromXP } from "@/lib/xp-levels";

// Unofficial custom-game ladder, rebuilt hourly in the database by
// public.refresh_custom_ladder() from crawled custom match history.
// See supabase/migrations/0057_custom_ladder.sql.

export const CUSTOM_LADDER_ID = "custom";
// Relic's own (unranked, stale) custom leaderboard id. Profile stats rows with
// this id are replaced by the ladder's values.
export const RELIC_CUSTOM_LEADERBOARD_ID = 0;

type CustomLadderDbRow = {
  profile_id: number | string;
  rank: number | null;
  rating: number;
  peak_rating: number;
  games_tracked: number;
  wins: number;
  losses: number;
  record_exact: boolean;
  main_race_id: number | null;
  last_match_at: string;
  previous_rank: number | null;
  refreshed_at: string;
};

export type CustomLadderRow = LadderRow & {
  peakRating: number;
  gamesTracked: number;
  recordExact: boolean;
};

export type CustomLadderEntry = {
  rank: number | null;
  rankedTotal: number;
  rating: number;
  peakRating: number;
  gamesTracked: number;
  wins: number;
  losses: number;
  recordExact: boolean;
  lastMatchAt: string;
};

const LADDER_COLUMNS =
  "profile_id, rank, rating, peak_rating, games_tracked, wins, losses, record_exact, main_race_id, last_match_at, previous_rank, refreshed_at";

const winrateOf = (wins: number, losses: number) =>
  wins + losses ? +((wins / (wins + losses)) * 100).toFixed(1) : 0;

async function fetchPlayers(profileIds: number[]) {
  const players = new Map<string, { alias: string | null; country: string | null; xp: number | null }>();
  const chunkSize = 200;
  for (let i = 0; i < profileIds.length; i += chunkSize) {
    const chunk = profileIds.slice(i, i + chunkSize);
    const { data, error } = await supabase
      .from("players")
      .select("profile_id, current_alias, country, xp")
      .in("profile_id", chunk);
    if (error) throw error;
    for (const p of data ?? []) {
      players.set(String(p.profile_id), {
        alias: p.current_alias ?? null,
        country: p.country ?? null,
        xp: p.xp ?? null,
      });
    }
  }
  return players;
}

export async function fetchCustomLadder(limit: number): Promise<{ rows: CustomLadderRow[]; lastUpdated: string | null }> {
  const { data, error } = await supabase
    .from("custom_ladder")
    .select(LADDER_COLUMNS)
    .not("rank", "is", null)
    .order("rank", { ascending: true })
    .limit(limit);
  if (error) throw error;

  const ladder = (data ?? []) as CustomLadderDbRow[];
  const players = await fetchPlayers(ladder.map(r => Number(r.profile_id)).filter(Number.isFinite));

  const rows: CustomLadderRow[] = ladder.map(r => {
    const profileId = String(r.profile_id);
    const player = players.get(profileId);
    const rank = r.rank as number;
    const level = player?.xp != null ? getLevelFromXP(player.xp) : undefined;
    return {
      rank,
      profileId,
      playerName: player?.alias?.trim() || "Unknown",
      rating: r.rating,
      peakRating: r.peak_rating,
      wins: r.wins,
      losses: r.losses,
      winrate: winrateOf(r.wins, r.losses),
      streak: 0,
      country: player?.country?.toLowerCase() || undefined,
      lastMatchDate: new Date(r.last_match_at),
      faction: raceIdToFaction(r.main_race_id),
      level,
      rankDelta: typeof r.previous_rank === "number" ? r.previous_rank - rank : null,
      gamesTracked: r.games_tracked,
      recordExact: r.record_exact,
    };
  });

  return { rows, lastUpdated: ladder[0]?.refreshed_at ?? null };
}

export async function fetchCustomLadderEntry(profileId: string | number): Promise<CustomLadderEntry | null> {
  const id = Number(profileId);
  if (!Number.isFinite(id)) return null;

  const [entryResult, totalResult] = await Promise.all([
    supabase.from("custom_ladder").select(LADDER_COLUMNS).eq("profile_id", id).maybeSingle(),
    supabase.from("custom_ladder").select("profile_id", { count: "exact", head: true }).not("rank", "is", null),
  ]);
  if (entryResult.error) throw entryResult.error;
  const row = entryResult.data as CustomLadderDbRow | null;
  if (!row) return null;

  return {
    rank: row.rank,
    rankedTotal: totalResult.count ?? 0,
    rating: row.rating,
    peakRating: row.peak_rating,
    gamesTracked: row.games_tracked,
    wins: row.wins,
    losses: row.losses,
    recordExact: row.record_exact,
    lastMatchAt: row.last_match_at,
  };
}

type PersonalLeaderboardStat = {
  leaderboardId: number;
  wins: number;
  losses: number;
  streak: number;
  rating: number;
  rank: number;
  lastmatchdate?: number;
  highestrating?: number;
  ranktotal?: number;
  [key: string]: unknown;
};

/**
 * Replace Relic's stale "Custom" stats row with the custom ladder's values.
 * Leaves the stats untouched when the ladder has no entry for the player or
 * the database is unavailable.
 */
export async function applyCustomLadderToStats<T extends PersonalLeaderboardStat>(
  stats: T[],
  profileId: string | number | undefined | null,
): Promise<T[]> {
  if (profileId === undefined || profileId === null || profileId === "") return stats;
  let entry: CustomLadderEntry | null = null;
  try {
    entry = await fetchCustomLadderEntry(profileId);
  } catch (error) {
    console.warn("custom ladder lookup failed for", profileId, error);
    return stats;
  }
  if (!entry) return stats;

  const existing = stats.find(s => s.leaderboardId === RELIC_CUSTOM_LEADERBOARD_ID);
  const custom = {
    ...(existing ?? {}),
    leaderboardId: RELIC_CUSTOM_LEADERBOARD_ID,
    rating: entry.rating,
    wins: entry.wins,
    losses: entry.losses,
    streak: undefined,
    rank: entry.rank ?? -1,
    ranktotal: entry.rank ? entry.rankedTotal : undefined,
    highestrating: entry.peakRating,
    lastmatchdate: Math.floor(new Date(entry.lastMatchAt).getTime() / 1000),
    customLadder: {
      gamesTracked: entry.gamesTracked,
      recordExact: entry.recordExact,
      minGames: CUSTOM_LADDER_MIN_GAMES,
    },
  } as unknown as T;

  return existing
    ? stats.map(s => (s === existing ? custom : s))
    : [...stats, custom];
}
