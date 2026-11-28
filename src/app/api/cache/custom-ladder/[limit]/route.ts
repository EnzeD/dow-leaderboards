import { CUSTOM_LADDER_ID, fetchCustomLadder } from "@/lib/custom-ladder";

const MAX_LIMIT = 1000;

export async function GET(_req: Request, ctx: { params: Promise<{ limit?: string }> | { limit?: string } }) {
  try {
    // Handle both sync and async params (Next.js 14 compatibility)
    const params = 'then' in ctx.params ? await ctx.params : ctx.params;
    const limitParam = Number(params?.limit || '200');
    const limit = Number.isFinite(limitParam) && limitParam > 0
      ? Math.min(Math.floor(limitParam), MAX_LIMIT)
      : 200;

    const { rows, lastUpdated } = await fetchCustomLadder(limit);

    return Response.json({
      leaderboardId: CUSTOM_LADDER_ID,
      lastUpdated: lastUpdated ?? new Date().toISOString(),
      stale: false,
      rows,
    }, {
      headers: { "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600" }
    });
  } catch (e) {
    console.error("cache/custom-ladder/[limit] fetch failed:", e);
    return Response.json({
      leaderboardId: CUSTOM_LADDER_ID,
      lastUpdated: new Date().toISOString(),
      stale: true,
      rows: [],
    }, {
      status: 502,
      headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120" }
    });
  }
}
