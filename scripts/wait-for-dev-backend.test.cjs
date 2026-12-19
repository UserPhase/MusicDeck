const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { probeBackend, proxyHealthUrl, waitForBackend } = require("./wait-for-dev-backend.cjs");

test("readiness checks the frontend's configured proxy target", () => {
  assert.equal(proxyHealthUrl().href, new URL("/api/health", require("../webapp/package.json").proxy).href);
});

test("waits through startup failures and only completes after the backend becomes ready", async () => {
  let clock = 0;
  let attempts = 0;
  await waitForBackend({ timeoutMs: 2000, intervalMs: 500, now: () => clock,
    sleep: async ms => { clock += ms; }, probe: async () => ++attempts === 3 });
  assert.equal(attempts, 3);
  assert.equal(clock, 1000);
});

test("reports a bounded timeout instead of starting the webapp against an unavailable proxy", async () => {
  let clock = 0;
  let attempts = 0;
  await assert.rejects(waitForBackend({ timeoutMs: 1250, intervalMs: 500, now: () => clock,
    sleep: async ms => { clock += ms; }, probe: async () => { attempts++; return false; } }), /did not become ready.*\[server\] startup log/);
  assert.equal(attempts, 3);
  assert.equal(clock, 1250);
  await assert.rejects(waitForBackend({ timeoutMs: 0 }), /positive integer/);
});

test("accepts real MusicDeck setup/health responses, not a different server or a 503", async () => {
  let response = { status: 503, body: { ok: false, service: "musicdeck-server" } };
  const server = http.createServer((_request, reply) => {
    reply.writeHead(response.status, { "Content-Type": "application/json" });
    reply.end(JSON.stringify(response.body));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const url = new URL(`http://127.0.0.1:${server.address().port}/api/health`);
  try {
    assert.equal(await probeBackend(url, 1000), false);
    response = { status: 200, body: { ok: true, service: "other-server" } };
    assert.equal(await probeBackend(url, 1000), false);
    response = { status: 200, body: { ok: true, service: "musicdeck-server", setupRequired: true } };
    assert.equal(await probeBackend(url, 1000), true);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  assert.equal(await probeBackend(url, 1000), false);
});
