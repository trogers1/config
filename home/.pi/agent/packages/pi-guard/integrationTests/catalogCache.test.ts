import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  builtinCatalogCacheLimit,
  builtinPolicyConfig,
  createLruCache,
} from "../modules/profiles.lib";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

// The built-in catalog cache is bounded because a long-lived daemon builds a
// catalog per distinct home, agent directory and Guard paths. Which entry goes
// is tested on the cache itself with a small limit.
describe("the built-in catalog cache", () => {
  it("keeps a catalog's identity for the same runtime inputs", () => {
    const runtime = piRuntimeInputs({});
    expect(builtinPolicyConfig({ runtime })).toBe(
      builtinPolicyConfig({ runtime }),
    );
  });

  it("keeps a catalog until as many others as it holds have been used", () => {
    const runtime = piRuntimeInputs({});
    const catalogAt = ({ index }: { readonly index: number }) =>
      builtinPolicyConfig({
        runtime: { ...runtime, agentDir: path.join(runtime.home, `a${index}`) },
      });
    const first = builtinPolicyConfig({ runtime });
    for (let index = 1; index < builtinCatalogCacheLimit; index++)
      catalogAt({ index });
    expect(builtinPolicyConfig({ runtime })).toBe(first);

    for (let index = 0; index < builtinCatalogCacheLimit; index++)
      catalogAt({ index });
    const rebuilt = builtinPolicyConfig({ runtime });
    expect(rebuilt).not.toBe(first);
    expect(rebuilt).toEqual(first);
  });
});

describe("the built-in catalog cache key", () => {
  const runtime = piRuntimeInputs({});
  const sibling = ({ field }: { readonly field: string }) =>
    path.join(path.dirname(runtime.home), `${field}-elsewhere`);

  it("shares a catalog between runtimes differing only in sessionRoot", () => {
    const otherRoot = {
      ...runtime,
      sessionRoot: sibling({ field: "sessionRoot" }),
    };
    expect(builtinPolicyConfig({ runtime: otherRoot })).toBe(
      builtinPolicyConfig({ runtime }),
    );
  });

  // A reported agent directory is denied per session by the floor, not by
  // the catalog, so each one a client reports costs no catalog build.
  it("shares a catalog between runtimes differing only in reportedAgentDirs", () => {
    const otherReported = {
      ...runtime,
      reportedAgentDirs: [sibling({ field: "reportedAgentDirs" })],
    };
    expect(builtinPolicyConfig({ runtime: otherReported })).toBe(
      builtinPolicyConfig({ runtime }),
    );
  });

  it("builds another catalog when home differs", () => {
    const otherHome = { ...runtime, home: sibling({ field: "home" }) };
    expect(builtinPolicyConfig({ runtime: otherHome })).not.toBe(
      builtinPolicyConfig({ runtime }),
    );
  });

  it("builds another catalog when agentDir differs", () => {
    const otherAgentDir = {
      ...runtime,
      agentDir: sibling({ field: "agentDir" }),
    };
    expect(builtinPolicyConfig({ runtime: otherAgentDir })).not.toBe(
      builtinPolicyConfig({ runtime }),
    );
  });

  it("builds another catalog when guardPaths differ", () => {
    const otherGuardPaths = {
      ...runtime,
      guardPaths: [sibling({ field: "guardPaths" })],
    };
    expect(builtinPolicyConfig({ runtime: otherGuardPaths })).not.toBe(
      builtinPolicyConfig({ runtime }),
    );
  });
});

describe("the bounded cache", () => {
  const limit = 3;
  const keys = ["a", "b", "c", "d"] as const;

  function fill({ keys }: { readonly keys: readonly string[] }) {
    const cache = createLruCache<{ readonly key: string }>({ limit });
    const created: string[] = [];
    const get = ({ key }: { readonly key: string }) =>
      cache.getOrCreate({
        key,
        create: () => {
          created.push(key);
          return { key };
        },
      });
    for (const key of keys) get({ key });
    return { get, created };
  }

  it("builds each value once while it stays within the bound", () => {
    const { get, created } = fill({ keys: keys.slice(0, limit) });
    expect(get({ key: "a" })).toBe(get({ key: "a" }));
    expect(created).toEqual(keys.slice(0, limit));
  });

  it("evicts the oldest entry past the bound and rebuilds an equal value", () => {
    const { get, created } = fill({ keys });
    // `a` was evicted by `d`; the newest keeps its identity.
    expect(get({ key: "d" })).toBe(get({ key: "d" }));
    expect(get({ key: "a" })).toEqual({ key: "a" });
    expect(created).toEqual([...keys, "a"]);
  });

  it("evicts the least recently used entry, not the oldest built", () => {
    const { get, created } = fill({ keys: keys.slice(0, limit) });
    const touched = get({ key: "a" });
    get({ key: "d" });

    // `b` was the least recently used. `a` survived because it was read.
    expect(get({ key: "a" })).toBe(touched);
    expect(created).toEqual(["a", "b", "c", "d"]);
    get({ key: "b" });
    expect(created).toEqual(["a", "b", "c", "d", "b"]);
  });

  it("refuses a limit that holds nothing", () => {
    expect(() => createLruCache({ limit: 0 })).toThrow(RangeError);
  });
});
