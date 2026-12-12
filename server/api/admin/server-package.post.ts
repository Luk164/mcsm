import {
  ServerPackageError,
  stageServerPackage,
} from "../../utils/serverPackage";

export default defineEventHandler(async (event) => {
  const length = Number(getRequestHeader(event, "content-length") ?? 0);
  if (length > 2 * 1024 ** 3)
    throw createError({ statusCode: 413, statusMessage: "ZIP exceeds 2 GiB" });
  try {
    return await stageServerPackage(event.node.req);
  } catch (error) {
    if (error instanceof ServerPackageError)
      throw createError({ statusCode: 400, statusMessage: error.message });
    throw error;
  }
});
