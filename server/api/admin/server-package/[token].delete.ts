import * as v from "valibot";
import { discardServerPackage } from "../../../utils/serverPackage";

export default defineEventHandler(async (event) => {
  const { token } = await getValidatedRouterParams(
    event,
    v.parser(v.object({ token: v.pipe(v.string(), v.uuid()) }))
  );
  await discardServerPackage(token);
  return { ok: true };
});
