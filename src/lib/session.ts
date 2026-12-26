import { z } from "zod";

/**
 * Pure rules for reading the login Supabase keeps in this browser, so a player
 * isn't mistaken for a guest just because the server can't be reached.
 */

/** Supabase's own default key, spelled out so the app can read the same entry. */
export function authStorageKey(url: string) {
  try {
    return `sb-${new URL(url.trim()).hostname.split(".")[0]}-auth-token`;
  } catch {
    // A malformed URL is reported when the client is created.
    return undefined;
  }
}

const storedSessionSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_at: z.number(),
  user: z.object({ id: z.string().min(1), email: z.string().nullish() }),
});

/** Who is signed in according to this browser, even if their token has expired. */
export function parseStoredUser(raw: string | null) {
  if (!raw) return null;
  try {
    const parsed = storedSessionSchema.safeParse(JSON.parse(raw));
    return parsed.success ? { id: parsed.data.user.id, email: parsed.data.user.email ?? "" } : null;
  } catch {
    return null;
  }
}

/** True when a request failed before reaching the server, rather than being refused by it. */
export function isUnreachable(error: unknown) {
  if (!error || typeof error !== "object") return false;
  if ("name" in error && error.name === "AuthRetryableFetchError") return true;
  // Chrome, Firefox and Safari's wording for the same failure.
  return "message" in error && /failed to fetch|networkerror|load failed|fetch failed/i.test(String(error.message));
}
