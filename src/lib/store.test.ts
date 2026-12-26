import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authStorageKey, isUnreachable, parseStoredUser } from "@/lib/session";

const AUTH_KEY = "sb-test-auth-token";
const CACHE_KEY = "irl-career-mode:v1:account:u1";
const PROFILE = { name: "Real Player", positions: ["ST"], nationality: "ENG", shirtNumber: 9, photo: null };
const USER = { id: "u1", email: "player@example.com" };
const SESSION = { access_token: "a", refresh_token: "r", expires_at: 1, user: USER };
const UNREACHABLE = { name: "AuthRetryableFetchError", message: "Failed to fetch" };

const items = new Map<string, string>();
const auth = vi.hoisted(() => ({
  emit: (() => {}) as (event: string, session: unknown) => void,
  getSession: vi.fn(),
  signOut: vi.fn(),
}));
const from = vi.hoisted(() => vi.fn());

vi.mock("react", () => ({
  useSyncExternalStore: (subscribe: (l: () => void) => unknown, get: () => unknown) => {
    subscribe(() => {});
    return get();
  },
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/lib/supabase", () => ({
  AUTH_STORAGE_KEY: "sb-test-auth-token",
  supabaseConfigured: true,
  supabaseConfigError: () => null,
  getSupabase: () => ({
    from,
    auth: {
      getSession: auth.getSession,
      signOut: auth.signOut,
      onAuthStateChange: (listener: typeof auth.emit) => {
        auth.emit = listener;
      },
    },
  }),
}));

/** Answers every query with no rows, as row-level security does for strangers. */
function emptyServer() {
  const result = { data: [], error: null };
  const query: Record<string, unknown> = {
    then: (resolve: (value: typeof result) => void) => resolve(result),
  };
  for (const method of ["select", "eq", "order", "range", "limit", "upsert", "delete", "in"]) query[method] = () => query;
  return query;
}

const settle = () => vi.advanceTimersByTimeAsync(10);

function saveCache(outbox: object = {}) {
  items.set(CACHE_KEY, JSON.stringify({ profile: PROFILE, matches: [], outbox, remoteProfileExists: true }));
}

async function open() {
  vi.resetModules();
  const store = await import("@/lib/store");
  const read = () => ({ account: store.useAccount(), state: store.useAppState() });
  return { store, read, first: read() };
}

beforeEach(() => {
  vi.useFakeTimers();
  items.clear();
  from.mockReset().mockImplementation(emptyServer);
  auth.getSession.mockReset();
  auth.signOut.mockReset();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: "http://localhost" },
  });
  vi.stubGlobal("document", { addEventListener: () => {}, visibilityState: "visible" });
  vi.stubGlobal("navigator", { onLine: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("signed in while the server is unreachable", () => {
  beforeEach(() => {
    items.set(AUTH_KEY, JSON.stringify(SESSION));
    saveCache();
    auth.getSession.mockResolvedValue({ data: { session: null }, error: UNREACHABLE });
  });

  it("opens the cached career without waiting for the login check", async () => {
    auth.getSession.mockReturnValue(new Promise(() => {}));
    const { first } = await open();
    expect(first.account).toMatchObject({ status: "signed-in", user: USER });
    expect(first.state?.profile.name).toBe("Real Player");
  });

  it("stays signed in, keeps the cache and explains the problem", async () => {
    const { read } = await open();
    auth.emit("INITIAL_SESSION", null);
    await settle();
    expect(read().account).toMatchObject({ status: "signed-in", sync: "error" });
    expect(read().account.syncError).toContain("Can't reach the server");
    expect(read().state?.profile.name).toBe("Real Player");
    expect(items.has(CACHE_KEY)).toBe(true);
  });

  it("never queries anonymously, which could empty the career", async () => {
    const { store } = await open();
    await settle();
    store.actions.updateProfile({ ...PROFILE, name: "Edited" } as never);
    await settle();
    expect(from).not.toHaveBeenCalled();
    expect(JSON.parse(items.get(CACHE_KEY)!).profile.name).toBe("Edited");
  });

  it("syncs again once the token refreshes", async () => {
    const { read } = await open();
    await settle();
    auth.getSession.mockResolvedValue({ data: { session: SESSION }, error: null });
    auth.emit("TOKEN_REFRESHED", SESSION);
    await settle();
    expect(read().account).toMatchObject({ status: "signed-in", sync: "synced", syncError: null });
  });
});

describe("leaving the account", () => {
  const unsent = { profile: { kind: "upsert-profile", profile: PROFILE } };

  beforeEach(() => {
    items.set(AUTH_KEY, JSON.stringify(SESSION));
    auth.getSession.mockResolvedValue({ data: { session: null }, error: UNREACHABLE });
  });

  it("keeps unsent changes when the server ends the session", async () => {
    saveCache(unsent);
    const { read } = await open();
    items.delete(AUTH_KEY);
    auth.emit("SIGNED_OUT", null);
    await settle();
    expect(read().account.status).toBe("guest");
    expect(items.has(CACHE_KEY)).toBe(true);
  });

  it("removes the cache when the player signs out", async () => {
    saveCache(unsent);
    const { read } = await open();
    const { signOut } = await import("@/lib/auth");
    auth.signOut.mockImplementation(async () => {
      items.delete(AUTH_KEY);
      auth.emit("SIGNED_OUT", null);
      return { error: null };
    });
    await signOut();
    await settle();
    expect(read().account.status).toBe("guest");
    expect(items.has(CACHE_KEY)).toBe(false);
  });
});

it("opens as a guest when nobody is signed in", async () => {
  auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
  const { read } = await open();
  await settle();
  expect(read().account.status).toBe("guest");
});

describe("stored login", () => {
  it("uses Supabase's default key", () => {
    expect(authStorageKey("https://abc.supabase.co")).toBe("sb-abc-auth-token");
    expect(authStorageKey("nonsense")).toBeUndefined();
  });

  it("ignores missing, damaged and incomplete logins", () => {
    expect(parseStoredUser(JSON.stringify(SESSION))).toEqual(USER);
    for (const raw of [null, "{", "null", JSON.stringify({ user: USER })]) expect(parseStoredUser(raw)).toBeNull();
  });

  it("tells an unreachable server from a refusal", () => {
    expect(isUnreachable(UNREACHABLE)).toBe(true);
    expect(isUnreachable({ message: "TypeError: Failed to fetch" })).toBe(true);
    expect(isUnreachable({ message: "permission denied" })).toBe(false);
  });
});
