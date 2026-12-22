// Clasificación estable de errores para los logs: nunca se registra el mensaje
// (puede contener datos de la petición, rutas o fragmentos de configuración).
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

export function errorKind(e) {
  if (typeof e?.code === "string" && CODE.test(e.code)) return e.code;
  if (e instanceof Error && /^[A-Za-z]{1,40}$/.test(e.constructor?.name ?? "")) return e.constructor.name;
  return "UNKNOWN";
}
