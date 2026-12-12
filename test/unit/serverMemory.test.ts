import { afterEach, describe, expect, it, vi } from "vitest";
import * as v from "valibot";
import { defaultCreateForm } from "../../app/composables/create-form";
import { serverConfigSchema } from "../../server/schema/server.schema";
import { buildServerSpec, parseMemory } from "../../server/utils/serverSpec";

vi.mock(
  "#shared/utils/voiceChat",
  () => import("../../shared/utils/voiceChat")
);

const GiB = 1024 ** 3;

function config(overrides: Record<string, unknown> = {}) {
  return v.parse(serverConfigSchema, {
    ...defaultCreateForm(),
    type: "VANILLA",
    name: "Memory test",
    domain: "example.com",
    ...overrides,
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("server memory", () => {
  it("selects the requested Forge version and preserves imported server controls", async () => {
    vi.stubGlobal("useRuntimeConfig", () => ({ docker: {}, rcon: {} }));
    vi.stubGlobal("useSecrets", () => ({ getAll: async () => ({}) }));
    const data = config({
      type: "FORGE",
      VERSION: { label: "1.20.1", value: "1.20.1" },
      LOADER_VERSION: "47.1.3",
      JAVA_VERSION: "java17",
      IMPORTED_PACKAGE: true,
      memory: "6GB",
      customEnv: [{ key: "SERVER_PORT", value: "12345" }],
    });
    const spec = await buildServerSpec(data);
    expect(spec.image).toBe("itzg/minecraft-server:java17");
    expect(spec.env).toMatchObject({
      TYPE: "FORGE",
      VERSION: "1.20.1",
      FORGE_VERSION: "47.1.3",
      MEMORY: "6G",
      ENABLE_RCON: "true",
      STOP_DURATION: "300",
      SERVER_PORT: "25565",
      LEVEL: "world",
      HARDCORE: "false",
    });
  });

  it("preserves an explicitly configured imported-server stop duration", async () => {
    vi.stubGlobal("useRuntimeConfig", () => ({ docker: {}, rcon: {} }));
    vi.stubGlobal("useSecrets", () => ({ getAll: async () => ({}) }));
    const data = config({
      IMPORTED_PACKAGE: true,
      customEnv: [{ key: "STOP_DURATION", value: "420" }],
    });
    const spec = await buildServerSpec(data);
    expect(spec.env.STOP_DURATION).toBe("420");
  });
  it("preserves the default cap for configs stored before these settings existed", () => {
    const legacy = config({
      memoryOverhead: undefined,
      unlimitedMemory: undefined,
    });
    expect(legacy.memoryOverhead).toBe(1);
    expect(legacy.unlimitedMemory).toBe(false);
    expect(parseMemory(legacy.memory)).toEqual({
      heap: "2G",
      limitBytes: 3 * GiB,
    });
  });

  it.each([0, 2.5, 8])(
    "adds %s GiB of overhead without enlarging the heap",
    (overhead) => {
      expect(parseMemory("16GB", overhead)).toEqual({
        heap: "16G",
        limitBytes: (16 + overhead) * GiB,
      });
    }
  );

  it("overrides overhead with an explicit uncapped Docker limit, keeping the heap", () => {
    expect(parseMemory("16GB", 8, true)).toEqual({
      heap: "16G",
      limitBytes: 0,
    });
    expect(parseMemory("16GB", 8, false).limitBytes).toBe(24 * GiB);
  });

  it.each([-1, NaN, Infinity, "2", null])(
    "rejects invalid overhead %s",
    (memoryOverhead) => {
      expect(() => config({ memoryOverhead })).toThrow();
    }
  );

  it("rejects a non-boolean uncapped override", () => {
    expect(() => config({ unlimitedMemory: "true" })).toThrow();
  });

  it.each([false, true])(
    "builds and persists a container spec with uncapped=%s",
    async (unlimitedMemory) => {
      vi.stubGlobal("useRuntimeConfig", () => ({ docker: {}, rcon: {} }));
      vi.stubGlobal("useSecrets", () => ({ getAll: async () => ({}) }));
      const data = config({
        memory: "16GB",
        memoryOverhead: 2.5,
        unlimitedMemory,
      });
      const spec = await buildServerSpec(data);
      expect(spec.env.MEMORY).toBe("16G");
      expect(spec.memoryBytes).toBe(unlimitedMemory ? 0 : 18.5 * GiB);
      expect(JSON.parse(spec.labels["mcsm.config"]!)).toMatchObject({
        memoryOverhead: 2.5,
        unlimitedMemory,
      });
    }
  );
});
