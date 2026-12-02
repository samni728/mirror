import assert from "node:assert/strict";
import test from "node:test";
import {
  bearerToken,
  configuredApiKeys,
  isAllowedOrigin,
  isAllowedRequestHost,
  isLoopbackHostname,
  mayBootstrapBrowser,
  tokenMatches,
} from "../dist/security.js";

test.describe("server / security", () => {
test("combines singular and plural API-key settings without empty-value precedence", () => {
  assert.deepEqual(
    configuredApiKeys({ MIRROR_API_KEY: "one", MIRROR_API_KEYS: "two, three" }),
    ["one", "two", "three"],
  );
  assert.deepEqual(
    configuredApiKeys({ MIRROR_API_KEY: "one", MIRROR_API_KEYS: "" }),
    ["one"],
  );
});

test("accepts loopback hosts and rejects DNS-rebinding hostnames", () => {
  assert.equal(isLoopbackHostname("127.0.0.8"), true);
  assert.equal(isLoopbackHostname("::1"), true);
  assert.equal(isAllowedRequestHost("localhost:8799"), true);
  assert.equal(isAllowedRequestHost("127.0.0.1:8799"), true);
  assert.equal(isAllowedRequestHost("attacker.example:8799"), false);
  assert.equal(isAllowedRequestHost(undefined), false);
});

test("MIRROR_ALLOWED_HOSTS is a demo-only escape hatch for one extra hostname", () => {
  const env = { MIRROR_ALLOWED_HOSTS: "demo.ngrok.example, Other.Example" };
  assert.equal(isAllowedRequestHost("demo.ngrok.example:443", env), true);
  assert.equal(isAllowedRequestHost("other.example:443", env), true);
  assert.equal(isAllowedRequestHost("unlisted.example:443", env), false);
  assert.equal(isAllowedRequestHost("unlisted.example:443", {}), false);
});

test("an unparseable Host header is rejected rather than throwing", () => {
  // hostnameFromHost() wraps this as `http://${host}` internally, so an
  // unterminated IPv6 literal here reliably fails URL parsing.
  assert.equal(isAllowedRequestHost("[::1"), false);
});

test("allows same-origin and configured development origins only", () => {
  assert.equal(
    isAllowedOrigin("http://127.0.0.1:8799", "127.0.0.1:8799"),
    true,
  );
  assert.equal(
    isAllowedOrigin("https://attacker.example", "127.0.0.1:8799"),
    false,
  );
  assert.equal(isAllowedOrigin(undefined, "127.0.0.1:8799"), true);
});

test("an unparseable Origin header is rejected rather than throwing", () => {
  assert.equal(isAllowedOrigin("http://[::1", "127.0.0.1:8799"), false);
});

test("with no request host to compare against, only the configured development origin is allowed", () => {
  assert.equal(isAllowedOrigin("http://localhost:5173", undefined), true);
  assert.equal(isAllowedOrigin("https://attacker.example", undefined), false);
});

test("parses and compares bearer credentials", () => {
  assert.equal(bearerToken("Bearer secret"), "secret");
  assert.equal(tokenMatches("secret", ["other", "secret"]), true);
  assert.equal(tokenMatches("wrong", ["secret"]), false);
});


test("OPENAI_API_KEY works alone and alongside Mirror keys while ignoring blanks", () => {
  assert.deepEqual(configuredApiKeys({ OPENAI_API_KEY: " compat " }), ["compat"]);
  assert.deepEqual(configuredApiKeys({ MIRROR_API_KEY: "", MIRROR_API_KEYS: " , ", OPENAI_API_KEY: "compat" }), ["compat"]);
  assert.deepEqual(configuredApiKeys({ MIRROR_API_KEY: "mirror", MIRROR_API_KEYS: "second", OPENAI_API_KEY: "compat" }), ["mirror", "second", "compat"]);
  assert.deepEqual(configuredApiKeys({ OPENAI_API_KEY: "   " }), []);
});
});

test("project landing and conversation permalinks use the existing HTML bootstrap rule", () => {
  const project = "/g/g-p-0123456789abcdef0123456789abcdef-fixture-project";
  const chat = project + "/c/01234567-89ab-cdef-0123-456789abcdef";
  const headers = { accept: "text/html,application/xhtml+xml", "sec-fetch-site": "none" };
  for (const path of [project, project + "/project", chat, chat + "?source=bookmark"]) {
    assert.equal(mayBootstrapBrowser("GET", path, headers), true, path);
  }
  assert.equal(mayBootstrapBrowser("POST", chat, headers), false);
  assert.equal(mayBootstrapBrowser("GET", chat, { ...headers, accept: "application/json" }), false);
  assert.equal(mayBootstrapBrowser("GET", chat, { ...headers, "sec-fetch-site": "cross-site" }), false);
  for (const path of [project + "/api", chat + "/extra", "/api/conversations", "/v1/chat/completions", "/g/other-id/c/foo", "/g/g-p-invalid/c/foo"]) {
    assert.equal(mayBootstrapBrowser("GET", path, headers), false, path);
  }
});


test("Usage bookmarks bootstrap as browser pages and keep Usage APIs behind the control cookie", () => {
  const headers = { accept: "text/html", "sec-fetch-site": "none" };
  const usage = "/settings/usage";
  assert.equal(mayBootstrapBrowser("GET", usage + "?tab=overview", headers), true);
  assert.equal(mayBootstrapBrowser("GET", usage + "?tab=analytics", headers), true);
  assert.equal(mayBootstrapBrowser("GET", usage, { accept: "application/json" }), false);
  assert.equal(mayBootstrapBrowser("GET", usage, { ...headers, "sec-fetch-site": "cross-site" }), false);
  assert.equal(mayBootstrapBrowser("GET", "/__codex-api/wham/usage", headers), false);
  assert.equal(mayBootstrapBrowser("GET", usage + "/extra", headers), false);
});
