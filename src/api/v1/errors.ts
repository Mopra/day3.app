// Public-API (v1) error model. Unlike the internal HttpError (bare message),
// every v1 error carries a stable machine-readable `code` — the code is the
// contract, the message may change. The route wrapper (route.ts) turns these
// into the documented envelope:
//   { "error": { "code", "message", "param"?, "request_id" } }

export type ApiErrorCode =
  | "invalid_request"
  | "invalid_email"
  | "invalid_filter"
  | "batch_too_large"
  | "invalid_api_key"
  | "revoked_api_key"
  | "plan_limit_reached"
  | "test_keys_not_supported"
  | "insufficient_scope"
  // MCP over OAuth (src/mcp/auth.ts): a bad token, a user we cannot place in
  // exactly one workspace, and a membership removed since the token was issued.
  | "invalid_token"
  | "workspace_required"
  | "not_a_member"
  | "forbidden"
  | "not_found"
  | "contact_already_exists"
  | "email_suppressed"
  | "sending_disabled"
  // The workspace has not been approved by a person to send to people outside
  // its own organization (lib/sending-approval.ts). Terminal until an operator
  // approves it: retrying does not help, the request form in the app does.
  | "sending_not_approved"
  | "domain_not_verified"
  | "sandbox_recipient_not_allowed"
  // The automated pre-send safety review refused this content
  // (services/content-review.ts). Terminal: retrying the same body returns the
  // same code, so a client must change the email rather than back off.
  | "content_blocked"
  | "idempotency_conflict"
  | "immutable_field"
  | "rate_limit_exceeded"
  | "internal_error";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: ApiErrorCode,
    message: string,
    public opts?: { param?: string; headers?: Record<string, string> },
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function apiJson(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return Response.json(data, { status, headers });
}
