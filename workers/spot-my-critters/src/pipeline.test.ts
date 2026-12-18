import { afterEach, describe, expect, it, vi } from "vitest";
import { gatherSignalsForUser } from "./pipeline";
import type { Env } from "./env";
import type { User } from "./storage";

const TG_USER = 42;

const user: User = {
  tgUserId: TG_USER,
  tgUsername: "me",
  lastfmUsername: "my-lastfm",
  city: "Seattle",
  stateCode: "WA",
  latitude: 47.6,
  longitude: -122.3,
  radiusMiles: 25,
  registeredAt: 0,
};

/** KV + D1 stand-ins: a connected Spotify account and one tracked Last.fm friend. */
function fakeEnv(lastfmEnabled: string | undefined): Env {
  const kv = new Map<string, string>([
    [`spotify:refresh:${TG_USER}`, "refresh-token"],
    [`spotify:access:${TG_USER}`, "access-token"],
  ]);
  return {
    LASTFM_ENABLED: lastfmEnabled,
    LASTFM_API_KEY: "test-key",
    TOKENS: {
      get: async (key: string, type?: string) => {
        const v = kv.get(key);
        if (v === undefined) return null;
        return type === "json" ? JSON.parse(v) : v;
      },
      put: async (key: string, value: string) => {
        kv.set(key, value);
      },
    },
    DB: {
      prepare: () => ({
        bind: () => ({
          all: async () => ({ results: [{ lastfm_username: "friend-a" }] }),
        }),
      }),
    },
  } as unknown as Env;
}

/** Answers Spotify and Last.fm by host and records every URL requested. */
function stubFetch(opts: { lastfmFails?: boolean } = {}): string[] {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

    if (url.startsWith("https://api.spotify.com/v1/me/top/artists")) {
      return json({ items: [{ id: "sp1", name: "Spotify Band" }] });
    }
    if (url.startsWith("https://api.spotify.com/v1/me/following")) {
      return json({ artists: { items: [{ id: "sp2", name: "Followed Band" }], cursors: { after: null } } });
    }
    if (url.startsWith("https://ws.audioscrobbler.com/")) {
      if (opts.lastfmFails) return json({ error: 33, message: "Pro Required" }, 403);
      const method = new URL(url).searchParams.get("method");
      if (method === "user.getTopArtists") {
        const who = new URL(url).searchParams.get("user");
        return json({ topartists: { artist: [{ name: who === "my-lastfm" ? "My Lastfm Band" : "Friend Top Band" }] } });
      }
      if (method === "user.getRecentTracks") {
        return json({ recenttracks: { track: [{ artist: { "#text": "Friend Recent Band" } }] } });
      }
    }
    return json({ unexpected: url }, 500);
  });
  return urls;
}

const lastfmCalls = (urls: string[]) => urls.filter((u) => u.includes("audioscrobbler.com"));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("gatherSignalsForUser with Last.fm turned off", () => {
  it.each([["false"], [undefined], [""], ["TRUE"]])(
    "makes no Last.fm request when LASTFM_ENABLED is %j",
    async (flag) => {
      const urls = stubFetch({ lastfmFails: true });
      await gatherSignalsForUser(fakeEnv(flag), user);
      expect(lastfmCalls(urls)).toEqual([]);
    }
  );

  it("reports nothing degraded, so the digest carries no warning", async () => {
    // Last.fm answers 403 "Pro Required" here: if a call slipped through, it would
    // show up as a degraded source, which is exactly the warning being silenced.
    stubFetch({ lastfmFails: true });
    const { degraded } = await gatherSignalsForUser(fakeEnv("false"), user);
    expect(degraded).toEqual([]);
  });

  it("still gathers the Spotify signals and leaves the Last.fm ones empty", async () => {
    stubFetch();
    const { signals } = await gatherSignalsForUser(fakeEnv("false"), user);
    expect([...signals.spotifyTopShort]).toEqual(["spotify band"]);
    expect([...signals.spotifyTopMedium]).toEqual(["spotify band"]);
    expect([...signals.spotifyFollowed]).toEqual(["followed band"]);
    expect(signals.lastfmTopMine.size).toBe(0);
    expect(signals.friendTop.size).toBe(0);
    expect(signals.friendRecent.size).toBe(0);
  });
});

describe("gatherSignalsForUser with Last.fm turned on", () => {
  it("brings back the user's and the tracked friends' Last.fm signals", async () => {
    const urls = stubFetch();
    const { signals, degraded } = await gatherSignalsForUser(fakeEnv("true"), user);
    expect(degraded).toEqual([]);
    expect([...signals.lastfmTopMine]).toEqual(["my lastfm band"]);
    expect(signals.friendTop.get("friend top band")).toEqual(["friend-a"]);
    expect(signals.friendRecent.get("friend recent band")).toEqual(["friend-a"]);
    // One top-artists call for the user, then top + recent for the one friend.
    expect(lastfmCalls(urls)).toHaveLength(3);
  });

  it("still names the failing sources when Last.fm refuses the key", async () => {
    stubFetch({ lastfmFails: true });
    const { degraded } = await gatherSignalsForUser(fakeEnv("true"), user);
    expect(degraded.sort()).toEqual(["lastfm:mine", "lastfm:recent:friend-a", "lastfm:top:friend-a"]);
  });
});
