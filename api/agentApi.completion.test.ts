import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createGrant, testStore, type AssistantGrant } from "./_lib/assistantAccess";
import { handleAgentRequest, resetIdempotencyCache } from "./_lib/agentApi";
import { resetRateLimits } from "./_lib/rateLimiter";

function createMockReqRes(options: {
  method?: string;
  url: string;
  token?: string;
  body?: any;
  query?: Record<string, any>;
}) {
  const req: any = {
    method: options.method || "GET",
    url: options.url,
    headers: { ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) },
    query: options.query || {},
    body: options.body || null,
  };
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: "",
    setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; },
    status(code: number) { this.statusCode = code; return this; },
    json(data: any) { this.body = JSON.stringify(data); return this; },
    end(data?: any) { if (data) this.body = typeof data === "string" ? data : JSON.stringify(data); },
  };
  return { req, res };
}

const expires = () => new Date(Date.now() + 86400000).toISOString();

async function call(token: string, method: string, url: string, body?: any) {
  const query = Object.fromEntries(new URL(url, "http://localhost").searchParams.entries());
  const { req, res } = createMockReqRes({ method, url, token, body, query });
  await handleAgentRequest(req, res);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

async function grantAll(): Promise<string> {
  const scopes: AssistantGrant["scopes"] = [
    "tasks:write", "folders:write", "memories:write", "calendar:write",
    "habits:write", "checkins:write", "mind:write", "focus:write",
  ];
  return (await createGrant("owner", "Completion agent", scopes, expires())).secret;
}

describe("Agent API completion: deletes, calendar delete, parent_id, archived, contacts", () => {
  beforeEach(() => {
    testStore.enabled = true;
    testStore.reset();
    resetRateLimits();
    resetIdempotencyCache();
  });

  afterEach(() => {
    testStore.reset();
    testStore.enabled = false;
  });

  it("deletes a task together with its subtasks and contact links", async () => {
    const token = await grantAll();
    const parent = await call(token, "POST", "/api/v1/agent/tasks", { title: "Parent" });
    expect(parent.status).toBe(201);
    const child = await call(token, "POST", "/api/v1/agent/tasks", { title: "Child", parent_id: parent.body.data.id });
    expect(child.status).toBe(201);
    expect(child.body.data.parent_id).toBe(parent.body.data.id);

    const del = await call(token, "DELETE", `/api/v1/agent/tasks/${parent.body.data.id}`);
    expect(del.status).toBe(200);
    expect(del.body.data.deleted).toBe(true);
    expect(del.body.data.deleted_count).toBe(2);

    expect((await call(token, "GET", `/api/v1/agent/tasks/${parent.body.data.id}`)).status).toBe(404);
    expect((await call(token, "GET", `/api/v1/agent/tasks/${child.body.data.id}`)).status).toBe(404);
    expect((await call(token, "DELETE", `/api/v1/agent/tasks/${parent.body.data.id}`)).status).toBe(404);
  });

  it("moves a subtask with PATCH parent_id and detaches it with null", async () => {
    const token = await grantAll();
    const a = await call(token, "POST", "/api/v1/agent/tasks", { title: "A" });
    const b = await call(token, "POST", "/api/v1/agent/tasks", { title: "B" });
    const child = await call(token, "POST", "/api/v1/agent/tasks", { title: "Child", parent_id: a.body.data.id });

    const moved = await call(token, "PATCH", `/api/v1/agent/tasks/${child.body.data.id}`, { parent_id: b.body.data.id });
    expect(moved.status).toBe(200);
    expect(moved.body.data.parent_id).toBe(b.body.data.id);

    const detached = await call(token, "PATCH", `/api/v1/agent/tasks/${child.body.data.id}`, { parent_id: null });
    expect(detached.status).toBe(200);
    expect(detached.body.data.parent_id).toBeNull();
  });

  it("deletes a folder without deleting its tasks", async () => {
    const token = await grantAll();
    const folder = await call(token, "POST", "/api/v1/agent/folders", { name: "Temp folder" });
    expect(folder.status).toBe(201);
    const task = await call(token, "POST", "/api/v1/agent/tasks", { title: "Inside", folder_id: folder.body.data.id });
    expect(task.status).toBe(201);

    const del = await call(token, "DELETE", `/api/v1/agent/folders/${folder.body.data.id}`);
    expect(del.status).toBe(200);
    expect((await call(token, "GET", `/api/v1/agent/folders/${folder.body.data.id}`)).status).toBe(404);

    const kept = await call(token, "GET", `/api/v1/agent/tasks/${task.body.data.id}`);
    expect(kept.status).toBe(200);
    expect(kept.body.data.folder_id).toBeNull();
  });

  it("deletes a memory note", async () => {
    const token = await grantAll();
    const mem = await call(token, "POST", "/api/v1/agent/memories", { title: "Scratch", content: "temp" });
    expect(mem.status).toBe(201);
    const del = await call(token, "DELETE", `/api/v1/agent/memories/${mem.body.data.id}`);
    expect(del.status).toBe(200);
    expect((await call(token, "GET", `/api/v1/agent/memories/${mem.body.data.id}`)).status).toBe(404);
  });

  it("creates, reads and deletes a calendar event", async () => {
    const token = await grantAll();
    const ev = await call(token, "POST", "/api/v1/agent/calendar/events", {
      title: "Dentist", start_at: "2027-01-10T09:00:00Z", check_conflict: false,
    });
    expect(ev.status).toBe(201);
    const id = ev.body.data.id;

    const got = await call(token, "GET", `/api/v1/agent/calendar/events/${id}`);
    expect(got.status).toBe(200);
    expect(got.body.data.title).toBe("Dentist");

    const del = await call(token, "DELETE", `/api/v1/agent/calendar/events/${id}`);
    expect(del.status).toBe(200);
    expect(del.body.data.deleted).toBe(true);
    expect((await call(token, "GET", `/api/v1/agent/calendar/events/${id}`)).status).toBe(404);
  });

  it("supports the archived status, distinct from completed", async () => {
    const token = await grantAll();
    const created = await call(token, "POST", "/api/v1/agent/tasks", { title: "Old", status: "archived" });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe("archived");
    expect(created.body.data.completed).toBe(false);

    const live = await call(token, "POST", "/api/v1/agent/tasks", { title: "Live" });
    const archived = await call(token, "PATCH", `/api/v1/agent/tasks/${live.body.data.id}`, { status: "archived" });
    expect(archived.status).toBe(200);
    expect(archived.body.data.status).toBe("archived");
    expect(archived.body.data.completed).toBe(false);

    const filtered = await call(token, "GET", "/api/v1/agent/tasks?status=archived");
    expect(filtered.status).toBe(200);
    expect(filtered.body.data.every((t: any) => t.status === "archived")).toBe(true);
    expect(filtered.body.data.length).toBe(2);

    const conflict = await call(token, "POST", "/api/v1/agent/tasks", { title: "Bad", status: "archived", completed: true });
    expect(conflict.status).toBe(400);
  });

  it("creates a bot contact, assigns it on create, and unassigns via the contacts endpoint", async () => {
    const token = await grantAll();
    const contact = await call(token, "POST", "/api/v1/agent/contacts", {
      display_name: "Sydney (سیدنی)", kind: "bot", bot_id: "bot-1", auto_execute: true, auto_complete: false,
    });
    expect(contact.status).toBe(201);
    const contactId = contact.body.data.id;

    const list = await call(token, "GET", "/api/v1/agent/contacts");
    expect(list.status).toBe(200);
    expect(list.body.data.some((c: any) => c.id === contactId && c.kind === "bot")).toBe(true);

    const task = await call(token, "POST", "/api/v1/agent/tasks", { title: "Bot job", assignee_contact_id: contactId });
    expect(task.status).toBe(201);
    expect(task.body.data.assignee_contact_id).toBe(contactId);
    expect(testStore.taskContacts.has(`${task.body.data.id}__${contactId}`)).toBe(true);

    const unassign = await call(token, "POST", `/api/v1/agent/tasks/${task.body.data.id}/contacts`, { contact_id: null });
    expect(unassign.status).toBe(200);
    expect(unassign.body.data.assignee_contact_id).toBeNull();
    expect(testStore.taskContacts.has(`${task.body.data.id}__${contactId}`)).toBe(false);

    const assign = await call(token, "POST", `/api/v1/agent/tasks/${task.body.data.id}/contacts`, { contact_id: contactId });
    expect(assign.status).toBe(200);
    expect(assign.body.data.assignee_contact_id).toBe(contactId);

    const badAssign = await call(token, "POST", "/api/v1/agent/tasks", { title: "Nope", assignee_contact_id: "missing-contact" });
    expect(badAssign.status).toBe(404);
  });
});
