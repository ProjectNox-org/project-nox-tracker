#!/usr/bin/env node
// Regressões P0 da sincronização: o snapshot publicado é o estado oficial e nada que venha do
// cache local pode reabrir uma issue que o GitHub já fechou.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium, firefox } = require("playwright");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml"
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const filePath = path.join(ROOT_DIR, rel);
      if (!filePath.startsWith(ROOT_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function makeIssue(num, opts = {}) {
  return {
    number: num,
    title: opts.title ?? `[Problema na extensão]: Fonte ${num}`,
    html_url: `https://github.com/ProjectNox-org/project-nox-requests/issues/${num}`,
    state: opts.state ?? "open",
    state_reason: opts.state_reason ?? null,
    created_at: opts.created_at ?? "2026-11-21T10:00:00Z",
    updated_at: opts.updated_at ?? "2026-11-21T10:00:00Z",
    closed_at: opts.state === "closed" ? (opts.closed_at ?? "2026-11-21T11:00:00Z") : null,
    comments: 0,
    labels: [{ name: "type:manga" }, { name: "kind:bug" }],
    reactions: { "+1": 0, total_count: 0 },
    user: { login: `user${num}` }
  };
}

const cacheSeed = (issues, times) => `
  localStorage.setItem("project-nox-live-issues-v3", ${JSON.stringify(JSON.stringify(issues))});
  localStorage.setItem("project-nox-live-issues-v3-time", ${JSON.stringify(times)});
  localStorage.setItem("project-nox-live-issues-v3-live-time", ${JSON.stringify(times)});
  window.__NOX_POLL_INTERVAL__ = 200;
`;

function stubRateLimitedApi(page, calls) {
  return page.route("https://api.github.com/repos/ProjectNox-org/project-nox-requests/issues*", (route) => {
    calls.count++;
    route.fulfill({
      status: 403,
      contentType: "application/json",
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600) },
      body: JSON.stringify({ message: "API rate limit exceeded" })
    });
  });
}

async function waitForStat(page, stat, value) {
  await page.waitForFunction(
    ([s, v]) => document.querySelector(`[data-stat="${s}"]`)?.textContent === v,
    [stat, value],
    { timeout: 6000 }
  );
}

async function runTests(browserType, browserName, baseUrl) {
  console.log(`\n=== [${browserName}] Sincronização P0: snapshot publicado vence o cache ===`);

  // 1. Cache local dizendo "aberta" (com carimbo de tempo MAIOR) não pode vencer o snapshot
  //    oficial que diz "fechada" — nem na primeira carga, nem depois de recarregar.
  for (const round of ["primeira carga", "após recarregar"]) {
    const browser = await browserType.launch({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const calls = { count: 0 };

    await page.addInitScript(cacheSeed([makeIssue(180, { state: "open" })], "2026-11-21T20:00:00Z"));
    await page.route("**/data/issues.json*", (route) => {
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ generated_at: "2026-11-21T18:17:31Z", issues: [makeIssue(180, { state: "closed" })] })
      });
    });
    await stubRateLimitedApi(page, calls);

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await waitForStat(page, "open", "0");

    assert.equal(await page.locator('[data-stat="closed"]').textContent(), "1");
    assert.equal(await page.locator('.ticket-card[data-number="180"]').count(), 0, "issue fechada não pode aparecer em Abertas");

    const status = await page.locator("#updated").textContent();
    assert.ok(!status.includes("Cache local"), `cache local não pode ser a fonte: ${status}`);
    assert.ok(status.includes("Dados de"), `status deve datar os dados publicados: ${status}`);

    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForStat(page, "open", "0");
    assert.equal(await page.locator('.ticket-card[data-number="180"]').count(), 0, `${round}: reabrir o site não traz a issue de volta`);

    await browser.close();
    console.log(`✓ [${browserName}] 1. Cache local obsoleto não ressuscita issue fechada (${round})`);
  }

  // 2. Fechamento publicado chega sem recarregar a página e o reaberto volta.
  {
    const browser = await browserType.launch({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const calls = { count: 0 };
    let snapshot = { generated_at: "2026-11-21T18:00:00Z", issues: [makeIssue(180, { state: "open" })] };

    await page.addInitScript(cacheSeed([], "2026-11-21T17:00:00Z"));
    await page.route("**/data/issues.json*", (route) => {
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshot) });
    });
    await stubRateLimitedApi(page, calls);

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelector('.ticket-card[data-number="180"]') !== null, null, { timeout: 6000 });
    await waitForStat(page, "open", "1");

    snapshot = { generated_at: "2026-11-21T18:05:00Z", issues: [makeIssue(180, { state: "closed" })] };
    await waitForStat(page, "open", "0");
    assert.equal(await page.locator('.ticket-card[data-number="180"]').count(), 0, "ticket fechado sai da lista sem recarregar");

    snapshot = { generated_at: "2026-11-21T18:10:00Z", issues: [makeIssue(180, { state: "open" })] };
    await page.waitForFunction(() => document.querySelector('.ticket-card[data-number="180"]') !== null, null, { timeout: 6000 });
    await waitForStat(page, "open", "1");

    await browser.close();
    console.log(`✓ [${browserName}] 2. Abrir → fechar → reabrir sincroniza sem recarregar`);
  }

  // 3. Última issue aberta fechada → contadores em zero e estado vazio explícito.
  {
    const browser = await browserType.launch({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const calls = { count: 0 };
    let snapshot = {
      generated_at: "2026-11-21T18:00:00Z",
      issues: [makeIssue(180, { state: "open" }), makeIssue(181, { state: "closed" })]
    };

    await page.addInitScript(cacheSeed([], "2026-11-21T17:00:00Z"));
    await page.route("**/data/issues.json*", (route) => {
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshot) });
    });
    await stubRateLimitedApi(page, calls);

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await waitForStat(page, "open", "1");

    snapshot = {
      generated_at: "2026-11-21T18:05:00Z",
      issues: [makeIssue(180, { state: "closed" }), makeIssue(181, { state: "closed" })]
    };

    await waitForStat(page, "open", "0");
    assert.equal(await page.locator('[data-stat="closed"]').textContent(), "2");
    assert.equal(await page.locator(".ticket-card").count(), 0, "nenhum ticket aberto deve restar na listagem");
    const empty = await page.locator(".empty-state").textContent();
    assert.ok(empty.includes("Nenhuma solicitação aberta"), `estado vazio incorreto: ${empty}`);

    await browser.close();
    console.log(`✓ [${browserName}] 3. Última issue fechada → 0 abertas com estado vazio`);
  }

  // 4. Snapshot fora do ar: serve o cache local, diz que está offline e não inventa estado.
  {
    const browser = await browserType.launch({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const calls = { count: 0 };

    await page.addInitScript(cacheSeed([makeIssue(180, { state: "open" })], "2026-11-21T20:00:00Z"));
    await page.route("**/data/issues.json*", (route) => route.fulfill({ status: 500, body: "boom" }));
    await stubRateLimitedApi(page, calls);

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelector('.ticket-card[data-number="180"]') !== null, null, { timeout: 6000 });
    const status = await page.locator("#updated").textContent();
    assert.ok(status.includes("offline"), `status deve declarar dados offline: ${status}`);

    await browser.close();
    console.log(`✓ [${browserName}] 4. Snapshot indisponível → cache local rotulado como offline`);
  }

  // 5. Duas abas convergem para o fechamento (BroadcastChannel + polling autoritativo).
  {
    const browser = await browserType.launch({ headless: true });
    const ctx = await browser.newContext();
    const calls = { count: 0 };
    let snapshot = { generated_at: "2026-11-21T18:00:00Z", issues: [makeIssue(180, { state: "open" })] };

    const openTab = async () => {
      const page = await ctx.newPage();
      await page.addInitScript("window.__NOX_POLL_INTERVAL__ = 200;");
      await page.route("**/data/issues.json*", (route) => {
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshot) });
      });
      await stubRateLimitedApi(page, calls);
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.querySelector('.ticket-card[data-number="180"]') !== null, null, { timeout: 6000 });
      return page;
    };

    const tabA = await openTab();
    const tabB = await openTab();

    snapshot = { generated_at: "2026-11-21T18:05:00Z", issues: [makeIssue(180, { state: "closed" })] };
    for (const [name, page] of [["A", tabA], ["B", tabB]]) {
      await waitForStat(page, "open", "0");
      assert.equal(await page.locator('.ticket-card[data-number="180"]').count(), 0, `aba ${name} ainda mostra o ticket fechado`);
    }

    await browser.close();
    console.log(`✓ [${browserName}] 5. Duas abas convergem para o fechamento`);
  }
}

const { server, baseUrl } = await startStaticServer();
try {
  await runTests(chromium, "Chromium", baseUrl);
  await runTests(firefox, "Firefox", baseUrl);
  console.log("\n✅ TODOS OS TESTES P0 DE SINCRONIZAÇÃO PASSARAM (CHROMIUM + FIREFOX)!\n");
} finally {
  server.close();
}
