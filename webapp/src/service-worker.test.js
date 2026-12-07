jest.mock("./services/storage/OfflineDownloadEngine", () => ({ offlineDownloadEngine: {} }));
jest.mock("./services/storage/AutoDownloadPolicyManager", () => ({ autoDownloadPolicies: {} }));

const scope = "https://music.example.test/";
const shellHtml = '<html><meta name="musicdeck-shell" content="1"><div id="root"></div></html>';
const manifest = [{ url: "index.html", revision: "shell" }, { url: "static/js/main.js", revision: null }];
const globals = new Map();
const cached = jest.fn();
const put = jest.fn();
const fetchResponse = jest.fn();
const worker = window;
let listeners;

function response(status, contentType = "text/html", body = shellHtml) {
  const headers = new Headers({ "content-type": contentType });
  return { status, ok: status >= 200 && status < 300, type: "basic", headers, redirected: false,
    clone: () => response(status, contentType, body), text: async () => body };
}

function replaceGlobal(key, value) {
  globals.set(key, Object.getOwnPropertyDescriptor(worker, key));
  Object.defineProperty(worker, key, { configurable: true, value });
}

beforeEach(() => {
  listeners = new Map();
  cached.mockReset();
  put.mockReset();
  fetchResponse.mockReset();
  replaceGlobal("__WB_MANIFEST", manifest);
  replaceGlobal("registration", { scope });
  replaceGlobal("caches", { open: jest.fn(async () => ({ match: cached, put })) });
  replaceGlobal("fetch", fetchResponse);
  replaceGlobal("Request", function Request(url) { this.url = url; });
  jest.spyOn(worker, "addEventListener").mockImplementation((type, listener) => { listeners.set(type, listener); });
  jest.isolateModules(() => { require("./service-worker"); });
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(worker, key, descriptor);
    else delete worker[key];
  }
  globals.clear();
});

function navigation(path) {
  const request = { url: new URL(path, scope).href, mode: "navigate", method: "GET", headers: new Headers() };
  const respondWith = jest.fn();
  listeners.get("fetch")({ request, respondWith });
  return respondWith.mock.calls[0]?.[0];
}

test.each([401, 403])("serves the cached Android shell after gateway HTTP %s while leaving session requests network-only", async status => {
  const shell = response(200);
  const denied = response(status);
  cached.mockResolvedValue(shell);
  fetchResponse.mockResolvedValue(denied);
  await expect(navigation("?android-resume=1")).resolves.toBe(shell);
  await expect(navigation("/")).resolves.toBe(denied);
  expect(navigation("/api/auth/session?android-resume=1")).toBeUndefined();
});

test("prefers an explicitly requested saved shell and rejects a successful proxy login page", async () => {
  const shell = response(200);
  cached.mockResolvedValue(shell);
  fetchResponse.mockResolvedValue(response(200, "text/html", "<html>Proxy sign-in</html>"));
  await expect(navigation("/downloads?android-resume=1&android-shell=cache")).resolves.toBe(shell);
  expect(fetchResponse).not.toHaveBeenCalled();
  await expect(navigation("/downloads?android-resume=1")).resolves.toBe(shell);
  fetchResponse.mockResolvedValue(response(200));
  await expect(navigation("/downloads?android-resume=1")).resolves.not.toBe(shell);
});

test("uses the cached shell after one second when Android resume receives no response", async () => {
  jest.useFakeTimers();
  try {
    const shell = response(200);
    cached.mockResolvedValue(shell);
    let onFetch;
    const fetching = new Promise(resolve => { onFetch = resolve; });
    fetchResponse.mockImplementation((_, { signal }) => {
      onFetch(signal);
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    });
    const resumed = navigation("?android-resume=1");
    const signal = await fetching;

    jest.advanceTimersByTime(999);
    expect(signal.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
    await expect(resumed).resolves.toBe(shell);
  } finally { jest.useRealTimers(); }
});

test("rejects installation when a required script was replaced by a proxy document", async () => {
  fetchResponse.mockImplementation(async request => request.url.endsWith("index.html") ? response(200)
    : response(200, "text/html", "<html>Proxy sign-in</html>"));
  const waitUntil = jest.fn();
  listeners.get("install")({ waitUntil });
  await expect(waitUntil.mock.calls[0][0]).rejects.toThrow("Could not prepare offline asset");
});
