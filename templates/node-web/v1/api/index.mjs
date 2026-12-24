// Lambda, API Gateway HTTP v2. El autorizador JWT valida el token antes de la invocación.
export function roleOf(groups) {
  if (typeof groups !== "string") return null;
  const roles = groups.replace(/^\[(.*)\]$/, "$1").split(/[, ]+/);
  return ["admin", "operator"].find(role => roles.includes(role)) ?? null;
}

function reply(statusCode, data) {
  return {
    statusCode,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify(data),
  };
}

export async function handler(event) {
  if (event.routeKey === "GET /api/health") return reply(200, { status: "ok" });
  if (event.routeKey !== "GET /api/me") return reply(404, { error: "NOT_FOUND" });
  const jwt = event.requestContext?.authorizer?.jwt;
  const subject = jwt?.claims?.sub;
  if (typeof subject !== "string" || !subject || jwt.claims.token_use !== "access")
    return reply(401, { error: "UNAUTHENTICATED" });
  const role = roleOf(jwt.claims["cognito:groups"]);
  if (!role || !Array.isArray(jwt.scopes) || !jwt.scopes.includes("app/read"))
    return reply(403, { error: "FORBIDDEN" });
  return reply(200, { subject, role });
}
