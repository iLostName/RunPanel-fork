import { createReporter } from "../harness.mjs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

/**
 * The limit the public routes share (`lib/memory-rate-limit.ts`): a window
 * per key, in memory, with the clock passed in. What matters is that it
 * refuses past its ceiling and lets through again when the window turns, that
 * one key never spends another's room, and that the map stays bounded however
 * many keys a caller invents. Beside it, the ceiling on what runs at once.
 */
export const meta = { name: "memory-rate-limit-unit", needsDocker: false, drivers: [], standalone: true };

export async function run({ repoRoot }) {
  const r = createReporter("memory-rate-limit-unit");
  const { MemoryRateLimit, retryAfterSeconds } = await import(pathToFileURL(join(repoRoot, "lib", "memory-rate-limit.ts")).href);

  const T0 = 1_000_000;
  {
    const limit = new MemoryRateLimit({ max: 3, windowMs: 60_000 });
    const verdicts = [0, 1, 2, 3].map((i) => limit.hit("a", T0 + i * 1000));
    r.check("up to the ceiling, allowed", verdicts.slice(0, 3).every((v) => v.allowed), JSON.stringify(verdicts));
    r.check("past it, refused", verdicts[3].allowed === false);
    r.check("with the time left in the window", verdicts[3].retryAfterMs === 57_000, String(verdicts[3].retryAfterMs));
    r.check("and what is left counts down", verdicts[0].remaining === 2 && verdicts[2].remaining === 0);
    r.check("another key has its own room", limit.hit("b", T0 + 3000).allowed);
    r.check("refused without counting it as room", limit.wouldAllow("a", T0 + 4000) === false && limit.wouldAllow("c", T0 + 4000));
    r.check("a new window lets it through again", limit.hit("a", T0 + 60_000).allowed);
    r.check("a clock that went back opens a new window rather than locking forever", limit.hit("b", T0 - 10_000).allowed);
    limit.hit("a", T0 + 60_001);
    limit.hit("a", T0 + 60_002);
    limit.reset("a");
    r.check("a reset forgets the key", limit.hit("a", T0 + 60_003).allowed);
  }
  {
    const limit = new MemoryRateLimit({ max: 1, windowMs: 60_000, maxKeys: 3 });
    for (let i = 0; i < 10; i++) limit.hit(`k${i}`, T0 + i);
    r.check("the map stays within its keys", limit.size <= 3, String(limit.size));
    r.check("the newest key is the one kept", limit.wouldAllow("k9", T0 + 20) === false);
    const expired = new MemoryRateLimit({ max: 1, windowMs: 10, maxKeys: 2 });
    expired.hit("old", T0);
    expired.hit("older", T0 + 1);
    expired.hit("new", T0 + 100);
    r.check("windows that are over go first", expired.size <= 2 && expired.wouldAllow("new", T0 + 101) === false, String(expired.size));
  }
  {
    const none = new MemoryRateLimit({ max: 0, windowMs: 1000 });
    r.check("a ceiling of zero refuses everything", none.hit("x", T0).allowed === false);
  }
  {
    // Counted before the caller could say who it is, given back once it did.
    const limit = new MemoryRateLimit({ max: 2, windowMs: 60_000 });
    limit.hit("a", T0);
    limit.hit("a", T0 + 1000);
    r.check("full", limit.wouldAllow("a", T0 + 2000) === false);
    limit.refund("a", T0 + 1000);
    r.check("a refund gives one turn back in the same window", limit.wouldAllow("a", T0 + 2000) && limit.hit("a", T0 + 2000).allowed);
    r.check("and only one", limit.hit("a", T0 + 3000).allowed === false);
    limit.hit("b", T0);
    limit.hit("b", T0 + 60_000);
    limit.hit("b", T0 + 60_001);
    limit.refund("b", T0);
    r.check("a turn counted in a window that is over is not taken off the next", limit.wouldAllow("b", T0 + 60_002) === false);
    limit.refund("c", T0);
    r.check("a key never counted has nothing to give back", limit.size === 2 && limit.wouldAllow("c", T0));
    const once = new MemoryRateLimit({ max: 1, windowMs: 60_000 });
    once.hit("x", T0);
    once.refund("x", T0);
    once.refund("x", T0);
    once.hit("x", T0 + 1);
    r.check("refunds never make room past the ceiling", once.hit("x", T0 + 2).allowed === false);
  }
  r.check("Retry-After is whole seconds, never zero", retryAfterSeconds(0) === 1 && retryAfterSeconds(1200) === 2 && retryAfterSeconds(57_000) === 57);

  // --- what runs at once, per key ---------------------------------------------------------------------
  {
    const { InFlightLimit } = await import(pathToFileURL(join(repoRoot, "lib", "memory-rate-limit.ts")).href);
    const calls = new InFlightLimit(2);
    r.check("up to the ceiling, a place each", calls.enter("m1") && calls.enter("m1") && calls.count("m1") === 2);
    r.check("past it, none, and nothing taken", calls.enter("m1") === false && calls.count("m1") === 2);
    r.check("another key has its own places", calls.enter("m2") && calls.count("m2") === 1);
    calls.leave("m1");
    r.check("a place given back is free again", calls.enter("m1") && calls.enter("m1") === false);
    calls.leave("m1");
    calls.leave("m1");
    calls.leave("m2");
    r.check("a key with nothing running is forgotten", calls.size === 0 && calls.count("m1") === 0);
    calls.leave("m3");
    r.check("giving back what was never taken changes nothing", calls.size === 0 && calls.enter("m3") && calls.count("m3") === 1);
    r.check("a ceiling of zero lets nothing run", new InFlightLimit(0).enter("x") === false);
  }

  return r.result();
}
