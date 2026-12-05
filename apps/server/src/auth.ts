import {
  ChatGptBackendClient,
  mintAccessToken,
  SessionTokenInvalidError,
  type AuthenticatedWorkspaceOwner,
  type SessionCredentials,
} from "@mirror/protocol";
import { getSession, updateMintedToken, getSessionRevision, assertSessionRevision } from "./store.js";
import { randomUUID } from "node:crypto";

const REFRESH_BUFFER_MS = 60_000; // re-mint a bit before actual expiry, not right at the edge
const WORKSPACE_PROOF_MS = 60_000;
let refreshRevision = -1;
let refreshInFlight: Promise<SessionCredentials> | null = null;
let workspaceProof: {
  accessToken: string;
  owner: AuthenticatedWorkspaceOwner;
  revision: number;
  expiresAt: number;
  verified: Promise<void>;
} | undefined;

async function verifyWorkspaceCredentials(
  credentials: SessionCredentials,
  owner: AuthenticatedWorkspaceOwner,
  revision: number,
): Promise<SessionCredentials> {
  const now = Date.now();
  let proof = workspaceProof;
  if (!proof || proof.revision !== revision || proof.expiresAt <= now || proof.accessToken !== credentials.accessToken ||
      proof.owner.ownerId !== owner.ownerId || proof.owner.workspaceId !== owner.workspaceId) {
    const verified = (async () => {
      const client = new ChatGptBackendClient(credentials);
      await client.fetchMe(AbortSignal.timeout(20_000));
      assertSessionRevision(revision);
      if (!client.confirmAccountOwner(owner.ownerId, owner.workspaceId)) {
        throw Object.assign(new Error("The ChatGPT workspace account changed. Sign in again to use this workspace."), { statusCode: 409 });
      }
    })();
    proof = { accessToken: credentials.accessToken, owner, revision, expiresAt: now + WORKSPACE_PROOF_MS, verified };
    workspaceProof = proof;
  }
  try {
    await proof.verified;
  } catch (error) {
    if (workspaceProof === proof) workspaceProof = undefined;
    throw error;
  }
  assertSessionRevision(revision);
  return { ...credentials, workspaceId: owner.workspaceId };
}

/**
 * Returns valid backend-api credentials, minting a fresh accessToken from the
 * stored session token if we don't have a cached one or it's about to expire.
 * Persists both the new accessToken and any rotated session token.
 */
export async function getValidCredentials(): Promise<SessionCredentials> {
  const session = getSession();
  if (!session) {
    const err = new Error("No session configured. POST /api/session first.");
    (err as any).statusCode = 401;
    throw err;
  }

  const needsMint =
    !session.cachedAccessToken ||
    !session.cachedAccessTokenExpiresAt ||
    session.cachedAccessTokenExpiresAt - Date.now() < REFRESH_BUFFER_MS;

  if (!needsMint) {
    const credentials = {
      accessToken: session.cachedAccessToken!,
      deviceId: session.deviceId,
      sessionToken: session.sessionToken,
    };
    return session.workspaceOwner
      ? verifyWorkspaceCredentials(credentials, session.workspaceOwner, getSessionRevision())
      : credentials;
  }

  if (refreshRevision !== getSessionRevision()) refreshInFlight = null;
  if (!refreshInFlight) {
    refreshRevision = getSessionRevision();
    const startedRevision = refreshRevision;
    refreshInFlight = (async () => {
      try {
        // No await precedes this operation, so the validated session snapshot
        // is still current. The revision check below guards the asynchronous mint.
        const current = session;
        const revision = getSessionRevision();
        const minted = await mintAccessToken(current.sessionToken);
        assertSessionRevision(revision);
        let credentials: SessionCredentials = {
          accessToken: minted.accessToken,
          deviceId: current.deviceId,
          sessionToken: minted.rotatedSessionToken ?? current.sessionToken,
        };
        if (current.workspaceOwner) credentials = await verifyWorkspaceCredentials(credentials, current.workspaceOwner, revision);
        updateMintedToken(
          minted.accessToken,
          minted.expiresAt,
          minted.rotatedSessionToken,
        );
        return credentials;
      } catch (err) {
        if (err instanceof SessionTokenInvalidError)
          (err as any).statusCode = 401;
        throw err;
      }
    })().finally(() => {
      if (refreshRevision === startedRevision) refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

/** Verify a candidate without replacing the last known-good stored credential. */
export async function verifyCandidateSessionToken(
  sessionToken: string,
  turnstileToken?: string,
): Promise<{
  credentials: SessionCredentials;
  persistedSessionToken: string;
  expiresAt: number;
  turnstileToken?: string;
}> {
  const minted = await mintAccessToken(sessionToken);
  const prior = getSession();
  // The device id represents this Mirror installation, not one spelling of
  // a rotating session cookie. Keep it stable across successful rotations.
  const isSameSession = Boolean(prior);
  const effectiveTurnstile = turnstileToken;
  return {
    credentials: {
      accessToken: minted.accessToken,
      deviceId: (isSameSession ? prior?.deviceId : undefined) ?? randomUUID(),
      sessionToken: minted.rotatedSessionToken ?? sessionToken,
    },
    persistedSessionToken: minted.rotatedSessionToken ?? sessionToken,
    expiresAt: minted.expiresAt,
    turnstileToken: effectiveTurnstile,
  };
}
