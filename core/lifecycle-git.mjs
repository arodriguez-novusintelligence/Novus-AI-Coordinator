import { check, CoordinatorError } from "./policy.mjs";

export function repositoryId(value) {
  check(
    typeof value === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(
        value,
      ) &&
      !/\.git$/i.test(value),
  );
  return value.toLowerCase();
}

// GitHub puede ocultar un repositorio privado con 404. Nunca inferir disponibilidad.
export async function inspectRepository(repository, request = fetch) {
  const id = repositoryId(repository);
  try {
    const response = await request("https://api.github.com/repos/" + id, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: { accept: "application/vnd.github+json" },
    });
    if (response.status === 404) return "unconfirmed";
    if (
      response.status === 200 &&
      (await response.json()).full_name?.toLowerCase() === id
    )
      return "exists";
  } catch {
    /* No incluir rutas, credenciales ni cuerpos de error externos. */
  }
  throw new CoordinatorError("GIT_UNAVAILABLE");
}
