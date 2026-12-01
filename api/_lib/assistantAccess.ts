import { createHash, randomBytes } from "node:crypto";
import { getApps, initializeApp, cert, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import firebaseConfig from "../../frontend/firebase-applet-config.json" with { type: "json" };
import { extractBearerToken, verifyFirebaseIdToken } from "./auth.js";
import { sendError } from "./response.js";

export const ASSISTANT_SCOPES = [
  "tasks:read",
  "tasks:write",
  "folders:read",
  "folders:write",
  "memories:read",
  "memories:write",
  "calendar:read",
  "calendar:write",
  "notes:read",
  "notes:create",
  "notes:update",
  "diary:read",
  "diary:write",
  "habits:read",
  "habits:write",
  "checkins:read",
  "checkins:write",
  "mind:read",
  "mind:write",
  "focus:read",
  "focus:write",
  // Legacy / granular scopes:
  "tasks:create",
  "tasks:update",
  "tasks:delete",
] as const;

export type AssistantScope = (typeof ASSISTANT_SCOPES)[number];
export class AssistantConfigurationError extends Error {
  constructor() {
    super("The agent service is not configured. Configure Firebase Admin credentials for this application's Firebase project on the server.");
    this.name = "AssistantConfigurationError";
  }
}
const databaseId = process.env.FIREBASE_DATABASE_ID || (firebaseConfig as any).firestoreDatabaseId || "(default)";

/** In-memory test store used for fast, isolated unit and integration testing */
export const testStore = {
  enabled: false,
  grants: new Map<string, AssistantGrant>(),
  tokenIndex: new Map<string, { grantId: string; userId: string }>(),
  idempotency: new Map<string, { requestHash: string; response: any; expiresAt: number }>(),
  tasks: new Map<string, any>(),
  folders: new Map<string, any>(),
  notes: new Map<string, any>(),
  habits: new Map<string, any>(),
  /** Daily check-ins keyed by their date (`YYYY-MM-DD`). */
  checkins: new Map<string, any>(),
  mindGoals: new Map<string, any>(),
  /** Per-user `mind_settings` documents; the values document uses id `values`. */
  mindSettings: new Map<string, any>(),
  /** Focus / Pomodoro sessions (`pomodoro_sessions`). */
  pomodoroSessions: new Map<string, any>(),
  tags: new Map<string, any>(),
  taskTags: new Map<string, any>(),
  contacts: new Map<string, any>(),
  taskContacts: new Map<string, any>(),
  folderColumns: new Map<string, any>(),
  taskStepLists: new Map<string, any>(),
  taskSteps: new Map<string, any>(),
  audit: [] as any[],
  reset() {
    this.grants.clear();
    this.tokenIndex.clear();
    this.idempotency.clear();
    this.tasks.clear();
    this.folders.clear();
    this.notes.clear();
    this.habits.clear();
    this.checkins.clear();
    this.mindGoals.clear();
    this.mindSettings.clear();
    this.pomodoroSessions.clear();
    this.tags.clear();
    this.taskTags.clear();
    this.contacts.clear();
    this.taskContacts.clear();
    this.folderColumns.clear();
    this.taskStepLists.clear();
    this.taskSteps.clear();
    this.audit = [];
  },
};

export function hasFirebaseAdminConfig(): boolean {
  return Boolean(
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    process.env.K_SERVICE ||
    process.env.FUNCTION_TARGET ||
    process.env.FIREBASE_CONFIG,
  );
}

function adminApp() {
  if (getApps().length) return getApps()[0];
  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (serviceAccount) {
    const parsed = JSON.parse(serviceAccount);
    return initializeApp({ credential: cert(parsed), projectId: parsed.project_id });
  }
  if (
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    process.env.K_SERVICE ||
    process.env.FUNCTION_TARGET ||
    process.env.FIREBASE_CONFIG
  ) {
    return initializeApp({ credential: applicationDefault(), projectId: (firebaseConfig as any).projectId });
  }
  throw new AssistantConfigurationError();
}

export function adminDb() {
  return getFirestore(adminApp(), databaseId);
}

/** Verify a Firebase session before granting any server-side module permissions. */
export async function verifyFirebaseSession(token: string) {
  const user = await verifyFirebaseIdToken(token);
  if (!user) throw new Error("Invalid Firebase ID token");
  return user;
}

export function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function authenticateOwner(req: any, res: any): Promise<string | null> {
  const token = extractBearerToken(req);
  if (!token || token.startsWith("arshnaz_pat_")) {
    sendError(res, 401, "UNAUTHORIZED", "Sign in with your account to manage assistant access.");
    return null;
  }
  try {
    const decoded = await verifyFirebaseSession(token);
    return decoded.uid;
  } catch {
    sendError(res, 401, "UNAUTHORIZED", "Invalid or expired account session.");
    return null;
  }
}

export interface AssistantGrant {
  id: string;
  userId: string;
  name: string;
  scopes: AssistantScope[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string | null;
  revokedAt: string | null;
  audience?: string;
}

/** An in-process adapter capability; cannot be supplied through JSON or HTTP. */
export const INTERNAL_AGENT_GRANT = Symbol("internal-agent-grant");

function grantIsActive(indexUserId: string, grant: AssistantGrant | undefined, now = Date.now()): grant is AssistantGrant {
  if (!grant || grant.userId !== indexUserId || grant.revokedAt) return false;
  const expiry = Date.parse(grant.expiresAt);
  return Number.isFinite(expiry) && expiry > now && Array.isArray(grant.scopes);
}

export function grantAllows(
  indexUserId: string,
  grant: AssistantGrant | undefined,
  scope: AssistantScope,
  now = Date.now()
) {
  if (!grantIsActive(indexUserId, grant, now)) return false;

  if (grant.scopes.includes(scope)) return true;

  // Compound scope hierarchy:
  // tasks:write implies tasks:read, tasks:create, tasks:update, tasks:delete
  if (grant.scopes.includes("tasks:write")) {
    if (
      scope === "tasks:read" ||
      scope === "tasks:create" ||
      scope === "tasks:update" ||
      scope === "tasks:delete"
    ) {
      return true;
    }
  }

  // folders:write implies folders:read
  if (grant.scopes.includes("folders:write") && scope === "folders:read") {
    return true;
  }

  // memories:write implies memories:read
  if (grant.scopes.includes("memories:write") && scope === "memories:read") {
    return true;
  }

  // calendar:write implies calendar:read
  if (grant.scopes.includes("calendar:write") && scope === "calendar:read") {
    return true;
  }

  // habits:write implies habits:read
  if (grant.scopes.includes("habits:write") && scope === "habits:read") {
    return true;
  }

  // checkins:write implies checkins:read
  if (grant.scopes.includes("checkins:write") && scope === "checkins:read") {
    return true;
  }

  // mind:write implies mind:read
  if (grant.scopes.includes("mind:write") && scope === "mind:read") {
    return true;
  }

  // focus:write implies focus:read; tasks scopes also cover focus for backward compatibility
  if (grant.scopes.includes("focus:write") && scope === "focus:read") {
    return true;
  }
  if (grant.scopes.includes("tasks:write") && (scope === "focus:read" || scope === "focus:write")) {
    return true;
  }
  if (grant.scopes.includes("tasks:read") && scope === "focus:read") {
    return true;
  }

  return false;
}

export async function createGrant(userId: string, name: string, scopes: AssistantScope[], expiresAt: string) {
  const id = randomBytes(16).toString("hex");
  const secret = `arshnaz_pat_${randomBytes(32).toString("base64url")}`;
  const hash = tokenHash(secret);
  const grant: AssistantGrant = {
    id,
    userId,
    name,
    scopes,
    createdAt: new Date().toISOString(),
    expiresAt,
    lastUsedAt: null,
    revokedAt: null,
  };

  if (testStore.enabled) {
    testStore.grants.set(id, grant);
    testStore.tokenIndex.set(hash, { grantId: id, userId });
    return { grant, secret };
  }

  const db = adminDb();
  const grantRef = db.doc(`users/${userId}/assistant_grants/${id}`);
  const indexRef = db.doc(`assistant_token_index/${hash}`);
  const batch = db.batch();
  batch.create(grantRef, grant);
  batch.create(indexRef, { grantId: id, userId });
  await batch.commit();
  return { grant, secret };
}

export async function listGrants(userId: string): Promise<AssistantGrant[]> {
  if (testStore.enabled) {
    return Array.from(testStore.grants.values())
      .filter((g) => g.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  const snapshot = await adminDb().collection(`users/${userId}/assistant_grants`).limit(200).get();
  return snapshot.docs
    .map((doc) => doc.data() as AssistantGrant)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const GRANT_CACHE_TTL_MS = 5 * 60_000;
const GRANT_USAGE_THROTTLE_MS = 15 * 60_000;
const AUTH_QUOTA_BACKOFF_MS = 60_000;
const grantAuthCache = new Map<string, { grant: AssistantGrant; cachedAt: number }>();
const grantUsageLastWritten = new Map<string, number>();
let authQuotaBackoffUntil = 0;

export async function revokeGrant(userId: string, grantId: string): Promise<boolean> {
  const now = new Date().toISOString();
  for (const [h, entry] of grantAuthCache.entries()) {
    if (entry.grant.id === grantId && entry.grant.userId === userId) {
      grantAuthCache.delete(h);
    }
  }
  if (testStore.enabled) {
    const grant = testStore.grants.get(grantId);
    if (!grant || grant.userId !== userId) return false;
    grant.revokedAt = now;
    return true;
  }

  const ref = adminDb().doc(`users/${userId}/assistant_grants/${grantId}`);
  const snapshot = await ref.get();
  if (!snapshot.exists) return false;
  await ref.update({ revokedAt: now });
  return true;
}

export async function recordGrantUsage(grant: AssistantGrant): Promise<void> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  grant.lastUsedAt = now;

  if (testStore.enabled) {
    const stored = testStore.grants.get(grant.id);
    if (stored) stored.lastUsedAt = now;
    return;
  }

  const prevWrite = grantUsageLastWritten.get(grant.id) ?? 0;
  if (nowMs - prevWrite < GRANT_USAGE_THROTTLE_MS) return;
  grantUsageLastWritten.set(grant.id, nowMs);

  try {
    const ref = adminDb().doc(`users/${grant.userId}/assistant_grants/${grant.id}`);
    await ref.update({ lastUsedAt: now });
  } catch (err) {
    // Non-blocking usage record update
    console.warn("[Assistant] Failed to update lastUsedAt", err);
  }
}

export async function authenticateAssistant(
  req: any,
  res: any,
  scope?: AssistantScope
): Promise<AssistantGrant | null> {
  const internal = req[INTERNAL_AGENT_GRANT] as AssistantGrant | undefined;
  if (internal) {
    if (!grantIsActive(internal.userId, internal)) { sendError(res, 401, "UNAUTHORIZED", "Connection expired or revoked."); return null; }
    if (scope && !grantAllows(internal.userId, internal, scope)) { sendError(res, 403, "FORBIDDEN", `Missing ${scope}.`); return null; }
    return internal;
  }
  const token = extractBearerToken(req);
  if (!token?.startsWith("arshnaz_pat_")) {
    sendError(res, 401, "UNAUTHORIZED", "Assistant access token required.");
    return null;
  }

  const hash = tokenHash(token);

  if (testStore.enabled) {
    const indexed = testStore.tokenIndex.get(hash);
    if (!indexed) {
      sendError(res, 401, "UNAUTHORIZED", "Invalid assistant token.");
      return null;
    }
    const grant = testStore.grants.get(indexed.grantId);
    if (!grantIsActive(indexed.userId, grant)) {
      sendError(res, 401, "UNAUTHORIZED", "Assistant access has expired or been revoked.");
      return null;
    }
    if (scope && !grantAllows(indexed.userId, grant, scope)) {
      sendError(res, 403, "FORBIDDEN", `Assistant access lacks ${scope}.`);
      return null;
    }
    void recordGrantUsage(grant);
    return grant;
  }

  const cached = grantAuthCache.get(hash);
  if (cached && Date.now() - cached.cachedAt < GRANT_CACHE_TTL_MS) {
    const grant = cached.grant;
    if (!grantIsActive(grant.userId, grant)) {
      grantAuthCache.delete(hash);
      sendError(res, 401, "UNAUTHORIZED", "Assistant access has expired or been revoked.");
      return null;
    }
    if (scope && !grantAllows(grant.userId, grant, scope)) {
      sendError(res, 403, "FORBIDDEN", `Assistant access lacks ${scope}.`);
      return null;
    }
    void recordGrantUsage(grant);
    return grant;
  }

  if (Date.now() < authQuotaBackoffUntil) {
    sendError(res, 429, "QUOTA_EXCEEDED", "Firestore daily quota exceeded; backing off automatically.");
    return null;
  }

  const db = adminDb();
  let index;
  let grantDoc;
  try {
    index = await db.doc(`assistant_token_index/${hash}`).get();
    if (!index.exists) {
      sendError(res, 401, "UNAUTHORIZED", "Invalid assistant token.");
      return null;
    }
    const { userId, grantId } = index.data()!;
    grantDoc = await db.doc(`users/${userId}/assistant_grants/${grantId}`).get();
    authQuotaBackoffUntil = 0;
  } catch (err: any) {
    if (err?.code === 8 || /RESOURCE_EXHAUSTED|Quota exceeded/i.test(String(err?.message || err?.details || ""))) {
      authQuotaBackoffUntil = Date.now() + AUTH_QUOTA_BACKOFF_MS;
    }
    throw err;
  }
  const { userId } = index.data()!;
  const grant = grantDoc.data() as AssistantGrant | undefined;
  if (!grantIsActive(userId, grant)) {
    grantAuthCache.delete(hash);
    sendError(res, 401, "UNAUTHORIZED", "Assistant access has expired or been revoked.");
    return null;
  }
  grantAuthCache.set(hash, { grant, cachedAt: Date.now() });
  if (grantAuthCache.size > 64) {
    const firstKey = grantAuthCache.keys().next().value;
    if (firstKey) grantAuthCache.delete(firstKey);
  }
  if (scope && !grantAllows(userId, grant, scope)) {
    sendError(res, 403, "FORBIDDEN", `Assistant access lacks ${scope}.`);
    return null;
  }

  void recordGrantUsage(grant);
  return grant;
}
