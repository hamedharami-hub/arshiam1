import { firebaseStore } from "@/lib/firebaseStore";
import { enqueueOp } from "@/lib/offlineQueue";

export type TaskContactSaveResult = "saved" | "queued" | "failed";

export async function persistTaskContactAssign(
  userId: string,
  taskId: string,
  contactId: string | null,
): Promise<TaskContactSaveResult> {
  const result = await persistTaskContactAssignInner(userId, taskId, contactId);
  if (result !== "failed" && typeof window !== "undefined") {
    window.dispatchEvent(new Event("task-contacts-changed"));
  }
  return result;
}

async function persistTaskContactAssignInner(
  userId: string,
  taskId: string,
  contactId: string | null,
): Promise<TaskContactSaveResult> {
  const deleteOp = {
    ownerId: userId,
    table: "task_contacts",
    op: "delete" as const,
    match: { user_id: userId, task_id: taskId },
  };
  const insertOp = contactId
    ? {
        ownerId: userId,
        table: "task_contacts",
        op: "insert" as const,
        payload: {
          id: `${taskId}__${contactId}`,
          user_id: userId,
          userId,
          task_id: taskId,
          contact_id: contactId,
          role: "assignee",
          created_at: new Date().toISOString(),
        },
      }
    : null;

  if (typeof navigator !== "undefined" && !navigator.onLine) {
    try {
      await enqueueOp(deleteOp);
      if (insertOp) await enqueueOp(insertOp);
      return "queued";
    } catch {
      return "failed";
    }
  }

  try {
    await firebaseStore
      .from("task_contacts")
      .delete()
      .eq("user_id", userId)
      .eq("task_id", taskId);
    if (insertOp) {
      const { error } = await firebaseStore.from("task_contacts").insert(insertOp.payload);
      if (error) throw error;
    }
    return "saved";
  } catch (error) {
    console.warn("[TaskContactService] Online contact assign failed; queueing it:", error);
    try {
      await enqueueOp(deleteOp);
      if (insertOp) await enqueueOp(insertOp);
      return "queued";
    } catch {
      return "failed";
    }
  }
}
