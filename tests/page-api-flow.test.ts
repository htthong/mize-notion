import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DELETE as deletePage, GET as getPage, PATCH as patchPage } from "../app/api/pages/[id]/route";
import { GET as getIndex, POST as postPages } from "../app/api/pages/route";

// R-T6-test (API half): route-level flow against a MIZE_ROOT tmp dir
// (routes resolve the root from process.env.MIZE_ROOT).
// POST child -> PATCH parent body -> GET-by-id shows the link line ->
// PATCH unlinkChildId -> DELETE child (trash) + client-side strip PATCH.

const JSON_HEADERS = { "content-type": "application/json" };

function req(url: string, method: string, payload?: unknown): Request {
  return new Request(url, {
    method,
    headers: JSON_HEADERS,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

async function posted(title: string, parentId: string): Promise<{ id: string; title: string }> {
  const res = await postPages(req("http://test/api/pages", "POST", { title, parentId }));
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; title: string };
}

describe("pages api flow (T6: get-by-id + unlinkChildId)", () => {
  let tmp = "";
  let prevRoot: string | undefined;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mize-t6-"));
    prevRoot = process.env.MIZE_ROOT;
    process.env.MIZE_ROOT = tmp;
  });

  afterEach(async () => {
    if (prevRoot === undefined) delete process.env.MIZE_ROOT;
    else process.env.MIZE_ROOT = prevRoot;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("POST child, link in parent body, GET-by-id, unlink, trash, strip", async () => {
    const parent = await posted("Cha API", "root");
    const child = await posted("Con API", parent.id);

    const linkLine = `[[page:${child.id}|${child.title}]]`;
    const bodyWithLink = `mở đầu\n${linkLine}\nkết thúc`;
    const patched = await patchPage(req(`http://test/api/pages/${parent.id}`, "PATCH", { body: bodyWithLink }), {
      params: { id: parent.id },
    });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { linksOut: string[] }).linksOut).toEqual([child.id]);

    const got = await getPage(req(`http://test/api/pages/${parent.id}`, "GET"), { params: { id: parent.id } });
    expect(got.status).toBe(200);
    const detail = (await got.json()) as {
      meta: { id: string; title: string; parentId: string; created: string; updated: string };
      body: string;
    };
    expect(detail.meta).toMatchObject({ id: parent.id, title: "Cha API", parentId: "root" });
    expect(typeof detail.meta.created).toBe("string");
    expect(typeof detail.meta.updated).toBe("string");
    // NOTE: gray-matter stringify normalizes stored content with a trailing
    // newline (pre-existing frontmatter behavior, unchanged by T6).
    expect(detail.body).toBe(bodyWithLink + "\n");

    expect((await getPage(req("http://test/api/pages/nope", "GET"), { params: { id: "nope" } })).status).toBe(404);

    const unlinked = await patchPage(req(`http://test/api/pages/${parent.id}`, "PATCH", { unlinkChildId: child.id }), {
      params: { id: parent.id },
    });
    expect(unlinked.status).toBe(200);
    const parentMeta = (await unlinked.json()) as { id: string };
    expect(parentMeta.id).toBe(parent.id);

    const afterRes = await getPage(req(`http://test/api/pages/${parent.id}`, "GET"), { params: { id: parent.id } });
    const afterUnlink = (await afterRes.json()) as { body: string };
    expect(afterUnlink.body).not.toContain(child.id);
    expect(afterUnlink.body).toContain("mở đầu");
    const orphanRes = await getPage(req(`http://test/api/pages/${child.id}`, "GET"), { params: { id: child.id } });
    const orphan = (await orphanRes.json()) as { meta: { parentId: string } };
    expect(orphan.meta.parentId).toBe("root");

    // Re-link, then DELETE child (trash) + client-side strip of one line.
    await patchPage(req(`http://test/api/pages/${parent.id}`, "PATCH", { body: bodyWithLink }), {
      params: { id: parent.id },
    });
    const trashed = await deletePage(req(`http://test/api/pages/${child.id}`, "DELETE"), { params: { id: child.id } });
    expect(trashed.status).toBe(200);
    expect(((await trashed.json()) as { id: string }).id).toBe(child.id);
    expect((await getPage(req(`http://test/api/pages/${child.id}`, "GET"), { params: { id: child.id } })).status).toBe(404);

    const stripped = bodyWithLink
      .split("\n")
      .filter((l) => !l.includes(`[[page:${child.id}|`))
      .join("\n");
    const cleaned = await patchPage(req(`http://test/api/pages/${parent.id}`, "PATCH", { body: stripped }), {
      params: { id: parent.id },
    });
    expect(cleaned.status).toBe(200);
    const finalRes = await getPage(req(`http://test/api/pages/${parent.id}`, "GET"), { params: { id: parent.id } });
    const finalBody = ((await finalRes.json()) as { body: string }).body;
    expect(finalBody).not.toContain(child.id);

    const indexRes = await getIndex(req("http://test/api/pages", "GET"));
    const index = (await indexRes.json()) as { trash: { id: string }[] };
    expect(index.trash.map((t) => t.id)).toContain(child.id);
  });

  it("PATCH validates unlink payloads", async () => {
    const parent = await posted("Cha Validate", "root");
    const empty = await patchPage(req(`http://test/api/pages/${parent.id}`, "PATCH", {}), { params: { id: parent.id } });
    expect(empty.status).toBe(400);
    const unknownChild = await patchPage(
      req(`http://test/api/pages/${parent.id}`, "PATCH", { unlinkChildId: "nope00" }),
      { params: { id: parent.id } }
    );
    expect(unknownChild.status).toBe(404);
    const unknownParent = await patchPage(req("http://test/api/pages/nope00", "PATCH", { unlinkChildId: parent.id }), {
      params: { id: "nope00" },
    });
    expect(unknownParent.status).toBe(404);
  });
});
