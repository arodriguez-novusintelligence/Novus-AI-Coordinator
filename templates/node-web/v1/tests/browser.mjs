import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { handler } from "../api/index.mjs";
import { once } from "node:events";
const app = createServer(async (req, res) => {
  if (["/", "/main.js"].includes(req.url)) {
    res.setHeader("Content-Type", req.url === "/" ? "text/html" : "text/javascript");
    return res.end(readFileSync(req.url === "/" ? "dist/index.html" : "dist/main.js"));
  }
  const r = await handler({routeKey:req.method + " " + req.url});
  res.writeHead(r.statusCode, r.headers).end(r.body);
});
app.listen(0, "127.0.0.1");
await once(app, "listening");
let browser;
try {
  browser = await chromium.launch({channel: "chrome"});
  for (const width of [390, 1440]) {
    const page = await browser.newPage({viewport:{width,height:800}});
    await page.goto("http://127.0.0.1:" + app.address().port);
    await page.getByText("Servicio disponible").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.route("**/api/health", route => route.abort());
    await page.getByRole("button").click();
    await page.getByText("Sin conexión con la API").waitFor();
    await page.close();
  }
} finally {
  await browser?.close();
  app.close();
}
