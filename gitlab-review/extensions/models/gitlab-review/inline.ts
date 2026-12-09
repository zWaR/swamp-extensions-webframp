// SPDX-License-Identifier: Apache-2.0
/**
 * Review follow-up and approval-gate helpers for @webframp/gitlab-review.
 *
 * - `get_head_sha` returns the MR's current head/base/start SHAs, for use as
 *   `expectedHeadSha` in `post_inline_review`.
 * - `analyze_line_comments` / `edit_line_comments` store and revise a draft
 *   set of file/line comments, like `analyze` / `edit_draft` do for the body.
 * - `post_line_comments` posts that draft through `post_inline_review`. It
 *   reads the draft and head SHA by instance name, so edits made out of band
 *   at a workflow approval gate are seen after resume. An empty draft posts
 *   nothing.
 * - `reply_to_discussion` replies to an existing thread and optionally
 *   resolves or reopens it.
 * - `get_discussions` snapshots every thread with notes and resolved state.
 * - `get_approvals` lists approvers and the token's own username.
 * - `check_draft_ready` fails while the review draft is empty or still a
 *   placeholder.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { extension as triage } from "./triage.ts";

type Ctx = {
  globalArgs: { host: string; token: string };
  writeResource: (
    spec: string,
    name: string,
    data: unknown,
  ) => Promise<{ name: string; version?: number }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  logger: { info: (msg: string, meta?: Record<string, unknown>) => void };
};

/** Body a workflow's analyze step may store until edit_draft replaces it. */
const DRAFT_PLACEHOLDER =
  "Placeholder — replaced via edit_draft after agent analysis";

const instanceName = (spec: string, project: string, iid: number) =>
  `${spec}-${encodeURIComponent(project)}-${iid}`;

async function request(
  ctx: Ctx,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const response = await fetch(`https://${ctx.globalArgs.host}/api/v4${path}`, {
    ...init,
    headers: {
      "PRIVATE-TOKEN": ctx.globalArgs.token,
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });
  if (!response.ok) {
    throw new Error(`GitLab API ${response.status}: ${await response.text()}`);
  }
  return response;
}

const MrArgs = z.object({
  project: z.string().min(1).describe("Project path (e.g. mygroup/myproject)"),
  iid: z.number().int().positive().describe("Merge request IID"),
});
type MrArgs = z.infer<typeof MrArgs>;

const LineComment = z.object({
  path: z.string().min(1).describe("File path on the new side of the diff"),
  newLine: z.number().int().positive().describe(
    "Line number on the new side (added/changed lines)",
  ),
  body: z.string().min(1).max(20000).describe("Comment body (markdown)"),
}).strict();
type LineComment = z.infer<typeof LineComment>;

const DiscussionNote = z.object({
  noteId: z.number(),
  author: z.string(),
  createdAt: z.string(),
  body: z.string(),
  system: z.boolean(),
  resolved: z.boolean().nullable(),
});

const Discussion = z.object({
  discussionId: z.string(),
  resolvable: z.boolean(),
  resolved: z.boolean().nullable(),
  position: z.object({
    newPath: z.string().nullable(),
    newLine: z.number().nullable(),
  }).nullable(),
  notes: z.array(DiscussionNote),
});

type GitLabNote = {
  id: number;
  author?: { username?: string };
  created_at: string;
  body: string;
  system: boolean;
  resolvable?: boolean;
  resolved?: boolean;
  position?: { new_path?: string | null; new_line?: number | null };
};

/** Maps a GitLab discussion to the stored shape; thread state comes from its first resolvable note. */
function toDiscussion(
  raw: { id: string; notes?: GitLabNote[] },
): z.infer<typeof Discussion> {
  const notes = raw.notes ?? [];
  const anchor = notes.find((n) => n.resolvable);
  const position = notes[0]?.position;
  return {
    discussionId: raw.id,
    resolvable: anchor !== undefined,
    resolved: anchor ? anchor.resolved ?? false : null,
    position: position
      ? {
        newPath: position.new_path ?? null,
        newLine: position.new_line ?? null,
      }
      : null,
    notes: notes.map((n) => ({
      noteId: n.id,
      author: n.author?.username ?? "",
      createdAt: n.created_at,
      body: n.body,
      system: n.system,
      resolved: n.resolvable ? n.resolved ?? false : null,
    })),
  };
}

async function writeLineDraft(
  args: MrArgs & { comments: LineComment[] },
  context: Ctx,
) {
  return await context.writeResource(
    "lineCommentDraft",
    instanceName("lineCommentDraft", args.project, args.iid),
    {
      project: args.project,
      iid: args.iid,
      comments: args.comments,
      createdAt: new Date().toISOString(),
    },
  );
}

/** Review follow-up, line-comment draft, and approval-gate methods for @webframp/gitlab-review. */
export const extension = {
  type: "@webframp/gitlab-review",
  resources: {
    headSha: {
      description:
        "MR's current head/base/start commit SHAs, for use as expectedHeadSha in post_inline_review",
      schema: z.object({
        project: z.string(),
        iid: z.number(),
        headSha: z.string(),
        baseSha: z.string(),
        startSha: z.string(),
        fetchedAt: z.string(),
      }),
      lifetime: "workflow" as const,
      garbageCollection: 5,
    },
    lineCommentDraft: {
      description:
        "Draft set of file/line-anchored review comments, editable before post_line_comments",
      schema: z.object({
        project: z.string(),
        iid: z.number(),
        comments: z.array(LineComment),
        createdAt: z.string(),
      }),
      lifetime: "workflow" as const,
      garbageCollection: 10,
    },
    discussionReply: {
      description:
        "Reply note posted to an existing MR thread, and the thread's resolved state afterwards",
      schema: z.object({
        project: z.string(),
        iid: z.number(),
        discussionId: z.string(),
        noteId: z.number(),
        body: z.string(),
        resolved: z.boolean().nullable(),
        postedAt: z.string(),
      }),
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
    discussions: {
      description:
        "Snapshot of an MR's discussion threads with each thread's notes and resolved state",
      schema: z.object({
        project: z.string(),
        iid: z.number(),
        discussions: z.array(Discussion),
        fetchedAt: z.string(),
      }),
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
    approvals: {
      description:
        "Usernames that approved an MR and the username the token belongs to",
      schema: z.object({
        project: z.string(),
        iid: z.number(),
        approvedBy: z.array(z.string()),
        tokenUser: z.string(),
        fetchedAt: z.string(),
      }),
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
  },
  methods: [
    {
      get_head_sha: {
        description:
          "Fetch the MR's current head/base/start commit SHAs (REST merge_requests/:iid/versions), " +
          "for use as expectedHeadSha in post_inline_review.",
        arguments: MrArgs,
        execute: async (args: MrArgs, context: Ctx) => {
          const versions = await (await request(
            context,
            `/projects/${
              encodeURIComponent(args.project)
            }/merge_requests/${args.iid}/versions`,
          )).json() as Array<{
            base_commit_sha?: string;
            start_commit_sha?: string;
            head_commit_sha?: string;
          }>;
          const version = versions[0];
          if (
            !version?.head_commit_sha || !version.base_commit_sha ||
            !version.start_commit_sha
          ) {
            throw new Error(
              `get_head_sha: no diff versions found for ${args.project}!${args.iid}`,
            );
          }
          const handle = await context.writeResource(
            "headSha",
            instanceName("headSha", args.project, args.iid),
            {
              project: args.project,
              iid: args.iid,
              headSha: version.head_commit_sha,
              baseSha: version.base_commit_sha,
              startSha: version.start_commit_sha,
              fetchedAt: new Date().toISOString(),
            },
          );
          context.logger.info("Fetched MR head SHA", {
            project: args.project,
            iid: args.iid,
          });
          return { dataHandles: [handle] };
        },
      },
    },
    {
      get_approvals: {
        description:
          "Read-only: list the usernames that approved an MR and the username the token belongs to.",
        arguments: MrArgs,
        execute: async (args: MrArgs, context: Ctx) => {
          const approvals = await (await request(
            context,
            `/projects/${
              encodeURIComponent(args.project)
            }/merge_requests/${args.iid}/approvals`,
          )).json() as {
            approved_by?: Array<{ user?: { username?: string } }>;
          };
          const me = await (await request(context, "/user")).json() as {
            username?: string;
          };
          if (!me.username) {
            throw new Error("get_approvals: GitLab /user returned no username");
          }
          const approvedBy = (approvals.approved_by ?? [])
            .map((a) => a.user?.username)
            .filter((u): u is string => Boolean(u));
          const handle = await context.writeResource(
            "approvals",
            instanceName("approvals", args.project, args.iid),
            {
              project: args.project,
              iid: args.iid,
              approvedBy,
              tokenUser: me.username,
              fetchedAt: new Date().toISOString(),
            },
          );
          context.logger.info("Fetched MR approvals", {
            project: args.project,
            iid: args.iid,
            count: approvedBy.length,
          });
          return { dataHandles: [handle] };
        },
      },
    },
    {
      analyze_line_comments: {
        description:
          "Store an initial (possibly empty) set of file/line-anchored review comments " +
          "for human review before posting.",
        arguments: MrArgs.extend({
          comments: z.array(LineComment).describe(
            "File/line-anchored comments",
          ),
        }),
        execute: async (
          args: MrArgs & { comments: LineComment[] },
          context: Ctx,
        ) => {
          const handle = await writeLineDraft(args, context);
          context.logger.info("Stored line comment draft", {
            project: args.project,
            iid: args.iid,
            count: args.comments.length,
          });
          return { dataHandles: [handle] };
        },
      },
    },
    {
      edit_line_comments: {
        description:
          "Replace the line-comment draft (add, edit, or drop entries). Creates a new " +
          "version; previous versions are retained per the garbageCollection policy.",
        arguments: MrArgs.extend({
          comments: z.array(LineComment).describe(
            "Updated file/line-anchored comments",
          ),
        }),
        execute: async (
          args: MrArgs & { comments: LineComment[] },
          context: Ctx,
        ) => {
          const handle = await writeLineDraft(args, context);
          context.logger.info("Updated line comment draft", {
            project: args.project,
            iid: args.iid,
            count: args.comments.length,
            version: handle.version,
          });
          return { dataHandles: [handle] };
        },
      },
    },
    {
      post_line_comments: {
        description:
          "Post the stored line-comment draft through post_inline_review (SHA-bound, " +
          "changed-line-validated, idempotent per head SHA). Reads mrDiff, headSha, and " +
          "lineCommentDraft by instance name, so get_mr_diff, get_head_sha, and " +
          "analyze_line_comments/edit_line_comments must run first. Posts nothing if the " +
          "draft is empty.",
        arguments: MrArgs.extend({
          action: z.enum(["comment", "request_changes"]).describe(
            "comment = notes only; request_changes = also unapprove the MR",
          ),
        }),
        execute: async (
          args: MrArgs & { action: "comment" | "request_changes" },
          context: Ctx,
        ) => {
          const draft = await context.readResource(
            instanceName("lineCommentDraft", args.project, args.iid),
          ) as { comments?: LineComment[] } | null;
          const comments = draft?.comments ?? [];
          if (comments.length === 0) {
            context.logger.info("No line comments to post — skipping", {
              project: args.project,
              iid: args.iid,
            });
            return { dataHandles: [] };
          }
          const head = await context.readResource(
            instanceName("headSha", args.project, args.iid),
          ) as { headSha?: string } | null;
          if (!head?.headSha) {
            throw new Error(
              `post_line_comments: no headSha for ${args.project}!${args.iid} — run get_head_sha first`,
            );
          }
          return await triage.methods[0].post_inline_review.execute({
            project: args.project,
            iid: args.iid,
            expectedHeadSha: head.headSha,
            comments,
            action: args.action,
          }, context);
        },
      },
    },
    {
      reply_to_discussion: {
        description:
          "Reply to an existing MR discussion thread (REST discussions/:id/notes), optionally " +
          "resolving (resolved=true) or reopening (resolved=false) it afterwards. Skips " +
          "re-posting if the same body was already replied to the thread by this method.",
        arguments: MrArgs.extend({
          discussionId: z.string().min(1).describe(
            "ID of the discussion thread to reply to",
          ),
          body: z.string().min(1).max(20000).describe("Reply body (markdown)"),
          resolved: z.boolean().optional().describe(
            "If set, resolve (true) or reopen (false) the thread after replying",
          ),
        }),
        execute: async (
          args: MrArgs & {
            discussionId: string;
            body: string;
            resolved?: boolean;
          },
          context: Ctx,
        ) => {
          const project = encodeURIComponent(args.project);
          const discussionPath =
            `/projects/${project}/merge_requests/${args.iid}/discussions/${
              encodeURIComponent(args.discussionId)
            }`;
          const resourceName =
            `discussionReply-${project}-${args.iid}-${args.discussionId}`;

          const previous = await context.readResource(resourceName) as
            | { noteId?: number; body?: string }
            | null;
          let noteId: number;
          if (previous?.noteId && previous.body === args.body) {
            noteId = previous.noteId;
            context.logger.info("Reply already posted — skipping", {
              project: args.project,
              iid: args.iid,
              discussionId: args.discussionId,
              noteId,
            });
          } else {
            const note = await (await request(
              context,
              `${discussionPath}/notes`,
              { method: "POST", body: JSON.stringify({ body: args.body }) },
            )).json() as { id?: number };
            if (!note.id) {
              throw new Error(
                "GitLab returned an invalid discussion note response",
              );
            }
            noteId = note.id;
          }

          let resolved: boolean | null = null;
          if (args.resolved !== undefined) {
            const discussion = await (await request(
              context,
              `${discussionPath}?resolved=${args.resolved}`,
              { method: "PUT" },
            )).json() as {
              notes?: Array<{ resolvable?: boolean; resolved?: boolean }>;
            };
            resolved = discussion.notes?.find((n) => n.resolvable)?.resolved ??
              null;
            if (resolved !== args.resolved) {
              throw new Error(
                `reply_to_discussion: thread ${args.discussionId} resolved=${resolved}, expected ${args.resolved}`,
              );
            }
          }

          const handle = await context.writeResource(
            "discussionReply",
            resourceName,
            {
              project: args.project,
              iid: args.iid,
              discussionId: args.discussionId,
              noteId,
              body: args.body,
              resolved,
              postedAt: new Date().toISOString(),
            },
          );
          context.logger.info("Replied to discussion", {
            project: args.project,
            iid: args.iid,
            discussionId: args.discussionId,
            noteId,
            resolved,
          });
          return { dataHandles: [handle] };
        },
      },
    },
    {
      check_draft_ready: {
        description:
          "Fail unless the stored review draft has a real body: not empty and not the " +
          "placeholder text. Reads reviewDraft by instance name, so it sees edit_draft " +
          "changes made at a workflow approval gate. Posts nothing.",
        arguments: MrArgs.extend({
          placeholder: z.string().default(DRAFT_PLACEHOLDER).describe(
            "Placeholder body written by the workflow's analyze step",
          ),
        }),
        execute: async (
          args: MrArgs & { placeholder?: string },
          context: Ctx,
        ) => {
          const draft = await context.readResource(
            instanceName("reviewDraft", args.project, args.iid),
          ) as { body?: string } | null;
          const body = draft?.body?.trim() ?? "";
          const placeholder = (args.placeholder ?? DRAFT_PLACEHOLDER).trim();
          if (!body || body === placeholder) {
            throw new Error(
              `check_draft_ready: review draft for ${args.project}!${args.iid} is empty or ` +
                "still the placeholder — run edit_draft before posting",
            );
          }
          context.logger.info("Review draft is ready to post", {
            project: args.project,
            iid: args.iid,
            length: body.length,
          });
          return { dataHandles: [] };
        },
      },
    },
    {
      get_discussions: {
        description:
          "Read-only: fetch every discussion thread on an MR (REST " +
          "merge_requests/:iid/discussions, all pages) with notes, authors, resolved state " +
          "and file/line position. Optionally keep only threads containing given note IDs.",
        arguments: MrArgs.extend({
          noteIds: z.array(z.number().int().positive()).optional().describe(
            "If set, keep only the threads that contain one of these note IDs",
          ),
        }),
        execute: async (
          args: MrArgs & { noteIds?: number[] },
          context: Ctx,
        ) => {
          const project = encodeURIComponent(args.project);
          const raw: Array<{ id: string; notes?: GitLabNote[] }> = [];
          let page = "1";
          while (page) {
            const response = await request(
              context,
              `/projects/${project}/merge_requests/${args.iid}/discussions?per_page=100&page=${page}`,
            );
            raw.push(...await response.json() as typeof raw);
            page = response.headers.get("x-next-page") ?? "";
          }

          let discussions = raw.map(toDiscussion);
          if (args.noteIds?.length) {
            const wanted = new Set(args.noteIds);
            discussions = discussions.filter((d) =>
              d.notes.some((n) => wanted.has(n.noteId))
            );
            const found = new Set(
              discussions.flatMap((d) => d.notes.map((n) => n.noteId)),
            );
            const missing = args.noteIds.filter((id) => !found.has(id));
            if (missing.length > 0) {
              throw new Error(
                `get_discussions: note(s) ${
                  missing.join(", ")
                } not found on ${args.project}!${args.iid}`,
              );
            }
          }

          const handle = await context.writeResource(
            "discussions",
            instanceName("discussions", args.project, args.iid),
            {
              project: args.project,
              iid: args.iid,
              discussions,
              fetchedAt: new Date().toISOString(),
            },
          );
          context.logger.info("Fetched MR discussions", {
            project: args.project,
            iid: args.iid,
            count: discussions.length,
            unresolved: discussions.filter((d) => d.resolved === false).length,
          });
          return { dataHandles: [handle] };
        },
      },
    },
  ],
};
