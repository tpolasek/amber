/**
 * Error text for logs and user-facing failures. Node's fetch reports every
 * connection-level failure as "fetch failed" and hides the actual reason in
 * `error.cause`, so the cause chain is folded into the message.
 */
export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "Unknown provider error";
  const causes: string[] = [];
  for (let cause = error.cause; cause instanceof Error && causes.length < 3; cause = cause.cause) {
    causes.push(cause.message);
  }
  return causes.length > 0 ? `${error.message} (${causes.join(": ")})` : error.message;
}
