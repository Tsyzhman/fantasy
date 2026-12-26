import { NextResponse } from "next/server";

import { createLogger } from "@/lib/logger";

const logger = createLogger("api");

export class ApiError extends Error {
  code: string;
  status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

export function apiError(code: string, message: string, status: number) {
  return new ApiError(code, message, status);
}

export function jsonError(code: string, message: string, status: number, extra?: Record<string, unknown>) {
  return NextResponse.json({ error: { code, message }, ...extra }, { status });
}

export function badRequest(message: string, code = "BAD_REQUEST") {
  return apiError(code, message, 400);
}

export function requiredStringParam(value: unknown, name: string) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest(`${name} is required.`);
  }
  if (value.length > 128) {
    throw badRequest(`${name} is too long.`);
  }
  return value;
}

export function requiredSearchParam(searchParams: URLSearchParams, name: string) {
  return requiredStringParam(searchParams.get(name), name);
}

export function withApiHandler<Args extends unknown[]>(handler: (...args: Args) => Response | Promise<Response>) {
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (error) {
      if (error instanceof ApiError) {
        return jsonError(error.code, error.message, error.status);
      }

      // @spec spec://common/INFRA-006-continuous-deployment#observability
      // Only a read cancelled by this exact request signal is a client disconnect.
      const request = args[0];
      if (request instanceof Request && request.method === "GET" && request.signal.aborted &&
          error === request.signal.reason && error instanceof Error &&
          (error.name === "ResponseAborted" || error.name === "AbortError")) {
        logger.info("Client closed a read request.");
        return new Response(null, { status: 499, headers: { "Cache-Control": "private, no-store" } });
      }
      logger.error("Unhandled API route error.", { error });
      return jsonError("INTERNAL_SERVER_ERROR", "Unexpected server error.", 500);
    }
  };
}
