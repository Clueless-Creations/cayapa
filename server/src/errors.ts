export type ErrorCode = "not_found" | "invalid" | "conflict" | "rate_limited" | "unauthorized" | "unavailable" | "callback_endpoint" | "internal";

export class CayapaError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
  get retryable() {
    return this.code === "rate_limited";
  }
}
