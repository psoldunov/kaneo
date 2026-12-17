import { and, asc, eq, ilike } from "drizzle-orm";
import { activityTable, commentTable, taskTable } from "../../database/schema";
import { referencesAsset } from "../attachment-markup";
import type { Transaction } from "./lock-task-attachment-scope";

/**
 * Every place in the owning task that references the asset. Only the caller's
 * own comments can be edited; the rest are reported by location and never read
 * back to the client. Matching rows are locked for the caller's transaction.
 */
export async function findAssetReferences(
  tx: Transaction,
  taskId: string,
  assetId: string,
  userId: string,
) {
  // An encoded id would slip past a filter on the id, so match it in code.
  const pattern = "%/api/asset/%";
  const references = (row: { content: string | null }) =>
    referencesAsset(row.content ?? "", assetId);
  const [task] = await tx
    .select({ description: taskTable.description })
    .from(taskTable)
    .where(eq(taskTable.id, taskId));
  const description = task?.description ?? "";
  const activities = await tx
    .select()
    .from(activityTable)
    .where(
      and(
        eq(activityTable.taskId, taskId),
        ilike(activityTable.content, pattern),
      ),
    )
    .orderBy(asc(activityTable.createdAt), asc(activityTable.id))
    .for("update");
  const legacy = await tx
    .select({ id: commentTable.id, content: commentTable.content })
    .from(commentTable)
    .where(
      and(
        eq(commentTable.taskId, taskId),
        ilike(commentTable.content, pattern),
      ),
    )
    .for("update");

  const comments: { id: string; content: string }[] = [];
  const blocked: string[] = [];
  for (const row of activities.filter(references)) {
    const editable =
      row.type === "comment" &&
      row.userId === userId &&
      !row.externalUserName &&
      !row.externalUserAvatar &&
      !row.externalSource &&
      !row.externalUrl;
    if (editable) comments.push({ id: row.id, content: row.content as string });
    else
      blocked.push(
        `${row.type === "comment" ? "comment" : "activity"} ${row.id}`,
      );
  }
  for (const row of legacy.filter(references))
    blocked.push(`legacy comment ${row.id}`);

  return {
    description: references({ content: description }) ? description : undefined,
    comments,
    blocked,
  };
}
