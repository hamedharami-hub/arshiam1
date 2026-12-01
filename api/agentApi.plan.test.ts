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
  return (await createGrant("owner", "Plan agent", scopes, expires())).secret;
}

describe("Agent API v2: task detail, subtasks, steps, tags, folder_columns, and plan-snapshot", () => {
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

  it("manages subtasks, checklist steps, tags, task notes, folder kanban columns, and plan-snapshot", async () => {
    const token = await grantAll();

    // Folder + Kanban columns
    const folderRes = await call(token, "POST", "/api/v1/agent/folders", { name: "Pharmacy", color: "#3b82f6" });
    expect(folderRes.status).toBe(201);
    const folderId = folderRes.body.data.id;

    const col1 = await call(token, "POST", `/api/v1/agent/folders/${folderId}/columns`, { name: "Backlog" });
    const col2 = await call(token, "POST", `/api/v1/agent/folders/${folderId}/columns`, { name: "In Review" });
    expect(col1.status).toBe(201);
    expect(col2.status).toBe(201);

    // Parent task + Subtask + Step + Tag + Linked Note
    const parentRes = await call(token, "POST", "/api/v1/agent/tasks", {
      title: "Pass OPRA Exam",
      folder_id: folderId,
      kanban_column_id: col1.body.data.id,
      work_date: "2026-11-23",
      priority: "high",
    });
    expect(parentRes.status).toBe(201);
    const parentId = parentRes.body.data.id;

    const subRes = await call(token, "POST", "/api/v1/agent/tasks", {
      title: "Finish Cardiology Chapter",
      parent_id: parentId,
      folder_id: folderId,
    });
    expect(subRes.status).toBe(201);
    expect(subRes.body.data.parent_id).toBe(parentId);

    const stepRes = await call(token, "POST", `/api/v1/agent/tasks/${parentId}/steps`, { text: "Download syllabus" });
    expect(stepRes.status).toBe(201);
    const stepId = stepRes.body.data.id;
    const stepPatch = await call(token, "PATCH", `/api/v1/agent/steps/${stepId}`, { completed: true });
    expect(stepPatch.status).toBe(200);
    expect(stepPatch.body.data.completed).toBe(true);

    const tagRes = await call(token, "POST", "/api/v1/agent/tags", { name: "UrgentStudy", color: "#ef4444" });
    expect(tagRes.status).toBe(201);
    const tagId = tagRes.body.data.id;
    const attachTag = await call(token, "POST", `/api/v1/agent/tasks/${parentId}/tags`, { tag_id: tagId, action: "add" });
    expect(attachTag.status).toBe(200);
    expect(attachTag.body.data.attached).toBe(true);

    const noteRes = await call(token, "POST", "/api/v1/agent/memories", {
      title: "Cardiology Cheat Sheet",
      content: "Beta blockers notes",
      task_id: parentId,
    });
    expect(noteRes.status).toBe(201);

    // Task Detail returns full nested graph
    const detail = await call(token, "GET", `/api/v1/agent/tasks/${parentId}/detail`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.subtasks).toHaveLength(1);
    expect(detail.body.data.steps).toHaveLength(1);
    expect(detail.body.data.steps[0].completed).toBe(true);
    expect(detail.body.data.tags).toHaveLength(1);
    expect(detail.body.data.tags[0].name).toBe("UrgentStudy");
    expect(detail.body.data.notes).toHaveLength(1);
    expect(detail.body.data.folder_columns).toHaveLength(2);

    // Move task to second Kanban column
    const moved = await call(token, "PATCH", `/api/v1/agent/tasks/${parentId}`, {
      kanban_column_id: col2.body.data.id,
      status: "in_progress",
    });
    expect(moved.status).toBe(200);
    expect(moved.body.data.kanban_column_id).toBe(col2.body.data.id);

    // Unified Plan Snapshot returns everything including step_lists & steps in one request
    const snap = await call(token, "GET", "/api/v1/agent/plan-snapshot?date=2026-11-23&timezone=UTC");
    expect(snap.status).toBe(200);
    const parentInSnap = snap.body.data.tasks.find((t: any) => t.id === parentId);
    expect(parentInSnap.subtask_count).toBe(1);
    expect(parentInSnap.step_count).toBe(1);
    expect(parentInSnap.step_done_count).toBe(1);
    expect(parentInSnap.tag_ids).toEqual([tagId]);
    expect(snap.body.data.folder_columns).toHaveLength(2);
    expect(snap.body.data.tags).toHaveLength(1);
    expect(snap.body.data.step_lists).toHaveLength(1);
    expect(snap.body.data.steps).toHaveLength(1);

    // Named checklist step-lists CRUD + estimated_minutes + duplicate task
    const list2 = await call(token, "POST", `/api/v1/agent/tasks/${parentId}/step-lists`, {
      title: "Revision Checklist",
      style: "numbered",
    });
    expect(list2.status).toBe(201);
    expect(list2.body.data.style).toBe("numbered");
    const list2Patch = await call(token, "PATCH", `/api/v1/agent/step-lists/${list2.body.data.id}`, {
      title: "Final Review",
      style: "bullet",
    });
    expect(list2Patch.status).toBe(200);
    expect(list2Patch.body.data.title).toBe("Final Review");

    const metaPatch = await call(token, "PATCH", `/api/v1/agent/tasks/${parentId}`, {
      waiting_reason: "Waiting on mentor notes",
      deadline_date: "2026-11-30",
      recurrence: "weekly",
    });
    expect(metaPatch.status).toBe(200);
    expect(metaPatch.body.data.waiting_reason).toBe("Waiting on mentor notes");
    expect(metaPatch.body.data.deadline_date).toBe("2026-11-30");
    expect(metaPatch.body.data.recurrence).toBe("weekly");

    const dup = await call(token, "POST", `/api/v1/agent/tasks/${parentId}/duplicate`);
    expect(dup.status).toBe(201);
    expect(dup.body.data.title).toContain("(کپی)");
    const dupDetail = await call(token, "GET", `/api/v1/agent/tasks/${dup.body.data.id}/detail`);
    expect(dupDetail.body.data.subtasks).toHaveLength(1);
    expect(dupDetail.body.data.step_lists).toHaveLength(2);

    expect((await call(token, "DELETE", `/api/v1/agent/step-lists/${list2.body.data.id}`)).status).toBe(200);
    expect((await call(token, "DELETE", `/api/v1/agent/tasks/${dup.body.data.id}`)).status).toBe(200);

    // Cascade delete task removes subtasks and steps
    const delTask = await call(token, "DELETE", `/api/v1/agent/tasks/${parentId}`);
    expect(delTask.status).toBe(200);
    expect(delTask.body.data.deleted_count).toBe(2);

    // Delete note and folder
    expect((await call(token, "DELETE", `/api/v1/agent/memories/${noteRes.body.data.id}`)).status).toBe(200);
    expect((await call(token, "DELETE", `/api/v1/agent/folders/${folderId}`)).status).toBe(200);
  });

  it("manages bot/human contacts, task assignment, tag syncing, and plan-snapshot contacts", async () => {
    const token = await grantAll();

    // Create human contact + bot contact
    const meRes = await call(token, "POST", "/api/v1/agent/contacts", {
      id: "contact_human_me",
      display_name: "خودم",
      kind: "human",
      icon: "👤",
      color: "#0ea5e9",
      auto_execute: false,
      auto_complete: false,
    });
    expect(meRes.status).toBe(201);
    expect(meRes.body.data.kind).toBe("human");

    const botRes = await call(token, "POST", "/api/v1/agent/contacts", {
      id: "contact_bot_dragon",
      display_name: "Dragon",
      kind: "bot",
      bot_id: "41e3655a-6da5-489e-b259-910afcde423b",
      role: "Strategic Architect",
      icon: "🐉",
      color: "#f97316",
      auto_execute: true,
      auto_complete: true,
    });
    expect(botRes.status).toBe(201);
    expect(botRes.body.data.kind).toBe("bot");
    expect(botRes.body.data.auto_complete).toBe(true);

    // Upsert same bot_id updates instead of duplicating
    const upsertRes = await call(token, "POST", "/api/v1/agent/contacts", {
      display_name: "Dragon",
      kind: "bot",
      bot_id: "41e3655a-6da5-489e-b259-910afcde423b",
      role: "Chief Strategist",
    });
    expect(upsertRes.status).toBe(200);
    expect(upsertRes.body.data.id).toBe("contact_bot_dragon");
    expect(upsertRes.body.data.role).toBe("Chief Strategist");

    const listRes = await call(token, "GET", "/api/v1/agent/contacts");
    expect(listRes.status).toBe(200);
    expect(listRes.body.data).toHaveLength(2);
    expect(listRes.body.data[0].id).toBe("contact_human_me");

    // Create task and assign Dragon bot
    const taskRes = await call(token, "POST", "/api/v1/agent/tasks", {
      title: "Draft tomorrow strategy",
      work_date: "2026-11-24",
    });
    expect(taskRes.status).toBe(201);
    const taskId = taskRes.body.data.id;

    const assignRes = await call(token, "POST", `/api/v1/agent/tasks/${taskId}/contacts`, {
      contact_id: "contact_bot_dragon",
    });
    expect(assignRes.status).toBe(200);
    expect(assignRes.body.data.assignee_contact_id).toBe("contact_bot_dragon");

    // Task detail includes contacts, assignee_contact_id, and synced bot tag
    const detail = await call(token, "GET", `/api/v1/agent/tasks/${taskId}/detail`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.task.assignee_contact_id).toBe("contact_bot_dragon");
    expect(detail.body.data.task.bot_exec_mode).toBe("auto");
    expect(detail.body.data.task.bot_auto_complete).toBe(true);
    expect(detail.body.data.contacts).toHaveLength(1);
    expect(detail.body.data.contacts[0].bot_id).toBe("41e3655a-6da5-489e-b259-910afcde423b");
    expect(detail.body.data.tags.some((tg: any) => tg.name === "🤖 Dragon")).toBe(true);

    // Plan snapshot exposes contacts & task contact_ids
    const snap = await call(token, "GET", "/api/v1/agent/plan-snapshot?date=2026-11-23&timezone=UTC");
    expect(snap.status).toBe(200);
    expect(snap.body.data.contacts).toHaveLength(2);
    expect(snap.body.data.counts.contacts).toBe(2);
    const snapTask = snap.body.data.tasks.find((t: any) => t.id === taskId);
    expect(snapTask.assignee_contact_id).toBe("contact_bot_dragon");
    expect(snapTask.contact_ids).toEqual(["contact_bot_dragon"]);

    // Reassign to human clears bot tag
    const reassign = await call(token, "POST", `/api/v1/agent/tasks/${taskId}/contacts`, {
      contact_id: "contact_human_me",
    });
    expect(reassign.status).toBe(200);
    const detail2 = await call(token, "GET", `/api/v1/agent/tasks/${taskId}/detail`);
    expect(detail2.body.data.task.assignee_contact_id).toBe("contact_human_me");
    expect(detail2.body.data.tags.some((tg: any) => tg.name === "🤖 Dragon")).toBe(false);

    // Delete contact cleans up task links
    const delContact = await call(token, "DELETE", "/api/v1/agent/contacts/contact_human_me");
    expect(delContact.status).toBe(200);
    const detail3 = await call(token, "GET", `/api/v1/agent/tasks/${taskId}/detail`);
    expect(detail3.body.data.task.assignee_contact_id).toBeNull();
    expect(detail3.body.data.contacts).toHaveLength(0);
  });

  it("supports preserve_user_prefs, direct assignee_contact_id sync, reopen bot_run_status reset, and /bot-tasks realtime/quota feeds", async () => {
    const token = await grantAll();

    // 1. Create bot + human contacts and customize bot user preferences
    await call(token, "POST", "/api/v1/agent/contacts", {
      id: "contact_human_me",
      display_name: "خودم",
      kind: "human",
    });
    await call(token, "POST", "/api/v1/agent/contacts", {
      id: "contact_bot_dragon",
      display_name: "Dragon",
      kind: "bot",
      bot_id: "bot-dragon",
      role: "Old Role",
      auto_execute: true,
      auto_complete: true,
      notify_telegram: true,
    });
    await call(token, "PATCH", "/api/v1/agent/contacts/contact_bot_dragon", {
      auto_execute: false,
      auto_complete: false,
      notify_telegram: false,
      notes: "Custom user note",
    });

    // Sync with preserve_user_prefs: true updates role but keeps user toggles & notes intact
    const synced = await call(token, "POST", "/api/v1/agent/contacts", {
      id: "contact_bot_dragon",
      display_name: "Dragon",
      kind: "bot",
      bot_id: "bot-dragon",
      role: "New Role",
      auto_execute: true,
      auto_complete: true,
      notify_telegram: true,
      preserve_user_prefs: true,
    });
    expect(synced.status).toBe(200);
    expect(synced.body.data.role).toBe("New Role");
    expect(synced.body.data.auto_execute).toBe(false);
    expect(synced.body.data.auto_complete).toBe(false);
    expect(synced.body.data.notify_telegram).toBe(false);
    expect(synced.body.data.notes).toBe("Custom user note");

    // 2. Creating task directly with assignee_contact_id (e.g. MCP) syncs task_contacts, bot defaults, and bot tag
    const directTask = await call(token, "POST", "/api/v1/agent/tasks", {
      title: "Direct MCP assigned task",
      work_date: "2026-11-24",
      assignee_contact_id: "contact_bot_dragon",
    });
    expect(directTask.status).toBe(201);
    const tid = directTask.body.data.id;
    expect(directTask.body.data.bot_run_status).toBe("idle");
    expect(directTask.body.data.bot_exec_mode).toBe("manual"); // inherited from auto_execute: false
    expect(directTask.body.data.bot_auto_complete).toBe(false);

    const detail = await call(token, "GET", `/api/v1/agent/tasks/${tid}/detail`);
    expect(detail.body.data.contacts).toHaveLength(1);
    expect(detail.body.data.contacts[0].id).toBe("contact_bot_dragon");
    expect(detail.body.data.tags.some((tg: any) => tg.name === "🤖 Dragon")).toBe(true);

    // 3. Complete + mark bot_run_status: "done", then reopen -> resets bot_run_status to "idle"
    await call(token, "PATCH", `/api/v1/agent/tasks/${tid}`, {
      completed: true,
      status: "done",
      bot_run_status: "done",
      bot_last_error: "old err",
    });
    const reopened = await call(token, "POST", `/api/v1/agent/tasks/${tid}/reopen`, {});
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.completed).toBe(false);
    expect(reopened.body.data.bot_run_status).toBe("idle");
    expect(reopened.body.data.bot_last_error).toBeNull();

    // 4. PATCH completed: false + work_date reschedule from errored state also resets bot_run_status
    await call(token, "PATCH", `/api/v1/agent/tasks/${tid}`, { bot_run_status: "error", bot_last_error: "boom" });
    const rescheduled = await call(token, "PATCH", `/api/v1/agent/tasks/${tid}`, { work_date: "2026-11-25" });
    expect(rescheduled.status).toBe(200);
    expect(rescheduled.body.data.bot_run_status).toBe("idle");
    expect(rescheduled.body.data.bot_last_error).toBeNull();

    // 5. PATCH assignee_contact_id to human clears bot fields and bot tag
    const toHuman = await call(token, "PATCH", `/api/v1/agent/tasks/${tid}`, { assignee_contact_id: "contact_human_me" });
    expect(toHuman.status).toBe(200);
    expect(toHuman.body.data.bot_exec_mode).toBeNull();
    expect(toHuman.body.data.bot_auto_complete).toBeNull();
    expect(toHuman.body.data.bot_run_status).toBeNull();
    const detailHuman = await call(token, "GET", `/api/v1/agent/tasks/${tid}/detail`);
    expect(detailHuman.body.data.tags.some((tg: any) => tg.name === "🤖 Dragon")).toBe(false);

    // 6. Lightweight /bot-tasks endpoint works in firestore mode, realtime mode, and 429 quota short-circuit mode
    const botFeed = await call(token, "GET", "/api/v1/agent/bot-tasks?timezone=Australia/Sydney");
    expect(botFeed.status).toBe(200);
    expect(botFeed.body.meta.source).toBe("firestore");
    expect(botFeed.body.data.tasks.some((t: any) => t.id === tid)).toBe(true);
    expect(botFeed.body.data.contacts).toHaveLength(2);

    const { req: rtReq, res: rtRes } = createMockReqRes({
      method: "GET",
      url: "/api/v1/agent/bot-tasks?timezone=Australia/Sydney",
      token,
      query: { timezone: "Australia/Sydney" },
    });
    rtReq._getLiveBotTasks = async () => ({
      tasks: [{ id: "rt-1", title: "Live task", completed: false, assignee_contact_id: "contact_bot_dragon" }],
      contacts: [{ id: "contact_bot_dragon", display_name: "Dragon", kind: "bot", bot_id: "bot-dragon" }],
      taskContacts: [],
    });
    await handleAgentRequest(rtReq, rtRes);
    expect(rtRes.statusCode).toBe(200);
    const rtBody = JSON.parse(rtRes.body);
    expect(rtBody.meta.source).toBe("realtime");
    expect(rtBody.data.tasks).toHaveLength(1);
    expect(rtBody.data.tasks[0].id).toBe("rt-1");

    const { req: qReq, res: qRes } = createMockReqRes({
      method: "GET",
      url: "/api/v1/agent/bot-tasks?timezone=Australia/Sydney",
      token,
      query: { timezone: "Australia/Sydney" },
    });
    qReq._getLiveBotTasks = async () => ({ quotaExceeded: true, retryAfterSec: 300 });
    await handleAgentRequest(qReq, qRes);
    expect(qRes.statusCode).toBe(429);
    expect(JSON.parse(qRes.body).error.code).toBe("QUOTA_EXCEEDED");

    // 7. Rejects unknown assignee_contact_id on create, strips self-ref in prerequisite_ids,
    //    doesn't pollute human task on reopen, resets bot task on resume/duplicate, and cleans bot fields on contact delete
    const badCreate = await call(token, "POST", "/api/v1/agent/tasks", {
      title: "Bad assignee",
      assignee_contact_id: "contact_nonexistent",
    });
    expect(badCreate.status).toBe(404);

    // Reopening human task keeps bot_run_status null
    await call(token, "PATCH", `/api/v1/agent/tasks/${tid}`, { completed: true, status: "done" });
    const reopenedHuman = await call(token, "POST", `/api/v1/agent/tasks/${tid}/reopen`, {});
    expect(reopenedHuman.status).toBe(200);
    expect(reopenedHuman.body.data.bot_run_status).toBeNull();

    // Assign back to bot, put in waiting+done, then resume to todo -> resets bot_run_status to idle & clears waiting_reason
    await call(token, "PATCH", `/api/v1/agent/tasks/${tid}`, {
      assignee_contact_id: "contact_bot_dragon",
      prerequisite_ids: [tid, "dep-1", "dep-1"],
    });
    const detailAfterPrereq = await call(token, "GET", `/api/v1/agent/tasks/${tid}/detail`);
    expect(detailAfterPrereq.body.data.task.prerequisite_ids).toEqual(["dep-1"]);

    await call(token, "PATCH", `/api/v1/agent/tasks/${tid}`, {
      status: "waiting",
      waiting_reason: "Confirm email",
      bot_run_status: "done",
      bot_thread_id: "th-old",
    });

    // Duplicate waiting bot task resets bot_run_status/waiting_reason/bot_thread_id
    const dupBot = await call(token, "POST", `/api/v1/agent/tasks/${tid}/duplicate`);
    expect(dupBot.status).toBe(201);
    expect(dupBot.body.data.bot_run_status).toBe("idle");
    expect(dupBot.body.data.waiting_reason).toBeNull();
    expect(dupBot.body.data.bot_thread_id).toBeNull();

    // Resume waiting bot task to todo resets bot_run_status to idle
    const resumed = await call(token, "PATCH", `/api/v1/agent/tasks/${tid}`, { status: "todo" });
    expect(resumed.status).toBe(200);
    expect(resumed.body.data.bot_run_status).toBe("idle");
    expect(resumed.body.data.waiting_reason).toBeNull();

    // Deleting bot contact clears bot fields and removes synced bot tag on affected tasks
    const delBot = await call(token, "DELETE", "/api/v1/agent/contacts/contact_bot_dragon");
    expect(delBot.status).toBe(200);
    const afterDelBot = await call(token, "GET", `/api/v1/agent/tasks/${tid}/detail`);
    expect(afterDelBot.body.data.task.assignee_contact_id).toBeNull();
    expect(afterDelBot.body.data.task.bot_exec_mode).toBeNull();
    expect(afterDelBot.body.data.task.bot_auto_complete).toBeNull();
    expect(afterDelBot.body.data.task.bot_run_status).toBeNull();
    expect(afterDelBot.body.data.tags.some((tg: any) => tg.name === "🤖 Dragon")).toBe(false);
  });
});
