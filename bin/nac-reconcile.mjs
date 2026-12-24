#!/usr/bin/env node
import { setTimeout as wait } from "node:timers/promises";
import { Reconciler } from "../core/reconcile.mjs";
import { observers } from "../core/reconcile-observe.mjs";
import { loadConfig } from "../server/config.mjs";
import { check } from "../core/policy.mjs";
let scheduler;
try {
  const env = process.env,
    mode = process.argv[2] ?? "--once";
  check(
    ["--once", "--watch", "--status"].includes(mode) &&
      process.argv.length <= 3,
  );
  const config = loadConfig(env.NAC_CONFIG);
  scheduler = new Reconciler({
    ...config,
    intervalMs: Number(env.NAC_RECONCILE_MS ?? 900000),
    observe: observers(config, {
      token: env.NAC_STATUS_TOKEN,
      repositories: JSON.parse(env.NAC_RECONCILE_REPOS ?? "{}"),
    }),
  });
  if (mode === "--status") {
    const { last_at, next_at, failures, expires } = scheduler.status();
    console.log(JSON.stringify({ last_at, next_at, failures, expires }));
  } else {
    do {
      const { status, next_at } = await scheduler.cycle();
      if (status !== "waiting")
        console.log(JSON.stringify({ status, next_at }));
      if (mode !== "--watch") {
        if (["failed", "lease_lost"].includes(status)) process.exitCode = 1;
        break;
      }
      await wait(10000);
    } while (true);
  }
} catch {
  console.error("reconcile_unavailable");
  process.exitCode = 1;
} finally {
  scheduler?.close();
}
