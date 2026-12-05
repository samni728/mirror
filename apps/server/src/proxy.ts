import { EARLY_PATCH } from "./browser-patch.js";
export { injectionCss, injectionJs } from "./mirror-controls.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { SessionCredentials } from "@mirror/protocol";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { getValidCredentials } from "./auth.js";
import { getSession, setSessionAccountId } from "./store.js";
import {
  CODEX_CLOUD_WS_PATH, CODEX_CLOUD_WS_URL, isRewritableContentType, requestOrigin, rewriteChatGptUrls,
} from "./url-rewrite.js";
import { authorizedLocalRequest, isAllowedOrigin, isAllowedRequestHost } from "./security.js";

// Datadog's Browser SDK is configured (on OpenAI's side, in their Datadog
// dashboard) with an "allowed application URLs" list scoped to chatgpt.com --
// it has no awareness of, or way to be told about, a proxy origin like ours,
// so it always logs "SDK initialized on a non-allowed domain" when loaded
// from here and simply refuses to collect anything. There is no client-side
// config we can pass to satisfy that check; it is resolved against Datadog's
// own dashboard settings for the real site, not anything in the page itself.
// Since it never actually collects data through our proxy anyway (and
// proxying our users' session activity to OpenAI's own analytics vendor is
// not something we want regardless), the simplest and most correct fix is to
// strip Datadog's script tags out of the served HTML entirely so the SDK
// never loads and never runs that check in the first place.
// NOTE: an earlier version of this matched any <script> tag whose full text
// (including inline body content) contained "datadog" or "dd_rum". That was
// too broad -- the app's own client-bootstrap script embeds a JSON config
// blob that lists "datadog" among other integration/feature names, so that
// heuristic deleted the real bootstrap script itself, breaking the app with
// "missing client-bootstrap script". Only strip <script src="..."> tags that
// actually point at a Datadog-owned host; never touch inline script bodies.
const DATADOG_SRC_SCRIPT_TAG = /<script\b[^>]*\bsrc=["'][^"']*datadoghq[^"']*["'][^>]*>\s*<\/script>|<script\b[^>]*\bsrc=["'][^"']*datadoghq[^"']*["'][^>]*\/>/gi;
function stripDatadogScripts(html: string): string {
  return html.replace(DATADOG_SRC_SCRIPT_TAG, "");
}

// Disable bundled telemetry initialization. Mirror does not initialize vendor telemetry.
const DATADOG_INIT_CALL_PATTERN = /([$\w]+\.init\(\{applicationId:)/g;
function disableDatadogInit(text: string): string {
  return text.replace(DATADOG_INIT_CALL_PATTERN, "false&&$1");
}

const UPSTREAM = "https://chatgpt.com";
// Kept in sync with a real browser's actual reported version (checked against
// a live HAR capture) rather than left stale -- a User-Agent claiming a much
// older Chrome than what the rest of the request's fingerprint implies is
// itself a mismatch signal, on top of the Node/undici TLS fingerprint always
// being different from a real browser's regardless of what this string says.
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
const SEC_CH_UA = '"Chromium";v="152", "Not?A_Brand";v="24", "Google Chrome";v="152"';
// The browser receives an unsigned placeholder. Upstream requests always use
// the real credential held by the proxy.
const BROWSER_TOKEN_HEADER = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
const BROWSER_TOKEN_PAYLOAD = { exp: 4_102_444_800, sub: "mirror-user" };
const BROWSER_TOKEN = encodeBrowserToken(BROWSER_TOKEN_PAYLOAD);

function encodeBrowserToken(payload: Record<string, unknown>): string {
  return `${BROWSER_TOKEN_HEADER}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.`;
}
/**
 * The web client checks the active account against these claims before it
 * dispatches account-scoped requests. Derive them from the server's existing
 * session and keep the signed credential and all other claims server-side.
 */
function browserToken(upstreamAccessToken: string): string {
  const encodedPayload = upstreamAccessToken.split(".")[1];
  if (!encodedPayload) return BROWSER_TOKEN;

  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    const auth = payload?.["https://api.openai.com/auth"];
    if (!auth || typeof auth !== "object") return BROWSER_TOKEN;

    const identity = {
      user_id: claimString(auth.user_id) ?? claimString(auth.chatgpt_user_id),
      chatgpt_account_id: claimString(auth.chatgpt_account_id) ?? claimString(auth.account_id),
      chatgpt_account_user_id: claimString(auth.chatgpt_account_user_id) ?? claimString(auth.account_user_id),
      chatgpt_plan_type: claimString(auth.chatgpt_plan_type),
    };
    if (!Object.values(identity).some(Boolean)) return BROWSER_TOKEN;

    return encodeBrowserToken({
      ...BROWSER_TOKEN_PAYLOAD,
      "https://api.openai.com/auth": identity,
    });
  } catch {
    return BROWSER_TOKEN;
  }
}

function claimString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const CODEX_APP_PROTOCOL = "codex-app-server";
const CODEX_BROWSER_PROTOCOL = "codex-client.browser";
const websocketServer = new WebSocketServer({ noServer: true });
const MAX_PENDING_WEBSOCKET_MESSAGES = 100;
const MAX_PENDING_WEBSOCKET_BYTES = 1024 * 1024;

// Previously this was a static <link>/<script defer> pair spliced directly
// into the served HTML head. That worked, but left extra <head> children
// present during the app's own hydration pass. If the app hydrates starting
// from document/html rather than only the body root, React compares the
// live DOM against what its own server render produced, and nodes we
// injected that it never rendered do not match -- a very plausible cause of
// the hydration RecoverableError (minified React error #418) seen in the
// console even though nothing was actually broken. EARLY_PATCH now creates
// and appends these elements itself after window "load", well after
// hydration has settled, instead of them being present in the initial
// parsed document at all.

/**
 * The upstream bundle bakes absolute `https://chatgpt.com/...` URLs into its
 * fetch/XHR/WebSocket calls instead of using paths relative to the page's own
 * origin. When that HTML is served from our proxy's origin, those calls become
 * real cross-origin requests that chatgpt.com's CORS policy rejects outright
 * (no Access-Control-Allow-Origin for our origin) -- this is NOT fixable with
 * CORS headers on our own server, since our server is never in the loop for
 * those requests at all. Instead we rewrite them back to same-origin, client
 * side, before they're sent, so they hit our proxy (which already forwards
 * any path to upstream) instead of the real chatgpt.com host directly.
 *
 * This MUST run before any of the app's own bundle code does, so it's injected
 * as a blocking (non-deferred, non-async) inline script as the very first
 * thing inside <head> -- earlier than the deferred INJECT script above and
 * earlier than any of the page's own <script> tags, which either come later in
 * the document or are themselves deferred/async/module (which always run
 * after synchronous parsing completes).
 */

function requestBody(req: FastifyRequest): string | Uint8Array | undefined {
  if (req.method === "GET" || req.method === "HEAD" || req.body == null) return undefined;
  if (typeof req.body === "string" || req.body instanceof Uint8Array) return req.body;
  return JSON.stringify(req.body);
}

function safeRequestHeaders(req: FastifyRequest): Headers {
  const headers = new Headers();
  const exact = new Set([
    "accept", "accept-language", "baggage", "cache-control", "content-type",
    "pragma", "priority", "range", "sentry-trace",
    // These are headers a real Chrome attaches to every request automatically
    // (client-hints + fetch metadata) -- forwarding the browser's own values
    // for them, rather than dropping them on the floor, is strictly better
    // than either omitting them or hand-rolling our own guess: it keeps
    // upstream's view consistent with what the actual requesting browser
    // reports (sec-ch-ua's Chrome version, mobile/platform, etc.) instead of
    // introducing a second, independent mismatch on top of the Node/undici
    // TLS fingerprint we can't fix from here anyway.
    "dnt", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform",
    "sec-fetch-dest", "sec-fetch-mode", "sec-fetch-site", "sec-fetch-user",
    // Chrome sends "gzip, deflate, br, zstd"; Node's fetch defaults to
    // something narrower (no zstd) if we don't forward this ourselves --
    // another small but checkable mismatch. Safe to forward as-is: undici
    // decompresses the response based on the Content-Encoding it actually
    // gets back, regardless of what we advertised accepting.
    "accept-encoding",
  ]);
  const prefixes = ["chatgpt-", "oai-", "openai-", "x-conduit-", "x-oai-", "x-openai-"];
  for (const [rawName, rawValue] of Object.entries(req.headers)) {
    const name = rawName.toLowerCase();
    if (!exact.has(name) && !prefixes.some((prefix) => name.startsWith(prefix))) continue;
    if (typeof rawValue === "string") headers.set(name, rawValue);
    else if (Array.isArray(rawValue)) headers.set(name, rawValue.join(", "));
  }
  headers.set("user-agent", USER_AGENT);
  // Set origin, host, and referer to match chatgpt.com for proper SSL/TLS origin verification
  headers.set("origin", UPSTREAM);
  headers.set("host", new URL(UPSTREAM).host);
  // A real browser sends a deep, page-specific referer (e.g.
  // https://chatgpt.com/c/<conversation-id>) for API calls made from that
  // conversation's page, not a flat "https://chatgpt.com/" for every single
  // request regardless of context -- always sending the bare origin here was
  // its own small, consistently-checkable tell. Rewrite the browser's own
  // Referer (which points at our proxy origin) back to the real upstream
  // host instead, preserving whatever path it actually had.
  const clientReferer = req.headers.referer;
  if (typeof clientReferer === "string") {
    try {
      const rewritten = new URL(clientReferer);
      const upstreamUrl = new URL(UPSTREAM);
      rewritten.protocol = upstreamUrl.protocol;
      rewritten.hostname = upstreamUrl.hostname;
      rewritten.port = upstreamUrl.port;
      headers.set("referer", rewritten.href);
    } catch {
      headers.set("referer", `${UPSTREAM}/`);
    }
  } else {
    headers.set("referer", `${UPSTREAM}/`);
  }
  // Fall back to our own values only when the browser genuinely didn't send
  // one (e.g. a same-origin GET with no sec-fetch-site, or an older browser
  // without client hints) -- forwarded real values above always win.
  if (!headers.has("sec-ch-ua")) headers.set("sec-ch-ua", SEC_CH_UA);
  if (!headers.has("sec-ch-ua-mobile")) headers.set("sec-ch-ua-mobile", "?0");
  if (!headers.has("sec-ch-ua-platform")) headers.set("sec-ch-ua-platform", '"macOS"');
  return headers;
}

async function mirrorAuthSession(reply: FastifyReply): Promise<void> {
  const credentials = await getValidCredentials();
  const meResponse = await fetch(`${UPSTREAM}/backend-api/me`, {
    headers: {
      accept: "application/json", authorization: `Bearer ${credentials.accessToken}`,
      "oai-device-id": credentials.deviceId, "user-agent": USER_AGENT,
    },
  });
  const me = meResponse.ok ? await meResponse.json().catch(() => ({})) as Record<string, unknown> : {};
  const account = me.account && typeof me.account === "object" ? me.account as Record<string, unknown> : {};
  reply.header("Cache-Control", "no-store").send({
    user: {
      id: String(account.account_user_id ?? me.id ?? "mirror-user"),
      name: String(me.name ?? account.name ?? "ChatGPT user"),
      email: typeof me.email === "string" ? me.email : null,
      // Upstream profile images can be signed URLs; never reflect their query credentials.
      image: null,
    },
    expires: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    accessToken: browserToken(credentials.accessToken),
    authProvider: "mirror-session-token",
  });
}

/**
 * Older stored sessions (pre account-id capture) don't have accountId
 * persisted yet. Backfill it lazily from /me on first use so upstream
 * multi-workspace calls (conversations, models) don't silently fall back
 * to a default/limited view.
 */
async function resolveAccountId(credentials: SessionCredentials): Promise<string | null> {
  if (credentials.workspaceId) return credentials.workspaceId;
  const session = getSession();
  if (session?.accountId) return session.accountId;
  try {
    const meResponse = await fetch(`${UPSTREAM}/backend-api/me`, {
      headers: {
        accept: "application/json", authorization: `Bearer ${credentials.accessToken}`,
        "oai-device-id": credentials.deviceId, "user-agent": USER_AGENT,
      },
    });
    if (!meResponse.ok) return null;
    const me = await meResponse.json().catch(() => ({})) as Record<string, unknown>;
    const account = me.account && typeof me.account === "object" ? me.account as Record<string, unknown> : null;
    const orgs = me.orgs && typeof me.orgs === "object" && Array.isArray((me.orgs as Record<string, unknown>).data)
      ? (me.orgs as Record<string, unknown>).data as unknown[] : [];
    let accountId: string | null = null;
    if (account && typeof account.account_user_id === "string") accountId = account.account_user_id;
    else if (orgs.length > 0 && orgs[0] && typeof orgs[0] === "object" && typeof (orgs[0] as Record<string, unknown>).id === "string") {
      accountId = (orgs[0] as Record<string, unknown>).id as string;
    }
    if (accountId) setSessionAccountId(accountId);
    return accountId;
  } catch {
    return null;
  }
}

/**
 * The upstream frontend opens a raw WebSocket for realtime notifications
 * (e.g. `wss://chatgpt.com/p1/ws/user/...`). Our EARLY_PATCH client-side
 * shim already rewrites that URL to point back at this same-origin server
 * (see the WebSocket constructor patch below), but until now nothing on
 * the server side actually accepted that upgrade -- Fastify's plain HTTP
 * server has no listener for the 'upgrade' event at all, so the TCP
 * handshake just gets dropped and the browser reports a generic
 * "WebSocket connection ... failed". This proxies the upgrade through to
 * the real chatgpt.com WebSocket endpoint, the same way proxyChatGpt()
 * proxies ordinary HTTP requests: same auth headers, same path+query,
 * bytes piped through unmodified in both directions.
 */
export async function proxyWebSocketUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer,
  authorized = (request: IncomingMessage) => authorizedLocalRequest(request.headers) &&
    isAllowedOrigin(request.headers.origin, request.headers.host)): Promise<void> {
  if (!authorized(req) || !isAllowedRequestHost(req.headers.host)) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  const url = req.url ?? "/";
  const isCodexCloud = url === CODEX_CLOUD_WS_PATH;
  if (isCodexCloud) {
    const offered = req.headers["sec-websocket-protocol"]?.split(",").map(value => value.trim());
    if (offered?.[0] !== CODEX_APP_PROTOCOL || offered[1] !== CODEX_BROWSER_PROTOCOL) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
  }

  let upstreamSocket: WebSocket;
  try {
    const credentials = await getValidCredentials();
    if (isCodexCloud) {
      // The browser's third protocol carries Mirror's unsigned placeholder.
      // Negotiate the real upstream bearer protocol entirely on the server.
      upstreamSocket = new WebSocket(CODEX_CLOUD_WS_URL, [
        CODEX_APP_PROTOCOL,
        CODEX_BROWSER_PROTOCOL,
        `openai-bearer.${credentials.accessToken}`,
      ], { headers: { "user-agent": USER_AGENT, origin: UPSTREAM }, handshakeTimeout: 15_000 });
    } else {
      const headers: Record<string, string> = {
        "user-agent": USER_AGENT,
        origin: UPSTREAM,
        authorization: `Bearer ${credentials.accessToken}`,
        "oai-device-id": credentials.deviceId,
      };
      if (credentials.sessionToken) headers.cookie = `__Secure-next-auth.session-token=${credentials.sessionToken}`;
      const accountId = await resolveAccountId(credentials);
      if (accountId) headers["chatgpt-account-id"] = accountId;
      upstreamSocket = new WebSocket(`${UPSTREAM.replace(/^https:/, "wss:")}${url}`, {
        headers, handshakeTimeout: 15_000,
      });
    }
  } catch {
    socket.destroy();
    return;
  }

  upstreamSocket.on("error", () => socket.destroy());
  upstreamSocket.on("unexpected-response", () => socket.destroy());

  websocketServer.handleUpgrade(req, socket, head, (clientSocket) => {
    const pending: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
    let pendingBytes = 0;
    let upstreamOpen = false;

    upstreamSocket.on("open", () => {
      upstreamOpen = true;
      for (const message of pending.splice(0)) upstreamSocket.send(message.data, { binary: message.isBinary });
      pendingBytes = 0;
    });
    clientSocket.on("message", (data, isBinary) => {
      if (!authorized(req)) { closeBoth(); return; }
      if (upstreamOpen) upstreamSocket.send(data, { binary: isBinary });
      else {
        const bytes = typeof data === "string" ? Buffer.byteLength(data) : data instanceof ArrayBuffer ? data.byteLength : Array.isArray(data) ? data.reduce((sum, part) => sum + part.byteLength, 0) : data.byteLength;
        if (pending.length >= MAX_PENDING_WEBSOCKET_MESSAGES || pendingBytes + bytes > MAX_PENDING_WEBSOCKET_BYTES) {
          clientSocket.close(1009, "Pending WebSocket queue limit exceeded");
          upstreamSocket.close();
          return;
        }
        pendingBytes += bytes;
        pending.push({ data, isBinary });
      }
    });
    upstreamSocket.on("message", (data, isBinary) => {
      if (!authorized(req)) { closeBoth(); return; }
      if (clientSocket.readyState === clientSocket.OPEN) clientSocket.send(data, { binary: isBinary });
    });

    const closeBoth = () => {
      try { clientSocket.close(); } catch { /* already closed */ }
      try { upstreamSocket.close(); } catch { /* already closed */ }
    };
    clientSocket.on("close", closeBoth);
    clientSocket.on("error", closeBoth);
    upstreamSocket.on("close", closeBoth);
    upstreamSocket.on("error", closeBoth);
  });
}

export async function proxyChatGpt(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (req.url.startsWith("/api/auth/session")) return mirrorAuthSession(reply);

  // The upstream web app currently uses /backend-api, while some mirrored
  // bundles request the same routes under /__codex-api. Forwarding the latter
  // prefix unchanged returns 400 (initialization) or 404 (presence). Normalize
  // only the path prefix; preserve the query string, method and request body.
  const upstreamPath = req.url.startsWith("/__codex-api/")
    ? `/backend-api/${req.url.slice("/__codex-api/".length)}`
    : req.url;
  const headers = safeRequestHeaders(req);

  const wantsHtml = (req.headers.accept ?? "").includes("text/html");
  let htmlAccessToken: string | null = null;
  const hasSession = Boolean(getSession());

  // Determine which paths need authentication headers
  const needsAuthHeaders =
    upstreamPath.startsWith("/backend-api/") ||
    req.url.startsWith("/ces/") ||           // Observation/telemetry endpoints
    req.url.startsWith("/api/") ||           // API endpoints (excluding /api/auth/session which is special-cased)
    req.url.startsWith("/realtime/");        // Real-time/Work Mode endpoints
  // Note: /sentinel/* endpoints don't need auth headers (real ChatGPT doesn't send them)

  const credentials = hasSession && (needsAuthHeaders || wantsHtml) ? await getValidCredentials() : undefined;
  if (credentials?.sessionToken)
    headers.set("cookie", `__Secure-next-auth.session-token=${credentials.sessionToken}`);
  if (wantsHtml && credentials) htmlAccessToken = credentials.accessToken;

  if (needsAuthHeaders) {
    if (!credentials) {
      reply.code(401).send({ error: "A valid session is required for this upstream request" });
      return;
    }
    headers.set("authorization", `Bearer ${credentials.accessToken}`);
    headers.set("oai-device-id", credentials.deviceId);

    // The rewritten route is a genuine backend-api call, including the
    // native target-path and target-route headers expected by that API.
    if (upstreamPath.startsWith("/backend-api/")) {
      headers.set("x-openai-target-path", upstreamPath.split("?")[0]!);
      headers.set("x-openai-target-route", upstreamPath.split("?")[0]!);
      // The real frontend already sends its own chatgpt-account-id header
      // (safeRequestHeaders forwards it via the "chatgpt-" prefix allowlist)
      // reflecting whatever workspace/org it currently has selected in its own
      // UI state -- unconditionally overwriting that with our once-cached
      // resolveAccountId() value forces every request onto a single account
      // regardless of what the picker/workspace switcher actually shows,
      // which can silently reroute to a different plan/entitlement (and thus a
      // different available model) than the one the UI displays. Only fall
      // back to our resolved id when the frontend didn't send one at all.
      if (!headers.has("chatgpt-account-id")) {
        const accountId = await resolveAccountId(credentials);
        if (accountId) headers.set("chatgpt-account-id", accountId);
      }
    }
  }

  let upstream: Response;
  const controller = new AbortController();
  const abortUpstream = () => controller.abort(new DOMException("Proxy client disconnected", "AbortError"));
  req.raw.once("aborted", abortUpstream);
  reply.raw.once("close", () => { if (!reply.raw.writableEnded) abortUpstream(); });

  try {
    upstream = await fetch(`${UPSTREAM}${upstreamPath}`, {
      method: req.method, headers, body: requestBody(req), redirect: "manual", signal: controller.signal,
    });
  } catch (error) {
    req.log.error({ error, path: req.url }, "mirror upstream request failed");
    reply.code(502).send({ error: "upstream_request_failed", path: req.url });
    return;
  }
  // Structured diagnostics for current ChatGPT initialization failures.
  // Log only route category, status and whether expected headers were sent.
  // Never log credential values, request/response bodies or account identifiers.
  if (upstream.status >= 400 && (
    req.url.startsWith("/__codex-api/conversation/init") ||
    req.url.startsWith("/__codex-api/sentinel/chat-requirements/prepare")
  )) {
    const category = req.url.startsWith("/__codex-api/conversation/init")
      ? "conversation-init" : "chat-requirements-prepare";
    const bodyKeys = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? Object.keys(req.body as Record<string, unknown>).sort().filter((k) => /^[a-z][a-z0-9_]{0,42}$/i.test(k))
      : [];
    const contentTypeClass = (upstream.headers.get("content-type") ?? "").includes("json") ? "json"
      : (upstream.headers.get("content-type") ?? "").includes("html") ? "html" : "other";
    let responseFields: string[] = [];
    let responseCode: string | null = null;
    const length = Number(upstream.headers.get("content-length") ?? 0);
    if (contentTypeClass === "json" && length > 0 && length <= 8192) {
      try {
        const response = await upstream.clone().json() as Record<string, unknown>;
        if (response && typeof response === "object" && !Array.isArray(response)) {
          responseFields = Object.keys(response).sort().filter(k => /^[a-z][a-z0-9_]{0,42}$/i.test(k));
          const error = response.error && typeof response.error === "object"
            ? response.error as Record<string, unknown> : response;
          const code = error.code ?? error.type;
          if (typeof code === "string" && /^[a-z0-9_-]{1,48}$/i.test(code)) responseCode = code;
        }
      } catch {}
    }
    req.log.warn?.({
      category,
      upstreamStatus: upstream.status,
      contentTypeClass,
      responseFields,
      responseCode,
      requestBodyKeys: bodyKeys,
      authorizationPresent: headers.has("authorization"),
      accountHeaderPresent: headers.has("chatgpt-account-id"),
      localeHeaderPresent: headers.has("accept-language"),
    }, "ChatGPT initialization returned an error");
  }
  const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
  const proxyOrigin = requestOrigin(req.protocol, req.headers.host);

  reply.hijack();
  const responseHeaders: Record<string, string> = {};
  for (const [name, value] of upstream.headers) {
    const lowerName = name.toLowerCase();
    if ([
      "alt-svc", "content-encoding", "content-length", "content-security-policy",
      "content-security-policy-report-only", "nel", "report-to",
      "reporting-endpoints", "set-cookie", "strict-transport-security",
      "transfer-encoding", "x-frame-options",
    ].includes(lowerName)) continue;
    responseHeaders[name] = lowerName === "location" && proxyOrigin
      ? rewriteChatGptUrls(value, proxyOrigin)
      : value;
  }
  const cookie = reply.getHeader("set-cookie");
  if (cookie) responseHeaders["set-cookie"] = String(cookie);
  responseHeaders["content-type"] = contentType;
  // Only fall back to a 5-minute public cache for genuinely static assets
  // (CDN-hosted JS/CSS/images) that don't ship their own cache-control from
  // upstream. Applying that same fallback to /backend-api/* responses --
  // the previous behavior -- let the browser cache things like the models
  // list, conversation state, and gizmo sidebar for up to 5 minutes with no
  // way to bust it, which can surface as exactly this kind of "the picker
  // shows one model but a message actually goes to a different one" staleness
  // once the account's available models/config change mid-session. Live API
  // data always defaults to no-store instead unless upstream explicitly
  // opted it into caching.
  //
  // Text content we actually rewrite (html/js/css/json -- rel() URL rewrites,
  // the Datadog allowedTrackingOrigins patch, etc.) is a special case: this
  // is content whose bytes depend on OUR OWN proxy logic, not just on
  // upstream. Upstream ships hashed CDN filenames with a long, effectively
  // "immutable" cache-control (safe on their end, since that filename's
  // upstream bytes truly never change) -- but that same immutable cache-control
  // passing through us verbatim let the browser go on serving an
  // already-fetched, pre-fix copy of a JS chunk for its full max-age even
  // after we deployed a proxy change that alters what we rewrite that exact
  // chunk into. That's exactly why patches to proxied JS content (like the
  // Datadog domain-check patch) didn't visibly take effect in a browser that
  // had already loaded the unpatched version: the cached response was still
  // "fresh" by HTTP rules and never revisited us at all. So for anything we
  // rewrite, force no-store unconditionally instead of only falling back to
  // it -- this overrides upstream's own cache-control rather than deferring
  // to it, unlike every other header in this response.
  const isStaticAsset = req.url.startsWith("/cdn/");
  const isRewrittenText = contentType.includes("text/html") || isRewritableContentType(contentType);
  responseHeaders["cache-control"] = isRewrittenText
    ? "no-store"
    : !isStaticAsset
      ? responseHeaders["cache-control"] ?? "no-store"
      : responseHeaders["cache-control"] ?? "public, max-age=300";
  // Upstream advertises HTTP/3 via Alt-Svc; forwarding that verbatim tricks Chrome into
  // thinking our plain-HTTP proxy origin also speaks QUIC/h3, causing later requests to
  // fail with net::ERR_ALPN_NEGOTIATION_FAILED when it tries (and fails) to negotiate that
  // protocol. Explicitly sending "clear" (RFC 7838 §4) also purges any such entry the
  // browser already cached from before this fix.
  responseHeaders["alt-svc"] = "clear";
  reply.raw.writeHead(upstream.status, responseHeaders);

  if (contentType.includes("text/html")) {
    let html = await upstream.text();
    // Rewrite the upstream document before injecting EARLY_PATCH. The injected
    // shim intentionally still names the real upstream origin so it can catch
    // dynamically constructed URLs that were not present in the HTML source.
    if (proxyOrigin) html = rewriteChatGptUrls(html, proxyOrigin);
    html = stripDatadogScripts(html);
    if (htmlAccessToken) html = html.split(htmlAccessToken).join(browserToken(htmlAccessToken));
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (tag) => `${tag}${EARLY_PATCH}`) : `${EARLY_PATCH}${html}`;
    reply.raw.end(html);
    return;
  }

  // This is the important worker/module fix. Rewriting only window.fetch is
  // insufficient because worker globals have their own fetch/Request objects.
  // By rewriting JS/JSON/CSS/etc. while proxying the asset, all execution
  // contexts receive same-origin endpoints and therefore route back through
  // this server (which attaches credentials and forwards to ChatGPT).
  if (proxyOrigin && isRewritableContentType(contentType)) {
    let text = rewriteChatGptUrls(await upstream.text(), proxyOrigin);
    text = disableDatadogInit(text);
    reply.raw.end(text);
    return;
  }

  if (!upstream.body) { reply.raw.end(); return; }
  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (reply.raw.destroyed) break;
      if (!reply.raw.write(Buffer.from(value))) {
        await new Promise<void>((resolve) => {
          const finish = () => { reply.raw.off("drain", finish); reply.raw.off("close", finish); resolve(); };
          reply.raw.once("drain", finish);
          reply.raw.once("close", finish);
        });
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    if (!reply.raw.destroyed) reply.raw.end();
  }
}
