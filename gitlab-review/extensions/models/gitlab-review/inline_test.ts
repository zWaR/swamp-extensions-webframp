import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { extension } from "./inline.ts";

const project = "group/repo";
const iid = 4;
const key = (spec: string) => `${spec}-${encodeURIComponent(project)}-${iid}`;
const globalArgs = { host: "gitlab.example.com", token: "test-token" };
const method = <K extends string>(name: K) =>
  // deno-lint-ignore no-explicit-any
  (extension.methods.find((m) => name in m) as any)[name];

type Handler = (url: URL, init?: RequestInit) => Response;
async function withFetch(handler: Handler, fn: () => Promise<void>) {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(handler(new URL(String(input)), init));
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}
const json = (body: unknown, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status: 200, headers });

Deno.test("get_head_sha stores the latest diff version SHAs", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(
    () =>
      json([{
        head_commit_sha: "head",
        base_commit_sha: "base",
        start_commit_sha: "start",
      }]),
    async () => {
      await method("get_head_sha").execute({ project, iid }, context);
    },
  );
  const data = getWrittenResources()[0].data as Record<string, unknown>;
  assertEquals(getWrittenResources()[0].name, key("headSha"));
  assertEquals(
    [data.headSha, data.baseSha, data.startSha],
    ["head", "base", "start"],
  );
});

Deno.test("get_approvals lists approvers and the token user", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(
    (url) =>
      url.pathname.endsWith("/user")
        ? json({ username: "me" })
        : json({ approved_by: [{ user: { username: "alice" } }, {}] }),
    async () => {
      await method("get_approvals").execute({ project, iid }, context);
    },
  );
  const data = getWrittenResources()[0].data as Record<string, unknown>;
  assertEquals(data.approvedBy, ["alice"]);
  assertEquals(data.tokenUser, "me");
});

Deno.test("post_line_comments skips an empty draft without calling GitLab", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: { [key("lineCommentDraft")]: { comments: [] } },
  });
  await withFetch(() => {
    throw new Error("unexpected fetch");
  }, async () => {
    const result = await method("post_line_comments").execute(
      { project, iid, action: "comment" },
      context,
    );
    assertEquals(result.dataHandles, []);
  });
});

Deno.test("post_line_comments posts the draft at the stored head SHA", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("mrDiff")]: {
        state: "opened",
        diffs: [{ newPath: "src/a.ts", diff: "@@ -1 +1 @@\n-old\n+new" }],
      },
      [key("headSha")]: { headSha: "head" },
      [key("lineCommentDraft")]: {
        comments: [{ path: "src/a.ts", newLine: 1, body: "nit" }],
      },
    },
  });
  let posted: Record<string, unknown> | undefined;
  await withFetch((url, init) => {
    if (url.pathname.endsWith("/versions")) {
      return json([{
        head_commit_sha: "head",
        base_commit_sha: "base",
        start_commit_sha: "start",
      }]);
    }
    posted = JSON.parse(String(init?.body));
    return json({ id: "d1", notes: [{ id: 7 }] });
  }, async () => {
    await method("post_line_comments").execute(
      { project, iid, action: "comment" },
      context,
    );
  });
  assertEquals(posted?.body, "nit");
  const last = getWrittenResources().at(-1)!;
  assertEquals(last.specName, "inlineReview");
  assertEquals(
    (last.data as { expectedHeadSha: string }).expectedHeadSha,
    "head",
  );
});

Deno.test("post_line_comments requires get_head_sha first", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("lineCommentDraft")]: {
        comments: [{ path: "src/a.ts", newLine: 1, body: "nit" }],
      },
    },
  });
  await assertRejects(
    () =>
      method("post_line_comments").execute(
        { project, iid, action: "comment" },
        context,
      ),
    Error,
    "run get_head_sha first",
  );
});

Deno.test("reply_to_discussion replies, resolves, and skips an identical repeat", async () => {
  const replyKey = `discussionReply-${encodeURIComponent(project)}-${iid}-d1`;
  const calls: string[] = [];
  const handler: Handler = (url, init) => {
    calls.push(`${init?.method} ${url.pathname}${url.search}`);
    return init?.method === "PUT"
      ? json({ notes: [{ resolvable: true, resolved: true }] })
      : json({ id: 9 });
  };
  const first = createModelTestContext({ globalArgs });
  await withFetch(handler, async () => {
    await method("reply_to_discussion").execute(
      { project, iid, discussionId: "d1", body: "done", resolved: true },
      first.context,
    );
  });
  assertEquals(calls.length, 2);
  assertEquals(calls[1].endsWith("/discussions/d1?resolved=true"), true);
  const stored = first.getWrittenResources()[0].data as Record<string, unknown>;
  assertEquals([stored.noteId, stored.resolved], [9, true]);

  calls.length = 0;
  const second = createModelTestContext({
    globalArgs,
    storedResources: { [replyKey]: stored },
  });
  await withFetch(handler, async () => {
    await method("reply_to_discussion").execute(
      { project, iid, discussionId: "d1", body: "done" },
      second.context,
    );
  });
  assertEquals(calls, []);
});

Deno.test("get_discussions follows pages and filters by note ID", async () => {
  const note = (id: number) => ({
    id,
    created_at: "t",
    body: `n${id}`,
    system: false,
    resolvable: true,
    resolved: false,
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(
    (url) =>
      url.searchParams.get("page") === "1"
        ? json([{ id: "a", notes: [note(1)] }], { "x-next-page": "2" })
        : json([{ id: "b", notes: [note(2)] }]),
    async () => {
      await method("get_discussions").execute(
        { project, iid, noteIds: [2] },
        context,
      );
      await assertRejects(
        () =>
          method("get_discussions").execute(
            { project, iid, noteIds: [3] },
            context,
          ),
        Error,
        "note(s) 3 not found",
      );
    },
  );
  const data = getWrittenResources()[0].data as {
    discussions: Array<{ discussionId: string; resolved: boolean | null }>;
  };
  assertEquals(
    data.discussions.map((d) => [d.discussionId, d.resolved]),
    [["b", false]],
  );
});

Deno.test("check_draft_ready rejects the placeholder and accepts a real body", async () => {
  const run = (body: string) =>
    method("check_draft_ready").execute(
      { project, iid },
      createModelTestContext({
        globalArgs,
        storedResources: { [key("reviewDraft")]: { body } },
      }).context,
    );
  await assertRejects(
    () => run("Placeholder — replaced via edit_draft after agent analysis"),
    Error,
    "placeholder",
  );
  await assertRejects(() => run("  "), Error, "empty");
  assertEquals((await run("Looks good.")).dataHandles, []);
});
