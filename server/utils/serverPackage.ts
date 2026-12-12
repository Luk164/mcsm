import { createWriteStream } from "node:fs";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PassThrough, Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import crc32 from "crc-32";
import { pack } from "tar-stream";
import { open, type Entry, type ZipFile } from "yauzl";
import type Docker from "dockerode";
import { hasModrinthProject } from "../../shared/utils/modrinthProjects";

const MAX_UPLOAD = 2 * 1024 ** 3;
const MAX_EXTRACTED = 4 * 1024 ** 3;
const MAX_FILE = 512 * 1024 ** 2;
const MAX_ENTRIES = 50_000;
const PREVIEW_SIZE = 64 * 1024;
const TTL = 60 * 60 * 1000;

export class ServerPackageError extends Error {}

type PackageEntry = { name: string; size: number; directory: boolean };
type ScriptPreview = { path: string; content: string; truncated: boolean };
type StagedPackage = {
  path: string;
  directory: string;
  base: string;
  entries: PackageEntry[];
  scripts: ScriptPreview[];
  timer: ReturnType<typeof setTimeout>;
};

const staged = new Map<string, StagedPackage>();

async function removeStaged(item: StagedPackage) {
  clearTimeout(item.timer);
  await rm(item.path, { force: true });
  await rmdir(item.directory);
}

function openZip(path: string): Promise<ZipFile> {
  return new Promise((resolve, reject) =>
    open(path, { lazyEntries: true, autoClose: false }, (error, zip) => {
      if (error || !zip) reject(error ?? new Error("Cannot open ZIP"));
      else resolve(zip);
    })
  );
}

function nextEntry(zip: ZipFile): Promise<Entry | null> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      zip.removeListener("entry", entry);
      zip.removeListener("end", end);
      zip.removeListener("error", fail);
    };
    const entry = (value: Entry) => {
      cleanup();
      resolve(value);
    };
    const end = () => {
      cleanup();
      resolve(null);
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    zip.once("entry", entry);
    zip.once("end", end);
    zip.once("error", fail);
    zip.readEntry();
  });
}

function entryStream(zip: ZipFile, entry: Entry): Promise<Readable> {
  return new Promise((resolve, reject) =>
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) reject(error ?? new Error("Cannot read ZIP entry"));
      else resolve(stream);
    })
  );
}

function validatePath(entry: Entry): PackageEntry {
  const name = entry.fileName.replace(/^(?:\.\/)+/, "");
  if (!name && entry.fileName.endsWith("/"))
    return { name: "", size: 0, directory: true };
  const directory = name.endsWith("/");
  const parts = (directory ? name.slice(0, -1) : name).split("/");
  const kind = (entry.externalFileAttributes >>> 16) & 0xf000;
  if (
    !name ||
    name.length > 4096 ||
    name.includes("\\") ||
    name.includes("\0") ||
    parts.some((part) => !part || part === "." || part === "..") ||
    /^[a-z]:/i.test(name) ||
    (kind !== 0 && kind !== 0x8000 && kind !== 0x4000) ||
    (kind === 0x4000 && !directory) ||
    (kind === 0x8000 && directory)
  ) {
    throw new ServerPackageError(`Unsafe ZIP entry: ${name}`);
  }
  if (entry.uncompressedSize > MAX_FILE)
    throw new ServerPackageError(`ZIP entry is too large: ${name}`);
  return { name, size: entry.uncompressedSize, directory };
}

function isLaunchFile(path: string) {
  const lower = path.toLowerCase();
  if (lower.split("/").includes("kubejs")) return false;
  const name = lower.split("/").pop() ?? "";
  return /\.(sh|bat|cmd|ps1)$/.test(name) || name === "user_jvm_args.txt";
}

function findBase(entries: PackageEntry[]) {
  const paths = entries.map((entry) => entry.name.split("/"));
  if (
    paths.some(
      (parts) => ["mods", "config"].includes(parts[0]!) && parts.length > 1
    )
  )
    return "";
  const wrappers = new Set(
    paths
      .filter(
        (parts) => parts.length > 2 && ["mods", "config"].includes(parts[1]!)
      )
      .map((parts) => parts[0]!)
  );
  if (wrappers.size !== 1)
    throw new ServerPackageError(
      "ZIP must contain mods or config at its root or inside one enclosing folder"
    );
  return `${[...wrappers][0]}/`;
}

async function inspect(path: string) {
  const zip = await openZip(path);
  const entries: PackageEntry[] = [];
  const previews: ScriptPreview[] = [];
  const names = new Set<string>();
  const files = new Set<string>();
  let total = 0;
  let entryCount = 0;
  try {
    for (
      let entry = await nextEntry(zip);
      entry;
      entry = await nextEntry(zip)
    ) {
      if (++entryCount > MAX_ENTRIES)
        throw new ServerPackageError("ZIP has too many entries");
      const info = validatePath(entry);
      if (!info.name) continue;
      const key = info.name.replace(/\/$/, "");
      if (names.has(key))
        throw new ServerPackageError(`Duplicate ZIP path: ${key}`);
      names.add(key);
      if (!info.directory) files.add(key);
      total += info.size;
      if (total > MAX_EXTRACTED)
        throw new ServerPackageError("ZIP expands beyond 4 GiB");
      entries.push(info);
      if (info.directory) continue;

      const stream = await entryStream(zip, entry);
      let actual = 0;
      let checksum = 0;
      const chunks: Buffer[] = [];
      let previewBytes = 0;
      const preview = isLaunchFile(info.name);
      for await (const chunk of stream) {
        const buffer = Buffer.from(chunk);
        actual += buffer.length;
        checksum = crc32.buf(buffer, checksum);
        if (actual > info.size || actual > MAX_FILE)
          throw new ServerPackageError(`Invalid extracted size: ${info.name}`);
        if (preview && previewBytes < PREVIEW_SIZE) {
          const part = buffer.subarray(0, PREVIEW_SIZE - previewBytes);
          chunks.push(part);
          previewBytes += part.length;
        }
      }
      if (actual !== info.size)
        throw new ServerPackageError(`Incomplete ZIP entry: ${info.name}`);
      if (checksum >>> 0 !== entry.crc32)
        throw new ServerPackageError(`ZIP checksum mismatch: ${info.name}`);
      if (preview) {
        if (previews.length >= 100)
          throw new ServerPackageError(
            "ZIP contains too many launch scripts to inspect"
          );
        previews.push({
          path: info.name,
          content: Buffer.concat(chunks).toString("utf8"),
          truncated: actual > PREVIEW_SIZE,
        });
      }
    }
    for (const info of entries) {
      const parts = info.name.replace(/\/$/, "").split("/");
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join("/");
        if (files.has(parent))
          throw new ServerPackageError(
            `ZIP path is not a directory: ${parent}`
          );
      }
    }
    const base = findBase(entries);
    return {
      entries,
      base,
      scripts: previews
        .filter(
          (preview) =>
            preview.path.startsWith(base) &&
            isLaunchFile(preview.path.slice(base.length))
        )
        .map((preview) => ({
          ...preview,
          path: preview.path.slice(base.length),
        })),
    };
  } finally {
    zip.close();
  }
}

/** Stage a raw ZIP upload and fully validate it before creating a container. */
export async function stageServerPackage(input: Readable) {
  const directory = await mkdtemp(join(tmpdir(), "mcsm-package-"));
  const path = join(directory, "upload.zip");
  let bytes = 0;
  try {
    await pipeline(
      input,
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > MAX_UPLOAD)
            callback(new ServerPackageError("ZIP exceeds 2 GiB"));
          else callback(null, chunk);
        },
      }),
      createWriteStream(path, { flags: "wx" })
    );
    const result = await inspect(path);
    const token = randomUUID();
    const timer = setTimeout(() => {
      const item = staged.get(token);
      if (!item) return;
      staged.delete(token);
      removeStaged(item).catch((error) =>
        console.error("[mcsm] Package cleanup failed:", error)
      );
    }, TTL);
    timer.unref();
    staged.set(token, { path, directory, timer, ...result });
    return {
      token,
      files: result.entries.filter((entry) => !entry.directory).length,
      modFiles: result.entries.filter(
        (entry) =>
          !entry.directory &&
          entry.name.startsWith(result.base) &&
          /^mods\/[^/]+\.jar$/i.test(entry.name.slice(result.base.length))
      ).length,
      scripts: result.scripts,
    };
  } catch (error) {
    await rm(path, { force: true });
    await rmdir(directory);
    if (error instanceof ServerPackageError) throw error;
    throw new ServerPackageError(
      `Could not read package: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function excluded(path: string) {
  const lower = path.toLowerCase();
  const root = lower.split("/")[0] ?? "";
  return (
    root.startsWith(".") ||
    root === "libraries" ||
    root === "eula.txt" ||
    root === "user_jvm_args.txt" ||
    (lower.indexOf("/") === -1 &&
      (isLaunchFile(lower) || lower.endsWith(".jar")))
  );
}

export function checkServerPackageIntegrations(
  token: string,
  options: {
    BLUEMAP: boolean;
    VOICE_CHAT: boolean;
    MODRINTH_PROJECTS?: string | null;
  }
) {
  const item = staged.get(token);
  if (!item)
    throw new ServerPackageError("Package upload expired or was already used");
  const jars = item.entries
    .filter((entry) => entry.name.startsWith(item.base))
    .map((entry) => entry.name.slice(item.base.length).toLowerCase())
    .filter((name) => name.startsWith("mods/") && name.endsWith(".jar"));
  if (
    (options.BLUEMAP ||
      hasModrinthProject(options.MODRINTH_PROJECTS, "bluemap")) &&
    jars.some((name) => /\/bluemap[-_.]/.test(name))
  )
    throw new ServerPackageError(
      "The package appears to include BlueMap; disable automatic BlueMap installation to avoid duplicate mods"
    );
  if (
    options.VOICE_CHAT &&
    jars.some((name) => /\/(?:simple[-_ ]?)?voice[-_]?chat[-_.]/.test(name))
  )
    throw new ServerPackageError(
      "The package appears to include voice chat; disable automatic voice chat installation to avoid duplicate mods"
    );
  for (const [slug, pattern, title] of [
    ["chunky", /\/chunky[-_.]/, "Chunky"],
    ["distanthorizons", /\/distanthorizons[-_.]/, "Distant Horizons"],
  ] as const) {
    if (
      hasModrinthProject(options.MODRINTH_PROJECTS, slug) &&
      jars.some((name) => pattern.test(name))
    )
      throw new ServerPackageError(
        `The package appears to include ${title}; remove it from Modrinth projects to avoid duplicate mods`
      );
  }
}

export async function discardServerPackage(token: string) {
  const item = staged.get(token);
  if (!item) return;
  staged.delete(token);
  await removeStaged(item);
}

/** Consume a staged package exactly once, writing through Docker's archive API. */
export async function importServerPackage(
  token: string,
  container: Docker.Container
) {
  const item = staged.get(token);
  if (!item)
    throw new ServerPackageError("Package upload expired or was already used");
  staged.delete(token);
  clearTimeout(item.timer);
  let zip: ZipFile | undefined;
  try {
    zip = await openZip(item.path);
    const archive = pack();
    const owner = await containerOwner(container);
    const bridge = new PassThrough();
    archive.on("error", (error) => bridge.destroy(error));
    archive.pipe(bridge);
    const pending = container.putArchive(bridge, { path: "/data" });
    pending.catch((error) => archive.destroy(error));
    const dirs = new Set<string>();
    try {
      for (
        let entry = await nextEntry(zip);
        entry;
        entry = await nextEntry(zip)
      ) {
        const raw = validatePath(entry);
        if (!raw.name.startsWith(item.base)) continue;
        const name = raw.name.slice(item.base.length).replace(/\/$/, "");
        if (!name || excluded(name)) continue;
        const parts = name.split("/");
        const directoryCount = raw.directory ? parts.length : parts.length - 1;
        for (let i = 1; i <= directoryCount; i++) {
          const dir = parts.slice(0, i).join("/");
          if (dirs.has(dir)) continue;
          await new Promise<void>((resolve, reject) =>
            archive.entry(
              { name: dir, type: "directory", mode: 0o755, ...owner },
              (error) => (error ? reject(error) : resolve())
            )
          );
          dirs.add(dir);
        }
        if (raw.directory) continue;
        const source = await entryStream(zip, entry);
        const destination = archive.entry({
          name,
          size: raw.size,
          mode: 0o644,
          ...owner,
        });
        await pipeline(source, destination);
      }
      archive.finalize();
      await pending;
    } catch (error) {
      archive.destroy(
        error instanceof Error ? error : new Error(String(error))
      );
      await pending.catch(() => {});
      throw error;
    }
  } finally {
    zip?.close();
    await removeStaged(item);
  }
}
