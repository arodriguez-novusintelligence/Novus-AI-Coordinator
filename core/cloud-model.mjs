import { check, positive } from "./policy.mjs";

// Un solo turno sin herramientas. Solo se envía la plantilla aprobada.
export async function boundedJSON(response, limit = 1048576) {
  check(response.ok && response.body);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    check(length <= limit);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function validateModel(binding) {
  const { model, engine, prompt, maxOutput } = binding;
  const codex = engine === "codex";
  check(
    codex
      ? /^gpt-[a-z0-9.-]+-codex(?:-[a-z0-9.-]+)?$/.test(model)
      : engine === "claude" && /^claude-[a-z0-9.-]+$/.test(model),
  );
  check(
    typeof prompt === "string" &&
      prompt.trim() &&
      Buffer.byteLength(prompt) <= 100000 &&
      positive(maxOutput) &&
      maxOutput <= 32768,
  );
}
export async function generate(binding, key, signal, request = fetch) {
  validateModel(binding);
  check(typeof key === "string" && !!key);
  const { model, engine, prompt, maxOutput } = binding;
  const codex = engine === "codex";
  signal.throwIfAborted();
  const url = codex
    ? "https://api.openai.com/v1/responses"
    : "https://api.anthropic.com/v1/messages";
  const auth = codex
    ? { authorization: "Bearer " + key }
    : { "x-api-key": key, "anthropic-version": "2023-06-01" };
  const body = codex
    ? {
        model,
        input: prompt,
        max_output_tokens: maxOutput,
        store: false,
        tools: [],
      }
    : {
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: maxOutput,
      };
  const response = await request(url, {
    method: "POST",
    redirect: "error",
    signal,
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await boundedJSON(response);
  const u = result.usage;
  const counts = [u?.input_tokens, u?.output_tokens];
  if (!codex)
    for (const k of ["cache_creation_input_tokens", "cache_read_input_tokens"])
      if (u && k in u) counts.push(u[k]);
  const total = counts.every((n) => Number.isSafeInteger(n) && n >= 0)
    ? counts.reduce((a, b) => a + b, 0)
    : null;
  const tokens = Number.isSafeInteger(total) ? total : null;
  const complete = codex
    ? result.status === "completed"
    : result.stop_reason === "end_turn";
  const parts = codex
    ? result.output
        ?.filter((x) => x.type === "message" && x.role === "assistant")
        .flatMap((x) => x.content)
    : result.content;
  const answer =
    complete &&
    Array.isArray(parts) &&
    parts.every(
      (x) =>
        x?.type === (codex ? "output_text" : "text") &&
        typeof x.text === "string",
    )
      ? parts.map((x) => x.text).join("")
      : "";
  return { answer, tokens, cost_micros: null };
}
