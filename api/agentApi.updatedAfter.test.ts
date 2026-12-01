import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createGrant, testStore, type AssistantGrant } from "./_lib/assistantAccess";
import { handleAgentRequest, resetIdempotencyCache } from "./_lib/agentApi";
import { resetRateLimits } from "./_lib/rateLimiter";

function createMockReqRes(options: {
  method?: string;
  url: string;
  token?: string;
  body?: any;
  headers?: Record<string, string>;
  query?: Record<string, any>;
}) {
  const req: any = {
    method: options.method || "GET",
    url: options.url,
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.headers || {}),
    },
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
  return (await createGrant("owner", "Updated-after agent", scopes, expires())).secret;
}

describe("Agent API: updated_after incremental list filter", () => {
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

  it("returns only tasks and folders changed after the watermark; invalid values fall back to the full list", async () => {
    const token = await grantAll();

    const f1 = await call(token, "POST", "/api/v1/agent/folders", { name: "Old Folder" });
    expect(f1.status).toBe(201);
    const t1 = await call(token, "POST", "/api/v1/agent/tasks", { title: "Old task", folder_id: f1.body.data.id });
    expect(t1.status).toBe(201);

    const watermark = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 10));

    const f2 = await call(token, "POST", "/api/v1/agent/folders", { name: "New Folder" });
    expect(f2.status).toBe(201);
    const t2 = await call(token, "POST", "/api/v1/agent/tasks", { title: "New task", folder_id: f2.body.data.id });
    expect(t2.status).toBe(201);

    // No filter: everything comes back.
    const all = await call(token, "GET", "/api/v1/agent/tasks?page_size=100");
    expect(all.status).toBe(200);
    expect(all.body.data.length).toBe(2);

    // With the watermark: only the newer task.
    const inc = await call(token, "GET", `/api/v1/agent/tasks?page_size=100&updated_after=${encodeURIComponent(watermark)}`);
    expect(inc.status).toBe(200);
    expect(inc.body.data.length).toBe(1);
    expect(inc.body.data[0].id).toBe(t2.body.data.id);

    // Folders behave the same; task_count is null in incremental mode.
    const incFolders = await call(token, "GET", `/api/v1/agent/folders?page_size=100&updated_after=${encodeURIComponent(watermark)}`);
    expect(incFolders.status).toBe(200);
    expect(incFolders.body.data.length).toBe(1);
    expect(incFolders.body.data[0].id).toBe(f2.body.data.id);
    expect(incFolders.body.data[0].task_count).toBeNull();

    // Full folder list still carries numeric counts.
    const allFolders = await call(token, "GET", "/api/v1/agent/folders?page_size=100");
    expect(allFolders.status).toBe(200);
    expect(allFolders.body.data.length).toBe(2);
    expect(typeof allFolders.body.data[0].task_count).toBe("number");

    // An invalid watermark is ignored, not an error.
    const bad = await call(token, "GET", "/api/v1/agent/tasks?page_size=100&updated_after=not-a-date");
    expect(bad.status).toBe(200);
    expect(bad.body.data.length).toBe(2);
  });
});
