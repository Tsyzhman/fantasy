/** @spec spec://modules/agents/FEAT-016-personal-agent-api#football-stats */
import { apiError } from "@/lib/api-handler";
import { callAgentTool } from "@/server/agent-api/dispatch";
import { withAgentKey } from "@/server/agent-api/http";

export function footballGet<Params extends Record<string, string>>(
  operation: string, path: (params: Params) => Record<string, string>
) {
  return withAgentKey(async (request: Request, actor, context: { params: Promise<Params> }) => {
    const result = await callAgentTool(actor, "http", operation, async () => {
      const input: Record<string, unknown> = Object.assign(Object.create(null), path(await context.params));
      for (const [key, value] of new URL(request.url).searchParams) {
        if (Object.hasOwn(input, key)) throw apiError("INVALID_ARGUMENTS", "Duplicate parameter.", 400);
        input[key] = key === "limit" && /^[1-9]\d?$/.test(value) ? Number(value) : value;
      }
      return input;
    });
    return Response.json(result);
  });
}
