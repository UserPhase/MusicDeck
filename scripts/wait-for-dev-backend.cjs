const http = require("node:http");
const https = require("node:https");
const { setTimeout: delay } = require("node:timers/promises");

const DEFAULT_TIMEOUT_MS = 300_000;
const RETRY_INTERVAL_MS = 500;
const MAX_PROBE_MS = 5_000;

function proxyHealthUrl(proxy = require("../webapp/package.json").proxy) {
  return new URL("/api/health", proxy);
}

// Go straight to the dev proxy target, rather than relying on any configured
// system HTTP proxy. A listening port alone does not establish DB readiness.
function probeBackend(url, timeoutMs) {
  return new Promise(resolve => {
    const transport = url.protocol === "https:" ? https : http;
    const request = transport.get(url, { signal: AbortSignal.timeout(timeoutMs) }, response => {
      response.on("error", () => resolve(false));
      response.on("aborted", () => resolve(false));
      if (response.statusCode !== 200) {
        response.resume();
        resolve(false);
        return;
      }
      response.setEncoding("utf8");
      let body = "";
      response.on("data", chunk => {
        body += chunk;
        if (body.length > 65_536) {
          response.destroy();
          resolve(false);
        }
      });
      response.on("end", () => {
        try {
          const health = JSON.parse(body);
          // Setup mode is ready to serve the first-admin screen, too.
          resolve(health?.ok === true && health.service === "musicdeck-server");
        } catch {
          resolve(false);
        }
      });
    });
    request.on("error", () => resolve(false));
  });
}

async function waitForBackend({ url = proxyHealthUrl(), timeoutMs = DEFAULT_TIMEOUT_MS,
  intervalMs = RETRY_INTERVAL_MS, probe = probeBackend, sleep = delay, now = Date.now,
  onWaiting = () => {} } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("MUSICDECK_DEV_READY_TIMEOUT_MS must be a positive integer in milliseconds.");
  }
  const started = now();
  const deadline = started + timeoutMs;
  let nextNotice = started;
  while (now() < deadline) {
    if (now() >= nextNotice) {
      onWaiting(now() - started);
      nextNotice = now() + 10_000;
    }
    const remaining = deadline - now();
    if (await probe(url, Math.min(MAX_PROBE_MS, remaining))) return;
    if (now() < deadline) await sleep(Math.min(intervalMs, deadline - now()));
  }
  throw new Error(`MusicDeck backend did not become ready at ${url.origin}. Check the [server] startup log and ensure its bind address/port matches webapp/package.json's proxy. For a large database migration, increase MUSICDECK_DEV_READY_TIMEOUT_MS.`);
}

if (require.main === module) {
  const url = proxyHealthUrl();
  const timeoutMs = process.env.MUSICDECK_DEV_READY_TIMEOUT_MS === undefined
    ? DEFAULT_TIMEOUT_MS : Number(process.env.MUSICDECK_DEV_READY_TIMEOUT_MS);
  waitForBackend({ url, timeoutMs, onWaiting: elapsed => console.log(
    `Waiting for MusicDeck backend at ${url.origin} (${Math.floor(elapsed / 1_000)}s). The frontend will start when the backend is ready.`
  ) }).then(() => console.log("MusicDeck backend is ready; starting the webapp.")).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { probeBackend, proxyHealthUrl, waitForBackend };
