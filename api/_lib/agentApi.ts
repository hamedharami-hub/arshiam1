import { InvalidTaskInputError, taskCompletionWrite, validateTaskInput } from "./taskInput.js";
import { InvalidTaskPriorityError, InvalidTaskScheduleError, localDayOf, normalizeTaskPriority, normalizeTaskScheduleInput, normalizeTimeZone, scheduleWrite, stripRemovedTaskTimeFields, taskDateOf, taskDayOf } from "./taskSchedule.js";
import { randomBytes, createHash } from "node:crypto";
import {
  adminDb,
  AssistantConfigurationError,
  authenticateAssistant,
  grantAllows,
  testStore,
  type AssistantGrant,
  type AssistantScope,
} from "./assistantAccess.js";
import { handleCors, parseBody, sendError, sendJson, sendRequestBodyError } from "./response.js";
import { checkRateLimit } from "./rateLimiter.js";

function getIdempotencyKey(req: any, body: any): string | null {
  const header =
    req.headers?.["idempotency-key"] ||
    req.headers?.["Idempotency-Key"] ||
    req.headers?.["x-idempotency-key"] ||
    body?.idempotency_key;
  return typeof header === "string" && header.trim().length > 0 ? header.trim() : null;
}

function canonicalJson(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined && key !== "idempotency_key")
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

type IdempotentCreateResult = { status: number; body: any };

function idempotencyIdentity(grant: AssistantGrant, namespace: string, key: string) {
  return createHash("sha256").update(`${namespace}\0${grant.id}\0${key}`).digest("hex");
}

async function findIdempotentResult(
  grant: AssistantGrant,
  key: string,
  namespace: string,
  requestBody: any,
): Promise<IdempotentCreateResult | null> {
  const identity = idempotencyIdentity(grant, namespace, key);
  const requestHash = createHash("sha256").update(canonicalJson(requestBody)).digest("hex");
  const recordId = `${grant.userId}:${identity}`;
  if (testStore.enabled) {
    const previous = testStore.idempotency.get(recordId);
    if (!previous || previous.expiresAt <= Date.now()) return null;
    return previous.requestHash === requestHash
      ? { status: 201, body: previous.response }
      : { status: 409, body: null };
  }

  const db = adminDb();
  const recordRef = db.doc(`users/${grant.userId}/assistant_idempotency/${identity}`);
  const previous = await recordRef.get();
  const record = previous.data();
  if (!record || record.expiresAt <= Date.now()) return null;
  return record.requestHash === requestHash
    ? { status: 201, body: record.response }
    : { status: 409, body: null };
}

type AgentCollection =
  | "tasks"
  | "notes"
  | "folders"
  | "habits"
  | "daily_checkins"
  | "mind_goals"
  | "mind_settings"
  | "pomodoro_sessions"
  | "tags"
  | "task_tags"
  | "contacts"
  | "task_contacts"
  | "folder_columns"
  | "task_step_lists"
  | "task_steps";

/** Resolve the in-memory collection used when the test store replaces Firestore. */
function testStoreCollection(collectionName: AgentCollection): Map<string, any> {
  switch (collectionName) {
    case "tasks": return testStore.tasks;
    case "notes": return testStore.notes;
    case "folders": return testStore.folders;
    case "habits": return testStore.habits;
    case "daily_checkins": return testStore.checkins;
    case "mind_goals": return testStore.mindGoals;
    case "mind_settings": return testStore.mindSettings;
    case "pomodoro_sessions": return testStore.pomodoroSessions;
    case "tags": return testStore.tags;
    case "task_tags": return testStore.taskTags;
    case "contacts": return testStore.contacts;
    case "task_contacts": return testStore.taskContacts;
    case "folder_columns": return testStore.folderColumns;
    case "task_step_lists": return testStore.taskStepLists;
    case "task_steps": return testStore.taskSteps;
  }
  throw new Error(`Unsupported agent collection: ${String(collectionName)}`);
}

/** Tasks expose the normalized schedule shape; every other collection is returned verbatim. */
function shapeCollectionDoc(collectionName: AgentCollection, doc: any) {
  return collectionName === "tasks" ? stripRemovedTaskTimeFields(doc) : doc;
}

async function createEntityIdempotently(
  grant: AssistantGrant,
  key: string,
  namespace: string,
  requestBody: any,
  collectionName: AgentCollection,
  entityData: any,
  response: any,
  auditAction: string,
  safeSummary: string | null,
): Promise<IdempotentCreateResult> {
  const identity = idempotencyIdentity(grant, namespace, key);
  const requestHash = createHash("sha256").update(canonicalJson(requestBody)).digest("hex");
  const recordId = `${grant.userId}:${identity}`;
  const expiresAt = Date.now() + 86400000;
  const auditRecord = {
    grantId: grant.id,
    userId: grant.userId,
    action: auditAction,
    entityId: entityData.id,
    safeSummary: grant.audience ? null : safeSummary ?? null,
    timestamp: entityData.created_at,
  };

  if (testStore.enabled) {
    const previous = testStore.idempotency.get(recordId);
    if (previous && previous.expiresAt > Date.now()) {
      return previous.requestHash === requestHash
        ? { status: 201, body: previous.response }
        : { status: 409, body: null };
    }
    const store = testStoreCollection(collectionName);
    store.set(entityData.id, entityData);
    testStore.audit.push(auditRecord);
    testStore.idempotency.set(recordId, { requestHash, response, expiresAt });
    return { status: 201, body: response };
  }

  const db = adminDb();
  const recordRef = db.doc(`users/${grant.userId}/assistant_idempotency/${identity}`);
  const entityRef = db.doc(`users/${grant.userId}/${collectionName}/${entityData.id}`);
  const auditRef = db.collection(`users/${grant.userId}/assistant_audit`).doc();
  return db.runTransaction(async (transaction) => {
    const previous = await transaction.get(recordRef);
    const record = previous.data();
    if (record && record.expiresAt > Date.now()) {
      return record.requestHash === requestHash
        ? { status: 201, body: record.response }
        : { status: 409, body: null };
    }
    transaction.create(entityRef, entityData);
    transaction.set(recordRef, { requestHash, response, expiresAt });
    transaction.create(auditRef, auditRecord);
    return { status: 201, body: response };
  });
}

export function resetIdempotencyCache() {
  // Kept as a test hook for callers that model a new function instance. Durable
  // idempotency records live in Firestore (or the isolated testStore).
  return;
}

/** Record safe audit log without leaking sensitive notes, diary or mental health content */
async function auditLog(
  grant: AssistantGrant,
  action: string,
  entityId: string,
  safeSummary?: string
) {
  const record = {
    grantId: grant.id,
    userId: grant.userId,
    action,
    entityId,
    safeSummary: grant.audience ? null : safeSummary || null,
    timestamp: new Date().toISOString(),
  };

  if (testStore.enabled) {
    testStore.audit.push(record);
    return;
  }

  try {
    await adminDb().collection(`users/${grant.userId}/assistant_audit`).add(record);
  } catch (err) {
    console.warn("[AgentAudit] Failed to record audit log", err);
  }
}

// -------------------------------------------------------------
// Database Access Helpers (Firestore / TestStore)
// -------------------------------------------------------------

async function getCollectionDocs(
  grant: AssistantGrant,
  collectionName: AgentCollection,
  opts?: { updatedAfter?: string | null },
): Promise<any[]> {
  const updatedAfter = opts?.updatedAfter || null;
  if (testStore.enabled) {
    const rows = Array.from(testStoreCollection(collectionName).values())
      .filter((item) => item.user_id === grant.userId)
      .filter((item) => !updatedAfter || String(item.updated_at || "") > updatedAfter);
    return rows.map((item) => shapeCollectionDoc(collectionName, item));
  }

  // With `updatedAfter`, the filter is pushed into the Firestore query itself
  // so a list call reads only the documents that changed. A full collection
  // scan on every list call burns the project's free daily read quota
  // (root cause of the 2026-12-02 quota exhaustion).
  const collection = adminDb().collection(`users/${grant.userId}/${collectionName}`);
  const query = updatedAfter ? collection.where("updated_at", ">", updatedAfter) : collection;
  const snapshot = await query.limit(1000).get();
  const rows = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
  return rows.map((item) => shapeCollectionDoc(collectionName, item));
}

/**
 * Parse the optional `updated_after` list filter. Returns a canonical ISO
 * string, or null when the parameter is absent or invalid — an invalid value
 * is ignored (full list) rather than failing the request, so existing
 * clients keep working unchanged.
 */
function parseUpdatedAfter(query: any): string | null {
  const raw = query?.updated_after;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

async function getDocById(grant: AssistantGrant, collectionName: AgentCollection, id: string): Promise<any | null> {
  if (testStore.enabled) {
    const item = testStoreCollection(collectionName).get(id);
    if (!item || item.user_id !== grant.userId) return null;
    return shapeCollectionDoc(collectionName, item);
  }

  const doc = await adminDb().doc(`users/${grant.userId}/${collectionName}/${id}`).get();
  if (!doc.exists) return null;
  const item = { id: doc.id, ...doc.data() };
  return shapeCollectionDoc(collectionName, item);
}

async function deleteDocById(grant: AssistantGrant, collectionName: AgentCollection, id: string): Promise<boolean> {
  if (testStore.enabled) {
    const store = testStoreCollection(collectionName);
    const existing = store.get(id);
    if (!existing || existing.user_id !== grant.userId) return false;
    store.delete(id);
    return true;
  }

  const ref = adminDb().doc(`users/${grant.userId}/${collectionName}/${id}`);
  const snapshot = await ref.get();
  if (!snapshot.exists) return false;
  await ref.delete();
  return true;
}

async function saveDoc(
  grant: AssistantGrant,
  collectionName: AgentCollection,
  id: string,
  data: any,
  isUpdate = false
): Promise<any> {
  if (testStore.enabled) {
    const store = testStoreCollection(collectionName);
    const existing = store.get(id);
    const finalDoc = isUpdate ? { ...existing, ...data, id, user_id: grant.userId } : { ...data, id, user_id: grant.userId };
    store.set(id, finalDoc);
    return shapeCollectionDoc(collectionName, finalDoc);
  }

  const ref = adminDb().doc(`users/${grant.userId}/${collectionName}/${id}`);
  if (isUpdate) {
    await ref.update(data);
    const updated = await ref.get();
    const result = { id, ...updated.data() };
    return shapeCollectionDoc(collectionName, result);
  } else {
    // New documents must carry the owning user so the app (and scoped reads)
    // can see them; never rewrite ownership on an update.
    const payload = { ...data };
    if (!payload.user_id) payload.user_id = grant.userId;
    await ref.set(payload);
    const result = { id, ...payload };
    return shapeCollectionDoc(collectionName, result);
  }
}

// -------------------------------------------------------------
// Pagination Helper
// -------------------------------------------------------------

function paginateList(items: any[], page = 1, pageSize = 50) {
  const p = Math.max(1, Number.isFinite(page) ? Math.floor(page) : 1);
  const ps = Math.min(100, Math.max(1, Number.isFinite(pageSize) ? Math.floor(pageSize) : 50));
  const total = items.length;
  const start = (p - 1) * ps;
  const slice = items.slice(start, start + ps);
  const hasMore = start + ps < total;
  const nextCursor = hasMore ? String(p + 1) : null;

  return {
    data: slice,
    pagination: {
      page: p,
      page_size: ps,
      total,
      has_more: hasMore,
      next_cursor: nextCursor,
    },
  };
}

// -------------------------------------------------------------
// Tasks Handlers
// -------------------------------------------------------------

const VALID_OWNER_SCOPES = new Set(["all", "me", "human", "unassigned", "me_or_unassigned", "bots", "bot"]);

function resolveTaskOwner(
  task: any,
  contactsById: Map<string, any>,
): { owner_type: "unassigned" | "human" | "bot"; assignee_name: string; assignee_bot_id: string | null } {
  const aid = typeof task?.assignee_contact_id === "string" && task.assignee_contact_id.trim()
    ? task.assignee_contact_id.trim()
    : null;
  if (!aid) {
    return { owner_type: "unassigned", assignee_name: "بدون مسئول", assignee_bot_id: null };
  }
  const contact = contactsById.get(aid);
  if (contact && (contact.kind === "bot" || Boolean(contact.bot_id))) {
    return {
      owner_type: "bot",
      assignee_name: String(contact.bot_name || contact.display_name || contact.name || aid),
      assignee_bot_id: typeof contact.bot_id === "string" && contact.bot_id.trim() ? contact.bot_id.trim() : null,
    };
  }
  return {
    owner_type: "human",
    assignee_name: String(contact?.display_name || contact?.name || (aid === "contact_human_me" ? "خودم" : aid)),
    assignee_bot_id: null,
  };
}

function matchesOwnerScope(ownerType: "unassigned" | "human" | "bot", scope: string): boolean {
  if (!scope || scope === "all") return true;
  if (scope === "me" || scope === "human") return ownerType === "human";
  if (scope === "unassigned") return ownerType === "unassigned";
  if (scope === "me_or_unassigned") return ownerType === "human" || ownerType === "unassigned";
  if (scope === "bots" || scope === "bot") return ownerType === "bot";
  return true;
}

async function handleGetTasks(grant: AssistantGrant, query: any, req: any, res: any) {
  const liveProvider = typeof req?._getLiveBotTasks === "function" ? req._getLiveBotTasks : null;
  const live = liveProvider ? await liveProvider(grant.userId) : null;
  if (live && live.quotaExceeded) {
    return sendError(res, 429, "QUOTA_EXCEEDED", "Firestore daily quota exceeded; backing off automatically.");
  }
  const hasLive = Boolean(live && Array.isArray(live.tasks));
  const updatedAfter = parseUpdatedAfter(query);
  const [allTasks, allContacts] = await Promise.all([
    hasLive
      ? Promise.resolve(
          updatedAfter
            ? live.tasks.filter((t: any) => String(t?.updated_at || "") > updatedAfter)
            : live.tasks,
        )
      : getCollectionDocs(grant, "tasks", { updatedAfter }),
    hasLive && Array.isArray(live.contacts) ? Promise.resolve(live.contacts) : getCollectionDocs(grant, "contacts"),
  ]);
  const userTimeZone = query.time_zone === undefined ? undefined : normalizeTimeZone(query.time_zone);
  if (query.time_zone !== undefined && !userTimeZone) {
    return sendError(res, 400, "VALIDATION_ERROR", "Invalid IANA 'time_zone' query parameter.");
  }
  const ownerScope = typeof query.owner_scope === "string" ? query.owner_scope.trim().toLowerCase() : "";
  if (ownerScope && !VALID_OWNER_SCOPES.has(ownerScope)) {
    return sendError(
      res,
      400,
      "VALIDATION_ERROR",
      "Invalid 'owner_scope'. Expected one of: all, me, unassigned, me_or_unassigned, bots.",
    );
  }

  const contactsById = new Map<string, any>();
  for (const c of allContacts) {
    if (c?.id && !c._deleting) contactsById.set(c.id, c);
  }

  let filtered = allTasks
    .filter((t: any) => !t?._deleting)
    .map((t: any) => {
      const owner = resolveTaskOwner(t, contactsById);
      return {
        ...t,
        owner_type: owner.owner_type,
        assignee_name: owner.assignee_name,
        assignee_bot_id: owner.assignee_bot_id,
      };
    });

  if (ownerScope && ownerScope !== "all") {
    filtered = filtered.filter((t: any) => matchesOwnerScope(t.owner_type, ownerScope));
  }
  if (query.assignee_contact_id !== undefined && String(query.assignee_contact_id).trim() !== "") {
    const wantedAssignee = String(query.assignee_contact_id).trim();
    if (wantedAssignee === "none" || wantedAssignee === "unassigned") {
      filtered = filtered.filter((t: any) => !t.assignee_contact_id);
    } else {
      filtered = filtered.filter((t: any) => t.assignee_contact_id === wantedAssignee);
    }
  }

  if (query.status) {
    filtered = filtered.filter((t: any) => t.status === query.status);
  }
  if (query.priority) {
    const requestedPriority = normalizeTaskPriority(query.priority);
    filtered = filtered.filter((t: any) => normalizeTaskPriority(t.priority) === requestedPriority);
  }
  if (query.completed !== undefined) {
    const isCompleted = query.completed === "true" || query.completed === true;
    filtered = filtered.filter((t: any) => Boolean(t.completed) === isCompleted);
  }
  if (query.folder_id) {
    filtered = filtered.filter((t: any) => t.folder_id === query.folder_id);
  }
  if (query.due_date) {
    filtered = filtered.filter((t: any) => (taskDayOf(t, userTimeZone) || "").startsWith(query.due_date));
  }
  if (query.from_date) {
    filtered = filtered.filter((t: any) => { const day = taskDayOf(t, userTimeZone); return day !== null && day >= query.from_date; });
  }
  if (query.to_date) {
    filtered = filtered.filter((t: any) => { const day = taskDayOf(t, userTimeZone); return day !== null && day <= query.to_date; });
  }
  if (query.search) {
    const q = String(query.search).toLowerCase();
    filtered = filtered.filter(
      (t: any) =>
        (t.title && t.title.toLowerCase().includes(q)) ||
        (t.description && t.description.toLowerCase().includes(q))
    );
  }

  // Sort by created_at desc
  filtered.sort((a: any, b: any) => String(b.created_at || "").localeCompare(String(a.created_at || "")));

  const page = Number(query.page || 1);
  const pageSize = Number(query.page_size || 50);

  return sendJson(res, 200, paginateList(filtered, page, pageSize));
}

async function handleGetTask(grant: AssistantGrant, taskId: string, res: any) {
  const task = await getDocById(grant, "tasks", taskId);
  if (!task) {
    return sendError(res, 404, "NOT_FOUND", "Task not found.");
  }
  return sendJson(res, 200, { data: task });
}

async function handleCreateTask(grant: AssistantGrant, body: any, req: any, res: any) {
  if (typeof body?.title !== "string" || !body.title.trim()) {
    return sendError(res, 400, "VALIDATION_ERROR", "Task title is required.");
  }
  if (body.title.trim().length > 500) {
    return sendError(res, 400, "VALIDATION_ERROR", "Task title cannot exceed 500 characters.");
  }

  const idempotencyKey = getIdempotencyKey(req, body);
  if (idempotencyKey && idempotencyKey.length > 2048) {
    return sendError(res, 400, "VALIDATION_ERROR", "Idempotency key is too long.");
  }

  const now = new Date().toISOString();
  const id = `task_${Date.now()}_${randomBytes(8).toString("hex")}`;
  const completion = taskCompletionWrite(body, true);

  const taskData: any = {
    id,
    user_id: grant.userId,
    title: body.title.trim(),
    description: typeof body.description === "string" ? body.description.trim() : null,
    priority: normalizeTaskPriority(body.priority),
    ...completion,
    ...(normalizeTaskScheduleInput(body, body.schedule_timezone) || scheduleWrite(null)),
    ...(Object.prototype.hasOwnProperty.call(body, "deadline_date") ? { deadline_date: body.deadline_date } : {}),
    folder_id: body.folder_id || null,
    parent_id: typeof body.parent_id === "string" && body.parent_id.trim() ? body.parent_id.trim() : null,
    kanban_column_id: typeof body.kanban_column_id === "string" && body.kanban_column_id.trim() ? body.kanban_column_id.trim() : null,
    ...(typeof body.waiting_reason === "string" ? { waiting_reason: body.waiting_reason.trim() || null } : {}),
    ...(typeof body.position === "number" && Number.isFinite(body.position) ? { position: body.position } : {}),
    ...(typeof body.source_type === "string" && body.source_type.trim() ? { source_type: body.source_type.trim() } : {}),
    ...(typeof body.source_id === "string" && body.source_id.trim() ? { source_id: body.source_id.trim() } : {}),
    ...(typeof body.assignee_contact_id === "string" && body.assignee_contact_id.trim() ? { assignee_contact_id: body.assignee_contact_id.trim() } : {}),
    ...(Array.isArray(body.prerequisite_ids)
      ? {
          prerequisite_ids: Array.from(
            new Set(
              body.prerequisite_ids
                .filter((x: unknown) => typeof x === "string" && x.trim())
                .map((x: string) => x.trim()),
            ),
          ).slice(0, 50),
        }
      : {}),
    ...(body.bot_exec_mode === "auto" || body.bot_exec_mode === "manual" ? { bot_exec_mode: body.bot_exec_mode } : {}),
    ...(typeof body.bot_auto_complete === "boolean" ? { bot_auto_complete: body.bot_auto_complete } : {}),
    ...(body.bot_run_status === "idle" || body.bot_run_status === "queued" || body.bot_run_status === "running" || body.bot_run_status === "done" || body.bot_run_status === "error"
      ? { bot_run_status: body.bot_run_status }
      : {}),
    pinned: Boolean(body.pinned),
    recurrence: body.recurrence || "none",
    created_at: now,
    updated_at: now,
  };

  let initialContact: ReturnType<typeof contactView> | null = null;
  if (typeof taskData.assignee_contact_id === "string" && taskData.assignee_contact_id) {
    const contactDoc = await getDocById(grant, "contacts", taskData.assignee_contact_id);
    if (!contactDoc || contactDoc._deleting) {
      return sendError(res, 404, "NOT_FOUND", "Assigned contact not found.");
    }
    initialContact = contactView(contactDoc);
    if (initialContact.kind === "bot") {
      if (taskData.bot_exec_mode === undefined) taskData.bot_exec_mode = initialContact.auto_execute ? "auto" : "manual";
      if (taskData.bot_auto_complete === undefined) taskData.bot_auto_complete = initialContact.auto_complete;
      if (taskData.bot_run_status === undefined) taskData.bot_run_status = "idle";
    }
  }

  const attachInitialContact = async (createdTaskId: string) => {
    if (typeof taskData.assignee_contact_id === "string" && taskData.assignee_contact_id) {
      const linkId = `${createdTaskId}__${taskData.assignee_contact_id}`;
      await saveDoc(grant, "task_contacts", linkId, {
        id: linkId,
        user_id: grant.userId,
        userId: grant.userId,
        task_id: createdTaskId,
        contact_id: taskData.assignee_contact_id,
        role: "assignee",
        created_at: now,
      }, false);
      if (initialContact && body.sync_tag !== false) {
        await syncBotTagForTask(grant, createdTaskId, initialContact);
      }
    }
  };

  if (idempotencyKey) {
    const response = {
      data: stripRemovedTaskTimeFields(taskData),
      meta: { action: "created", timestamp: taskData.created_at },
    };
    const result = await createEntityIdempotently(
      grant, idempotencyKey, "task_create", body, "tasks", taskData, response, "tasks:create", taskData.title,
    );
    if (result.status === 409) return sendError(res, 409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different task input.");
    if (result.status === 201 && result.body?.data?.id) await attachInitialContact(result.body.data.id);
    return sendJson(res, result.status, result.body);
  }

  const created = await saveDoc(grant, "tasks", id, taskData, false);
  await attachInitialContact(id);
  await auditLog(grant, "tasks:create", id, taskData.title);

  const responseBody = {
    data: created,
    meta: {
      action: "created",
      timestamp: now,
    },
  };

  return sendJson(res, 201, responseBody);
}

async function handlePatchTask(grant: AssistantGrant, taskId: string, body: any, res: any) {
  validateTaskInput(body);
  const existing = await getDocById(grant, "tasks", taskId);
  if (!existing) {
    return sendError(res, 404, "NOT_FOUND", "Task not found.");
  }

  if ((body.completed === true || body.status === "done") &&
    (existing.recurrence && existing.recurrence !== "none" || existing.source_type === "leitner" || existing.source_type === "leitner_folder")) {
    return sendError(res, 409, "APP_ACTION_REQUIRED", "Complete recurring or study workflows in Arshiam.");
  }

  const allowedUpdates = [
    "title",
    "description",
    "priority",
    "status",
    "completed",
    "folder_id",
    "parent_id",
    "kanban_column_id",
    "waiting_reason",
    "position",
    "pinned",
    "recurrence",
    "deadline_date",
    "assignee_contact_id",
    "prerequisite_ids",
    "bot_exec_mode",
    "bot_auto_complete",
    "bot_run_status",
    "bot_last_run_at",
    "bot_last_run_id",
    "bot_last_summary",
    "bot_last_error",
    "bot_thread_id",
  ];

  const patch: Record<string, any> = {};
  for (const field of allowedUpdates) {
    if (body[field] !== undefined) {
      patch[field] = body[field];
    }
  }
  if (patch.prerequisite_ids !== undefined) {
    if (patch.prerequisite_ids === null) {
      patch.prerequisite_ids = [];
    } else if (Array.isArray(patch.prerequisite_ids)) {
      patch.prerequisite_ids = Array.from(
        new Set(
          patch.prerequisite_ids
            .filter((x: unknown) => typeof x === "string" && x.trim() && x.trim() !== taskId)
            .map((x: string) => x.trim()),
        ),
      ).slice(0, 50);
    } else {
      return sendError(res, 400, "VALIDATION_ERROR", "'prerequisite_ids' must be an array of task IDs.");
    }
  }
  if (patch.bot_exec_mode !== undefined && patch.bot_exec_mode !== null && patch.bot_exec_mode !== "auto" && patch.bot_exec_mode !== "manual") {
    return sendError(res, 400, "VALIDATION_ERROR", "'bot_exec_mode' must be 'auto', 'manual', or null.");
  }
  if (patch.bot_auto_complete !== undefined && patch.bot_auto_complete !== null && typeof patch.bot_auto_complete !== "boolean") {
    return sendError(res, 400, "VALIDATION_ERROR", "'bot_auto_complete' must be a boolean or null.");
  }
  if (
    patch.bot_run_status !== undefined &&
    patch.bot_run_status !== null &&
    !["idle", "queued", "running", "done", "error"].includes(String(patch.bot_run_status))
  ) {
    return sendError(res, 400, "VALIDATION_ERROR", "Invalid 'bot_run_status'.");
  }
  if (typeof patch.bot_last_summary === "string" && patch.bot_last_summary.length > 2000) {
    patch.bot_last_summary = patch.bot_last_summary.slice(0, 2000);
  }
  if (typeof patch.bot_last_error === "string" && patch.bot_last_error.length > 1000) {
    patch.bot_last_error = patch.bot_last_error.slice(0, 1000);
  }
  if (body.priority !== undefined) patch.priority = normalizeTaskPriority(body.priority);
  // One schedule: a new day/instant replaces any earlier schedule (legacy `due_date` accepted).
  const schedule = normalizeTaskScheduleInput(body, existing.schedule_timezone);
  if (schedule) Object.assign(patch, schedule);

  if (typeof patch.title === "string") {
    patch.title = patch.title.trim();
    if (!patch.title) {
      return sendError(res, 400, "VALIDATION_ERROR", "Task title cannot be empty.");
    }
  }

  Object.assign(patch, taskCompletionWrite(body));

  // If a bot-assigned task is reopened, resumed from waiting, or rescheduled without an explicit bot_run_status, reset to idle so it can run again.
  const isExistingBotTask = Boolean(existing.bot_exec_mode || existing.bot_run_status);
  if (body.bot_run_status === undefined && isExistingBotTask) {
    const reopened = Boolean(existing.completed) && patch.completed === false;
    const resumedFromWaiting = existing.status === "waiting" && patch.status === "todo" && (existing.bot_run_status === "done" || existing.bot_run_status === "error");
    const rescheduled = Boolean(schedule) && !patch.completed && !existing.completed && (existing.bot_run_status === "done" || existing.bot_run_status === "error");
    if (reopened || resumedFromWaiting || rescheduled) {
      patch.bot_run_status = "idle";
      patch.bot_last_error = null;
      if ((reopened || resumedFromWaiting) && body.waiting_reason === undefined) {
        patch.waiting_reason = null;
      }
    }
  }

  // Synchronize task_contacts + bot defaults + synced bot tag if assignee_contact_id changed via PATCH
  const assigneeChanged = patch.assignee_contact_id !== undefined && patch.assignee_contact_id !== (existing.assignee_contact_id ?? null);
  let patchedContact: ReturnType<typeof contactView> | null = null;
  if (assigneeChanged) {
    if (typeof patch.assignee_contact_id === "string" && patch.assignee_contact_id.trim()) {
      const cid = patch.assignee_contact_id.trim();
      const contactDoc = await getDocById(grant, "contacts", cid);
      if (!contactDoc || contactDoc._deleting) {
        return sendError(res, 404, "NOT_FOUND", "Assigned contact not found.");
      }
      patchedContact = contactView(contactDoc);
      patch.assignee_contact_id = cid;
      if (patchedContact.kind === "bot") {
        if (patch.bot_exec_mode === undefined) patch.bot_exec_mode = existing.bot_exec_mode || (patchedContact.auto_execute ? "auto" : "manual");
        if (patch.bot_auto_complete === undefined) patch.bot_auto_complete = typeof existing.bot_auto_complete === "boolean" ? existing.bot_auto_complete : patchedContact.auto_complete;
        if (body.bot_run_status === undefined) {
          patch.bot_run_status = "idle";
          patch.bot_last_error = null;
        }
      } else {
        patch.bot_exec_mode = null;
        patch.bot_auto_complete = null;
        patch.bot_run_status = null;
      }
    } else {
      patch.assignee_contact_id = null;
      patch.bot_exec_mode = null;
      patch.bot_auto_complete = null;
      patch.bot_run_status = null;
    }
  }

  if (Object.keys(patch).length === 0) {
    return sendError(res, 400, "VALIDATION_ERROR", "No valid editable fields provided.");
  }

  const now = new Date().toISOString();
  patch.updated_at = now;

  const updated = await saveDoc(grant, "tasks", taskId, patch, true);
  if (assigneeChanged) {
    const oldLinks = (await getCollectionDocs(grant, "task_contacts")).filter((tc) => tc.task_id === taskId);
    const linkOps: Promise<unknown>[] = oldLinks.map((l) => deleteDocById(grant, "task_contacts", l.id));
    if (patchedContact) {
      const linkId = `${taskId}__${patchedContact.id}`;
      linkOps.push(saveDoc(grant, "task_contacts", linkId, {
        id: linkId,
        user_id: grant.userId,
        userId: grant.userId,
        task_id: taskId,
        contact_id: patchedContact.id,
        role: "assignee",
        created_at: now,
      }, false));
    }
    if (linkOps.length > 0) await Promise.all(linkOps);
    if (body.sync_tag !== false) await syncBotTagForTask(grant, taskId, patchedContact);
  }
  await auditLog(grant, "tasks:update", taskId, patch.title || existing.title);

  return sendJson(res, 200, {
    data: updated,
    meta: {
      action: "updated",
      timestamp: now,
    },
  });
}

async function handleCompleteTask(grant: AssistantGrant, taskId: string, res: any) {
  const existing = await getDocById(grant, "tasks", taskId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Task not found.");

  if (existing.recurrence && existing.recurrence !== "none" || existing.source_type === "leitner" || existing.source_type === "leitner_folder" || existing.study_kind || existing.leitner_card_ids?.length || existing.is_study_task) {
    return sendError(res, 409, "APP_ACTION_REQUIRED", "Complete recurring or study tasks in Arshiam to preserve their workflow.");
  }
  if (!testStore.enabled) {
    const outcomes = await adminDb().collection(`users/${grant.userId}/task_outcomes`).where("task_id", "==", taskId).limit(1).get();
    if (!outcomes.empty) return sendError(res, 409, "APP_ACTION_REQUIRED", "Choose the task outcome in Arshiam before completing it.");
  }
  if (existing.completed) return sendJson(res, 200, { data: existing, meta: { action: "already_completed" } });

  const now = new Date().toISOString();
  const patch = {
    completed: true,
    status: "done",
    completed_at: now,
    updated_at: now,
  };

  const updated = await saveDoc(grant, "tasks", taskId, patch, true);
  await auditLog(grant, "tasks:complete", taskId, existing.title);

  return sendJson(res, 200, {
    data: updated,
    meta: { action: "completed", timestamp: now },
  });
}

async function handleReopenTask(grant: AssistantGrant, taskId: string, res: any) {
  const existing = await getDocById(grant, "tasks", taskId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Task not found.");

  const now = new Date().toISOString();
  const isBotTask = Boolean(existing.bot_exec_mode || existing.bot_run_status);
  const patch: Record<string, any> = {
    completed: false,
    status: "todo",
    completed_at: null,
    waiting_reason: null,
    updated_at: now,
    ...(isBotTask ? { bot_run_status: "idle", bot_last_error: null } : {}),
  };

  const updated = await saveDoc(grant, "tasks", taskId, patch, true);
  await auditLog(grant, "tasks:reopen", taskId, existing.title);

  return sendJson(res, 200, {
    data: updated,
    meta: { action: "reopened", timestamp: now },
  });
}

// -------------------------------------------------------------
// Folders Handlers
// -------------------------------------------------------------

async function handleGetFolders(grant: AssistantGrant, query: any, res: any) {
  const updatedAfter = parseUpdatedAfter(query);
  if (updatedAfter) {
    // Incremental mode: only folders changed since the watermark. The tasks
    // fetch that powers `task_count` is skipped on purpose — it would read
    // the whole tasks collection and defeat the quota saving — so
    // `task_count` is null in this mode. Clients that need counts call
    // without `updated_after` and get the full enriched list, as before.
    const folders = await getCollectionDocs(grant, "folders", { updatedAfter });
    const enriched = folders.map((f) => ({ ...f, task_count: null as number | null }));
    enriched.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    const page = Number(query.page || 1);
    const pageSize = Number(query.page_size || 50);
    return sendJson(res, 200, paginateList(enriched, page, pageSize));
  }

  const [folders, tasks] = await Promise.all([
    getCollectionDocs(grant, "folders"),
    getCollectionDocs(grant, "tasks"),
  ]);

  const taskCounts: Record<string, number> = {};
  for (const t of tasks) {
    if (t.folder_id) {
      taskCounts[t.folder_id] = (taskCounts[t.folder_id] || 0) + 1;
    }
  }

  const enriched = folders.map((f) => ({
    ...f,
    task_count: taskCounts[f.id] || 0,
  }));

  enriched.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  const page = Number(query.page || 1);
  const pageSize = Number(query.page_size || 50);

  return sendJson(res, 200, paginateList(enriched, page, pageSize));
}

async function handleGetFolder(grant: AssistantGrant, folderId: string, res: any) {
  const folder = await getDocById(grant, "folders", folderId);
  if (!folder) return sendError(res, 404, "NOT_FOUND", "Folder not found.");

  const tasks = await getCollectionDocs(grant, "tasks");
  const folderTasks = tasks.filter((t) => t.folder_id === folderId);

  return sendJson(res, 200, {
    data: {
      ...folder,
      task_count: folderTasks.length,
      tasks: folderTasks,
    },
  });
}

async function handleCreateFolder(grant: AssistantGrant, body: any, res: any) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) {
    return sendError(res, 400, "VALIDATION_ERROR", "Folder name is required.");
  }
  if (name.length > 100) {
    return sendError(res, 400, "VALIDATION_ERROR", "Folder name cannot exceed 100 characters.");
  }

  const id = `folder_${Date.now()}_${randomBytes(6).toString("hex")}`;
  const now = new Date().toISOString();
  const folderData = {
    id,
    user_id: grant.userId,
    name,
    parent_id: body.parent_id || null,
    color: body.color || "blue",
    position: typeof body.position === "number" ? body.position : 0,
    created_at: now,
    updated_at: now,
  };

  const created = await saveDoc(grant, "folders", id, folderData, false);
  await auditLog(grant, "folders:create", id, name);

  return sendJson(res, 201, {
    data: created,
    meta: { action: "created", timestamp: now },
  });
}

async function handlePatchFolder(grant: AssistantGrant, folderId: string, body: any, res: any) {
  const existing = await getDocById(grant, "folders", folderId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Folder not found.");

  const patch: Record<string, any> = {};
  if (typeof body.name === "string") {
    const name = body.name.trim();
    if (!name) return sendError(res, 400, "VALIDATION_ERROR", "Folder name cannot be empty.");
    patch.name = name;
  }
  if (body.color !== undefined) patch.color = body.color;
  if (body.parent_id !== undefined) patch.parent_id = body.parent_id || null;
  if (typeof body.position === "number") patch.position = body.position;

  if (Object.keys(patch).length === 0) {
    return sendError(res, 400, "VALIDATION_ERROR", "No editable fields supplied.");
  }

  const now = new Date().toISOString();
  patch.updated_at = now;

  const updated = await saveDoc(grant, "folders", folderId, patch, true);
  await auditLog(grant, "folders:update", folderId, patch.name || existing.name);

  return sendJson(res, 200, {
    data: updated,
    meta: { action: "updated", timestamp: now },
  });
}

// -------------------------------------------------------------
// Memories & Notes Handlers (خاطرات و یادداشت‌ها)
// -------------------------------------------------------------

async function handleGetMemories(grant: AssistantGrant, query: any, res: any) {
  const allNotes = await getCollectionDocs(grant, "notes");

  let filtered = allNotes;

  if (query.kind === "diary") {
    filtered = filtered.filter((n) => n.kind === "diary");
  } else if (query.kind === "note") {
    filtered = filtered.filter((n) => n.kind !== "diary");
  }

  if (query.date) {
    filtered = filtered.filter((n) => n.diary_date === query.date || n.created_at?.startsWith(query.date));
  }
  if (query.folder_id) {
    filtered = filtered.filter((n) => n.folder_id === query.folder_id);
  }
  if (query.task_id) {
    filtered = filtered.filter((n) => n.task_id === query.task_id);
  }
  if (query.search) {
    const q = String(query.search).toLowerCase();
    filtered = filtered.filter(
      (n) =>
        (n.title && n.title.toLowerCase().includes(q)) ||
        (n.content && n.content.toLowerCase().includes(q))
    );
  }

  filtered.sort((a, b) => String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")));

  const page = Number(query.page || 1);
  const pageSize = Number(query.page_size || 50);

  return sendJson(res, 200, paginateList(filtered, page, pageSize));
}

async function handleGetMemory(grant: AssistantGrant, memoryId: string, res: any) {
  const memory = await getDocById(grant, "notes", memoryId);
  if (!memory) return sendError(res, 404, "NOT_FOUND", "Memory or note not found.");
  return sendJson(res, 200, { data: memory });
}

async function handleCreateMemory(grant: AssistantGrant, body: any, req: any, res: any) {
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  const content = typeof body?.content === "string" ? body.content.trim() : "";

  if (!title && !content) {
    return sendError(res, 400, "VALIDATION_ERROR", "Either title or content must be provided.");
  }

  const idempotencyKey = getIdempotencyKey(req, body);
  if (idempotencyKey && idempotencyKey.length > 2048) {
    return sendError(res, 400, "VALIDATION_ERROR", "Idempotency key is too long.");
  }

  const id = `note_${Date.now()}_${randomBytes(6).toString("hex")}`;
  const now = new Date().toISOString();
  const isDiary = body.kind === "diary";

  const noteData: any = {
    id,
    user_id: grant.userId,
    title,
    content,
    kind: isDiary ? "diary" : "note",
    pinned: Boolean(body.pinned),
    task_id: body.task_id || null,
    folder_id: body.folder_id || null,
    created_at: now,
    updated_at: now,
  };

  if (isDiary) {
    noteData.diary_date = body.diary_date || now.slice(0, 10);
    noteData.diary_mood = body.diary_mood || null;
    noteData.diary_background = body.diary_background || "paper";
  }

  const responseBody = {
    data: noteData,
    meta: { action: "created", timestamp: now },
  };

  if (idempotencyKey) {
    const result = await createEntityIdempotently(
      grant,
      idempotencyKey,
      "memory_create",
      body,
      "notes",
      noteData,
      responseBody,
      isDiary ? "memories:create_diary" : "memories:create_note",
      title || "Diary Entry",
    );
    if (result.status === 409) return sendError(res, 409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different memory input.");
    return sendJson(res, result.status, result.body);
  }

  const created = await saveDoc(grant, "notes", id, noteData, false);
  // Audit log safely without storing private reflection content
  await auditLog(grant, isDiary ? "memories:create_diary" : "memories:create_note", id, title || "Diary Entry");
  return sendJson(res, 201, { ...responseBody, data: created });
}

async function handlePatchMemory(grant: AssistantGrant, memoryId: string, body: any, res: any) {
  const existing = await getDocById(grant, "notes", memoryId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Memory or note not found.");

  const patch: Record<string, any> = {};
  if (body.title !== undefined) patch.title = String(body.title).trim();
  if (body.content !== undefined) patch.content = String(body.content).trim();
  if (body.pinned !== undefined) patch.pinned = Boolean(body.pinned);
  if (body.task_id !== undefined) patch.task_id = body.task_id || null;
  if (body.folder_id !== undefined) patch.folder_id = body.folder_id || null;
  if (body.diary_date !== undefined) patch.diary_date = body.diary_date;
  if (body.diary_mood !== undefined) patch.diary_mood = body.diary_mood;

  if (Object.keys(patch).length === 0) {
    return sendError(res, 400, "VALIDATION_ERROR", "No editable fields supplied.");
  }

  const now = new Date().toISOString();
  patch.updated_at = now;

  const updated = await saveDoc(grant, "notes", memoryId, patch, true);
  await auditLog(grant, "memories:update", memoryId, patch.title || existing.title || "Note");

  return sendJson(res, 200, {
    data: updated,
    meta: { action: "updated", timestamp: now },
  });
}

// -------------------------------------------------------------
// Schedule & Calendar Handlers (برنامه‌ریزی و تقویم)
// -------------------------------------------------------------

/** A task with an explicit time (not a whole day) inside [start, end). */
function isTimedAt(t: any, start: string, end: string): boolean {
  const v = taskDateOf(t);
  if (!v || /^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const at = Date.parse(v);
  if (Number.isNaN(at)) return false;
  const a = Date.parse(start);
  const b = Date.parse(end || start);
  return at >= a && (b > a ? at < b : at === a);
}

async function handleGetSchedule(grant: AssistantGrant, type: "day" | "week" | "month", query: any, res: any) {
  const tasks = await getCollectionDocs(grant, "tasks");
  const zone = normalizeTimeZone(query.timezone || query.schedule_timezone || "UTC");
  if (!zone) return sendError(res, 400, "VALIDATION_ERROR", "An IANA timezone is required.");
  const date = query.date || localDayOf(new Date(), zone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return sendError(res, 400, "VALIDATION_ERROR", "Provide a valid local date.");
  const baseDate = new Date(`${date}T00:00:00Z`);

  let startTime: number;
  let endTime: number;

  if (type === "day") {
    const d = new Date(baseDate);
    d.setUTCHours(0, 0, 0, 0);
    startTime = d.getTime();
    d.setUTCHours(23, 59, 59, 999);
    endTime = d.getTime();
  } else if (type === "week") {
    const d = new Date(baseDate);
    const weekStart = query.week_starts_on === undefined ? 0 : Number(query.week_starts_on);
    if (!Number.isInteger(weekStart) || weekStart < 0 || weekStart > 6) return sendError(res, 400, "VALIDATION_ERROR", "week_starts_on must be 0..6.");
    const dayOfWeek = (d.getUTCDay() - weekStart + 7) % 7;
    d.setUTCDate(d.getUTCDate() - dayOfWeek);
    d.setUTCHours(0, 0, 0, 0);
    startTime = d.getTime();
    d.setUTCDate(d.getUTCDate() + 6);
    d.setUTCHours(23, 59, 59, 999);
    endTime = d.getTime();
  } else {
    // month
    const year = baseDate.getUTCFullYear();
    const month = baseDate.getUTCMonth();
    startTime = Date.UTC(year, month, 1, 0, 0, 0);
    endTime = Date.UTC(year, month + 1, 0, 23, 59, 59, 999);
  }

  const matching = tasks.filter((t) => {
    const start = new Date(startTime).toISOString().slice(0, 10), end = new Date(endTime).toISOString().slice(0, 10);
    const day = taskDayOf(t, zone);
    if (day) return day >= start && day <= end;
    // Period commitments belong in week/month views, not automatically Today.
    return type !== "day" && t.planning_start && t.planning_end && t.planning_start <= end && t.planning_end >= start;
  });

  matching.sort((a, b) => {
    const timeA = Date.parse(taskDateOf(a) || "") || 0;
    const timeB = Date.parse(taskDateOf(b) || "") || 0;
    return timeA - timeB;
  });

  return sendJson(res, 200, {
    data: matching,
    meta: {
      type,
      start: new Date(startTime).toISOString(),
      end: new Date(endTime).toISOString(),
      count: matching.length,
      timezone: zone,
      start_date: new Date(startTime).toISOString().slice(0, 10),
      end_date: new Date(endTime).toISOString().slice(0, 10),
    },
  });
}

async function handleGetCalendarEvents(grant: AssistantGrant, query: any, res: any) {
  const startStr = query.start;
  const endStr = query.end;

  if (!startStr || !endStr) {
    return sendError(res, 400, "VALIDATION_ERROR", "Query parameters 'start' and 'end' in ISO 8601 are required.");
  }

  const startTime = Date.parse(startStr);
  const endTime = Date.parse(endStr);
  if (isNaN(startTime) || isNaN(endTime) || startTime > endTime) {
    return sendError(res, 400, "VALIDATION_ERROR", "Invalid start or end date range.");
  }

  const tasks = await getCollectionDocs(grant, "tasks");
  const events = tasks.filter((t) => {
    const eventStart = taskDateOf(t) ? Date.parse(taskDateOf(t)!) : null;
    const eventEnd = eventStart;

    if (!eventStart) return false;
    return (eventStart >= startTime && eventStart <= endTime) || (eventEnd && eventEnd >= startTime && eventEnd <= endTime);
  });

  events.sort((a, b) => {
    const timeA = Date.parse(taskDateOf(a) || "") || 0;
    const timeB = Date.parse(taskDateOf(b) || "") || 0;
    return timeA - timeB;
  });

  return sendJson(res, 200, {
    data: events,
    meta: {
      start: new Date(startTime).toISOString(),
      end: new Date(endTime).toISOString(),
      count: events.length,
    },
  });
}

async function handleCreateCalendarEvent(grant: AssistantGrant, body: any, req: any, res: any) {
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  const startAt = typeof body?.start_at === "string" ? body.start_at : null;
  const endAt = typeof body?.end_at === "string" ? body.end_at : null;

  if (!title) return sendError(res, 400, "VALIDATION_ERROR", "Event title is required.");
  if (!startAt || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(startAt) || isNaN(Date.parse(startAt))) {
    return sendError(res, 400, "VALIDATION_ERROR", "Valid 'start_at' timestamp in ISO 8601 is required.");
  }
  if (endAt && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(endAt) || isNaN(Date.parse(endAt)) || Date.parse(endAt) <= Date.parse(startAt))) {
    return sendError(res, 400, "VALIDATION_ERROR", "Optional 'end_at' must be a valid instant after 'start_at'.");
  }

  const idempotencyKey = getIdempotencyKey(req, body);
  if (idempotencyKey && idempotencyKey.length > 2048) {
    return sendError(res, 400, "VALIDATION_ERROR", "Idempotency key is too long.");
  }
  if (idempotencyKey) {
    const previous = await findIdempotentResult(grant, idempotencyKey, "calendar_create", body);
    if (previous?.status === 409) return sendError(res, 409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different calendar input.");
    if (previous) return sendJson(res, previous.status, previous.body);
  }

  // `end_at` is an optional, request-only conflict interval. With no explicit end,
  // this API checks only for another task at the same instant; nothing is stored.
  const effectiveEndAt = endAt || startAt;

  // Conflict detection
  const checkConflict = body.check_conflict !== false;
  if (checkConflict) {
    const tasks = await getCollectionDocs(grant, "tasks");
    const conflicting = tasks.filter((t) => isTimedAt(t, startAt, effectiveEndAt));

    if (conflicting.length > 0 && !body.force) {
      return sendJson(res, 409, {
        error: {
          code: "TIME_CONFLICT",
          message: "An overlapping event or task exists in this time interval.",
          details: {
            conflicting_events: conflicting.map((c) => ({
              id: c.id,
              title: c.title,
              work_date: taskDateOf(c),
            })),
          },
        },
      });
    }
  }

  const id = `event_${Date.now()}_${randomBytes(6).toString("hex")}`;
  const now = new Date().toISOString();

  const eventData: any = {
    id,
    user_id: grant.userId,
    title,
    description: body.description || null,
    // One schedule: the event is a task at an explicit time (no time block / end time is stored).
    ...normalizeTaskScheduleInput({ work_date: startAt, schedule_timezone: body.schedule_timezone })!,
    completed: false,
    status: "todo",
    priority: normalizeTaskPriority(body.priority),
    folder_id: body.folder_id || null,
    created_at: now,
    updated_at: now,
  };

  const responseBody = {
    data: eventData,
    meta: { action: "created", timestamp: now },
  };

  if (idempotencyKey) {
    const result = await createEntityIdempotently(
      grant,
      idempotencyKey,
      "calendar_create",
      body,
      "tasks",
      eventData,
      responseBody,
      "calendar:create_event",
      title,
    );
    if (result.status === 409) return sendError(res, 409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different calendar input.");
    return sendJson(res, result.status, result.body);
  }

  const created = await saveDoc(grant, "tasks", id, eventData, false);
  await auditLog(grant, "calendar:create_event", id, title);
  return sendJson(res, 201, { ...responseBody, data: created });
}

async function handlePatchCalendarEvent(grant: AssistantGrant, eventId: string, body: any, res: any) {
  const existing = await getDocById(grant, "tasks", eventId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Event not found.");

  const newAt = typeof body.work_date === "string" ? body.work_date : typeof body.start_at === "string" ? body.start_at : null;
  const startAt = newAt || taskDateOf(existing);
  const endAt = typeof body.end_at === "string" ? body.end_at : startAt;

  if (body.end_at !== undefined && (!newAt || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(body.end_at) || isNaN(Date.parse(body.end_at)) || Date.parse(body.end_at) <= Date.parse(startAt || ""))) {
    return sendError(res, 400, "VALIDATION_ERROR", "Optional 'end_at' requires a new start instant and must be later than it.");
  }

  if (newAt) {
    if (newAt && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(newAt) || isNaN(Date.parse(newAt)))) {
      return sendError(res, 400, "VALIDATION_ERROR", "Valid 'start_at' / 'work_date' in ISO 8601 is required.");
    }
    if (body.check_conflict !== false) {
      const tasks = await getCollectionDocs(grant, "tasks");
      const conflicting = tasks.filter((t) => t.id !== eventId && isTimedAt(t, startAt!, endAt!));

      if (conflicting.length > 0 && !body.force) {
        return sendJson(res, 409, {
          error: {
            code: "TIME_CONFLICT",
            message: "Time overlap detected with existing event.",
            details: {
              conflicting_events: conflicting.map((c) => ({
                id: c.id,
                title: c.title,
                work_date: taskDateOf(c),
              })),
            },
          },
        });
      }
    }
  }

  const patch: Record<string, any> = {};
  if (body.title !== undefined) {
    const trimmedTitle = String(body.title).trim();
    if (!trimmedTitle) return sendError(res, 400, "VALIDATION_ERROR", "Title cannot be empty.");
    patch.title = trimmedTitle;
  }
  if (body.description !== undefined) patch.description = body.description;
  if (newAt) Object.assign(patch, normalizeTaskScheduleInput({ work_date: newAt, schedule_timezone: body.schedule_timezone }, existing.schedule_timezone)!);
  else if (body.work_date === null) Object.assign(patch, scheduleWrite(null));
  if (body.status !== undefined) {
    const allowedStatuses = ["todo", "in_progress", "waiting", "done", "wont_do", "archived"];
    if (typeof body.status !== "string" || !allowedStatuses.includes(body.status)) {
      return sendError(res, 400, "VALIDATION_ERROR", "Invalid task status.");
    }
    patch.status = body.status;
  }
  if (body.completed !== undefined) {
    if (typeof body.completed === "boolean") {
      patch.completed = body.completed;
    } else if (body.completed === "true" || body.completed === "false") {
      patch.completed = body.completed === "true";
    } else {
      return sendError(res, 400, "VALIDATION_ERROR", "'completed' must be a boolean.");
    }
  }

  const now = new Date().toISOString();
  patch.updated_at = now;

  const updated = await saveDoc(grant, "tasks", eventId, patch, true);
  await auditLog(grant, "calendar:update_event", eventId, patch.title || existing.title);

  return sendJson(res, 200, {
    data: updated,
    meta: { action: "updated", timestamp: now },
  });
}

async function handleGetCalendarEvent(grant: AssistantGrant, eventId: string, res: any) {
  const existing = await getDocById(grant, "tasks", eventId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Event not found.");
  return sendJson(res, 200, { data: existing });
}

async function handleDeleteCalendarEvent(grant: AssistantGrant, eventId: string, res: any) {
  const existing = await getDocById(grant, "tasks", eventId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Event not found.");
  const [allTaskTags, allTaskContacts] = await Promise.all([
    getCollectionDocs(grant, "task_tags"),
    getCollectionDocs(grant, "task_contacts"),
  ]);
  await Promise.all([
    deleteDocById(grant, "tasks", eventId),
    ...allTaskTags.filter((tt) => tt.task_id === eventId).map((tt) => deleteDocById(grant, "task_tags", tt.id)),
    ...allTaskContacts.filter((tc) => tc.task_id === eventId).map((tc) => deleteDocById(grant, "task_contacts", tc.id)),
  ]);
  await auditLog(grant, "calendar:delete_event", eventId, existing.title);
  return sendJson(res, 200, { data: { id: eventId, deleted: true } });
}

// -------------------------------------------------------------
// Habits (عادت‌ها)
// -------------------------------------------------------------

/** ACT life domains accepted by Values & Goals. Mirrors `frontend/src/lib/valueDomains.ts`. */
const MIND_VALUE_DOMAINS = [
  "family",
  "intimate",
  "friendship",
  "career",
  "education",
  "leisure",
  "health",
  "spiritual",
  "citizenship",
  "self",
] as const;

const MIND_GOAL_HORIZONS = ["today", "week", "month", "quarter", "year"] as const;

/** A real calendar day in `YYYY-MM-DD` form (rejects 2026-02-30). */
function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function normalizeShortString(value: unknown, max: number, label: string): { ok: true; value: string | null } | { ok: false; message: string } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, message: `${label} must be a string.` };
  const trimmed = value.trim();
  if (trimmed.length > max) return { ok: false, message: `${label} cannot exceed ${max} characters.` };
  return { ok: true, value: trimmed || null };
}

/** `null` clears the score; otherwise an integer in [min, max]. */
function invalidBoundedInteger(value: unknown, min: number, max: number, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return `${label} must be an integer between ${min} and ${max}, or null.`;
  }
  return null;
}

function invalidCompletedDates(value: unknown): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return "'completed_dates' must be an array of dates.";
  if (value.length > 400) return "'completed_dates' cannot contain more than 400 dates.";
  for (const day of value) {
    if (!isCalendarDate(day)) return "'completed_dates' entries must be valid YYYY-MM-DD dates.";
  }
  return null;
}

/** `expected_revision` is the `updated_at` the client last read. */
function revisionConflict(existing: any, expected: unknown): boolean {
  if (expected === undefined || expected === null) return false;
  return typeof expected !== "string" || expected !== existing?.updated_at;
}

/** Response shape: never expose the owning `user_id`. */
function habitView(doc: any) {
  // The app stores completed days as `completedDates`; older documents and the
  // REST contract use `completed_dates`. Read either, return the contract key.
  const completedDates = Array.isArray(doc.completedDates)
    ? doc.completedDates
    : Array.isArray(doc.completed_dates)
      ? doc.completed_dates
      : [];
  return {
    id: doc.id,
    title: doc.title,
    frequency: doc.frequency ?? null,
    color: doc.color ?? null,
    streak: typeof doc.streak === "number" ? doc.streak : 0,
    completed_dates: completedDates,
    created_at: doc.created_at ?? null,
    updated_at: doc.updated_at ?? null,
  };
}

function validateHabitFields(body: any, { requireTitle }: { requireTitle: boolean }): { patch: Record<string, any> } | { error: string } {
  const patch: Record<string, any> = {};

  if (requireTitle || body?.title !== undefined) {
    if (typeof body?.title !== "string" || !body.title.trim()) {
      return { error: "Habit title is required." };
    }
    const title = body.title.trim();
    if (title.length > 500) return { error: "Habit title cannot exceed 500 characters." };
    patch.title = title;
  }

  const frequency = normalizeShortString(body?.frequency, 50, "'frequency'");
  if ("message" in frequency) return { error: frequency.message };
  if (body?.frequency !== undefined) patch.frequency = frequency.value;

  const color = normalizeShortString(body?.color, 30, "'color'");
  if ("message" in color) return { error: color.message };
  if (body?.color !== undefined) patch.color = color.value;

  if (body?.streak !== undefined) {
    const invalid = invalidBoundedInteger(body.streak, 0, 10000, "'streak'");
    if (invalid) return { error: invalid };
    patch.streak = body.streak === null ? 0 : body.streak;
  }

  const datesError = invalidCompletedDates(body?.completed_dates);
  if (datesError) return { error: datesError };
  if (body?.completed_dates !== undefined) patch.completed_dates = body.completed_dates;

  return { patch };
}

async function handleGetHabits(grant: AssistantGrant, query: any, res: any) {
  const habits = await getCollectionDocs(grant, "habits");
  habits.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
  return sendJson(res, 200, paginateList(habits.map(habitView), Number(query.page || 1), Number(query.page_size || 50)));
}

async function handleCreateHabit(grant: AssistantGrant, body: any, req: any, res: any) {
  const validated = validateHabitFields(body, { requireTitle: true });
  if ("error" in validated) return sendError(res, 400, "VALIDATION_ERROR", validated.error);

  const idempotencyKey = getIdempotencyKey(req, body);
  if (idempotencyKey && idempotencyKey.length > 2048) {
    return sendError(res, 400, "VALIDATION_ERROR", "Idempotency key is too long.");
  }

  const now = new Date().toISOString();
  const id = `habit_${Date.now()}_${randomBytes(6).toString("hex")}`;
  const habitData: any = {
    id,
    user_id: grant.userId,
    title: validated.patch.title,
    frequency: validated.patch.frequency ?? null,
    color: validated.patch.color ?? null,
    streak: validated.patch.streak ?? 0,
    completedDates: validated.patch.completed_dates ?? [],
    created_at: now,
    updated_at: now,
  };

  const responseBody = { data: habitView(habitData), meta: { action: "created", timestamp: now } };

  if (idempotencyKey) {
    const result = await createEntityIdempotently(
      grant, idempotencyKey, "habit_create", body, "habits", habitData, responseBody, "habits:create", habitData.title,
    );
    if (result.status === 409) return sendError(res, 409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different habit input.");
    return sendJson(res, result.status, result.body);
  }

  const created = await saveDoc(grant, "habits", id, habitData, false);
  await auditLog(grant, "habits:create", id, habitData.title);
  return sendJson(res, 201, { ...responseBody, data: habitView(created) });
}

async function handleGetHabit(grant: AssistantGrant, habitId: string, res: any) {
  const habit = await getDocById(grant, "habits", habitId);
  if (!habit) return sendError(res, 404, "NOT_FOUND", "Habit not found.");
  return sendJson(res, 200, { data: habitView(habit) });
}

async function handlePatchHabit(grant: AssistantGrant, habitId: string, body: any, res: any) {
  const existing = await getDocById(grant, "habits", habitId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Habit not found.");
  if (revisionConflict(existing, body?.expected_revision)) {
    return sendError(res, 409, "REVISION_CONFLICT", "The habit changed since it was read. Read it again before editing.");
  }

  const validated = validateHabitFields(body, { requireTitle: false });
  if ("error" in validated) return sendError(res, 400, "VALIDATION_ERROR", validated.error);
  if (Object.keys(validated.patch).length === 0) {
    return sendError(res, 400, "VALIDATION_ERROR", "No valid editable fields provided.");
  }

  const now = new Date().toISOString();
  const patch: Record<string, any> = { ...validated.patch, updated_at: now };
  if (validated.patch.completed_dates !== undefined) {
    // Write the key the app reads; keep a legacy snake_case key in sync instead
    // of leaving stale tick marks behind on pre-migration documents.
    const dates = validated.patch.completed_dates;
    delete patch.completed_dates;
    patch.completedDates = dates;
    if (Object.prototype.hasOwnProperty.call(existing, "completed_dates")) {
      patch.completed_dates = dates;
    }
  }
  const updated = await saveDoc(grant, "habits", habitId, patch, true);
  await auditLog(grant, "habits:update", habitId, updated.title);

  return sendJson(res, 200, { data: habitView(updated), meta: { action: "updated", timestamp: now } });
}

async function handleDeleteHabit(grant: AssistantGrant, habitId: string, res: any) {
  const existing = await getDocById(grant, "habits", habitId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Habit not found.");

  await deleteDocById(grant, "habits", habitId);
  await auditLog(grant, "habits:delete", habitId, existing.title);
  return sendJson(res, 200, { data: { id: habitId, deleted: true } });
}

function shiftCalendarDay(dateStr: string, deltaDays: number): string {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

/** Count consecutive completed days up to referenceDay (or referenceDay - 1 if referenceDay not ticked). */
function computeHabitStreak(dates: string[], referenceDay: string): number {
  const unique = new Set(dates.filter(isCalendarDate));
  if (unique.size === 0) return 0;
  let cursor = unique.has(referenceDay) ? referenceDay : shiftCalendarDay(referenceDay, -1);
  let streak = 0;
  while (unique.has(cursor) && streak < 10000) {
    streak += 1;
    cursor = shiftCalendarDay(cursor, -1);
  }
  return streak;
}

async function handleToggleHabitDay(grant: AssistantGrant, habitId: string, body: any, res: any) {
  const zone = normalizeTimeZone(body?.timezone || body?.schedule_timezone || "UTC");
  if (!zone) return sendError(res, 400, "VALIDATION_ERROR", "An IANA timezone is required.");
  const targetDate = typeof body?.date === "string" && body.date.trim()
    ? body.date.trim()
    : localDayOf(new Date(), zone);
  if (!isCalendarDate(targetDate)) {
    return sendError(res, 400, "VALIDATION_ERROR", "'date' must be a valid YYYY-MM-DD date.");
  }
  if (body?.completed !== undefined && typeof body.completed !== "boolean") {
    return sendError(res, 400, "VALIDATION_ERROR", "'completed' must be a boolean if provided.");
  }

  const computeNext = (doc: any) => {
    const existingDates: string[] = Array.isArray(doc.completedDates)
      ? doc.completedDates.filter(isCalendarDate)
      : Array.isArray(doc.completed_dates)
        ? doc.completed_dates.filter(isCalendarDate)
        : [];
    const dateSet = new Set(existingDates);
    const currentlyDone = dateSet.has(targetDate);
    const nextDone = typeof body?.completed === "boolean" ? body.completed : !currentlyDone;
    if (nextDone) dateSet.add(targetDate);
    else dateSet.delete(targetDate);
    const nextDates = Array.from(dateSet).sort().slice(-400);
    const todayInZone = localDayOf(new Date(), zone);
    const refDay = targetDate > todayInZone ? targetDate : todayInZone;
    const nextStreak = computeHabitStreak(nextDates, refDay);
    return { nextDone, nextDates, nextStreak };
  };

  const now = new Date().toISOString();

  if (!testStore.enabled) {
    const ref = adminDb().doc(`users/${grant.userId}/habits/${habitId}`);
    const outcome = await adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { status: "not_found" as const };
      const current = { id: snap.id, ...snap.data() };
      if (revisionConflict(current, body?.expected_revision)) return { status: "conflict" as const };
      const { nextDone, nextDates, nextStreak } = computeNext(current);
      const patch: Record<string, any> = {
        completedDates: nextDates,
        streak: nextStreak,
        updated_at: now,
      };
      if (Object.prototype.hasOwnProperty.call(current, "completed_dates")) {
        patch.completed_dates = nextDates;
      }
      tx.update(ref, patch);
      return {
        status: "ok" as const,
        completed: nextDone,
        doc: { ...current, ...patch },
      };
    });
    if (outcome.status === "not_found") return sendError(res, 404, "NOT_FOUND", "Habit not found.");
    if (outcome.status === "conflict") {
      return sendError(res, 409, "REVISION_CONFLICT", "The habit changed since it was read. Read it again before editing.");
    }
    await auditLog(grant, "habits:toggle_day", habitId, `${outcome.doc.title} (${targetDate}:${outcome.completed})`);
    return sendJson(res, 200, {
      data: habitView(outcome.doc),
      meta: { action: outcome.completed ? "checked" : "unchecked", date: targetDate, completed: outcome.completed, timestamp: now },
    });
  }

  const existing = await getDocById(grant, "habits", habitId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Habit not found.");
  if (revisionConflict(existing, body?.expected_revision)) {
    return sendError(res, 409, "REVISION_CONFLICT", "The habit changed since it was read. Read it again before editing.");
  }
  const { nextDone, nextDates, nextStreak } = computeNext(existing);
  const patch: Record<string, any> = {
    completedDates: nextDates,
    streak: nextStreak,
    updated_at: now,
  };
  if (Object.prototype.hasOwnProperty.call(existing, "completed_dates")) {
    patch.completed_dates = nextDates;
  }
  const updated = await saveDoc(grant, "habits", habitId, patch, true);
  await auditLog(grant, "habits:toggle_day", habitId, `${updated.title} (${targetDate}:${nextDone})`);
  return sendJson(res, 200, {
    data: habitView(updated),
    meta: { action: nextDone ? "checked" : "unchecked", date: targetDate, completed: nextDone, timestamp: now },
  });
}

// -------------------------------------------------------------
// Focus / Pomodoro sessions (جلسات تمرکز و پومودورو)
// -------------------------------------------------------------

function focusSessionView(doc: any) {
  return {
    id: doc.id,
    task_id: doc.task_id ?? null,
    duration_minutes: typeof doc.duration_minutes === "number" ? doc.duration_minutes : 0,
    completed: doc.completed !== false,
    started_at: doc.started_at ?? null,
    ended_at: doc.ended_at ?? null,
  };
}

async function handleGetFocusSessions(grant: AssistantGrant, query: any, res: any) {
  const zone = normalizeTimeZone(query.timezone || query.schedule_timezone || "UTC");
  if (!zone) return sendError(res, 400, "VALIDATION_ERROR", "An IANA timezone is required.");
  const days = query.days !== undefined ? Number(query.days) : 7;
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    return sendError(res, 400, "VALIDATION_ERROR", "'days' must be an integer between 1 and 90.");
  }

  const today = localDayOf(new Date(), zone);
  const startDay = shiftCalendarDay(today, -(days - 1));
  const sessions = await getCollectionDocs(grant, "pomodoro_sessions");

  const inRange = sessions.filter((s) => {
    const rawEnd = typeof s.ended_at === "string" ? s.ended_at : typeof s.started_at === "string" ? s.started_at : null;
    if (!rawEnd || Number.isNaN(Date.parse(rawEnd))) return false;
    const day = localDayOf(new Date(rawEnd), zone);
    return day >= startDay && day <= today;
  });

  inRange.sort((a, b) => String(b.ended_at || b.started_at || "").localeCompare(String(a.ended_at || a.started_at || "")));

  let todayMinutes = 0;
  let todayCount = 0;
  let totalMinutes = 0;
  for (const s of inRange) {
    const mins = typeof s.duration_minutes === "number" && Number.isFinite(s.duration_minutes) && s.duration_minutes > 0 ? s.duration_minutes : 0;
    totalMinutes += mins;
    const rawEnd = typeof s.ended_at === "string" ? s.ended_at : s.started_at;
    if (rawEnd && localDayOf(new Date(rawEnd), zone) === today) {
      todayMinutes += mins;
      todayCount += 1;
    }
  }

  const paged = paginateList(inRange.map(focusSessionView), Number(query.page || 1), Number(query.page_size || 50));
  return sendJson(res, 200, {
    ...paged,
    summary: {
      date: today,
      timezone: zone,
      days,
      today_minutes: Math.round(todayMinutes * 100) / 100,
      today_sessions: todayCount,
      period_minutes: Math.round(totalMinutes * 100) / 100,
      period_sessions: inRange.length,
    },
  });
}

async function handleCreateFocusSession(grant: AssistantGrant, body: any, req: any, res: any) {
  const duration = body?.duration_minutes;
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0 || duration > 360) {
    return sendError(res, 400, "VALIDATION_ERROR", "'duration_minutes' must be a number between 0.5 and 360.");
  }
  if (body?.task_id !== undefined && body.task_id !== null && typeof body.task_id !== "string") {
    return sendError(res, 400, "VALIDATION_ERROR", "'task_id' must be a string or null.");
  }
  const completed = body?.completed === undefined ? true : Boolean(body.completed);
  const nowDate = new Date();
  const endedAt = typeof body?.ended_at === "string" && !Number.isNaN(Date.parse(body.ended_at))
    ? new Date(body.ended_at).toISOString()
    : nowDate.toISOString();
  const startedAt = typeof body?.started_at === "string" && !Number.isNaN(Date.parse(body.started_at))
    ? new Date(body.started_at).toISOString()
    : new Date(Date.parse(endedAt) - Math.round(duration * 60_000)).toISOString();

  const idempotencyKey = getIdempotencyKey(req, body);
  if (idempotencyKey && idempotencyKey.length > 2048) {
    return sendError(res, 400, "VALIDATION_ERROR", "Idempotency key is too long.");
  }

  const now = nowDate.toISOString();
  const id = `focus_${Date.now()}_${randomBytes(6).toString("hex")}`;
  const sessionData: any = {
    id,
    user_id: grant.userId,
    task_id: typeof body?.task_id === "string" && body.task_id.trim() ? body.task_id.trim() : null,
    duration_minutes: Math.round(duration * 100) / 100,
    completed,
    started_at: startedAt,
    ended_at: endedAt,
    created_at: now,
  };

  const responseBody = { data: focusSessionView(sessionData), meta: { action: "created", timestamp: now } };

  if (idempotencyKey) {
    const result = await createEntityIdempotently(
      grant, idempotencyKey, "focus_session_create", body, "pomodoro_sessions", sessionData, responseBody, "focus:create", `${sessionData.duration_minutes}m`,
    );
    if (result.status === 409) return sendError(res, 409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different focus session input.");
    return sendJson(res, result.status, result.body);
  }

  const created = await saveDoc(grant, "pomodoro_sessions", id, sessionData, false);
  await auditLog(grant, "focus:create", id, `${sessionData.duration_minutes}m`);
  return sendJson(res, 201, { ...responseBody, data: focusSessionView(created) });
}

// -------------------------------------------------------------
// Today Summary (نبض فرماندهی امروز) & Workspace Search
// -------------------------------------------------------------

async function handleGetTodaySummary(grant: AssistantGrant, query: any, req: any, res: any) {
  const zone = normalizeTimeZone(query.timezone || query.schedule_timezone || "UTC");
  if (!zone) return sendError(res, 400, "VALIDATION_ERROR", "An IANA timezone is required.");
  const date = typeof query.date === "string" && query.date.trim()
    ? query.date.trim()
    : localDayOf(new Date(), zone);
  if (!isCalendarDate(date)) {
    return sendError(res, 400, "VALIDATION_ERROR", "'date' must be a valid YYYY-MM-DD date.");
  }

  const canTasks = grantAllows(grant.userId, grant, "tasks:read");
  const canFolders = grantAllows(grant.userId, grant, "folders:read");
  const canHabits = grantAllows(grant.userId, grant, "habits:read");
  const canCheckins = grantAllows(grant.userId, grant, "checkins:read");
  const canFocus = grantAllows(grant.userId, grant, "focus:read");
  const canMind = grantAllows(grant.userId, grant, "mind:read");
  const canMemories = grantAllows(grant.userId, grant, "memories:read") || grantAllows(grant.userId, grant, "notes:read");

  if (!canTasks && !canFolders && !canHabits && !canCheckins && !canFocus && !canMind && !canMemories) {
    return sendError(res, 403, "FORBIDDEN", "At least one read scope is required.");
  }

  const liveProvider = typeof req?._getLiveBotTasks === "function" ? req._getLiveBotTasks : null;
  const live = canTasks && liveProvider ? await liveProvider(grant.userId) : null;
  if (live && live.quotaExceeded) {
    return sendError(res, 429, "QUOTA_EXCEEDED", "Firestore daily quota exceeded; backing off automatically.");
  }
  const hasLive = Boolean(live && Array.isArray(live.tasks));

  const [tasks, contacts, folders, habits, checkinDoc, sessions, mindGoals, notes] = await Promise.all([
    canTasks ? (hasLive ? Promise.resolve(live.tasks) : getCollectionDocs(grant, "tasks")) : Promise.resolve([]),
    canTasks ? (hasLive && Array.isArray(live.contacts) ? Promise.resolve(live.contacts) : getCollectionDocs(grant, "contacts")) : Promise.resolve([]),
    canFolders ? getCollectionDocs(grant, "folders") : Promise.resolve([]),
    canHabits ? getCollectionDocs(grant, "habits") : Promise.resolve([]),
    canCheckins ? getDocById(grant, "daily_checkins", date) : Promise.resolve(null),
    canFocus ? getCollectionDocs(grant, "pomodoro_sessions") : Promise.resolve([]),
    canMind ? getCollectionDocs(grant, "mind_goals") : Promise.resolve([]),
    canMemories ? getCollectionDocs(grant, "notes") : Promise.resolve([]),
  ]);

  // Tasks breakdown
  const todayTasks: any[] = [];
  const overdueTasks: any[] = [];
  const unscheduledOpenTasks: any[] = [];
  let unscheduledOpenCount = 0;
  let completedTodayCount = 0;
  const openOwnerCounts = { human: 0, unassigned: 0, bot: 0 };
  const folderNameById = new Map<string, string>();
  for (const f of folders) {
    if (f?.id && f?.name) folderNameById.set(f.id, f.name);
  }
  const contactsById = new Map<string, any>();
  for (const c of contacts) {
    if (c?.id && !c._deleting) contactsById.set(c.id, c);
  }

  for (const t of tasks) {
    if (t._deleting) continue;
    const day = taskDayOf(t, zone);
    const owner = resolveTaskOwner(t, contactsById);
    const enriched = {
      ...t,
      folder_name: t.folder_id ? (folderNameById.get(t.folder_id) ?? null) : null,
      owner_type: owner.owner_type,
      assignee_name: owner.assignee_name,
      assignee_bot_id: owner.assignee_bot_id,
    };
    if (!t.completed && !t.parent_id) {
      openOwnerCounts[owner.owner_type] += 1;
    }
    if (day === date) {
      todayTasks.push(enriched);
      if (t.completed) completedTodayCount += 1;
    } else if (day && day < date && !t.completed) {
      overdueTasks.push(enriched);
    } else if (!day && !t.completed) {
      unscheduledOpenCount += 1;
      if (!t.parent_id) unscheduledOpenTasks.push(enriched);
    }
  }

  const priorityRank = (p: any) => (p === "urgent" ? 0 : p === "high" ? 1 : p === "medium" ? 2 : 3);
  const sortTasks = (a: any, b: any) => {
    if (Boolean(a.completed) !== Boolean(b.completed)) return a.completed ? 1 : -1;
    const pr = priorityRank(a.priority) - priorityRank(b.priority);
    if (pr !== 0) return pr;
    return String(taskDateOf(a) || a.created_at || "").localeCompare(String(taskDateOf(b) || b.created_at || ""));
  };
  todayTasks.sort(sortTasks);
  overdueTasks.sort(sortTasks);
  unscheduledOpenTasks.sort(sortTasks);

  // Habits breakdown
  const habitItems = habits.map((h) => {
    const view = habitView(h);
    const completedToday = view.completed_dates.includes(date);
    return {
      ...view,
      completed_today: completedToday,
      streak: computeHabitStreak(view.completed_dates, date),
    };
  });
  habitItems.sort((a, b) => Number(a.completed_today) - Number(b.completed_today) || b.streak - a.streak);
  const habitsCompletedToday = habitItems.filter((h) => h.completed_today).length;

  // Focus breakdown (today + 7 days)
  const weekStart = shiftCalendarDay(date, -6);
  let focusTodayMinutes = 0;
  let focusTodaySessions = 0;
  let focusWeekMinutes = 0;
  let focusWeekSessions = 0;
  const recentFocus: any[] = [];
  for (const s of sessions) {
    const rawEnd = typeof s.ended_at === "string" ? s.ended_at : typeof s.started_at === "string" ? s.started_at : null;
    if (!rawEnd || Number.isNaN(Date.parse(rawEnd))) continue;
    const sDay = localDayOf(new Date(rawEnd), zone);
    const mins = typeof s.duration_minutes === "number" && Number.isFinite(s.duration_minutes) && s.duration_minutes > 0 ? s.duration_minutes : 0;
    if (sDay >= weekStart && sDay <= date) {
      focusWeekMinutes += mins;
      focusWeekSessions += 1;
      recentFocus.push(focusSessionView(s));
    }
    if (sDay === date) {
      focusTodayMinutes += mins;
      focusTodaySessions += 1;
    }
  }
  recentFocus.sort((a, b) => String(b.ended_at || "").localeCompare(String(a.ended_at || "")));

  // Mind goals (prioritize today/week horizons)
  const goalViews = mindGoals.map(mindGoalView);
  const horizonOrder: Record<string, number> = { today: 0, week: 1, month: 2, quarter: 3, year: 4 };
  goalViews.sort((a, b) => (horizonOrder[a.horizon ?? "year"] ?? 5) - (horizonOrder[b.horizon ?? "year"] ?? 5));

  // Recent notes preview (pinned or most recently updated)
  const visibleNotes = grantAllows(grant.userId, grant, "memories:read")
    ? notes
    : notes.filter((n) => (!n.kind || n.kind === "note") && !n.task_id);
  const recentNotes = visibleNotes
    .filter((n) => !n._deleting)
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")))
    .slice(0, 8)
    .map((n) => ({
      id: n.id,
      title: n.title || "بدون عنوان",
      excerpt: typeof n.content === "string" ? n.content.slice(0, 160) : "",
      pinned: Boolean(n.pinned),
      folder_id: n.folder_id ?? null,
      updated_at: n.updated_at ?? n.created_at ?? null,
    }));

  return sendJson(res, 200, {
    data: {
      date,
      timezone: zone,
      tasks: canTasks ? {
        today: todayTasks,
        overdue: overdueTasks,
        unscheduled_open_tasks: unscheduledOpenTasks.slice(0, 20),
        total_today_count: todayTasks.length,
        completed_today_count: completedTodayCount,
        overdue_count: overdueTasks.length,
        unscheduled_open_count: unscheduledOpenCount,
        owner_counts: openOwnerCounts,
      } : null,
      folders: canFolders ? folders.filter((f) => !f._deleting).map((f) => ({ id: f.id, name: f.name, color: f.color ?? null, icon: f.icon ?? null })) : null,
      habits: canHabits ? {
        items: habitItems,
        completed_today_count: habitsCompletedToday,
        total_count: habitItems.length,
      } : null,
      checkin: canCheckins ? (checkinDoc ? checkinView(checkinDoc) : null) : null,
      focus: canFocus ? {
        today_minutes: Math.round(focusTodayMinutes * 100) / 100,
        today_sessions: focusTodaySessions,
        week_minutes: Math.round(focusWeekMinutes * 100) / 100,
        week_sessions: focusWeekSessions,
        recent_sessions: recentFocus.slice(0, 8),
      } : null,
      mind: canMind ? {
        horizon_goals: goalViews.filter((g) => g.horizon === "today" || g.horizon === "week").slice(0, 12),
        all_goals: goalViews.slice(0, 25),
        total_goals_count: goalViews.length,
      } : null,
      recent_notes: canMemories ? recentNotes : null,
    },
    meta: { timestamp: new Date().toISOString(), date, timezone: zone },
  });
}

async function handleSearchWorkspace(grant: AssistantGrant, query: any, res: any) {
  const qRaw = typeof query.q === "string" ? query.q.trim() : "";
  if (!qRaw) return sendError(res, 400, "VALIDATION_ERROR", "Query parameter 'q' is required.");
  if (qRaw.length > 200) return sendError(res, 400, "VALIDATION_ERROR", "Search query is too long.");
  const q = qRaw.toLowerCase();
  const limit = Math.min(50, Math.max(1, Number(query.limit || 20)));

  const canTasks = grantAllows(grant.userId, grant, "tasks:read");
  const canMemories = grantAllows(grant.userId, grant, "memories:read");
  const canNotes = grantAllows(grant.userId, grant, "notes:read");
  const canHabits = grantAllows(grant.userId, grant, "habits:read");
  const canMind = grantAllows(grant.userId, grant, "mind:read");
  const canFolders = grantAllows(grant.userId, grant, "folders:read");

  if (!canTasks && !canMemories && !canNotes && !canHabits && !canMind && !canFolders) {
    return sendError(res, 403, "FORBIDDEN", "At least one read scope is required.");
  }

  const [tasks, notes, habits, mindGoals, folders] = await Promise.all([
    canTasks ? getCollectionDocs(grant, "tasks") : Promise.resolve([]),
    canMemories || canNotes ? getCollectionDocs(grant, "notes") : Promise.resolve([]),
    canHabits ? getCollectionDocs(grant, "habits") : Promise.resolve([]),
    canMind ? getCollectionDocs(grant, "mind_goals") : Promise.resolve([]),
    canFolders ? getCollectionDocs(grant, "folders") : Promise.resolve([]),
  ]);

  const matchedTasks = tasks
    .filter((t) => !t._deleting && (String(t.title || "").toLowerCase().includes(q) || String(t.description || "").toLowerCase().includes(q)))
    .slice(0, limit);

  const allowedNotes = canMemories
    ? notes
    : notes.filter((n) => (!n.kind || n.kind === "note") && !n.task_id);
  const matchedNotes = allowedNotes
    .filter((n) => !n._deleting && (String(n.title || "").toLowerCase().includes(q) || String(n.content || "").toLowerCase().includes(q)))
    .slice(0, limit)
    .map((n) => ({
      id: n.id,
      title: n.title || "بدون عنوان",
      excerpt: typeof n.content === "string" ? n.content.slice(0, 180) : "",
      pinned: Boolean(n.pinned),
      folder_id: n.folder_id ?? null,
      updated_at: n.updated_at ?? n.created_at ?? null,
    }));

  const matchedHabits = habits
    .filter((h) => String(h.title || "").toLowerCase().includes(q))
    .slice(0, limit)
    .map(habitView);

  const matchedGoals = mindGoals
    .filter((g) => String(g.text || "").toLowerCase().includes(q) || String(g.domain || "").toLowerCase().includes(q))
    .slice(0, limit)
    .map(mindGoalView);

  const matchedFolders = folders
    .filter((f) => !f._deleting && String(f.name || "").toLowerCase().includes(q))
    .slice(0, limit)
    .map((f) => ({ id: f.id, name: f.name, color: f.color ?? null }));

  return sendJson(res, 200, {
    data: {
      query: qRaw,
      tasks: matchedTasks,
      notes: matchedNotes,
      habits: matchedHabits,
      mind_goals: matchedGoals,
      folders: matchedFolders,
    },
    meta: {
      total: matchedTasks.length + matchedNotes.length + matchedHabits.length + matchedGoals.length + matchedFolders.length,
    },
  });
}

// -------------------------------------------------------------
// Task Detail, Delete, Steps, Tags, Folder Columns & Plan Snapshot
// -------------------------------------------------------------

async function handleDeleteTask(grant: AssistantGrant, taskId: string, res: any) {
  const existing = await getDocById(grant, "tasks", taskId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Task not found.");

  // Collect task + any nested subtasks (parent_id descendants)
  const allTasks = await getCollectionDocs(grant, "tasks");
  const toDelete = new Set<string>([taskId]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const t of allTasks) {
      if (t.parent_id && toDelete.has(t.parent_id) && !toDelete.has(t.id)) {
        toDelete.add(t.id);
        expanded = true;
      }
    }
  }

  const [allTaskTags, allTaskContacts, allStepLists, allSteps] = await Promise.all([
    getCollectionDocs(grant, "task_tags"),
    getCollectionDocs(grant, "task_contacts"),
    getCollectionDocs(grant, "task_step_lists"),
    getCollectionDocs(grant, "task_steps"),
  ]);

  const delListIds = new Set(allStepLists.filter((l) => toDelete.has(l.task_id)).map((l) => l.id));
  await Promise.all([
    ...Array.from(toDelete).map((id) => deleteDocById(grant, "tasks", id)),
    ...allTaskTags.filter((tt) => toDelete.has(tt.task_id)).map((tt) => deleteDocById(grant, "task_tags", tt.id)),
    ...allTaskContacts.filter((tc) => toDelete.has(tc.task_id)).map((tc) => deleteDocById(grant, "task_contacts", tc.id)),
    ...Array.from(delListIds).map((id) => deleteDocById(grant, "task_step_lists", id)),
    ...allSteps.filter((s) => delListIds.has(s.list_id)).map((s) => deleteDocById(grant, "task_steps", s.id)),
  ]);

  await auditLog(grant, "tasks:delete", taskId, existing.title);
  return sendJson(res, 200, { data: { id: taskId, deleted: true, deleted_count: toDelete.size } });
}

async function handleGetTaskDetail(grant: AssistantGrant, taskId: string, req: any, res: any) {
  const liveProvider = typeof req?._getLiveBotTasks === "function" ? req._getLiveBotTasks : null;
  const live = liveProvider ? await liveProvider(grant.userId) : null;
  if (live && live.quotaExceeded) {
    return sendError(res, 429, "QUOTA_EXCEEDED", "Firestore daily quota exceeded; backing off automatically.");
  }
  const hasLive = Boolean(live && Array.isArray(live.tasks));
  const task = hasLive
    ? live.tasks.find((t: any) => t.id === taskId) || null
    : await getDocById(grant, "tasks", taskId);
  if (!task || task._deleting) return sendError(res, 404, "NOT_FOUND", "Task not found.");

  const canMemories = grantAllows(grant.userId, grant, "memories:read") || grantAllows(grant.userId, grant, "notes:read");
  const canFolders = grantAllows(grant.userId, grant, "folders:read");

  const [allTasks, allStepLists, allSteps, allTags, allTaskTags, allContacts, allTaskContacts, allNotes, allFolders, allColumns] = await Promise.all([
    hasLive ? Promise.resolve(live.tasks) : getCollectionDocs(grant, "tasks"),
    getCollectionDocs(grant, "task_step_lists"),
    getCollectionDocs(grant, "task_steps"),
    getCollectionDocs(grant, "tags"),
    getCollectionDocs(grant, "task_tags"),
    hasLive ? Promise.resolve(live.contacts) : getCollectionDocs(grant, "contacts"),
    hasLive ? Promise.resolve(live.taskContacts) : getCollectionDocs(grant, "task_contacts"),
    canMemories ? getCollectionDocs(grant, "notes") : Promise.resolve([]),
    canFolders ? getCollectionDocs(grant, "folders") : Promise.resolve([]),
    canFolders ? getCollectionDocs(grant, "folder_columns") : Promise.resolve([]),
  ]);

  const subtasks = allTasks
    .filter((t) => !t._deleting && t.parent_id === taskId)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.created_at || "").localeCompare(String(b.created_at || "")));

  const childCounts = new Map<string, { total: number; done: number }>();
  for (const t of allTasks) {
    if (t._deleting || !t.parent_id) continue;
    const c = childCounts.get(t.parent_id) ?? { total: 0, done: 0 };
    c.total += 1;
    if (t.completed) c.done += 1;
    childCounts.set(t.parent_id, c);
  }

  const contactById = new Map(allContacts.filter((c) => !c._deleting).map((c) => [c.id, contactView(c)]));
  const contactIdsByTask = new Map<string, string[]>();
  for (const tc of allTaskContacts) {
    if (!tc.task_id || !tc.contact_id) continue;
    const arr = contactIdsByTask.get(tc.task_id) ?? [];
    if (!arr.includes(tc.contact_id)) arr.push(tc.contact_id);
    contactIdsByTask.set(tc.task_id, arr);
  }
  const resolveTaskContacts = (t: any) => {
    const linked = [...(contactIdsByTask.get(t.id) ?? [])];
    if (typeof t.assignee_contact_id === "string" && t.assignee_contact_id && !linked.includes(t.assignee_contact_id)) {
      linked.unshift(t.assignee_contact_id);
    }
    return {
      contact_ids: linked,
      assignee_contact_id: t.assignee_contact_id ?? linked[0] ?? null,
    };
  };

  const enrichedSubtasks = subtasks.map((s) => ({
    ...s,
    ...resolveTaskContacts(s),
    subtask_count: childCounts.get(s.id)?.total ?? 0,
    subtask_done_count: childCounts.get(s.id)?.done ?? 0,
  }));

  const stepLists = allStepLists
    .filter((l) => l.task_id === taskId)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const listIds = new Set(stepLists.map((l) => l.id));
  const steps = allSteps
    .filter((s) => listIds.has(s.list_id))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  const tagById = new Map(allTags.map((t) => [t.id, { id: t.id, name: t.name, color: t.color ?? null }]));
  const taskTagIds = allTaskTags.filter((tt) => tt.task_id === taskId).map((tt) => tt.tag_id);
  const taskTags = taskTagIds.map((tid) => tagById.get(tid)).filter(Boolean);
  const taskContactInfo = resolveTaskContacts(task);
  const taskContacts = taskContactInfo.contact_ids.map((cid) => contactById.get(cid)).filter(Boolean);

  const linkedNotes = allNotes
    .filter((n) => !n._deleting && n.task_id === taskId)
    .sort((a, b) => String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")))
    .map((n) => ({
      id: n.id,
      title: n.title || "بدون عنوان",
      content: n.content || "",
      pinned: Boolean(n.pinned),
      updated_at: n.updated_at ?? n.created_at ?? null,
    }));

  const folder = task.folder_id ? allFolders.find((f) => f.id === task.folder_id && !f._deleting) : null;
  const folderColumns = task.folder_id
    ? allColumns.filter((c) => c.folder_id === task.folder_id).sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    : [];
  const parentTask = task.parent_id ? allTasks.find((t) => t.id === task.parent_id && !t._deleting) : null;

  return sendJson(res, 200, {
    data: {
      task: {
        ...task,
        ...taskContactInfo,
        folder_name: folder?.name ?? null,
        tag_ids: taskTagIds,
      },
      parent: parentTask ? { id: parentTask.id, title: parentTask.title } : null,
      subtasks: enrichedSubtasks,
      step_lists: stepLists,
      steps,
      tags: taskTags,
      contacts: taskContacts,
      notes: linkedNotes,
      folder_columns: folderColumns,
    },
  });
}

async function handleAddTaskStep(grant: AssistantGrant, taskId: string, body: any, res: any) {
  const task = await getDocById(grant, "tasks", taskId);
  if (!task || task._deleting) return sendError(res, 404, "NOT_FOUND", "Task not found.");
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) return sendError(res, 400, "VALIDATION_ERROR", "Step 'text' is required.");
  if (text.length > 1000) return sendError(res, 400, "VALIDATION_ERROR", "Step text cannot exceed 1000 characters.");

  let listId = typeof body?.list_id === "string" && body.list_id.trim() ? body.list_id.trim() : "";
  const allLists = (await getCollectionDocs(grant, "task_step_lists")).filter((l) => l.task_id === taskId);
  if (!listId) {
    if (allLists.length > 0) {
      allLists.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
      listId = allLists[0].id;
    } else {
      listId = `steplist_${Date.now()}_${randomBytes(5).toString("hex")}`;
      await saveDoc(grant, "task_step_lists", listId, {
        id: listId,
        user_id: grant.userId,
        task_id: taskId,
        title: typeof body?.list_title === "string" && body.list_title.trim() ? body.list_title.trim().slice(0, 120) : "چک‌لیست",
        style: "checkbox",
        position: 0,
      }, false);
    }
  }

  const existingSteps = (await getCollectionDocs(grant, "task_steps")).filter((s) => s.list_id === listId);
  const stepId = `step_${Date.now()}_${randomBytes(5).toString("hex")}`;
  const stepDoc = await saveDoc(grant, "task_steps", stepId, {
    id: stepId,
    user_id: grant.userId,
    list_id: listId,
    text,
    completed: Boolean(body?.completed),
    position: existingSteps.length,
  }, false);

  await auditLog(grant, "tasks:add_step", taskId, text.slice(0, 80));
  return sendJson(res, 201, { data: stepDoc });
}

async function handlePatchTaskStep(grant: AssistantGrant, stepId: string, body: any, res: any) {
  const existing = await getDocById(grant, "task_steps", stepId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Step not found.");
  const patch: Record<string, any> = {};
  if (typeof body?.text === "string") {
    const t = body.text.trim();
    if (!t || t.length > 1000) return sendError(res, 400, "VALIDATION_ERROR", "Step text must be 1..1000 characters.");
    patch.text = t;
  }
  if (typeof body?.completed === "boolean") patch.completed = body.completed;
  if (typeof body?.position === "number" && Number.isFinite(body.position)) patch.position = body.position;
  if (Object.keys(patch).length === 0) return sendError(res, 400, "VALIDATION_ERROR", "No valid step fields provided.");

  const updated = await saveDoc(grant, "task_steps", stepId, patch, true);
  await auditLog(grant, "tasks:update_step", stepId, updated.text);
  return sendJson(res, 200, { data: updated });
}

async function handleDeleteTaskStep(grant: AssistantGrant, stepId: string, res: any) {
  const existing = await getDocById(grant, "task_steps", stepId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Step not found.");
  await deleteDocById(grant, "task_steps", stepId);
  await auditLog(grant, "tasks:delete_step", stepId, existing.text);
  return sendJson(res, 200, { data: { id: stepId, deleted: true } });
}

const STEP_LIST_STYLES = new Set(["checkbox", "numbered", "bullet", "arrow"]);

async function handleCreateTaskStepList(grant: AssistantGrant, taskId: string, body: any, res: any) {
  const task = await getDocById(grant, "tasks", taskId);
  if (!task || task._deleting) return sendError(res, 404, "NOT_FOUND", "Task not found.");
  const title = typeof body?.title === "string" && body.title.trim() ? body.title.trim().slice(0, 120) : "چک‌لیست";
  const style = typeof body?.style === "string" && STEP_LIST_STYLES.has(body.style) ? body.style : "checkbox";
  const existing = (await getCollectionDocs(grant, "task_step_lists")).filter((l) => l.task_id === taskId);
  const id = `steplist_${Date.now()}_${randomBytes(5).toString("hex")}`;
  const doc = await saveDoc(grant, "task_step_lists", id, {
    id,
    user_id: grant.userId,
    task_id: taskId,
    title,
    style,
    position: typeof body?.position === "number" && Number.isFinite(body.position) ? body.position : existing.length,
  }, false);
  await auditLog(grant, "tasks:create_step_list", taskId, title);
  return sendJson(res, 201, { data: doc });
}

async function handlePatchTaskStepList(grant: AssistantGrant, listId: string, body: any, res: any) {
  const existing = await getDocById(grant, "task_step_lists", listId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Step list not found.");
  const patch: Record<string, any> = {};
  if (typeof body?.title === "string") {
    const t = body.title.trim();
    if (!t || t.length > 120) return sendError(res, 400, "VALIDATION_ERROR", "Step list title must be 1..120 characters.");
    patch.title = t;
  }
  if (typeof body?.style === "string" && STEP_LIST_STYLES.has(body.style)) patch.style = body.style;
  if (typeof body?.position === "number" && Number.isFinite(body.position)) patch.position = body.position;
  if (Object.keys(patch).length === 0) return sendError(res, 400, "VALIDATION_ERROR", "No valid step list fields provided.");
  const updated = await saveDoc(grant, "task_step_lists", listId, patch, true);
  await auditLog(grant, "tasks:update_step_list", listId, updated.title);
  return sendJson(res, 200, { data: updated });
}

async function handleDeleteTaskStepList(grant: AssistantGrant, listId: string, res: any) {
  const existing = await getDocById(grant, "task_step_lists", listId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Step list not found.");
  const steps = (await getCollectionDocs(grant, "task_steps")).filter((s) => s.list_id === listId);
  await Promise.all([
    deleteDocById(grant, "task_step_lists", listId),
    ...steps.map((s) => deleteDocById(grant, "task_steps", s.id)),
  ]);
  await auditLog(grant, "tasks:delete_step_list", listId, existing.title);
  return sendJson(res, 200, { data: { id: listId, deleted: true } });
}

async function handleDuplicateTask(grant: AssistantGrant, taskId: string, res: any) {
  const source = await getDocById(grant, "tasks", taskId);
  if (!source || source._deleting) return sendError(res, 404, "NOT_FOUND", "Task not found.");
  const [allTasks, allStepLists, allSteps, allTaskTags, allTaskContacts] = await Promise.all([
    getCollectionDocs(grant, "tasks"),
    getCollectionDocs(grant, "task_step_lists"),
    getCollectionDocs(grant, "task_steps"),
    getCollectionDocs(grant, "task_tags"),
    getCollectionDocs(grant, "task_contacts"),
  ]);

  const now = new Date().toISOString();
  const newId = `task_${Date.now()}_${randomBytes(8).toString("hex")}`;
  const cloneDoc: any = {
    ...source,
    id: newId,
    title: `${String(source.title || "").slice(0, 480)} (کپی)`,
    completed: false,
    status: "todo",
    completed_at: null,
    waiting_reason: null,
    source_type: null,
    source_id: null,
    bot_run_status: source.bot_exec_mode ? "idle" : null,
    bot_last_run_at: null,
    bot_last_run_id: null,
    bot_last_summary: null,
    bot_last_error: null,
    bot_thread_id: null,
    created_at: now,
    updated_at: now,
  };
  delete cloneDoc._deleting;
  const created = await saveDoc(grant, "tasks", newId, cloneDoc, false);

  const ops: Array<Promise<unknown>> = [];
  // Clone direct subtasks and remap internal prerequisite_ids among cloned siblings
  const subs = allTasks.filter((t) => !t._deleting && t.parent_id === taskId);
  const idMap = new Map<string, string>([[taskId, newId]]);
  for (const sub of subs) {
    idMap.set(sub.id, `task_${Date.now()}_${randomBytes(8).toString("hex")}`);
  }
  for (const sub of subs) {
    const subId = idMap.get(sub.id)!;
    const remappedPrereqs = Array.isArray(sub.prerequisite_ids)
      ? sub.prerequisite_ids.map((pid: string) => idMap.get(pid) ?? pid).filter((pid: string) => pid !== subId)
      : undefined;
    const subClone: any = {
      ...sub,
      id: subId,
      parent_id: newId,
      completed: false,
      status: "todo",
      completed_at: null,
      waiting_reason: null,
      source_type: null,
      source_id: null,
      ...(remappedPrereqs ? { prerequisite_ids: remappedPrereqs } : {}),
      bot_run_status: sub.bot_exec_mode ? "idle" : null,
      bot_last_run_at: null,
      bot_last_run_id: null,
      bot_last_summary: null,
      bot_last_error: null,
      bot_thread_id: null,
      created_at: now,
      updated_at: now,
    };
    delete subClone._deleting;
    ops.push(saveDoc(grant, "tasks", subId, subClone, false));
    for (const tc of allTaskContacts.filter((x) => x.task_id === sub.id)) {
      const tcId = `${subId}__${tc.contact_id}`;
      ops.push(saveDoc(grant, "task_contacts", tcId, { id: tcId, user_id: grant.userId, userId: grant.userId, task_id: subId, contact_id: tc.contact_id, role: tc.role || "assignee", created_at: now }, false));
    }
    for (const tt of allTaskTags.filter((x) => x.task_id === sub.id)) {
      const ttId = `${subId}__${tt.tag_id}`;
      ops.push(saveDoc(grant, "task_tags", ttId, { id: ttId, user_id: grant.userId, task_id: subId, tag_id: tt.tag_id, created_at: now }, false));
    }
  }
  // Clone step lists & steps
  const lists = allStepLists.filter((l) => l.task_id === taskId);
  for (const list of lists) {
    const nextListId = `steplist_${Date.now()}_${randomBytes(5).toString("hex")}`;
    ops.push(saveDoc(grant, "task_step_lists", nextListId, { ...list, id: nextListId, task_id: newId }, false));
    const listSteps = allSteps.filter((s) => s.list_id === list.id);
    for (const st of listSteps) {
      const nextStepId = `step_${Date.now()}_${randomBytes(5).toString("hex")}`;
      ops.push(saveDoc(grant, "task_steps", nextStepId, { ...st, id: nextStepId, list_id: nextListId, completed: false }, false));
    }
  }
  // Clone task tags
  for (const tt of allTaskTags.filter((x) => x.task_id === taskId)) {
    const ttId = `${newId}__${tt.tag_id}`;
    ops.push(saveDoc(grant, "task_tags", ttId, { id: ttId, user_id: grant.userId, task_id: newId, tag_id: tt.tag_id }, false));
  }
  // Clone task contacts
  for (const tc of allTaskContacts.filter((x) => x.task_id === taskId)) {
    const tcId = `${newId}__${tc.contact_id}`;
    ops.push(saveDoc(grant, "task_contacts", tcId, { id: tcId, user_id: grant.userId, userId: grant.userId, task_id: newId, contact_id: tc.contact_id, role: tc.role || "assignee", created_at: now }, false));
  }
  if (ops.length > 0) await Promise.all(ops);
  await auditLog(grant, "tasks:duplicate", newId, created.title);
  return sendJson(res, 201, { data: created });
}

// Tags & Task-Tags
async function handleGetTags(grant: AssistantGrant, res: any) {
  const tags = await getCollectionDocs(grant, "tags");
  tags.sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "fa"));
  return sendJson(res, 200, { data: tags.map((t) => ({ id: t.id, name: t.name, color: t.color ?? null })) });
}

async function handleCreateTag(grant: AssistantGrant, body: any, res: any) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 80) return sendError(res, 400, "VALIDATION_ERROR", "Tag name must be 1..80 characters.");
  const color = typeof body?.color === "string" && body.color.trim().length <= 30 ? body.color.trim() : null;

  const existing = (await getCollectionDocs(grant, "tags")).find((t) => String(t.name || "").toLowerCase() === name.toLowerCase());
  if (existing) {
    return sendJson(res, 200, { data: { id: existing.id, name: existing.name, color: existing.color ?? null }, meta: { action: "existing" } });
  }
  const id = `tag_${Date.now()}_${randomBytes(5).toString("hex")}`;
  const now = new Date().toISOString();
  const created = await saveDoc(grant, "tags", id, { id, user_id: grant.userId, name, color, created_at: now }, false);
  await auditLog(grant, "tasks:create_tag", id, name);
  return sendJson(res, 201, { data: { id: created.id, name: created.name, color: created.color ?? null } });
}

async function handleDeleteTag(grant: AssistantGrant, tagId: string, res: any) {
  const existing = await getDocById(grant, "tags", tagId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Tag not found.");
  const links = (await getCollectionDocs(grant, "task_tags")).filter((tt) => tt.tag_id === tagId);
  await Promise.all([
    deleteDocById(grant, "tags", tagId),
    ...links.map((tt) => deleteDocById(grant, "task_tags", tt.id)),
  ]);
  await auditLog(grant, "tasks:delete_tag", tagId, existing.name);
  return sendJson(res, 200, { data: { id: tagId, deleted: true } });
}

async function handleToggleTaskTag(grant: AssistantGrant, taskId: string, body: any, res: any) {
  const task = await getDocById(grant, "tasks", taskId);
  if (!task || task._deleting) return sendError(res, 404, "NOT_FOUND", "Task not found.");
  const tagId = typeof body?.tag_id === "string" ? body.tag_id.trim() : "";
  if (!tagId) return sendError(res, 400, "VALIDATION_ERROR", "'tag_id' is required.");

  const links = (await getCollectionDocs(grant, "task_tags")).filter((tt) => tt.task_id === taskId && tt.tag_id === tagId);
  const action = body?.action === "remove" ? "remove" : body?.action === "add" ? "add" : links.length > 0 ? "remove" : "add";

  if (action === "remove") {
    await Promise.all(links.map((l) => deleteDocById(grant, "task_tags", l.id)));
    return sendJson(res, 200, { data: { task_id: taskId, tag_id: tagId, attached: false } });
  }
  if (links.length === 0) {
    const id = `tt_${Date.now()}_${randomBytes(5).toString("hex")}`;
    await saveDoc(grant, "task_tags", id, { id, user_id: grant.userId, task_id: taskId, tag_id: tagId, created_at: new Date().toISOString() }, false);
  }
  return sendJson(res, 200, { data: { task_id: taskId, tag_id: tagId, attached: true } });
}

// Contacts & Bot Connectors (مخاطبان و کانکتورهای ربات)
function contactView(doc: any) {
  const displayName = String(doc.display_name || doc.name || "بدون نام").trim();
  const kind = doc.kind === "bot" || Boolean(doc.bot_id) ? "bot" : "human";
  return {
    id: doc.id,
    display_name: displayName,
    name: displayName,
    kind,
    bot_id: typeof doc.bot_id === "string" && doc.bot_id.trim() ? doc.bot_id.trim() : null,
    bot_name: typeof doc.bot_name === "string" && doc.bot_name.trim() ? doc.bot_name.trim() : (kind === "bot" ? displayName : null),
    role: typeof doc.role === "string" && doc.role.trim() ? doc.role.trim() : null,
    color: typeof doc.color === "string" && doc.color.trim() ? doc.color.trim() : null,
    icon: typeof doc.icon === "string" && doc.icon.trim() ? doc.icon.trim() : (kind === "bot" ? "🤖" : "👤"),
    auto_execute: typeof doc.auto_execute === "boolean" ? doc.auto_execute : kind === "bot",
    auto_complete: typeof doc.auto_complete === "boolean" ? doc.auto_complete : kind === "bot",
    notify_telegram: typeof doc.notify_telegram === "boolean" ? doc.notify_telegram : true,
    notes: typeof doc.notes === "string" ? doc.notes : null,
    created_at: doc.created_at ?? null,
    updated_at: doc.updated_at ?? null,
  };
}

function sortContacts(list: ReturnType<typeof contactView>[]) {
  return [...list].sort((a, b) => {
    const rank = (c: ReturnType<typeof contactView>) => (c.id === "contact_human_me" ? 0 : c.kind === "human" ? 1 : 2);
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.display_name.localeCompare(b.display_name, "fa");
  });
}

async function handleGetContacts(grant: AssistantGrant, req: any, res: any) {
  const liveProvider = typeof req?._getLiveBotTasks === "function" ? req._getLiveBotTasks : null;
  const live = liveProvider ? await liveProvider(grant.userId) : null;
  if (live && live.quotaExceeded) {
    return sendError(res, 429, "QUOTA_EXCEEDED", "Firestore daily quota exceeded; backing off automatically.");
  }
  const sourceRows = live && Array.isArray(live.contacts)
    ? live.contacts
    : await getCollectionDocs(grant, "contacts");
  const rows = sourceRows.filter((c: any) => !c._deleting);
  return sendJson(res, 200, { data: sortContacts(rows.map(contactView)) });
}

async function handleUpsertContact(grant: AssistantGrant, body: any, res: any) {
  const rawName = typeof body?.display_name === "string" ? body.display_name.trim() : typeof body?.name === "string" ? body.name.trim() : "";
  if (!rawName || rawName.length > 120) {
    return sendError(res, 400, "VALIDATION_ERROR", "Contact 'display_name' must be 1..120 characters.");
  }
  const kind = body?.kind === "bot" || (typeof body?.bot_id === "string" && body.bot_id.trim()) ? "bot" : "human";
  const botId = typeof body?.bot_id === "string" && body.bot_id.trim() ? body.bot_id.trim().slice(0, 128) : null;
  const botName = typeof body?.bot_name === "string" && body.bot_name.trim() ? body.bot_name.trim().slice(0, 120) : (kind === "bot" ? rawName : null);
  const role = typeof body?.role === "string" && body.role.trim() ? body.role.trim().slice(0, 240) : null;
  const color = typeof body?.color === "string" && body.color.trim().length <= 30 ? body.color.trim() : null;
  const icon = typeof body?.icon === "string" && body.icon.trim().length <= 16 ? body.icon.trim() : (kind === "bot" ? "🤖" : "👤");
  const autoExecute = typeof body?.auto_execute === "boolean" ? body.auto_execute : kind === "bot";
  const autoComplete = typeof body?.auto_complete === "boolean" ? body.auto_complete : kind === "bot";
  const notifyTelegram = typeof body?.notify_telegram === "boolean" ? body.notify_telegram : true;
  const notes = typeof body?.notes === "string" ? body.notes.trim().slice(0, 2000) || null : null;

  const requestedId = typeof body?.id === "string" && /^[a-zA-Z0-9_-]{3,128}$/.test(body.id.trim()) ? body.id.trim() : null;
  const preserveUserPrefs = body?.preserve_user_prefs === true;
  let existing: any = requestedId ? await getDocById(grant, "contacts", requestedId) : null;
  if (existing && existing._deleting) existing = null;
  if (!existing) {
    const all = (await getCollectionDocs(grant, "contacts")).filter((c) => !c._deleting);
    existing =
      (botId ? all.find((c) => c.bot_id === botId) : undefined) ||
      all.find((c) => String(c.display_name || c.name || "").trim().toLowerCase() === rawName.toLowerCase() && (c.kind === "bot" ? "bot" : "human") === kind) ||
      null;
  }

  const now = new Date().toISOString();
  if (existing) {
    const updated = await saveDoc(grant, "contacts", existing.id, {
      display_name: rawName,
      name: rawName,
      kind,
      bot_id: botId,
      bot_name: botName,
      role: role ?? existing.role ?? null,
      color: color ?? existing.color ?? null,
      icon: icon ?? existing.icon ?? (kind === "bot" ? "🤖" : "👤"),
      auto_execute: preserveUserPrefs
        ? (typeof existing.auto_execute === "boolean" ? existing.auto_execute : autoExecute)
        : (typeof body?.auto_execute === "boolean" ? body.auto_execute : (existing.auto_execute ?? autoExecute)),
      auto_complete: preserveUserPrefs
        ? (typeof existing.auto_complete === "boolean" ? existing.auto_complete : autoComplete)
        : (typeof body?.auto_complete === "boolean" ? body.auto_complete : (existing.auto_complete ?? autoComplete)),
      notify_telegram: preserveUserPrefs
        ? (typeof existing.notify_telegram === "boolean" ? existing.notify_telegram : notifyTelegram)
        : (typeof body?.notify_telegram === "boolean" ? body.notify_telegram : (existing.notify_telegram ?? notifyTelegram)),
      ...(!preserveUserPrefs && body?.notes !== undefined ? { notes } : {}),
      updated_at: now,
    }, true);
    await auditLog(grant, "contacts:update", existing.id, rawName);
    return sendJson(res, 200, { data: contactView(updated), meta: { action: "updated", timestamp: now } });
  }

  const id = requestedId || (botId ? `contact_bot_${botId}` : `contact_${Date.now()}_${randomBytes(5).toString("hex")}`);
  const docData = {
    id,
    user_id: grant.userId,
    userId: grant.userId,
    display_name: rawName,
    name: rawName,
    kind,
    bot_id: botId,
    bot_name: botName,
    role,
    color,
    icon,
    auto_execute: autoExecute,
    auto_complete: autoComplete,
    notify_telegram: notifyTelegram,
    notes,
    created_at: now,
    updated_at: now,
  };
  const created = await saveDoc(grant, "contacts", id, docData, false);
  await auditLog(grant, "contacts:create", id, rawName);
  return sendJson(res, 201, { data: contactView(created), meta: { action: "created", timestamp: now } });
}

async function handlePatchContact(grant: AssistantGrant, contactId: string, body: any, res: any) {
  const existing = await getDocById(grant, "contacts", contactId);
  if (!existing || existing._deleting) return sendError(res, 404, "NOT_FOUND", "Contact not found.");

  const patch: Record<string, any> = {};
  if (body?.display_name !== undefined || body?.name !== undefined) {
    const dn = String(body?.display_name ?? body?.name ?? "").trim();
    if (!dn || dn.length > 120) return sendError(res, 400, "VALIDATION_ERROR", "Contact 'display_name' must be 1..120 characters.");
    patch.display_name = dn;
    patch.name = dn;
  }
  if (body?.kind === "bot" || body?.kind === "human") patch.kind = body.kind;
  if (body?.bot_id !== undefined) patch.bot_id = typeof body.bot_id === "string" && body.bot_id.trim() ? body.bot_id.trim().slice(0, 128) : null;
  if (body?.bot_name !== undefined) patch.bot_name = typeof body.bot_name === "string" && body.bot_name.trim() ? body.bot_name.trim().slice(0, 120) : null;
  if (body?.role !== undefined) patch.role = typeof body.role === "string" && body.role.trim() ? body.role.trim().slice(0, 240) : null;
  if (body?.color !== undefined) patch.color = typeof body.color === "string" && body.color.trim().length <= 30 ? body.color.trim() : null;
  if (body?.icon !== undefined) patch.icon = typeof body.icon === "string" && body.icon.trim().length <= 16 ? body.icon.trim() : null;
  if (typeof body?.auto_execute === "boolean") patch.auto_execute = body.auto_execute;
  if (typeof body?.auto_complete === "boolean") patch.auto_complete = body.auto_complete;
  if (typeof body?.notify_telegram === "boolean") patch.notify_telegram = body.notify_telegram;
  if (body?.notes !== undefined) patch.notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 2000) || null : null;

  if (Object.keys(patch).length === 0) return sendError(res, 400, "VALIDATION_ERROR", "No valid fields to update.");
  const now = new Date().toISOString();
  patch.updated_at = now;
  const updated = await saveDoc(grant, "contacts", contactId, patch, true);
  await auditLog(grant, "contacts:update", contactId, patch.display_name || existing.display_name);
  return sendJson(res, 200, { data: contactView(updated), meta: { action: "updated", timestamp: now } });
}

async function handleDeleteContact(grant: AssistantGrant, contactId: string, res: any) {
  const existing = await getDocById(grant, "contacts", contactId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Contact not found.");
  const isBotContact = existing.kind === "bot" || Boolean(existing.bot_id);
  const [links, tasks] = await Promise.all([
    getCollectionDocs(grant, "task_contacts"),
    getCollectionDocs(grant, "tasks"),
  ]);
  const affectedTasks = tasks.filter((t) => t.assignee_contact_id === contactId);
  const now = new Date().toISOString();
  await Promise.all([
    deleteDocById(grant, "contacts", contactId),
    ...links.filter((tc) => tc.contact_id === contactId).map((tc) => deleteDocById(grant, "task_contacts", tc.id)),
    ...affectedTasks.map((t) =>
      saveDoc(
        grant,
        "tasks",
        t.id,
        {
          assignee_contact_id: null,
          ...(isBotContact ? { bot_exec_mode: null, bot_auto_complete: null, bot_run_status: null } : {}),
          updated_at: now,
        },
        true,
      ),
    ),
  ]);
  if (isBotContact && affectedTasks.length > 0) {
    await Promise.all(affectedTasks.map((t) => syncBotTagForTask(grant, t.id, null)));
  }
  await auditLog(grant, "contacts:delete", contactId, existing.display_name || existing.name);
  return sendJson(res, 200, { data: { id: contactId, deleted: true } });
}

async function syncBotTagForTask(grant: AssistantGrant, taskId: string, contact: ReturnType<typeof contactView> | null) {
  const [allTags, allTaskTags] = await Promise.all([
    getCollectionDocs(grant, "tags"),
    getCollectionDocs(grant, "task_tags"),
  ]);
  const botTagIds = new Set(allTags.filter((tg) => String(tg.name || "").startsWith("🤖 ")).map((tg) => tg.id));
  const currentBotLinks = allTaskTags.filter((tt) => tt.task_id === taskId && botTagIds.has(tt.tag_id));

  if (!contact || contact.kind !== "bot") {
    if (currentBotLinks.length > 0) {
      await Promise.all(currentBotLinks.map((l) => deleteDocById(grant, "task_tags", l.id)));
    }
    return;
  }

  const desiredName = `🤖 ${(contact.bot_name || contact.display_name).slice(0, 74)}`;
  let targetTag = allTags.find((tg) => String(tg.name || "").trim().toLowerCase() === desiredName.toLowerCase());
  if (!targetTag) {
    const tagId = `tag_bot_${(contact.bot_id || contact.id).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48)}`;
    targetTag = await saveDoc(grant, "tags", tagId, {
      id: tagId,
      user_id: grant.userId,
      name: desiredName,
      color: contact.color || "#6366f1",
      created_at: new Date().toISOString(),
    }, false);
  }
  const ops: Promise<unknown>[] = [];
  for (const l of currentBotLinks) {
    if (l.tag_id !== targetTag.id) ops.push(deleteDocById(grant, "task_tags", l.id));
  }
  const alreadyLinked = currentBotLinks.some((l) => l.tag_id === targetTag.id);
  if (!alreadyLinked) {
    const ttId = `${taskId}__${targetTag.id}`;
    ops.push(saveDoc(grant, "task_tags", ttId, {
      id: ttId,
      user_id: grant.userId,
      task_id: taskId,
      tag_id: targetTag.id,
      created_at: new Date().toISOString(),
    }, false));
  }
  if (ops.length > 0) await Promise.all(ops);
}

async function handleAssignTaskContact(grant: AssistantGrant, taskId: string, body: any, res: any) {
  const task = await getDocById(grant, "tasks", taskId);
  if (!task || task._deleting) return sendError(res, 404, "NOT_FOUND", "Task not found.");

  const rawContactId = body?.contact_id === null ? null : typeof body?.contact_id === "string" ? body.contact_id.trim() : "";
  const action = body?.action === "remove" ? "remove" : body?.action === "add" ? "add" : rawContactId === null ? "remove" : "assign";
  const exclusive = body?.exclusive !== false && action === "assign";
  const syncTag = body?.sync_tag !== false;
  const now = new Date().toISOString();

  const existingLinks = (await getCollectionDocs(grant, "task_contacts")).filter((tc) => tc.task_id === taskId);

  if (action === "remove") {
    const toRemove = rawContactId ? existingLinks.filter((l) => l.contact_id === rawContactId) : existingLinks;
    const ops: Promise<unknown>[] = toRemove.map((l) => deleteDocById(grant, "task_contacts", l.id));
    const remaining = existingLinks.filter((l) => !toRemove.some((r) => r.id === l.id));
    const nextAssignee = remaining[0]?.contact_id ?? null;
    if (!rawContactId || task.assignee_contact_id === rawContactId) {
      ops.push(saveDoc(grant, "tasks", taskId, {
        assignee_contact_id: nextAssignee,
        ...(nextAssignee ? {} : { bot_exec_mode: null, bot_auto_complete: null, bot_run_status: null }),
        updated_at: now,
      }, true));
    }
    await Promise.all(ops);
    if (syncTag && !nextAssignee) await syncBotTagForTask(grant, taskId, null);
    await auditLog(grant, "tasks:unassign_contact", taskId, rawContactId || "all");
    return sendJson(res, 200, { data: { task_id: taskId, contact_id: rawContactId, assignee_contact_id: nextAssignee, attached: false } });
  }

  if (!rawContactId) return sendError(res, 400, "VALIDATION_ERROR", "'contact_id' is required.");
  const contactDoc = await getDocById(grant, "contacts", rawContactId);
  if (!contactDoc || contactDoc._deleting) return sendError(res, 404, "NOT_FOUND", "Contact not found.");
  const contact = contactView(contactDoc);

  const ops: Promise<unknown>[] = [];
  if (exclusive) {
    for (const l of existingLinks) {
      if (l.contact_id !== rawContactId) ops.push(deleteDocById(grant, "task_contacts", l.id));
    }
  }
  const alreadyLinked = existingLinks.some((l) => l.contact_id === rawContactId);
  if (!alreadyLinked) {
    const linkId = `${taskId}__${rawContactId}`;
    ops.push(saveDoc(grant, "task_contacts", linkId, {
      id: linkId,
      user_id: grant.userId,
      userId: grant.userId,
      task_id: taskId,
      contact_id: rawContactId,
      role: "assignee",
      created_at: now,
    }, false));
  }

  const switchedAssignee = task.assignee_contact_id !== rawContactId;
  const taskPatch: Record<string, any> = {
    assignee_contact_id: rawContactId,
    updated_at: now,
  };
  if (contact.kind === "bot") {
    taskPatch.bot_exec_mode = body?.bot_exec_mode === "manual" ? "manual" : body?.bot_exec_mode === "auto" ? "auto" : (task.bot_exec_mode || (contact.auto_execute ? "auto" : "manual"));
    taskPatch.bot_auto_complete = typeof body?.bot_auto_complete === "boolean" ? body.bot_auto_complete : (typeof task.bot_auto_complete === "boolean" ? task.bot_auto_complete : contact.auto_complete);
    if (switchedAssignee || task.bot_run_status === "error") {
      taskPatch.bot_run_status = "idle";
      taskPatch.bot_last_error = null;
    }
  } else {
    taskPatch.bot_exec_mode = null;
    taskPatch.bot_auto_complete = null;
    taskPatch.bot_run_status = null;
  }

  ops.push(saveDoc(grant, "tasks", taskId, taskPatch, true));
  await Promise.all(ops);
  if (syncTag) await syncBotTagForTask(grant, taskId, contact);
  await auditLog(grant, "tasks:assign_contact", taskId, contact.display_name);

  return sendJson(res, 200, {
    data: {
      task_id: taskId,
      contact_id: rawContactId,
      assignee_contact_id: rawContactId,
      contact,
      attached: true,
    },
  });
}

// Lightweight runner feed: reads ONLY tasks + contacts + task_contacts (or 0 reads when served from local-api onSnapshot mirror)
async function handleGetBotTasks(grant: AssistantGrant, query: any, req: any, res: any) {
  let zone = "UTC";
  try {
    zone = normalizeTimeZone(query?.timezone || query?.time_zone || "Australia/Sydney") || "UTC";
  } catch {
    return sendError(res, 400, "VALIDATION_ERROR", "Invalid IANA 'timezone'.");
  }
  const date = typeof query?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(query.date)
    ? query.date
    : localDayOf(new Date(), zone);

  let tasks: any[];
  let contacts: any[];
  let taskContacts: any[];
  let source: "realtime" | "firestore" = "firestore";

  const liveProvider = typeof req?._getLiveBotTasks === "function" ? req._getLiveBotTasks : null;
  const live = liveProvider ? await liveProvider(grant.userId) : null;
  if (live && live.quotaExceeded) {
    return sendError(res, 429, "QUOTA_EXCEEDED", "Firestore daily quota exceeded; backing off automatically.");
  }
  if (live && Array.isArray(live.tasks)) {
    tasks = live.tasks;
    contacts = live.contacts;
    taskContacts = live.taskContacts;
    source = "realtime";
  } else {
    [tasks, contacts, taskContacts] = await Promise.all([
      getCollectionDocs(grant, "tasks"),
      getCollectionDocs(grant, "contacts"),
      getCollectionDocs(grant, "task_contacts"),
    ]);
  }

  const contactIdsByTask = new Map<string, string[]>();
  for (const tc of taskContacts) {
    if (!tc.task_id || !tc.contact_id) continue;
    const arr = contactIdsByTask.get(tc.task_id) ?? [];
    if (!arr.includes(tc.contact_id)) arr.push(tc.contact_id);
    contactIdsByTask.set(tc.task_id, arr);
  }

  const cleanContacts = sortContacts(contacts.filter((c) => !c._deleting).map(contactView));
  const contactsById = new Map<string, any>();
  for (const c of cleanContacts) {
    contactsById.set(c.id, c);
  }
  const runnerTasks = tasks
    .filter((t) => !t._deleting)
    .map((t) => {
      const linked = [...(contactIdsByTask.get(t.id) ?? [])];
      if (typeof t.assignee_contact_id === "string" && t.assignee_contact_id && !linked.includes(t.assignee_contact_id)) {
        linked.unshift(t.assignee_contact_id);
      }
      const effectiveAssigneeId = t.assignee_contact_id ?? linked[0] ?? null;
      const owner = resolveTaskOwner({ assignee_contact_id: effectiveAssigneeId }, contactsById);
      return {
        ...t,
        local_day: taskDayOf(t, zone),
        contact_ids: linked,
        assignee_contact_id: effectiveAssigneeId,
        owner_type: owner.owner_type,
        assignee_name: owner.assignee_name,
        assignee_bot_id: owner.assignee_bot_id,
      };
    });

  return sendJson(res, 200, {
    data: {
      date,
      timezone: zone,
      tasks: runnerTasks,
      contacts: cleanContacts,
    },
    meta: { source, timestamp: new Date().toISOString() },
  });
}

// Folder Delete & Folder Kanban Columns
async function handleDeleteFolder(grant: AssistantGrant, folderId: string, res: any) {
  const existing = await getDocById(grant, "folders", folderId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Folder not found.");
  const [tasks, cols] = await Promise.all([
    getCollectionDocs(grant, "tasks"),
    getCollectionDocs(grant, "folder_columns"),
  ]);
  await Promise.all([
    ...tasks.filter((t) => t.folder_id === folderId).map((t) => saveDoc(grant, "tasks", t.id, { folder_id: null, kanban_column_id: null, updated_at: new Date().toISOString() }, true)),
    ...cols.filter((c) => c.folder_id === folderId).map((c) => deleteDocById(grant, "folder_columns", c.id)),
    deleteDocById(grant, "folders", folderId),
  ]);
  await auditLog(grant, "folders:delete", folderId, existing.name);
  return sendJson(res, 200, { data: { id: folderId, deleted: true } });
}

async function handleGetFolderColumns(grant: AssistantGrant, folderId: string, res: any) {
  const cols = (await getCollectionDocs(grant, "folder_columns"))
    .filter((c) => c.folder_id === folderId)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  return sendJson(res, 200, { data: cols });
}

async function handleCreateFolderColumn(grant: AssistantGrant, folderId: string, body: any, res: any) {
  const folder = await getDocById(grant, "folders", folderId);
  if (!folder || folder._deleting) return sendError(res, 404, "NOT_FOUND", "Folder not found.");
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 100) return sendError(res, 400, "VALIDATION_ERROR", "Column name must be 1..100 characters.");
  const existingCols = (await getCollectionDocs(grant, "folder_columns")).filter((c) => c.folder_id === folderId);
  const id = `col_${Date.now()}_${randomBytes(5).toString("hex")}`;
  const now = new Date().toISOString();
  const created = await saveDoc(grant, "folder_columns", id, {
    id,
    user_id: grant.userId,
    folder_id: folderId,
    name,
    color: typeof body?.color === "string" ? body.color.trim().slice(0, 30) : null,
    position: typeof body?.position === "number" ? body.position : existingCols.length,
    created_at: now,
    updated_at: now,
  }, false);
  await auditLog(grant, "folders:create_column", id, name);
  return sendJson(res, 201, { data: created });
}

async function handlePatchFolderColumn(grant: AssistantGrant, folderId: string, colId: string, body: any, res: any) {
  const col = await getDocById(grant, "folder_columns", colId);
  if (!col || col.folder_id !== folderId) return sendError(res, 404, "NOT_FOUND", "Folder column not found.");
  const patch: Record<string, any> = {};
  if (typeof body?.name === "string" && body.name.trim()) patch.name = body.name.trim().slice(0, 100);
  if (body?.color !== undefined) patch.color = typeof body.color === "string" ? body.color.trim().slice(0, 30) : null;
  if (typeof body?.position === "number" && Number.isFinite(body.position)) patch.position = body.position;
  if (Object.keys(patch).length === 0) return sendError(res, 400, "VALIDATION_ERROR", "No valid column fields provided.");
  patch.updated_at = new Date().toISOString();
  const updated = await saveDoc(grant, "folder_columns", colId, patch, true);
  return sendJson(res, 200, { data: updated });
}

async function handleDeleteFolderColumn(grant: AssistantGrant, folderId: string, colId: string, res: any) {
  const col = await getDocById(grant, "folder_columns", colId);
  if (!col || col.folder_id !== folderId) return sendError(res, 404, "NOT_FOUND", "Folder column not found.");
  const tasks = (await getCollectionDocs(grant, "tasks")).filter((t) => t.kanban_column_id === colId);
  await Promise.all([
    ...tasks.map((t) => saveDoc(grant, "tasks", t.id, { kanban_column_id: null, updated_at: new Date().toISOString() }, true)),
    deleteDocById(grant, "folder_columns", colId),
  ]);
  return sendJson(res, 200, { data: { id: colId, deleted: true } });
}

async function handleDeleteMemory(grant: AssistantGrant, memoryId: string, res: any) {
  const existing = await getDocById(grant, "notes", memoryId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Memory or note not found.");
  await deleteDocById(grant, "notes", memoryId);
  await auditLog(grant, "memories:delete", memoryId, existing.title || "Note");
  return sendJson(res, 200, { data: { id: memoryId, deleted: true } });
}

async function handleGetPlanSnapshot(grant: AssistantGrant, query: any, req: any, res: any) {
  const zone = normalizeTimeZone(query.timezone || query.schedule_timezone || "UTC");
  if (!zone) return sendError(res, 400, "VALIDATION_ERROR", "An IANA timezone is required.");
  const date = typeof query.date === "string" && query.date.trim()
    ? query.date.trim()
    : localDayOf(new Date(), zone);
  if (!isCalendarDate(date)) return sendError(res, 400, "VALIDATION_ERROR", "'date' must be a valid YYYY-MM-DD date.");

  const canTasks = grantAllows(grant.userId, grant, "tasks:read");
  const canFolders = grantAllows(grant.userId, grant, "folders:read");
  const canHabits = grantAllows(grant.userId, grant, "habits:read");
  const canCheckins = grantAllows(grant.userId, grant, "checkins:read");
  const canFocus = grantAllows(grant.userId, grant, "focus:read");
  const canMind = grantAllows(grant.userId, grant, "mind:read");
  const canMemories = grantAllows(grant.userId, grant, "memories:read") || grantAllows(grant.userId, grant, "notes:read");

  if (!canTasks && !canFolders && !canHabits && !canCheckins && !canFocus && !canMind && !canMemories) {
    return sendError(res, 403, "FORBIDDEN", "At least one read scope is required.");
  }

  const liveProvider = typeof req?._getLiveBotTasks === "function" ? req._getLiveBotTasks : null;
  const live = canTasks && liveProvider ? await liveProvider(grant.userId) : null;
  if (live && live.quotaExceeded) {
    return sendError(res, 429, "QUOTA_EXCEEDED", "Firestore daily quota exceeded; backing off automatically.");
  }
  const hasLive = Boolean(live && Array.isArray(live.tasks));

  const [tasks, folders, folderColumns, tags, taskTags, contacts, taskContacts, stepLists, taskSteps, habits, checkinDoc, sessions, mindGoals, mindValuesDoc, notes] = await Promise.all([
    canTasks ? (hasLive ? Promise.resolve(live.tasks) : getCollectionDocs(grant, "tasks")) : Promise.resolve([]),
    canFolders ? getCollectionDocs(grant, "folders") : Promise.resolve([]),
    canFolders ? getCollectionDocs(grant, "folder_columns") : Promise.resolve([]),
    canTasks ? getCollectionDocs(grant, "tags") : Promise.resolve([]),
    canTasks ? getCollectionDocs(grant, "task_tags") : Promise.resolve([]),
    canTasks ? (hasLive ? Promise.resolve(live.contacts) : getCollectionDocs(grant, "contacts")) : Promise.resolve([]),
    canTasks ? (hasLive ? Promise.resolve(live.taskContacts) : getCollectionDocs(grant, "task_contacts")) : Promise.resolve([]),
    canTasks ? getCollectionDocs(grant, "task_step_lists") : Promise.resolve([]),
    canTasks ? getCollectionDocs(grant, "task_steps") : Promise.resolve([]),
    canHabits ? getCollectionDocs(grant, "habits") : Promise.resolve([]),
    canCheckins ? getDocById(grant, "daily_checkins", date) : Promise.resolve(null),
    canFocus ? getCollectionDocs(grant, "pomodoro_sessions") : Promise.resolve([]),
    canMind ? getCollectionDocs(grant, "mind_goals") : Promise.resolve([]),
    canMind ? getDocById(grant, "mind_settings", "values") : Promise.resolve(null),
    canMemories ? getCollectionDocs(grant, "notes") : Promise.resolve([]),
  ]);

  const folderNameById = new Map<string, string>();
  const cleanFolders = folders
    .filter((f) => !f._deleting)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((f) => {
      folderNameById.set(f.id, f.name);
      return { id: f.id, name: f.name, color: f.color ?? null, icon: f.icon ?? null, parent_id: f.parent_id ?? null, position: f.position ?? 0 };
    });

  const tagIdsByTask = new Map<string, string[]>();
  for (const tt of taskTags) {
    if (!tt.task_id || !tt.tag_id) continue;
    const arr = tagIdsByTask.get(tt.task_id) ?? [];
    if (!arr.includes(tt.tag_id)) arr.push(tt.tag_id);
    tagIdsByTask.set(tt.task_id, arr);
  }

  const contactIdsByTask = new Map<string, string[]>();
  for (const tc of taskContacts) {
    if (!tc.task_id || !tc.contact_id) continue;
    const arr = contactIdsByTask.get(tc.task_id) ?? [];
    if (!arr.includes(tc.contact_id)) arr.push(tc.contact_id);
    contactIdsByTask.set(tc.task_id, arr);
  }
  const cleanContacts = sortContacts(contacts.filter((c) => !c._deleting).map(contactView));
  const contactsById = new Map<string, any>();
  for (const c of cleanContacts) {
    contactsById.set(c.id, c);
  }

  const childCounts = new Map<string, { total: number; done: number }>();
  const activeTasks = tasks.filter((t) => !t._deleting);
  for (const t of activeTasks) {
    if (!t.parent_id) continue;
    const c = childCounts.get(t.parent_id) ?? { total: 0, done: 0 };
    c.total += 1;
    if (t.completed) c.done += 1;
    childCounts.set(t.parent_id, c);
  }

  const listTaskMap = new Map<string, string>();
  const cleanStepLists = stepLists
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((l) => {
      listTaskMap.set(l.id, l.task_id);
      return { id: l.id, task_id: l.task_id, title: l.title || "چک‌لیست", style: l.style || "checkbox", position: l.position ?? 0 };
    });
  const stepCountsByTask = new Map<string, { total: number; done: number }>();
  const cleanSteps = taskSteps
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((s) => {
      const tid = listTaskMap.get(s.list_id);
      if (tid) {
        const c = stepCountsByTask.get(tid) ?? { total: 0, done: 0 };
        c.total += 1;
        if (s.completed) c.done += 1;
        stepCountsByTask.set(tid, c);
      }
      return { id: s.id, list_id: s.list_id, text: s.text || "", completed: Boolean(s.completed), position: s.position ?? 0 };
    });

  const recentCompletedCutoff = shiftCalendarDay(date, -21);
  const topTasks: any[] = [];
  let todayTotal = 0;
  let todayDone = 0;
  let overdueCount = 0;

  for (const t of activeTasks) {
    const day = taskDayOf(t, zone);
    const isToday = day === date;
    const isOverdue = Boolean(day && day < date && !t.completed);
    if (!t.parent_id) {
      if (isToday) {
        todayTotal += 1;
        if (t.completed) todayDone += 1;
      }
      if (isOverdue) overdueCount += 1;
    }
    // Keep all open tasks + recently completed tasks (21d) for list, kanban, and calendar
    const compDay = typeof t.completed_at === "string" ? t.completed_at.slice(0, 10) : null;
    if (t.completed && !isToday && compDay && compDay < recentCompletedCutoff) continue;

    const linkedContactIds = [...(contactIdsByTask.get(t.id) ?? [])];
    if (typeof t.assignee_contact_id === "string" && t.assignee_contact_id && !linkedContactIds.includes(t.assignee_contact_id)) {
      linkedContactIds.unshift(t.assignee_contact_id);
    }
    const effectiveAssigneeId = t.assignee_contact_id ?? linkedContactIds[0] ?? null;
    const owner = resolveTaskOwner({ assignee_contact_id: effectiveAssigneeId }, contactsById);
    topTasks.push({
      ...t,
      local_day: day,
      is_today: isToday,
      is_overdue: isOverdue,
      folder_name: t.folder_id ? (folderNameById.get(t.folder_id) ?? null) : null,
      tag_ids: tagIdsByTask.get(t.id) ?? [],
      contact_ids: linkedContactIds,
      assignee_contact_id: effectiveAssigneeId,
      owner_type: owner.owner_type,
      assignee_name: owner.assignee_name,
      assignee_bot_id: owner.assignee_bot_id,
      subtask_count: childCounts.get(t.id)?.total ?? 0,
      subtask_done_count: childCounts.get(t.id)?.done ?? 0,
      step_count: stepCountsByTask.get(t.id)?.total ?? 0,
      step_done_count: stepCountsByTask.get(t.id)?.done ?? 0,
    });
  }

  const priorityRank = (p: any) => (p === "urgent" ? 0 : p === "high" ? 1 : p === "medium" ? 2 : p === "low" ? 3 : 4);
  topTasks.sort((a, b) => {
    if (Boolean(a.completed) !== Boolean(b.completed)) return a.completed ? 1 : -1;
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    const pr = priorityRank(a.priority) - priorityRank(b.priority);
    if (pr !== 0) return pr;
    return String(a.local_day || "9999-99-99").localeCompare(String(b.local_day || "9999-99-99"));
  });

  const cleanColumns = folderColumns
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((c) => ({ id: c.id, folder_id: c.folder_id, name: c.name, color: c.color ?? null, position: c.position ?? 0 }));

  const cleanTags = tags
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "fa"))
    .map((t) => ({ id: t.id, name: t.name, color: t.color ?? null }));

  const habitItems = habits.map((h) => {
    const view = habitView(h);
    return {
      ...view,
      completed_today: view.completed_dates.includes(date),
      streak: computeHabitStreak(view.completed_dates, date),
    };
  });
  habitItems.sort((a, b) => Number(a.completed_today) - Number(b.completed_today) || b.streak - a.streak);

  const weekStart = shiftCalendarDay(date, -6);
  let focusTodayMinutes = 0;
  let focusTodaySessions = 0;
  let focusWeekMinutes = 0;
  let focusWeekSessions = 0;
  for (const s of sessions) {
    const rawEnd = typeof s.ended_at === "string" ? s.ended_at : typeof s.started_at === "string" ? s.started_at : null;
    if (!rawEnd || Number.isNaN(Date.parse(rawEnd))) continue;
    const sDay = localDayOf(new Date(rawEnd), zone);
    const mins = typeof s.duration_minutes === "number" && Number.isFinite(s.duration_minutes) && s.duration_minutes > 0 ? s.duration_minutes : 0;
    if (sDay >= weekStart && sDay <= date) {
      focusWeekMinutes += mins;
      focusWeekSessions += 1;
    }
    if (sDay === date) {
      focusTodayMinutes += mins;
      focusTodaySessions += 1;
    }
  }

  const horizonOrder: Record<string, number> = { today: 0, week: 1, month: 2, quarter: 3, year: 4 };
  const goalViews = mindGoals.map(mindGoalView).sort(
    (a, b) => (horizonOrder[a.horizon ?? "year"] ?? 5) - (horizonOrder[b.horizon ?? "year"] ?? 5),
  );

  const visibleNotes = (grantAllows(grant.userId, grant, "memories:read")
    ? notes
    : notes.filter((n) => (!n.kind || n.kind === "note") && !n.task_id))
    .filter((n) => !n._deleting)
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")))
    .slice(0, 60)
    .map((n) => ({
      id: n.id,
      title: n.title || "بدون عنوان",
      content: typeof n.content === "string" ? n.content : "",
      excerpt: typeof n.content === "string" ? n.content.slice(0, 180) : "",
      kind: n.kind === "diary" ? "diary" : "note",
      pinned: Boolean(n.pinned),
      task_id: n.task_id ?? null,
      folder_id: n.folder_id ?? null,
      diary_date: n.diary_date ?? null,
      updated_at: n.updated_at ?? n.created_at ?? null,
    }));

  return sendJson(res, 200, {
    data: {
      date,
      timezone: zone,
      counts: {
        total_tasks: topTasks.filter((t) => !t.parent_id).length,
        open_tasks: topTasks.filter((t) => !t.parent_id && !t.completed).length,
        today_total: todayTotal,
        today_done: todayDone,
        today_open: Math.max(0, todayTotal - todayDone),
        overdue: overdueCount,
        open_total: topTasks.filter((t) => !t.parent_id && !t.completed).length,
        folders: cleanFolders.length,
        tags: cleanTags.length,
        contacts: cleanContacts.length,
        notes: visibleNotes.length,
        habits_done_today: habitItems.filter((h) => h.completed_today).length,
        habits_total: habitItems.length,
      },
      tasks: topTasks,
      folders: cleanFolders,
      folder_columns: cleanColumns,
      tags: cleanTags,
      contacts: cleanContacts,
      step_lists: cleanStepLists,
      steps: cleanSteps,
      habits: {
        items: habitItems,
        completed_today_count: habitItems.filter((h) => h.completed_today).length,
        total_count: habitItems.length,
      },
      checkin: checkinDoc ? checkinView(checkinDoc) : null,
      focus: {
        today_minutes: Math.round(focusTodayMinutes * 100) / 100,
        today_sessions: focusTodaySessions,
        week_minutes: Math.round(focusWeekMinutes * 100) / 100,
        week_sessions: focusWeekSessions,
      },
      mind: {
        goals: goalViews,
        values: mindValuesView(mindValuesDoc),
      },
      notes: visibleNotes,
    },
    meta: { timestamp: new Date().toISOString(), date, timezone: zone },
  });
}

// -------------------------------------------------------------
// Daily check-ins (چک‌این روزانه) — one document per calendar day
// -------------------------------------------------------------

function checkinView(doc: any) {
  return {
    id: doc.id,
    checkin_date: doc.checkin_date,
    mood: doc.mood ?? null,
    energy: doc.energy ?? null,
    focus: doc.focus ?? null,
    sleep_quality: doc.sleep_quality ?? null,
    stress: doc.stress ?? null,
    sleep_hours: doc.sleep_hours ?? null,
    notes: doc.notes ?? null,
    created_at: doc.created_at ?? null,
    updated_at: doc.updated_at ?? null,
  };
}

async function handleGetCheckins(grant: AssistantGrant, query: any, res: any) {
  const from = query.from;
  const to = query.to;
  if (from !== undefined && !isCalendarDate(from)) return sendError(res, 400, "VALIDATION_ERROR", "'from' must be a valid YYYY-MM-DD date.");
  if (to !== undefined && !isCalendarDate(to)) return sendError(res, 400, "VALIDATION_ERROR", "'to' must be a valid YYYY-MM-DD date.");
  if (from && to && from > to) return sendError(res, 400, "VALIDATION_ERROR", "'from' cannot be after 'to'.");

  let checkins = await getCollectionDocs(grant, "daily_checkins");
  if (from) checkins = checkins.filter((c) => String(c.checkin_date || c.id || "") >= from);
  if (to) checkins = checkins.filter((c) => String(c.checkin_date || c.id || "") <= to);
  checkins.sort((a, b) => String(b.checkin_date || b.id || "").localeCompare(String(a.checkin_date || a.id || "")));

  return sendJson(res, 200, paginateList(checkins.map(checkinView), Number(query.page || 1), Number(query.page_size || 50)));
}

async function handleGetCheckin(grant: AssistantGrant, date: string, res: any) {
  if (!isCalendarDate(date)) return sendError(res, 400, "VALIDATION_ERROR", "Check-in date must be a valid YYYY-MM-DD date.");
  const checkin = await getDocById(grant, "daily_checkins", date);
  if (!checkin) return sendError(res, 404, "NOT_FOUND", "Check-in not found.");
  return sendJson(res, 200, { data: checkinView(checkin) });
}

function validateCheckinFields(body: any): { patch: Record<string, any> } | { error: string } {
  const patch: Record<string, any> = {};
  for (const field of ["mood", "energy", "focus", "sleep_quality", "stress"] as const) {
    if (body?.[field] === undefined) continue;
    const invalid = invalidBoundedInteger(body[field], 1, 10, `'${field}'`);
    if (invalid) return { error: invalid };
    patch[field] = body[field];
  }

  if (body?.sleep_hours !== undefined) {
    const hours = body.sleep_hours;
    if (hours !== null && (typeof hours !== "number" || !Number.isFinite(hours) || hours < 0 || hours > 24)) {
      return { error: "'sleep_hours' must be a number between 0 and 24, or null." };
    }
    patch.sleep_hours = hours;
  }

  if (body?.notes !== undefined) {
    if (body.notes !== null && typeof body.notes !== "string") return { error: "'notes' must be a string or null." };
    if (typeof body.notes === "string" && body.notes.length > 2000) return { error: "'notes' cannot exceed 2000 characters." };
    patch.notes = body.notes;
  }

  return { patch };
}

async function handleSaveCheckin(grant: AssistantGrant, date: string, body: any, res: any) {
  if (!isCalendarDate(date)) return sendError(res, 400, "VALIDATION_ERROR", "Check-in date must be a valid YYYY-MM-DD date.");

  const validated = validateCheckinFields(body);
  if ("error" in validated) return sendError(res, 400, "VALIDATION_ERROR", validated.error);
  // A body carrying only a revision would create or touch an empty check-in.
  if (Object.keys(validated.patch).length === 0) {
    return sendError(res, 400, "VALIDATION_ERROR", "Provide at least one check-in field (mood, energy, focus, sleep_quality, stress, sleep_hours or notes).");
  }

  const now = new Date().toISOString();
  const patch = { ...validated.patch, checkin_date: date, updated_at: now };

  // The real store checks the revision and writes in one transaction, so two
  // writers on the same day cannot both win over each other's fields.
  if (!testStore.enabled) {
    const ref = adminDb().doc(`users/${grant.userId}/daily_checkins/${date}`);
    const outcome = await adminDb().runTransaction(async (tx) => {
      const snapshot = await tx.get(ref);
      const current = snapshot.exists ? { id: snapshot.id, ...snapshot.data() } : null;
      if (current && revisionConflict(current, body?.expected_revision)) return { status: "conflict" as const };
      if (current) {
        tx.update(ref, patch);
        return { status: "updated" as const, doc: { ...current, ...patch } };
      }
      const created = {
        id: date,
        user_id: grant.userId,
        checkin_date: date,
        mood: null,
        energy: null,
        focus: null,
        sleep_quality: null,
        stress: null,
        sleep_hours: null,
        notes: null,
        ...patch,
        created_at: now,
      };
      tx.set(ref, created);
      return { status: "created" as const, doc: created };
    });
    if (outcome.status === "conflict") {
      return sendError(res, 409, "REVISION_CONFLICT", "The check-in changed since it was read. Read it again before writing.");
    }
    // Audit records the day only: never the mood, sleep or notes text.
    await auditLog(grant, "checkins:save", date);
    return sendJson(res, outcome.status === "created" ? 201 : 200, {
      data: checkinView({ id: date, ...outcome.doc }),
      meta: { action: outcome.status, timestamp: now },
    });
  }

  // The test store is in-process, so its revision check stays here.
  const existing = await getDocById(grant, "daily_checkins", date);
  if (existing && revisionConflict(existing, body?.expected_revision)) {
    return sendError(res, 409, "REVISION_CONFLICT", "The check-in changed since it was read. Read it again before writing.");
  }

  let saved: any;
  if (existing) {
    saved = await saveDoc(grant, "daily_checkins", date, patch, true);
  } else {
    saved = await saveDoc(grant, "daily_checkins", date, {
      id: date,
      checkin_date: date,
      mood: null,
      energy: null,
      focus: null,
      sleep_quality: null,
      stress: null,
      sleep_hours: null,
      notes: null,
      ...patch,
      created_at: now,
    }, false);
  }

  // Audit records the day only: never the mood, sleep or notes text.
  await auditLog(grant, "checkins:save", date);
  return sendJson(res, existing ? 200 : 201, {
    data: checkinView(saved),
    meta: { action: existing ? "updated" : "created", timestamp: now },
  });
}

// -------------------------------------------------------------
// Mind goals & values (اهداف ذهنی و ارزش‌ها)
// -------------------------------------------------------------

function mindGoalView(doc: any) {
  const view: Record<string, any> = { id: doc.id, domain: doc.domain, text: doc.text };
  // `horizon` is stored only when the client supplied one; never a default.
  if (doc.horizon !== undefined && doc.horizon !== null) view.horizon = doc.horizon;
  view.created_at = doc.created_at ?? null;
  view.updated_at = doc.updated_at ?? null;
  return view;
}

function invalidMindDomain(value: unknown): string | null {
  if (typeof value !== "string" || !(MIND_VALUE_DOMAINS as readonly string[]).includes(value)) {
    return `'domain' must be one of: ${MIND_VALUE_DOMAINS.join(", ")}.`;
  }
  return null;
}

function invalidMindHorizon(value: unknown): string | null {
  if (typeof value !== "string" || !(MIND_GOAL_HORIZONS as readonly string[]).includes(value)) {
    return `'horizon' must be one of: ${MIND_GOAL_HORIZONS.join(", ")}.`;
  }
  return null;
}

function invalidMindText(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return "'text' is required.";
  if (value.trim().length > 2000) return "'text' cannot exceed 2000 characters.";
  return null;
}

async function handleGetMindGoals(grant: AssistantGrant, query: any, res: any) {
  if (query.domain !== undefined && invalidMindDomain(query.domain)) {
    return sendError(res, 400, "VALIDATION_ERROR", invalidMindDomain(query.domain)!);
  }
  if (query.horizon !== undefined && invalidMindHorizon(query.horizon)) {
    return sendError(res, 400, "VALIDATION_ERROR", invalidMindHorizon(query.horizon)!);
  }

  let goals = await getCollectionDocs(grant, "mind_goals");
  if (query.domain !== undefined) goals = goals.filter((g) => g.domain === query.domain);
  if (query.horizon !== undefined) goals = goals.filter((g) => g.horizon === query.horizon);
  goals.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));

  return sendJson(res, 200, paginateList(goals.map(mindGoalView), Number(query.page || 1), Number(query.page_size || 50)));
}

async function handleCreateMindGoal(grant: AssistantGrant, body: any, req: any, res: any) {
  const domainError = invalidMindDomain(body?.domain);
  if (domainError) return sendError(res, 400, "VALIDATION_ERROR", domainError);
  const textError = invalidMindText(body?.text);
  if (textError) return sendError(res, 400, "VALIDATION_ERROR", textError);
  if (body?.horizon !== undefined && body?.horizon !== null) {
    const horizonError = invalidMindHorizon(body.horizon);
    if (horizonError) return sendError(res, 400, "VALIDATION_ERROR", horizonError);
  }

  const idempotencyKey = getIdempotencyKey(req, body);
  if (idempotencyKey && idempotencyKey.length > 2048) {
    return sendError(res, 400, "VALIDATION_ERROR", "Idempotency key is too long.");
  }

  const now = new Date().toISOString();
  const id = `goal_${Date.now()}_${randomBytes(6).toString("hex")}`;
  const goalData: any = {
    id,
    user_id: grant.userId,
    domain: body.domain,
    text: body.text.trim(),
    ...(body.horizon !== undefined && body.horizon !== null ? { horizon: body.horizon } : {}),
    created_at: now,
    updated_at: now,
  };

  const responseBody = { data: mindGoalView(goalData), meta: { action: "created", timestamp: now } };

  if (idempotencyKey) {
    // The goal text is personal reflection; audit keeps only the entity id.
    const result = await createEntityIdempotently(
      grant, idempotencyKey, "mind_goal_create", body, "mind_goals", goalData, responseBody, "mind_goal:create", null,
    );
    if (result.status === 409) return sendError(res, 409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different goal input.");
    return sendJson(res, result.status, result.body);
  }

  const created = await saveDoc(grant, "mind_goals", id, goalData, false);
  await auditLog(grant, "mind_goal:create", id);
  return sendJson(res, 201, { ...responseBody, data: mindGoalView(created) });
}

async function handlePatchMindGoal(grant: AssistantGrant, goalId: string, body: any, res: any) {
  const existing = await getDocById(grant, "mind_goals", goalId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Goal not found.");
  if (revisionConflict(existing, body?.expected_revision)) {
    return sendError(res, 409, "REVISION_CONFLICT", "The goal changed since it was read. Read it again before editing.");
  }

  const patch: Record<string, any> = {};
  if (body?.domain !== undefined) {
    const domainError = invalidMindDomain(body.domain);
    if (domainError) return sendError(res, 400, "VALIDATION_ERROR", domainError);
    patch.domain = body.domain;
  }
  if (body?.text !== undefined) {
    const textError = invalidMindText(body.text);
    if (textError) return sendError(res, 400, "VALIDATION_ERROR", textError);
    patch.text = body.text.trim();
  }
  if (body?.horizon !== undefined) {
    if (body.horizon === null) {
      patch.horizon = null;
    } else {
      const horizonError = invalidMindHorizon(body.horizon);
      if (horizonError) return sendError(res, 400, "VALIDATION_ERROR", horizonError);
      patch.horizon = body.horizon;
    }
  }
  if (Object.keys(patch).length === 0) {
    return sendError(res, 400, "VALIDATION_ERROR", "No valid editable fields provided.");
  }

  const now = new Date().toISOString();
  const updated = await saveDoc(grant, "mind_goals", goalId, { ...patch, updated_at: now }, true);
  await auditLog(grant, "mind_goal:update", goalId);

  return sendJson(res, 200, { data: mindGoalView(updated), meta: { action: "updated", timestamp: now } });
}

async function handleDeleteMindGoal(grant: AssistantGrant, goalId: string, res: any) {
  const existing = await getDocById(grant, "mind_goals", goalId);
  if (!existing) return sendError(res, 404, "NOT_FOUND", "Goal not found.");

  await deleteDocById(grant, "mind_goals", goalId);
  await auditLog(grant, "mind_goal:delete", goalId);
  return sendJson(res, 200, { data: { id: goalId, deleted: true } });
}

function mindValuesView(doc: any) {
  const values = doc?.values && typeof doc.values === "object" && !Array.isArray(doc.values) ? doc.values : {};
  return { values, updated_at: typeof doc?.updated_at === "string" ? doc.updated_at : null };
}

async function handleGetMindValues(grant: AssistantGrant, res: any) {
  const doc = await getDocById(grant, "mind_settings", "values");
  return sendJson(res, 200, { data: mindValuesView(doc) });
}

/** Only the submitted domains and fields move; every other domain stays as it was. */
function mergedMindValues(stored: any, submitted: any, domains: readonly string[]): Record<string, any> {
  const storedValues = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  const merged: Record<string, any> = { ...storedValues };
  for (const domain of domains) {
    const before = merged[domain] && typeof merged[domain] === "object" && !Array.isArray(merged[domain]) ? merged[domain] : {};
    merged[domain] = { ...before, ...(submitted as any)[domain] };
  }
  return merged;
}

async function handlePatchMindValues(grant: AssistantGrant, body: any, res: any) {
  const submitted = body?.values;
  if (!submitted || typeof submitted !== "object" || Array.isArray(submitted)) {
    return sendError(res, 400, "VALIDATION_ERROR", "'values' must be an object keyed by domain.");
  }
  const domains = Object.keys(submitted);
  if (domains.length === 0) return sendError(res, 400, "VALIDATION_ERROR", "Provide at least one domain in 'values'.");

  const allowedFields = ["importance", "consistency", "value", "constraints"];
  for (const domain of domains) {
    if (!(MIND_VALUE_DOMAINS as readonly string[]).includes(domain)) {
      return sendError(res, 400, "VALIDATION_ERROR", `Unknown value domain: ${domain}.`);
    }
    const entry = (submitted as any)[domain];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return sendError(res, 400, "VALIDATION_ERROR", `'values.${domain}' must be an object.`);
    }
    for (const field of Object.keys(entry)) {
      if (!allowedFields.includes(field)) return sendError(res, 400, "VALIDATION_ERROR", `Unknown field '${field}' in 'values.${domain}'.`);
    }
    for (const field of ["importance", "consistency"] as const) {
      if (entry[field] === undefined) continue;
      const invalid = invalidBoundedInteger(entry[field], 0, 10, `'values.${domain}.${field}'`);
      if (invalid) return sendError(res, 400, "VALIDATION_ERROR", invalid);
    }
    for (const field of ["value", "constraints"] as const) {
      if (entry[field] === undefined) continue;
      if (entry[field] !== null && typeof entry[field] !== "string") {
        return sendError(res, 400, "VALIDATION_ERROR", `'values.${domain}.${field}' must be a string or null.`);
      }
      if (typeof entry[field] === "string" && entry[field].length > 2000) {
        return sendError(res, 400, "VALIDATION_ERROR", `'values.${domain}.${field}' cannot exceed 2000 characters.`);
      }
    }
  }

  // The real store merges inside a transaction: a concurrent write to another
  // domain must never be overwritten by a stale read.
  if (!testStore.enabled) {
    const ref = adminDb().doc(`users/${grant.userId}/mind_settings/values`);
    const outcome = await adminDb().runTransaction(async (tx) => {
      const snapshot = await tx.get(ref);
      const current = snapshot.exists ? { id: snapshot.id, ...snapshot.data() } : null;
      if (current && revisionConflict(current, body?.expected_revision)) return { conflict: true as const };
      const merged = mergedMindValues(current?.values, submitted, domains);
      const timestamp = new Date().toISOString();
      if (current) tx.update(ref, { values: merged, updated_at: timestamp });
      else {
        tx.set(ref, { id: "values", user_id: grant.userId, values: merged, created_at: timestamp, updated_at: timestamp });
      }
      return { conflict: false as const, merged, timestamp, created: !current };
    });
    if (outcome.conflict) {
      return sendError(res, 409, "REVISION_CONFLICT", "Values changed since they were read. Read them again before writing.");
    }
    await auditLog(grant, "mind_values:update", "values");
    return sendJson(res, 200, {
      data: { values: outcome.merged, updated_at: outcome.timestamp },
      meta: { action: outcome.created ? "created" : "updated", timestamp: outcome.timestamp },
    });
  }

  const existing = await getDocById(grant, "mind_settings", "values");
  if (existing && revisionConflict(existing, body?.expected_revision)) {
    return sendError(res, 409, "REVISION_CONFLICT", "Values changed since they were read. Read them again before writing.");
  }

  // Merge only the submitted domains (and only their submitted fields); every
  // other domain stays exactly as it was.
  const merged = mergedMindValues(existing?.values, submitted, domains);

  const now = new Date().toISOString();
  if (existing) {
    await saveDoc(grant, "mind_settings", "values", { values: merged, updated_at: now }, true);
  } else {
    await saveDoc(grant, "mind_settings", "values", {
      id: "values",
      values: merged,
      created_at: now,
      updated_at: now,
    }, false);
  }

  await auditLog(grant, "mind_values:update", "values");
  return sendJson(res, 200, {
    data: { values: merged, updated_at: now },
    meta: { action: existing ? "updated" : "created", timestamp: now },
  });
}

// -------------------------------------------------------------
// Agent Me & Audit Log
// -------------------------------------------------------------

async function handleGetMe(grant: AssistantGrant, res: any) {
  return sendJson(res, 200, {
    data: {
      agent_id: grant.id,
      name: grant.name,
      scopes: grant.scopes,
      created_at: grant.createdAt,
      expires_at: grant.expiresAt,
      last_used_at: grant.lastUsedAt || null,
      status: grant.revokedAt ? "revoked" : Date.parse(grant.expiresAt) <= Date.now() ? "expired" : "active",
    },
  });
}

async function handleGetAuditLog(grant: AssistantGrant, query: any, res: any) {
  let logs: any[] = [];
  if (testStore.enabled) {
    logs = testStore.audit.filter((a) => a.userId === grant.userId && a.grantId === grant.id);
  } else {
    try {
      const snap = await adminDb()
        .collection(`users/${grant.userId}/assistant_audit`)
        .where("grantId", "==", grant.id)
        .limit(100)
        .get();
      logs = snap.docs.map((d) => d.data());
    } catch {
      logs = [];
    }
  }

  logs = logs.filter((entry) => {
    const domain = String(entry?.action || "").split(":")[0];
    const scopeByDomain: Record<string, AssistantScope> = {
      tasks: "tasks:read",
      folders: "folders:read",
      memories: "memories:read",
      calendar: "calendar:read",
      habits: "habits:read",
      checkins: "checkins:read",
      mind_goal: "mind:read",
      mind_values: "mind:read",
      focus: "focus:read",
    };
    const required = scopeByDomain[domain];
    if (required) return grantAllows(grant.userId, grant, required);
    return grantAllows(grant.userId, grant, "tasks:read");
  });

  logs.sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
  const page = Number(query.page || 1);
  const pageSize = Number(query.page_size || 50);

  return sendJson(res, 200, paginateList(logs, page, pageSize));
}

// -------------------------------------------------------------
// Unified Dispatcher: handleAgentRequest
// -------------------------------------------------------------

export async function handleAgentRequest(req: any, res: any): Promise<void> {
  if (handleCors(req, res)) return;

  const method = (req.method || "GET").toUpperCase();

  // HTTPS validation: in production headers
  const proto = req.headers?.["x-forwarded-proto"];
  if (proto && proto !== "https" && process.env.NODE_ENV === "production") {
    return sendError(res, 403, "HTTPS_REQUIRED", "Requests must be transmitted securely over HTTPS.");
  }

  // Rate limiting keyed by verified client network source (never unverified Authorization header)
  const forwardedFor = typeof req.headers?.["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"].split(",")[0].trim() : "";
  const clientSource = forwardedFor || req.socket?.remoteAddress || "global_client";
  const clientKey = createHash("sha256").update(`ip:${clientSource}`).digest("hex");
  const rateLimit = checkRateLimit(clientKey);
  res.setHeader("X-RateLimit-Remaining", String(rateLimit.remaining));
  if (!rateLimit.allowed) {
    res.setHeader("Retry-After", String(rateLimit.resetInSeconds));
    return sendError(res, 429, "RATE_LIMITED", "Too many requests. Please slow down.", {
      retry_after_seconds: rateLimit.resetInSeconds,
    });
  }

  // Extract path from req.url or req.query.path
  let pathname = "";
  try {
    const urlObj = new URL(req.url || "", "http://localhost");
    pathname = urlObj.pathname;
  } catch {
    pathname = req.url || "";
  }

  // If invoked via Vercel rewrite with query.path:
  if (req.query?.path) {
    const queryPath = Array.isArray(req.query.path) ? req.query.path.join("/") : req.query.path;
    if (queryPath) pathname = `/api/v1/agent/${queryPath}`;
  }

  // Normalize path by stripping trailing slash
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.slice(0, -1);
  }

  // Normalize relative path after /api/v1/agent
  const prefix = "/api/v1/agent";
  const subpath = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : pathname;
  const segments = subpath.split("/").filter(Boolean);

  res.setHeader("Cache-Control", "no-store");

  try {
    // 1. /api/v1/agent/me
    if (segments.length === 1 && segments[0] === "me" && method === "GET") {
      const grant = await authenticateAssistant(req, res);
      if (!grant) return;
      return handleGetMe(grant, res);
    }

    // 2. /api/v1/agent/audit-log
    if (segments.length === 1 && segments[0] === "audit-log" && method === "GET") {
      const grant = await authenticateAssistant(req, res);
      if (!grant) return;
      const canReadAudit =
        grantAllows(grant.userId, grant, "tasks:read") ||
        grantAllows(grant.userId, grant, "folders:read") ||
        grantAllows(grant.userId, grant, "memories:read") ||
        grantAllows(grant.userId, grant, "calendar:read") ||
        grantAllows(grant.userId, grant, "habits:read") ||
        grantAllows(grant.userId, grant, "checkins:read") ||
        grantAllows(grant.userId, grant, "mind:read") ||
        grantAllows(grant.userId, grant, "focus:read");
      if (!canReadAudit) {
        return sendError(res, 403, "FORBIDDEN", "Insufficient scope. At least one read scope is required.");
      }
      return handleGetAuditLog(grant, req.query || {}, res);
    }

    // 3. /api/v1/agent/tasks...
    if (segments[0] === "tasks") {
      // GET /api/v1/agent/tasks
      if (segments.length === 1 && method === "GET") {
        const grant = await authenticateAssistant(req, res, "tasks:read");
        if (!grant) return;
        return await handleGetTasks(grant, req.query || {}, req, res);
      }
      // POST /api/v1/agent/tasks
      if (segments.length === 1 && method === "POST") {
        const grant = await authenticateAssistant(req, res, "tasks:create");
        if (!grant) return;
        const body = await parseBody(req);
        return await handleCreateTask(grant, body, req, res);
      }
      // GET /api/v1/agent/tasks/:id
      if (segments.length === 2 && method === "GET") {
        const grant = await authenticateAssistant(req, res, "tasks:read");
        if (!grant) return;
        return handleGetTask(grant, segments[1], res);
      }
      // PATCH /api/v1/agent/tasks/:id
      if (segments.length === 2 && method === "PATCH") {
        const grant = await authenticateAssistant(req, res, "tasks:update");
        if (!grant) return;
        const body = await parseBody(req);
        return await handlePatchTask(grant, segments[1], body, res);
      }
      // DELETE /api/v1/agent/tasks/:id
      if (segments.length === 2 && method === "DELETE") {
        const grant = await authenticateAssistant(req, res, "tasks:delete");
        if (!grant) return;
        return await handleDeleteTask(grant, segments[1], res);
      }
      // GET /api/v1/agent/tasks/:id/detail
      if (segments.length === 3 && segments[2] === "detail" && method === "GET") {
        const grant = await authenticateAssistant(req, res, "tasks:read");
        if (!grant) return;
        return await handleGetTaskDetail(grant, segments[1], req, res);
      }
      // POST /api/v1/agent/tasks/:id/steps
      if (segments.length === 3 && segments[2] === "steps" && method === "POST") {
        const grant = await authenticateAssistant(req, res, "tasks:update");
        if (!grant) return;
        const body = await parseBody(req);
        return await handleAddTaskStep(grant, segments[1], body, res);
      }
      // POST /api/v1/agent/tasks/:id/step-lists
      if (segments.length === 3 && segments[2] === "step-lists" && method === "POST") {
        const grant = await authenticateAssistant(req, res, "tasks:update");
        if (!grant) return;
        const body = await parseBody(req);
        return await handleCreateTaskStepList(grant, segments[1], body, res);
      }
      // POST /api/v1/agent/tasks/:id/duplicate
      if (segments.length === 3 && segments[2] === "duplicate" && method === "POST") {
        const grant = await authenticateAssistant(req, res, "tasks:create");
        if (!grant) return;
        return await handleDuplicateTask(grant, segments[1], res);
      }
      // POST /api/v1/agent/tasks/:id/tags
      if (segments.length === 3 && segments[2] === "tags" && method === "POST") {
        const grant = await authenticateAssistant(req, res, "tasks:update");
        if (!grant) return;
        const body = await parseBody(req);
        return await handleToggleTaskTag(grant, segments[1], body, res);
      }
      // POST /api/v1/agent/tasks/:id/contacts
      if (segments.length === 3 && segments[2] === "contacts" && method === "POST") {
        const grant = await authenticateAssistant(req, res, "tasks:update");
        if (!grant) return;
        const body = await parseBody(req);
        return await handleAssignTaskContact(grant, segments[1], body, res);
      }
      // POST /api/v1/agent/tasks/:id/complete
      if (segments.length === 3 && segments[2] === "complete" && method === "POST") {
        const grant = await authenticateAssistant(req, res, "tasks:update");
        if (!grant) return;
        return handleCompleteTask(grant, segments[1], res);
      }
      // POST /api/v1/agent/tasks/:id/reopen
      if (segments.length === 3 && segments[2] === "reopen" && method === "POST") {
        const grant = await authenticateAssistant(req, res, "tasks:update");
        if (!grant) return;
        return handleReopenTask(grant, segments[1], res);
      }
    }

    // 4. /api/v1/agent/folders...
    if (segments[0] === "folders") {
      // GET /api/v1/agent/folders
      if (segments.length === 1 && method === "GET") {
        const grant = await authenticateAssistant(req, res, "folders:read");
        if (!grant) return;
        return handleGetFolders(grant, req.query || {}, res);
      }
      // POST /api/v1/agent/folders
      if (segments.length === 1 && method === "POST") {
        const grant = await authenticateAssistant(req, res, "folders:write");
        if (!grant) return;
        const body = await parseBody(req);
        return handleCreateFolder(grant, body, res);
      }
      // GET /api/v1/agent/folders/:id
      if (segments.length === 2 && method === "GET") {
        const grant = await authenticateAssistant(req, res, "folders:read");
        if (!grant) return;
        return handleGetFolder(grant, segments[1], res);
      }
      // PATCH /api/v1/agent/folders/:id
      if (segments.length === 2 && method === "PATCH") {
        const grant = await authenticateAssistant(req, res, "folders:write");
        if (!grant) return;
        const body = await parseBody(req);
        return handlePatchFolder(grant, segments[1], body, res);
      }
      // DELETE /api/v1/agent/folders/:id
      if (segments.length === 2 && method === "DELETE") {
        const grant = await authenticateAssistant(req, res, "folders:write");
        if (!grant) return;
        return await handleDeleteFolder(grant, segments[1], res);
      }
      // GET/POST /api/v1/agent/folders/:id/columns
      if (segments.length === 3 && segments[2] === "columns") {
        if (method === "GET") {
          const grant = await authenticateAssistant(req, res, "folders:read");
          if (!grant) return;
          return await handleGetFolderColumns(grant, segments[1], res);
        }
        if (method === "POST") {
          const grant = await authenticateAssistant(req, res, "folders:write");
          if (!grant) return;
          const body = await parseBody(req);
          return await handleCreateFolderColumn(grant, segments[1], body, res);
        }
      }
      // PATCH/DELETE /api/v1/agent/folders/:id/columns/:colId
      if (segments.length === 4 && segments[2] === "columns") {
        const grant = await authenticateAssistant(req, res, "folders:write");
        if (!grant) return;
        if (method === "PATCH") {
          const body = await parseBody(req);
          return await handlePatchFolderColumn(grant, segments[1], segments[3], body, res);
        }
        if (method === "DELETE") {
          return await handleDeleteFolderColumn(grant, segments[1], segments[3], res);
        }
      }
    }

    // 4b. /api/v1/agent/steps/:stepId
    if (segments[0] === "steps" && segments.length === 2) {
      const grant = await authenticateAssistant(req, res, "tasks:update");
      if (!grant) return;
      if (method === "PATCH") {
        const body = await parseBody(req);
        return await handlePatchTaskStep(grant, segments[1], body, res);
      }
      if (method === "DELETE") {
        return await handleDeleteTaskStep(grant, segments[1], res);
      }
    }

    // 4b2. /api/v1/agent/step-lists/:listId
    if (segments[0] === "step-lists" && segments.length === 2) {
      const grant = await authenticateAssistant(req, res, "tasks:update");
      if (!grant) return;
      if (method === "PATCH") {
        const body = await parseBody(req);
        return await handlePatchTaskStepList(grant, segments[1], body, res);
      }
      if (method === "DELETE") {
        return await handleDeleteTaskStepList(grant, segments[1], res);
      }
    }

    // 4c. /api/v1/agent/tags...
    if (segments[0] === "tags") {
      if (segments.length === 1 && method === "GET") {
        const grant = await authenticateAssistant(req, res, "tasks:read");
        if (!grant) return;
        return await handleGetTags(grant, res);
      }
      if (segments.length === 1 && method === "POST") {
        const grant = await authenticateAssistant(req, res, "tasks:create");
        if (!grant) return;
        const body = await parseBody(req);
        return await handleCreateTag(grant, body, res);
      }
      if (segments.length === 2 && method === "DELETE") {
        const grant = await authenticateAssistant(req, res, "tasks:delete");
        if (!grant) return;
        return await handleDeleteTag(grant, segments[1], res);
      }
    }

    // 4c2. /api/v1/agent/contacts... (مخاطبان و کانکتورهای ربات)
    if (segments[0] === "contacts") {
      if (segments.length === 1 && method === "GET") {
        const grant = await authenticateAssistant(req, res, "tasks:read");
        if (!grant) return;
        return await handleGetContacts(grant, req, res);
      }
      if (segments.length === 1 && method === "POST") {
        const grant = await authenticateAssistant(req, res, "tasks:create");
        if (!grant) return;
        const body = await parseBody(req);
        return await handleUpsertContact(grant, body, res);
      }
      if (segments.length === 2 && method === "PATCH") {
        const grant = await authenticateAssistant(req, res, "tasks:update");
        if (!grant) return;
        const body = await parseBody(req);
        return await handlePatchContact(grant, segments[1], body, res);
      }
      if (segments.length === 2 && method === "DELETE") {
        const grant = await authenticateAssistant(req, res, "tasks:delete");
        if (!grant) return;
        return await handleDeleteContact(grant, segments[1], res);
      }
    }

    // 4d. /api/v1/agent/plan-snapshot
    if (segments.length === 1 && segments[0] === "plan-snapshot") {
      if (method !== "GET") return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET on /api/v1/agent/plan-snapshot.");
      const grant = await authenticateAssistant(req, res);
      if (!grant) return;
      return await handleGetPlanSnapshot(grant, req.query || {}, req, res);
    }

    // 4d2. /api/v1/agent/bot-tasks (ultra-lightweight runner feed; 0 Firestore reads when backed by local-api onSnapshot)
    if (segments.length === 1 && segments[0] === "bot-tasks") {
      if (method !== "GET") return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET on /api/v1/agent/bot-tasks.");
      const grant = await authenticateAssistant(req, res, "tasks:read");
      if (!grant) return;
      return await handleGetBotTasks(grant, req.query || {}, req, res);
    }

    // 5. /api/v1/agent/memories...
    // Narrow general-note routes: legacy memories scopes remain compatible but
    // do not become an implicit entitlement on new OAuth connections.
    if (segments[0] === "notes") {
      const required = method === "GET" ? "notes:read" : method === "POST" ? "notes:create" : "notes:update";
      const grant = await authenticateAssistant(req, res, required);
      if (!grant) return;
      const general = (note: any) => (!note.kind || note.kind === "note") && !note.task_id;
      if (segments.length === 1 && method === "GET") {
        const notes = (await getCollectionDocs(grant, "notes")).filter(general);
        return sendJson(res, 200, paginateList(notes, Number(req.query?.page || 1), Number(req.query?.page_size || 50)));
      }
      if (segments.length === 1 && method === "POST") {
        const body = await parseBody(req);
        if (body.kind && body.kind !== "note" || body.task_id) return sendError(res, 403, "FORBIDDEN", "Only general notes are allowed.");
        return handleCreateMemory(grant, { ...body, kind: "note", task_id: null }, req, res);
      }
      if (segments.length === 2) {
        const note = await getDocById(grant, "notes", segments[1]);
        if (!note || !general(note)) return sendError(res, 404, "NOT_FOUND", "General note not found.");
        if (method === "GET") return sendJson(res, 200, { data: note });
        if (method === "PATCH") {
          const body = await parseBody(req);
          if (body.task_id || body.diary_date !== undefined || body.diary_mood !== undefined) return sendError(res, 403, "FORBIDDEN", "Only general note fields are allowed.");
          return handlePatchMemory(grant, segments[1], body, res);
        }
      }
    }
    if (segments[0] === "memories") {
      // GET /api/v1/agent/memories
      if (segments.length === 1 && method === "GET") {
        const grant = await authenticateAssistant(req, res, "memories:read");
        if (!grant) return;
        return handleGetMemories(grant, req.query || {}, res);
      }
      // POST /api/v1/agent/memories
      if (segments.length === 1 && method === "POST") {
        const grant = await authenticateAssistant(req, res, "memories:write");
        if (!grant) return;
        const body = await parseBody(req);
        return handleCreateMemory(grant, body, req, res);
      }
      // GET /api/v1/agent/memories/:id
      if (segments.length === 2 && method === "GET") {
        const grant = await authenticateAssistant(req, res, "memories:read");
        if (!grant) return;
        return handleGetMemory(grant, segments[1], res);
      }
      // PATCH /api/v1/agent/memories/:id
      if (segments.length === 2 && method === "PATCH") {
        const grant = await authenticateAssistant(req, res, "memories:write");
        if (!grant) return;
        const body = await parseBody(req);
        return handlePatchMemory(grant, segments[1], body, res);
      }
      // DELETE /api/v1/agent/memories/:id
      if (segments.length === 2 && method === "DELETE") {
        const grant = await authenticateAssistant(req, res, "memories:write");
        if (!grant) return;
        return await handleDeleteMemory(grant, segments[1], res);
      }
    }

    // 6. /api/v1/agent/schedule...
    if (segments[0] === "schedule") {
      if (segments.length === 2 && (segments[1] === "day" || segments[1] === "week" || segments[1] === "month")) {
        if (method !== "GET") return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET.");
        const grant = await authenticateAssistant(req, res, "calendar:read");
        if (!grant) return;
        return handleGetSchedule(grant, segments[1] as "day" | "week" | "month", req.query || {}, res);
      }
    }

    // 7. /api/v1/agent/calendar/events...
    if (segments[0] === "calendar" && segments[1] === "events") {
      // GET /api/v1/agent/calendar/events
      if (segments.length === 2 && method === "GET") {
        const grant = await authenticateAssistant(req, res, "calendar:read");
        if (!grant) return;
        return handleGetCalendarEvents(grant, req.query || {}, res);
      }
      // POST /api/v1/agent/calendar/events
      if (segments.length === 2 && method === "POST") {
        const grant = await authenticateAssistant(req, res, "calendar:write");
        if (!grant) return;
        const body = await parseBody(req);
        return await handleCreateCalendarEvent(grant, body, req, res);
      }
      // GET /api/v1/agent/calendar/events/:id
      if (segments.length === 3 && method === "GET") {
        const grant = await authenticateAssistant(req, res, "calendar:read");
        if (!grant) return;
        return await handleGetCalendarEvent(grant, segments[2], res);
      }
      // PATCH /api/v1/agent/calendar/events/:id
      if (segments.length === 3 && method === "PATCH") {
        const grant = await authenticateAssistant(req, res, "calendar:write");
        if (!grant) return;
        const body = await parseBody(req);
        return await handlePatchCalendarEvent(grant, segments[2], body, res);
      }
      // DELETE /api/v1/agent/calendar/events/:id
      if (segments.length === 3 && method === "DELETE") {
        const grant = await authenticateAssistant(req, res, "calendar:write");
        if (!grant) return;
        return await handleDeleteCalendarEvent(grant, segments[2], res);
      }
    }

    // 8. /api/v1/agent/habits...
    if (segments[0] === "habits") {
      if (segments.length === 1) {
        if (method === "GET") {
          const grant = await authenticateAssistant(req, res, "habits:read");
          if (!grant) return;
          return await handleGetHabits(grant, req.query || {}, res);
        }
        if (method === "POST") {
          const grant = await authenticateAssistant(req, res, "habits:write");
          if (!grant) return;
          const body = await parseBody(req);
          return await handleCreateHabit(grant, body, req, res);
        }
        return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET or POST on /api/v1/agent/habits.");
      }
      if (segments.length === 2) {
        if (method === "GET") {
          const grant = await authenticateAssistant(req, res, "habits:read");
          if (!grant) return;
          return handleGetHabit(grant, segments[1], res);
        }
        if (method === "PATCH") {
          const grant = await authenticateAssistant(req, res, "habits:write");
          if (!grant) return;
          const body = await parseBody(req);
          return await handlePatchHabit(grant, segments[1], body, res);
        }
        if (method === "DELETE") {
          const grant = await authenticateAssistant(req, res, "habits:write");
          if (!grant) return;
          return await handleDeleteHabit(grant, segments[1], res);
        }
        return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET, PATCH or DELETE on a habit.");
      }
      // POST /api/v1/agent/habits/:id/toggle-day
      if (segments.length === 3 && segments[2] === "toggle-day") {
        if (method !== "POST") return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use POST on /api/v1/agent/habits/:id/toggle-day.");
        const grant = await authenticateAssistant(req, res, "habits:write");
        if (!grant) return;
        const body = await parseBody(req);
        return await handleToggleHabitDay(grant, segments[1], body, res);
      }
    }

    // 8b. /api/v1/agent/focus/sessions...
    if (segments[0] === "focus" && segments[1] === "sessions" && segments.length === 2) {
      if (method === "GET") {
        const grant = await authenticateAssistant(req, res, "focus:read");
        if (!grant) return;
        return await handleGetFocusSessions(grant, req.query || {}, res);
      }
      if (method === "POST") {
        const grant = await authenticateAssistant(req, res, "focus:write");
        if (!grant) return;
        const body = await parseBody(req);
        return await handleCreateFocusSession(grant, body, req, res);
      }
      return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET or POST on /api/v1/agent/focus/sessions.");
    }

    // 8c. /api/v1/agent/today-summary
    if (segments.length === 1 && segments[0] === "today-summary") {
      if (method !== "GET") return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET on /api/v1/agent/today-summary.");
      const grant = await authenticateAssistant(req, res);
      if (!grant) return;
      return await handleGetTodaySummary(grant, req.query || {}, req, res);
    }

    // 8d. /api/v1/agent/search
    if (segments.length === 1 && segments[0] === "search") {
      if (method !== "GET") return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET on /api/v1/agent/search.");
      const grant = await authenticateAssistant(req, res);
      if (!grant) return;
      return await handleSearchWorkspace(grant, req.query || {}, res);
    }

    // 9. /api/v1/agent/checkins... (one document per calendar day)
    if (segments[0] === "checkins") {
      if (segments.length === 1) {
        if (method === "GET") {
          const grant = await authenticateAssistant(req, res, "checkins:read");
          if (!grant) return;
          return await handleGetCheckins(grant, req.query || {}, res);
        }
        return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET on /api/v1/agent/checkins.");
      }
      if (segments.length === 2) {
        if (method === "GET") {
          const grant = await authenticateAssistant(req, res, "checkins:read");
          if (!grant) return;
          return await handleGetCheckin(grant, segments[1], res);
        }
        if (method === "PUT") {
          const grant = await authenticateAssistant(req, res, "checkins:write");
          if (!grant) return;
          const body = await parseBody(req);
          return await handleSaveCheckin(grant, segments[1], body, res);
        }
        return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET or PUT on a daily check-in.");
      }
    }

    // 10. /api/v1/agent/mind/goals...
    if (segments[0] === "mind" && segments[1] === "goals") {
      if (segments.length === 2) {
        if (method === "GET") {
          const grant = await authenticateAssistant(req, res, "mind:read");
          if (!grant) return;
          return handleGetMindGoals(grant, req.query || {}, res);
        }
        if (method === "POST") {
          const grant = await authenticateAssistant(req, res, "mind:write");
          if (!grant) return;
          const body = await parseBody(req);
          return await handleCreateMindGoal(grant, body, req, res);
        }
        return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET or POST on /api/v1/agent/mind/goals.");
      }
      if (segments.length === 3) {
        if (method === "PATCH") {
          const grant = await authenticateAssistant(req, res, "mind:write");
          if (!grant) return;
          const body = await parseBody(req);
          return await handlePatchMindGoal(grant, segments[2], body, res);
        }
        if (method === "DELETE") {
          const grant = await authenticateAssistant(req, res, "mind:write");
          if (!grant) return;
          return await handleDeleteMindGoal(grant, segments[2], res);
        }
        return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use PATCH or DELETE on a goal.");
      }
    }

    // 11. /api/v1/agent/mind/values
    if (segments[0] === "mind" && segments[1] === "values") {
      if (segments.length === 2) {
        if (method === "GET") {
          const grant = await authenticateAssistant(req, res, "mind:read");
          if (!grant) return;
          return await handleGetMindValues(grant, res);
        }
        if (method === "PATCH") {
          const grant = await authenticateAssistant(req, res, "mind:write");
          if (!grant) return;
          const body = await parseBody(req);
          return await handlePatchMindValues(grant, body, res);
        }
        return sendError(res, 405, "METHOD_NOT_ALLOWED", "Use GET or PATCH on /api/v1/agent/mind/values.");
      }
    }

    return sendError(res, 404, "NOT_FOUND", `Endpoint not found: ${method} ${pathname}`);
  } catch (error: any) {
    if (sendRequestBodyError(res, error)) return;
    if (error instanceof InvalidTaskInputError) return sendError(res, 400, "VALIDATION_ERROR", error.message);
    if (error instanceof InvalidTaskPriorityError) return sendError(res, 400, "VALIDATION_ERROR", error.message);
    if (error instanceof InvalidTaskScheduleError) return sendError(res, 400, "VALIDATION_ERROR", error.message);
    if (error instanceof AssistantConfigurationError) return sendError(res, 503, "SERVICE_NOT_CONFIGURED", error.message);
    if (error?.code === 8 || /RESOURCE_EXHAUSTED|Quota exceeded/i.test(String(error?.message || error?.details || ""))) {
      console.warn("[AgentApi] Firestore quota exhausted (RESOURCE_EXHAUSTED)");
      return sendError(res, 429, "QUOTA_EXCEEDED", "Firestore daily quota exceeded; backing off automatically.");
    }
    console.error("[AgentApi] Internal server error", error);
    return sendError(res, 500, "INTERNAL_ERROR", "An unexpected error occurred.");
  }
}
