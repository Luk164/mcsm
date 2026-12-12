import { Readable } from "node:stream";
import Docker from "dockerode";
import { strToU8, zipSync } from "fflate";
import { extract } from "tar-stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  importServerPackage,
  checkServerPackageIntegrations,
  discardServerPackage,
  stageServerPackage,
} from "../../server/utils/serverPackage";

function zip(files: Record<string, string>) {
  return Buffer.from(
    zipSync(
      Object.fromEntries(
        Object.entries(files).map(([name, value]) => [name, strToU8(value)])
      )
    )
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("server package import", () => {
  it("inspects and imports a wrapped package once without replacing the launcher or EULA", async () => {
    const staged = await stageServerPackage(
      Readable.from([
        zip({
          "pack/mods/mod.jar": "jar",
          "pack/config/settings.toml": "setting",
          "pack/kubejs/server_scripts/main.js": "script",
          "pack/start.sh": "echo setup",
          "pack/run.sh": "unsafe launcher",
          "pack/user_jvm_args.txt": "-Xmx6G",
          "pack/eula.txt": "eula=true",
          "pack/libraries/old.jar": "old",
        }),
      ])
    );
    expect(staged.scripts.map((script) => script.path)).toEqual([
      "start.sh",
      "run.sh",
      "user_jvm_args.txt",
    ]);
    expect(staged.modFiles).toBe(1);

    vi.stubGlobal("containerOwner", async () => ({ uid: 1000, gid: 1000 }));
    const container = new Docker().getContainer("unused");
    const written: Record<string, string> = {};
    vi.spyOn(container, "putArchive").mockImplementation(async (stream) => {
      const reader = extract();
      reader.on("entry", (header, entry, next) => {
        expect(header.uid).toBe(1000);
        const chunks: Buffer[] = [];
        entry.on("data", (chunk: Buffer) => chunks.push(chunk));
        entry.on("end", () => {
          if (header.type === "file")
            written[header.name] = Buffer.concat(chunks).toString();
          next();
        });
        entry.resume();
      });
      await new Promise<void>((resolve, reject) => {
        reader.on("finish", resolve);
        reader.on("error", reject);
        (stream as NodeJS.ReadableStream).pipe(reader);
      });
    });

    await importServerPackage(staged.token, container);
    expect(written).toEqual({
      "mods/mod.jar": "jar",
      "config/settings.toml": "setting",
      "kubejs/server_scripts/main.js": "script",
    });
    await expect(importServerPackage(staged.token, container)).rejects.toThrow(
      "expired"
    );
  });

  it.each([
    { "mods/../outside": "bad" },
    { "/mods/mod.jar": "bad" },
    { "mods/file": "bad", "mods/file/child": "bad" },
    { "one/mods/a.jar": "a", "two/config/b": "b" },
    { "readme.txt": "no server content" },
  ])("rejects unsafe or ambiguous paths", async (files) => {
    await expect(
      stageServerPackage(Readable.from([zip(files)]))
    ).rejects.toThrow();
  });

  it("rejects corrupt ZIP contents", async () => {
    const bytes = zip({ "mods/test.jar": "content" });
    const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bytes.writeUInt32LE(0, central + 16);
    await expect(stageServerPackage(Readable.from([bytes]))).rejects.toThrow(
      "checksum mismatch"
    );
  });

  it("accepts the common dot-prefix on archive entries", async () => {
    const staged = await stageServerPackage(
      Readable.from([zip({ "./mods/mod.jar": "jar" })])
    );
    expect(staged.files).toBe(1);
    await discardServerPackage(staged.token);
  });

  it("reports a configuration-only package with no root mod jars", async () => {
    const staged = await stageServerPackage(
      Readable.from([
        zip({
          "pack/config/settings.toml": "setting",
          "pack/other/mod.jar": "jar",
        }),
      ])
    );
    try {
      expect(staged.modFiles).toBe(0);
    } finally {
      await discardServerPackage(staged.token);
    }
  });

  it("enforces the 50,000-entry archive limit", async () => {
    const entries: Record<string, Uint8Array> = {};
    for (let i = 0; i < 50_000; i++)
      entries[`config/d${i}/`] = new Uint8Array();
    const accepted = await stageServerPackage(
      Readable.from([Buffer.from(zipSync(entries, { level: 0 }))])
    );
    await discardServerPackage(accepted.token);
    entries["config/extra/"] = new Uint8Array();
    await expect(
      stageServerPackage(
        Readable.from([Buffer.from(zipSync(entries, { level: 0 }))])
      )
    ).rejects.toThrow("too many entries");
  }, 30_000);

  it("warns before installing an integration already present in the package", async () => {
    const staged = await stageServerPackage(
      Readable.from([
        zip({
          "mods/voicechat-forge-1.20.1.jar": "jar",
          "mods/BlueMap-5.0.jar": "jar",
        }),
      ])
    );
    try {
      expect(() =>
        checkServerPackageIntegrations(staged.token, {
          VOICE_CHAT: true,
          BLUEMAP: false,
        })
      ).toThrow("voice chat");
      expect(() =>
        checkServerPackageIntegrations(staged.token, {
          VOICE_CHAT: false,
          BLUEMAP: true,
        })
      ).toThrow("BlueMap");
    } finally {
      await discardServerPackage(staged.token);
    }
  });

  it("rejects duplicate selected curated mods in a package", async () => {
    const staged = await stageServerPackage(
      Readable.from([zip({ "mods/DistantHorizons-3.4.1.jar": "jar" })])
    );
    try {
      expect(() =>
        checkServerPackageIntegrations(staged.token, {
          BLUEMAP: false,
          VOICE_CHAT: false,
          MODRINTH_PROJECTS: "chunky,distanthorizons",
        })
      ).toThrow("Distant Horizons");
    } finally {
      await discardServerPackage(staged.token);
    }
  });
});
