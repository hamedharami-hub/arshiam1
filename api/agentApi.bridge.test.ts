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
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: any) {
      this.body = JSON.stringify(data);
      return this;
    },
    end(data?: any) {
      if (data) this.body = typeof data === "string" ? data : JSON.stringify(data);
    },
  };

  return { req, res };
}

const expires = () => new Date(Date.now() + 86400000).toISOString();

async function call(token: string, method: string, url: string, body?: any, headers?: Record<string, string>) {
  const query = Object.fromEntries(new URL(url, "http://localhost").searchParams.entries());
  const { req, res } = createMockReqRes({ method, url, token, body, headers, query });
  await handleAgentRequest(req, res);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

async function grantWith(scopes: AssistantGrant["scopes"]) {
  return (await createGrant("owner", "Bridge test agent", scopes, expires())).secret;
}

describe("Agent API: today-summary, habit toggle-day, focus sessions, and search", () => {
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

  it("toggles a habit day atomically and recalculates consecutive streak", async () => {
    const token = await grantWith(["habits:write"]);
    const created = await call(token, "POST", "/api/v1/agent/habits", {
      title: "Morning Walk",
      completed_dates: ["2026-11-21", "2026-11-22"],
      streak: 2,
    });
    expect(created.status).toBe(201);
    const habitId = created.body.data.id;

    // Tick 2026-11-23 -> streak becomes 3
    const checked = await call(token, "POST", `/api/v1/agent/habits/${habitId}/toggle-day`, {
      date: "2026-11-23",
      timezone: "Australia/Sydney",
    });
    expect(checked.status).toBe(200);
    expect(checked.body.meta.completed).toBe(true);
    expect(checked.body.data.completed_dates).toEqual(["2026-11-21", "2026-11-22", "2026-11-23"]);
    expect(checked.body.data.streak).toBe(3);

    // Toggle again -> unchecked, streak drops back to 2
    const unchecked = await call(token, "POST", `/api/v1/agent/habits/${habitId}/toggle-day`, {
      date: "2026-11-23",
      timezone: "Australia/Sydney",
    });
    expect(unchecked.status).toBe(200);
    expect(unchecked.body.meta.completed).toBe(false);
    expect(unchecked.body.data.completed_dates).toEqual(["2026-11-21", "2026-11-22"]);
    expect(unchecked.body.data.streak).toBe(2);
  });

  it("creates and summarizes focus/pomodoro sessions with idempotency", async () => {
    const token = await grantWith(["focus:write", "focus:read"]);
    const createRes = await call(
      token,
      "POST",
      "/api/v1/agent/focus/sessions",
      {
        duration_minutes: 25,
        task_id: "task_1",
        completed: true,
        ended_at: "2026-11-23T06:00:00.000Z",
      },
      { "Idempotency-Key": "focus-key-1" },
    );
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.duration_minutes).toBe(25);
    expect(createRes.body.data.task_id).toBe("task_1");

    // Replaying with the same idempotency key returns same record
    const replay = await call(
      token,
      "POST",
      "/api/v1/agent/focus/sessions",
      {
        duration_minutes: 25,
        task_id: "task_1",
        completed: true,
        ended_at: "2026-11-23T06:00:00.000Z",
      },
      { "Idempotency-Key": "focus-key-1" },
    );
    expect(replay.status).toBe(201);
    expect(replay.body.data.id).toBe(createRes.body.data.id);

    const listRes = await call(token, "GET", "/api/v1/agent/focus/sessions?days=30&timezone=UTC");
    expect(listRes.status).toBe(200);
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.summary.period_minutes).toBe(25);
  });

  it("returns consolidated today-summary and cross-entity search results", async () => {
    const token = await grantWith([
      "tasks:write",
      "folders:write",
      "memories:write",
      "habits:write",
      "checkins:write",
      "mind:write",
      "focus:write",
    ]);

    const folderRes = await call(token, "POST", "/api/v1/agent/folders", { name: "Pharmacy Study", color: "#3b82f6" });
    const folderId = folderRes.body.data.id;

    await call(token, "POST", "/api/v1/agent/tasks", {
      title: "Review OPRA Pharmacology",
      work_date: "2026-11-23",
      priority: "high",
      folder_id: folderId,
    });
    await call(token, "POST", "/api/v1/agent/tasks", {
      title: "Overdue invoice",
      work_date: "2026-11-20",
      priority: "urgent",
    });
    await call(token, "POST", "/api/v1/agent/habits", {
      title: "OPRA Flashcards",
      completed_dates: ["2026-11-23"],
    });
    await call(token, "PUT", "/api/v1/agent/checkins/2026-11-23", {
      mood: 8,
      energy: 7,
      focus: 9,
      sleep_hours: 7.5,
      notes: "Great momentum",
    });
    await call(token, "POST", "/api/v1/agent/mind/goals", {
      domain: "career",
      text: "Pass OPRA exam with confidence",
      horizon: "week",
    });
    await call(token, "POST", "/api/v1/agent/memories", {
      title: "OPRA Key Notes",
      content: "Beta blockers and ACE inhibitors summary",
      pinned: true,
    });
    await call(token, "POST", "/api/v1/agent/focus/sessions", {
      duration_minutes: 30,
      ended_at: "2026-11-23T05:30:00.000Z",
    });

    const summary = await call(token, "GET", "/api/v1/agent/today-summary?date=2026-11-23&timezone=UTC");
    expect(summary.status).toBe(200);
    expect(summary.body.data.tasks.total_today_count).toBe(1);
    expect(summary.body.data.tasks.overdue_count).toBe(1);
    expect(summary.body.data.tasks.today[0].folder_name).toBe("Pharmacy Study");
    expect(summary.body.data.habits.completed_today_count).toBe(1);
    expect(summary.body.data.checkin.mood).toBe(8);
    expect(summary.body.data.focus.today_minutes).toBe(30);
    expect(summary.body.data.mind.horizon_goals).toHaveLength(1);
    expect(summary.body.data.recent_notes[0].title).toBe("OPRA Key Notes");

    const search = await call(token, "GET", "/api/v1/agent/search?q=OPRA");
    expect(search.status).toBe(200);
    expect(search.body.data.tasks).toHaveLength(1);
    expect(search.body.data.notes).toHaveLength(1);
    expect(search.body.data.habits).toHaveLength(1);
    expect(search.body.data.mind_goals).toHaveLength(1);
    expect(search.body.meta.total).toBe(4);
  });
});
