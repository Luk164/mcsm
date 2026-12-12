import * as v from "valibot";
import { randomUUID } from "node:crypto";
import { serverConfigSchema } from "../../schema/server.schema";
import {
  checkServerPackageIntegrations,
  importServerPackage,
  ServerPackageError,
} from "../../utils/serverPackage";

// The person creating the server must accept the Minecraft EULA themselves;
// only then does the spec set EULA=true on the container. Edits, duplicates
// and variants derive from a server whose creator already accepted it.
const createSchema = v.object({
  ...serverConfigSchema.entries,
  eula: v.literal(true),
  packageToken: v.optional(v.pipe(v.string(), v.uuid())),
});

export default defineEventHandler(async (event) => {
  const {
    eula: _eula,
    packageToken,
    ...body
  } = await readValidatedBody(event, v.parser(createSchema));
  if (
    packageToken &&
    (!["FORGE", "NEOFORGE", "FABRIC"].includes(body.type) ||
      !body.VERSION ||
      !body.LOADER_VERSION)
  )
    throw createError({
      statusCode: 400,
      statusMessage:
        "Choose a Minecraft version and loader version for the package",
    });
  const data = await assignVoicePort(event, {
    ...body,
    IMPORTED_PACKAGE: !!packageToken,
  });

  const { provisionServer, worldExists } = useDocker(event);
  const spec = await buildServerSpec(data, event, { newWorld: true });
  const volume = packageToken ? `${spec.volume}-${randomUUID()}` : spec.volume;
  if (packageToken && (await worldExists(volume)))
    throw createError({
      statusCode: 409,
      statusMessage: "Import destination already exists",
    });

  try {
    if (packageToken) checkServerPackageIntegrations(packageToken, data);
    const container = await provisionServer({
      name: spec.name,
      image: spec.image,
      env: spec.env,
      labels: spec.labels,
      memoryBytes: spec.memoryBytes,
      port: spec.port,
      hostPort: spec.hostPort,
      voiceChat: spec.voiceChat,
      volume,
      restartPolicy: spec.restartPolicy,
      prepare: packageToken
        ? (container) => importServerPackage(packageToken, container)
        : undefined,
    });

    await recordActivity(volume, "created", `${data.type} server`);

    return { id: container.id, name: container.name, domain: spec.domain };
  } catch (error) {
    if (error instanceof ServerPackageError)
      throw createError({ statusCode: 400, statusMessage: error.message });
    if (isError(error) && error.statusCode === 409) throw error;
    console.error(error);
    throw createError({
      statusCode: 500,
      statusMessage: "Failed to create server",
    });
  }
});
