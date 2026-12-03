// Steam Community mini profiles use the 32-bit account ID within a public SteamID64.
const PUBLIC_STEAM_ID_BASE = BigInt("76561197960265728");

export async function fetchSteamAvatar(steamId64: string | null | undefined): Promise<string | null> {
  const id = steamId64?.trim();
  if (!id || !/^\d{17}$/.test(id)) return null;

  const accountId = BigInt(id) - PUBLIC_STEAM_ID_BASE;
  if (accountId <= BigInt(0) || accountId > BigInt(0xffffffff)) return null;

  try {
    const response = await fetch(`https://steamcommunity.com/miniprofile/${accountId}/json`, {
      cache: "force-cache",
      next: { revalidate: 3600 },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return null;

    const profile = await response.json();
    const avatar = profile?.avatar_url;
    return typeof avatar === "string" && avatar.startsWith("https://") ? avatar : null;
  } catch {
    return null;
  }
}
