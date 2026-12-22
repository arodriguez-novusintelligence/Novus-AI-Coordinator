import { setTimeout as delay } from "node:timers/promises";
import { check, positive } from "./policy.mjs";

// Un proceso local de confianza controla el ciclo, no la conexión del cliente MCP.
export async function work(
  coordinator,
  { signal, idleMs = 1000, onBatch = () => {} },
) {
  check(signal instanceof AbortSignal && positive(idleMs));
  while (!signal.aborted) {
    const batch = await coordinator.tick();
    if (batch.length) await onBatch(batch);
    else
      await delay(idleMs, undefined, { signal }).catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
  }
}
