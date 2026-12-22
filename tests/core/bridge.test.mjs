import test from "node:test";
import assert from "node:assert/strict";
import { AgentBridge, usage } from "../../core/bridge.mjs";

test("medición ausente no equivale a cero y la caché no se suma dos veces", () => {
  assert.deepEqual(usage({}), { tokens: null, cost_micros: null });
  assert.deepEqual(
    usage({
      usage: { input_tokens: 9, cached_input_tokens: 5, output_tokens: 2 },
    }),
    { tokens: 11, cost_micros: null },
  );
  assert.deepEqual(usage({ cost_usd: 0.01 }), {
    tokens: null,
    cost_micros: 10000,
  });
});
test("doble de protocolo con identidad equivocada y asignación inexistente", async () => {
  const client = {
    callTool: async () => ({
      content: [{ type: "text", text: JSON.stringify({ agent: "unknown" }) }],
    }),
  };
  const bridge = new AgentBridge({ client, bindings: {} });
  await assert.rejects(bridge.whoami(), { code: "FORBIDDEN" });
  await assert.rejects(bridge.listTasks("sample"), { code: "FORBIDDEN" });
  assert.equal((await bridge.execute({ project: "sample" })).status, "blocked");
});
