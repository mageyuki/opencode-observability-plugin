import { createHash } from "node:crypto";

import { Schema } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";

import { buildSkillsAvailable, SkillTracing } from "../../src/skill-tracing.js";

const PUBLIC_KEY = "pk-lf-unit";
const SECRET_KEY = "sk-lf-unit-secret";
const BASE_URL = "https://langfuse.test";
const AUTHORIZATION = `Basic ${Buffer.from(`${PUBLIC_KEY}:${SECRET_KEY}`).toString("base64")}`;
const SKILLS_PATH = "/api/public/skills";

// Bodies as OpenCode returns them, with their sha256 computed independently
// (Python hashlib) of the code under test.
const ALPHA_OLD = "# Alpha\n\nUse the old alpha steps.";
const ALPHA_OLD_HASH =
  "6f41d47005ab3515815d26d5306e73a1a806794ea5f8e332679f976ecff51034";
const ALPHA_NEW = "# Alpha\n\nUse the new alpha steps.";
const ALPHA_NEW_HASH =
  "c1953fccdd23105dc30ef7a93d1e703aae70e640a5c2ae15a355d89ddda011af";

// The hash of a body that is already normalized (LF, trimmed).
const sha256 = (body: string) =>
  createHash("sha256").update(body, "utf8").digest("hex");

// A SKILL.md as Langfuse stores it: frontmatter, then the body.
const skillMd = (name: string, body: string, newline = "\n") =>
  [
    "---",
    `name: ${name}`,
    `description: The ${name} skill.`,
    "---",
    "",
    body,
    "",
  ].join(newline);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const TIMESTAMP = "2026-12-01T00:00:00.000Z";

// The public skills API of Langfuse 4.101: the list pages by `page`/`limit`
// and a version carries every file, with content when includeContent=true.
const createLangfuse = () => {
  const skills = new Map<string, Map<number, string>>();
  const calls: { url: URL; init?: RequestInit }[] = [];
  const server = { pageSize: 100 };
  let intercept:
    | ((url: URL, init?: RequestInit) => Promise<Response> | undefined)
    | undefined;

  const route = (url: URL) => {
    if (url.pathname === SKILLS_PATH) {
      const page = Number(url.searchParams.get("page") ?? "1");
      const limit = Math.min(
        Number(url.searchParams.get("limit") ?? "50"),
        server.pageSize,
      );
      const all = Array.from(skills, ([name, versions]) => ({
        name,
        description: `The ${name} skill.`,
        tags: [],
        latestVersion: Math.max(...versions.keys()),
        latestVersionCreatedAt: TIMESTAMP,
        latestVersionLastUpdatedAt: TIMESTAMP,
        productionVersion: null,
      }));
      const totalPages = Math.ceil(all.length / limit);
      return json(200, {
        data: all.slice((page - 1) * limit, page * limit),
        meta: {
          page,
          limit,
          totalItems: all.length,
          totalPages,
          hasNextPage: page < totalPages,
        },
      });
    }

    const name = decodeURIComponent(url.pathname.slice(SKILLS_PATH.length + 1));
    const version = Number(url.searchParams.get("version"));
    const text = skills.get(name)?.get(version);
    if (text === undefined) {
      return json(404, { message: "Skill not found" });
    }
    const file = (path: string, content: string) => ({
      id: `file-${path}`,
      path,
      blobId: `blob-${path}`,
      sha256Hash: "AAAA",
      contentType: "text/markdown",
      contentLength: Buffer.byteLength(content),
      ...(url.searchParams.get("includeContent") === "true" ? { content } : {}),
    });
    return json(200, {
      id: `skill-${name}-${version.toString()}`,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      projectId: "project-1",
      createdBy: "API",
      name,
      description: `The ${name} skill.`,
      frontmatter: { name, description: `The ${name} skill.` },
      version,
      tags: [],
      labels: [],
      commitMessage: null,
      // A reference file comes first, so only SKILL.md may decide the hash.
      files: [file("references/notes.md", ALPHA_NEW), file("SKILL.md", text)],
    });
  };

  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    return intercept?.(url, init) ?? Promise.resolve(route(url));
  };

  return {
    fetch,
    calls,
    server,
    add: (name: string, version: number, text: string) => {
      const versions = skills.get(name) ?? new Map<number, string>();
      versions.set(version, text);
      skills.set(name, versions);
    },
    remove: (name: string, version: number) => {
      const versions = skills.get(name);
      versions?.delete(version);
      // A skill without versions is not listed.
      if (versions?.size === 0) {
        skills.delete(name);
      }
    },
    intercept: (
      handler:
        | ((url: URL, init?: RequestInit) => Promise<Response> | undefined)
        | undefined,
    ) => {
      intercept = handler;
    },
    paths: () => calls.map((call) => `${call.url.pathname}${call.url.search}`),
    listCalls: () => calls.filter((call) => call.url.pathname === SKILLS_PATH),
    versionCalls: () =>
      calls.filter((call) => call.url.pathname !== SKILLS_PATH),
  };
};

const settle = async () => {
  for (let index = 0; index < 20; index += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
};

// Lets timers set during setup fire.
const pause = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 10);
  });

const ENABLED = { skillTracing: { enabled: true } };
const INVALID_OPTIONS =
  "[Langfuse skill tracing] invalid skillTracing options; skill tracing is disabled";

const createTracing = () => {
  const langfuse = createLangfuse();
  const clock = { now: 1_000_000 };
  const warnings: string[] = [];
  const tracing = new SkillTracing({
    baseUrl: BASE_URL,
    publicKey: PUBLIC_KEY,
    secretKey: SECRET_KEY,
    fetch: langfuse.fetch,
    now: () => clock.now,
    warn: (message) => {
      warnings.push(message);
    },
  });
  // The first lookup starts the background reads; the next one sees them.
  const warm = async (name: string, hash: string) => {
    tracing.resolve(name, hash);
    await settle();
    return tracing.resolve(name, hash);
  };
  return { langfuse, clock, warnings, tracing, warm };
};

// An enabled instance whose OpenCode skill list answers with `answer()` at
// each read.
const openHandle = (tracing: SkillTracing, answer: () => Promise<unknown>) => {
  const reads = { count: 0 };
  const handle = tracing.register({
    options: ENABLED,
    listSkills: () => {
      reads.count += 1;
      return answer();
    },
  });
  if (handle === undefined) {
    throw new Error("Expected skill tracing to open");
  }
  return { handle, reads };
};

// OpenCode's skill list (`content` is the body without frontmatter).
const skillList = (...skills: (readonly [id: string, content: string])[]) =>
  Promise.resolve({
    data: skills.map(([id, content]) => ({ id, name: id, content })),
  });

// A system prompt that lets the agent load `ids`.
const systemWith = (ids: readonly string[]) => [
  {
    type: "text",
    text: [
      "<available_skills>",
      ...ids.map((id) => `  <skill>\n    <id>${id}</id>\n  </skill>`),
      "</available_skills>",
    ].join("\n"),
  },
];

// The envelope OpenCode v2's `skill` tool writes around a loaded body.
const envelope = (name: string, body: string) =>
  [
    `<skill_content name="${name}">`,
    `# Skill: ${name}`,
    "",
    body,
    "",
    `Base directory for this skill: /home/user/.config/opencode/skills/${name}`,
    "</skill_content>",
  ].join("\n");

afterEach(() => {
  vi.useRealTimers();
});

describe("skillTracing options", () => {
  test("opens skill tracing only for enabled: true, and reads nothing otherwise", async () => {
    const { tracing, langfuse, warnings } = createTracing();

    for (const options of [
      undefined,
      null,
      {},
      { other: true },
      { skillTracing: {} },
      { skillTracing: { enabled: false } },
    ]) {
      expect(tracing.register({ options })).toBeUndefined();
    }
    await pause();
    expect(langfuse.calls).toEqual([]);
    expect(warnings).toEqual([]);

    // An enabled instance starts reading the list after setup.
    expect(tracing.register({ options: ENABLED })).toBeDefined();
    await vi.waitFor(() => {
      expect(langfuse.paths()).toEqual([`${SKILLS_PATH}?page=1&limit=100`]);
    });
  });

  test("disables only skill tracing, with one warning, for the removed inputNameAlias, unknown keys and malformed shapes", async () => {
    const { tracing, langfuse, warnings } = createTracing();

    for (const skillTracing of [
      { enabled: true, inputNameAlias: true },
      { inputNameAlias: false },
      { enabled: true, other: 1 },
      { enabled: "yes" },
      true,
      null,
      [],
    ]) {
      expect(tracing.register({ options: { skillTracing } })).toBeUndefined();
    }
    await pause();

    expect(langfuse.calls).toEqual([]);
    expect(warnings).toEqual([INVALID_OPTIONS]);
  });
});

describe("loaded skill", () => {
  // A copy of the envelope OpenCode v2 writes around a loaded skill (the
  // built-in `opencode` skill: its display name differs from its id).
  const OUTPUT = [
    '<skill_content name="OpenCode">',
    "# Skill: OpenCode",
    "",
    "# OpenCode",
    "",
    "Use this guide as the starting point.",
    "",
    "```text",
    "Base directory for this skill: <path>",
    "```",
    "",
    "Base directory for this skill: /home/user/.cache/opencode/skills/opencode",
    "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
    "Note: file list is sampled.",
    "",
    "<skill_files>",
    "<file>/home/user/.cache/opencode/skills/opencode/references/api.md</file>",
    "</skill_files>",
    "</skill_content>",
  ].join("\n");

  // The body between the heading and the last Base directory line, with its
  // sha256 computed independently (Python hashlib).
  const BODY =
    "# OpenCode\n\nUse this guide as the starting point.\n\n```text\nBase directory for this skill: <path>\n```";
  const SHA12 = "fb313465b52b";

  // The call's id is `opencode`; its output names the skill `OpenCode`.
  const loadedLink = async (output: string) => {
    const { langfuse, tracing } = createTracing();
    langfuse.add("opencode", 1, skillMd("OpenCode", BODY));
    langfuse.add("opencode", 2, skillMd("OpenCode", "# OpenCode\n\nNewer."));
    const handle = tracing.register({
      options: ENABLED,
      listSkills: () => Promise.resolve({ data: [] }),
    });
    // The first call starts the background reads; the next one sees them.
    handle?.toolEnded("session-1", { id: "opencode" }, output);
    await settle();
    return handle?.toolEnded("session-1", { id: "opencode" }, output)?.link;
  };

  test("is linked by its call id to the version whose SKILL.md body has the same normalized SHA-256", async () => {
    for (const output of [
      OUTPUT,
      OUTPUT.replaceAll("\n", "\r\n"),
      OUTPUT.replaceAll("\n", "\r"),
    ]) {
      expect(await loadedLink(output)).toEqual({
        name: "opencode",
        status: "matched",
        version: 1,
        sha12: SHA12,
      });
    }
  });

  test("has no hash and no version when the output does not have the envelope shape", async () => {
    for (const output of [
      "",
      "Skill not found: alpha",
      OUTPUT.replace("# Skill: OpenCode", "# OpenCode skill"),
      // Cut before any Base directory line, as a truncated output would be.
      OUTPUT.slice(0, OUTPUT.indexOf("Base directory for this skill:")),
      OUTPUT.slice(OUTPUT.indexOf("\n") + 1),
    ]) {
      expect(await loadedLink(output)).toEqual({
        name: "opencode",
        status: "unavailable",
      });
    }
  });

  test("has no hash for an output cut short after a Base directory line inside the body", async () => {
    const { langfuse, tracing } = createTracing();
    // An older version is exactly the body up to that line.
    const partial = BODY.slice(0, BODY.indexOf("\nBase directory"));
    langfuse.add("opencode", 1, skillMd("OpenCode", partial));
    langfuse.add("opencode", 2, skillMd("OpenCode", BODY));
    const { handle } = openHandle(tracing, () => skillList());
    const cutShort = OUTPUT.slice(
      0,
      OUTPUT.lastIndexOf("\nBase directory for this skill:"),
    );

    const links = async () => {
      const ended = (output: string) =>
        handle.toolEnded("session-1", { id: "opencode" }, output)?.link;
      ended(OUTPUT);
      ended(cutShort);
      await settle();
      return [ended(OUTPUT), ended(cutShort)];
    };
    expect(await links()).toEqual([
      { name: "opencode", status: "matched", version: 2, sha12: SHA12 },
      { name: "opencode", status: "unavailable" },
    ]);
  });

  test("lists only the loaded skill on a call of a session this instance saw no generation of", async () => {
    const { langfuse, tracing } = createTracing();
    langfuse.add("alpha", 1, skillMd("alpha", ALPHA_OLD));
    const { handle } = openHandle(tracing, () =>
      skillList(["alpha", ALPHA_OLD], ["beta", "# Beta"]),
    );
    // Another session's generation loads the list and alpha's versions.
    handle.generation("session-2", []);
    await settle();
    expect(handle.generation("session-2", [])?.available).toBe(
      '[{"name":"alpha","version":1},{"name":"beta"}]',
    );

    expect(
      handle.toolEnded(
        "session-1",
        { id: "alpha" },
        envelope("alpha", ALPHA_OLD),
      ),
    ).toEqual({
      available: '[{"name":"alpha","version":1}]',
      truncated: false,
      link: {
        name: "alpha",
        status: "matched",
        version: 1,
        sha12: ALPHA_OLD_HASH.slice(0, 12),
      },
    });
  });

  test("lists the other skills of a call as its session's latest generation wrote them, even when their versions became known since", async () => {
    const { langfuse, tracing, clock, warm } = createTracing();
    langfuse.add("alpha", 1, skillMd("alpha", ALPHA_OLD));
    const { handle } = openHandle(tracing, () =>
      skillList(["alpha", ALPHA_OLD], ["beta", "# Beta"]),
    );
    handle.generation("session-1", []);
    await settle();
    // beta is not registered yet when the generation is written.
    expect(handle.generation("session-1", [])?.available).toBe(
      '[{"name":"alpha","version":1},{"name":"beta"}]',
    );

    langfuse.add("beta", 1, skillMd("beta", "# Beta"));
    clock.now += 45_001;
    await warm("beta", sha256("# Beta"));
    expect(await warm("beta", sha256("# Beta"))).toEqual({
      status: "matched",
      version: 1,
    });

    expect(
      handle.toolEnded(
        "session-1",
        { id: "alpha" },
        envelope("alpha", ALPHA_OLD),
      ),
    ).toMatchObject({
      available: '[{"name":"alpha","version":1},{"name":"beta"}]',
    });
    // A new generation sees beta's version.
    expect(handle.generation("session-2", [])?.available).toBe(
      '[{"name":"alpha","version":1},{"name":"beta","version":1}]',
    );
  });

  test("writes only an unavailable link for a loaded skill whose name Langfuse would not accept", async () => {
    const { tracing } = createTracing();
    const { handle } = openHandle(tracing, () => skillList());
    const name = "x".repeat(129);

    handle.toolEnded("session-1", { id: name }, envelope(name, ALPHA_OLD));
    await settle();
    expect(
      handle.toolEnded("session-1", { id: name }, envelope(name, ALPHA_OLD)),
    ).toEqual({
      link: {
        name,
        status: "unavailable",
        sha12: ALPHA_OLD_HASH.slice(0, 12),
      },
    });
  });
});

describe("OpenCode skill list", () => {
  test.each([
    { label: "empty", answer: () => skillList() },
    {
      label: "failing",
      answer: () => Promise.reject(new Error("skill list failed")),
    },
  ])(
    "is dropped when a read after skill.updated is $label: the available ids are named only, and the list is read again after 5 seconds",
    async ({ answer }) => {
      const { langfuse, tracing, clock } = createTracing();
      langfuse.add("alpha", 1, skillMd("alpha", ALPHA_OLD));
      langfuse.add("alpha", 2, skillMd("alpha", ALPHA_NEW));
      let next = () => skillList(["alpha", ALPHA_OLD]);
      const { handle, reads } = openHandle(tracing, () => next());
      const system = systemWith(["alpha", "beta"]);
      handle.generation("session-1", system);
      await settle();
      expect(handle.generation("session-1", system)?.available).toBe(
        '[{"name":"alpha","version":1}]',
      );

      next = answer;
      handle.skillsUpdated();
      await settle();
      expect(reads.count).toBe(2);
      // Not the list from before the update.
      expect(handle.generation("session-1", system)?.available).toBe(
        '[{"name":"alpha"},{"name":"beta"}]',
      );

      next = () => skillList(["alpha", ALPHA_NEW], ["beta", "# Beta"]);
      clock.now += 4_999;
      handle.generation("session-1", system);
      expect(reads.count).toBe(2);
      clock.now += 1;
      handle.generation("session-1", system);
      expect(reads.count).toBe(3);
      await settle();
      expect(handle.generation("session-1", system)?.available).toBe(
        '[{"name":"alpha","version":2},{"name":"beta"}]',
      );
    },
  );

  test("is hashed as OpenCode gives it, even when a body starts with a --- rule", async () => {
    const { langfuse, tracing } = createTracing();
    const ruled = "---\n\n# Alpha\n\nIntro.\n\n---\n\nDetails.";
    // Langfuse keeps the frontmatter in SKILL.md; OpenCode has removed it.
    langfuse.add("alpha", 1, skillMd("alpha", ruled));
    const { handle } = openHandle(tracing, () => skillList(["alpha", ruled]));

    handle.generation("session-1", []);
    await settle();
    expect(handle.generation("session-1", [])?.available).toBe(
      '[{"name":"alpha","version":1}]',
    );
  });
});

describe("Langfuse skill versions", () => {
  test("pages the list and reads SKILL.md bodies newest first until one matches, with basic auth and no redirects", async () => {
    const { langfuse, warm } = createTracing();
    langfuse.server.pageSize = 1;
    langfuse.add("other", 1, skillMd("other", "# Other"));
    langfuse.add("alpha", 1, skillMd("alpha", ALPHA_OLD));
    langfuse.add("alpha", 2, skillMd("alpha", ALPHA_NEW, "\r\n"));
    langfuse.add("alpha", 3, skillMd("alpha", "# Alpha\n\nA third body."));

    expect(await warm("alpha", ALPHA_NEW_HASH)).toEqual({
      status: "matched",
      version: 2,
    });
    expect(langfuse.paths()).toEqual([
      `${SKILLS_PATH}?page=1&limit=100`,
      `${SKILLS_PATH}?page=2&limit=100`,
      `${SKILLS_PATH}/alpha?version=3&includeContent=true`,
      `${SKILLS_PATH}/alpha?version=2&includeContent=true`,
    ]);
    for (const call of langfuse.calls) {
      expect(call.init?.redirect).toBe("error");
      expect(new Headers(call.init?.headers).get("authorization")).toBe(
        AUTHORIZATION,
      );
    }
  });

  test("uses the newest of several versions with the same body", async () => {
    const { langfuse, warm, tracing } = createTracing();
    langfuse.add("alpha", 1, skillMd("alpha", ALPHA_OLD));
    langfuse.add("alpha", 2, skillMd("alpha", ALPHA_NEW));
    langfuse.add("alpha", 3, skillMd("alpha", ALPHA_OLD));
    langfuse.add("beta", 1, skillMd("beta", ALPHA_OLD));
    langfuse.add("beta", 2, skillMd("beta", ALPHA_OLD));
    langfuse.add("beta", 3, skillMd("beta", ALPHA_NEW));

    expect(await warm("alpha", ALPHA_OLD_HASH)).toEqual({
      status: "matched",
      version: 3,
    });
    expect(await warm("alpha", ALPHA_NEW_HASH)).toEqual({
      status: "matched",
      version: 2,
    });
    expect(await warm("beta", ALPHA_OLD_HASH)).toEqual({
      status: "matched",
      version: 2,
    });
    expect(tracing.resolve("beta", ALPHA_NEW_HASH)).toEqual({
      status: "matched",
      version: 3,
    });
    expect(
      langfuse
        .versionCalls()
        .map((call) => call.url.pathname + call.url.search),
    ).toEqual([
      `${SKILLS_PATH}/alpha?version=3&includeContent=true`,
      `${SKILLS_PATH}/alpha?version=2&includeContent=true`,
      `${SKILLS_PATH}/beta?version=3&includeContent=true`,
      `${SKILLS_PATH}/beta?version=2&includeContent=true`,
    ]);
  });

  test("is not_registered for a name missing from the list without reading bodies, and when no version has the body", async () => {
    const { langfuse, warm } = createTracing();
    langfuse.add("alpha", 1, skillMd("alpha", ALPHA_OLD));
    langfuse.add("alpha", 2, skillMd("alpha", ALPHA_NEW));

    expect(await warm("missing", ALPHA_OLD_HASH)).toEqual({
      status: "not_registered",
    });
    expect(langfuse.versionCalls()).toEqual([]);

    expect(await warm("alpha", sha256("# Alpha\n\nUnregistered."))).toEqual({
      status: "not_registered",
    });
    expect(langfuse.versionCalls()).toHaveLength(2);
  });

  test("is unavailable past 200 versions, for a SKILL.md over 1 MiB and beyond 200 names", async () => {
    const versions = createTracing();
    for (let version = 1; version <= 201; version += 1) {
      versions.langfuse.add(
        "alpha",
        version,
        skillMd("alpha", `# Alpha\n\nVersion ${version.toString()}.`),
      );
    }
    expect(
      await versions.warm("alpha", sha256("# Alpha\n\nVersion 1.")),
    ).toEqual({ status: "unavailable" });
    expect(versions.langfuse.versionCalls()).toHaveLength(200);
    expect(
      versions.tracing.resolve("alpha", sha256("# Alpha\n\nVersion 2.")),
    ).toEqual({ status: "matched", version: 2 });

    const oversize = createTracing();
    oversize.langfuse.add("alpha", 1, skillMd("alpha", ALPHA_OLD));
    oversize.langfuse.add(
      "alpha",
      2,
      skillMd("alpha", "x".repeat(1024 * 1024 + 1)),
    );
    expect(await oversize.warm("alpha", ALPHA_OLD_HASH)).toEqual({
      status: "unavailable",
    });

    const names = createTracing();
    const name = (index: number) =>
      `skill-${index.toString().padStart(3, "0")}`;
    for (let index = 0; index <= 200; index += 1) {
      names.langfuse.add(name(index), 1, skillMd(name(index), ALPHA_OLD));
    }
    for (let index = 0; index <= 200; index += 1) {
      names.tracing.resolve(name(index), ALPHA_OLD_HASH);
    }
    await settle();
    for (let index = 0; index < 200; index += 1) {
      expect(names.tracing.resolve(name(index), ALPHA_OLD_HASH)).toEqual({
        status: "matched",
        version: 1,
      });
    }
    expect(names.tracing.resolve(name(200), ALPHA_OLD_HASH)).toEqual({
      status: "unavailable",
    });
    expect(
      names.langfuse
        .versionCalls()
        .some((call) => call.url.pathname.endsWith(name(200))),
    ).toBe(false);
  });

  test("refreshes the list in the background after 45 seconds and keeps using the previous one meanwhile", async () => {
    const { langfuse, warm, tracing, clock } = createTracing();
    langfuse.add("alpha", 1, skillMd("alpha", ALPHA_OLD));
    expect(await warm("alpha", ALPHA_OLD_HASH)).toEqual({
      status: "matched",
      version: 1,
    });

    langfuse.add("alpha", 2, skillMd("alpha", ALPHA_OLD));
    clock.now += 45_000;
    tracing.resolve("alpha", ALPHA_OLD_HASH);
    await settle();
    expect(langfuse.listCalls()).toHaveLength(1);

    clock.now += 1;
    expect(tracing.resolve("alpha", ALPHA_OLD_HASH)).toEqual({
      status: "matched",
      version: 1,
    });
    await settle();
    expect(langfuse.listCalls()).toHaveLength(2);
    expect(await warm("alpha", ALPHA_OLD_HASH)).toEqual({
      status: "matched",
      version: 2,
    });
  });

  test("is unavailable after a failure, warns once per name without secrets or bodies, and backs off from 10 seconds", async () => {
    const { langfuse, warm, clock, warnings } = createTracing();
    langfuse.add("alpha", 1, skillMd("alpha", ALPHA_OLD));
    langfuse.intercept(() =>
      Promise.resolve(json(503, { detail: "response-body-detail" })),
    );
    expect(await warm("alpha", ALPHA_OLD_HASH)).toEqual({
      status: "unavailable",
    });

    clock.now += 10_000;
    langfuse.intercept((url) =>
      url.pathname === SKILLS_PATH
        ? undefined
        : Promise.resolve(json(500, { detail: "response-body-detail" })),
    );
    expect(await warm("alpha", ALPHA_OLD_HASH)).toEqual({
      status: "unavailable",
    });
    const attempts = langfuse.versionCalls().length;
    clock.now += 9_999;
    expect(await warm("alpha", ALPHA_OLD_HASH)).toEqual({
      status: "unavailable",
    });
    expect(langfuse.versionCalls()).toHaveLength(attempts);

    clock.now += 1;
    langfuse.intercept((url) =>
      url.pathname === SKILLS_PATH
        ? undefined
        : Promise.reject(new Error(`${SECRET_KEY} ${ALPHA_OLD}`)),
    );
    expect(await warm("alpha", ALPHA_OLD_HASH)).toEqual({
      status: "unavailable",
    });
    expect(langfuse.versionCalls()).toHaveLength(attempts + 1);

    langfuse.intercept(undefined);
    clock.now += 20_000;
    expect(await warm("alpha", ALPHA_OLD_HASH)).toEqual({
      status: "matched",
      version: 1,
    });

    expect(warnings).toEqual([
      "[Langfuse skill tracing] skill list: HTTP 503",
      "[Langfuse skill tracing] alpha: HTTP 500",
    ]);
    for (const warning of warnings) {
      expect(warning).not.toContain(PUBLIC_KEY);
      expect(warning).not.toContain(SECRET_KEY);
      expect(warning).not.toContain(AUTHORIZATION.slice(6));
      expect(warning).not.toContain("response-body-detail");
      expect(warning).not.toContain("old alpha steps");
    }
  });

  test("aborts a request after three seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { langfuse, tracing, warnings } = createTracing();
    langfuse.intercept(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    );

    tracing.resolve("alpha", ALPHA_OLD_HASH);
    await settle();
    vi.advanceTimersByTime(2_999);
    await settle();
    expect(warnings).toEqual([]);
    vi.advanceTimersByTime(1);
    await settle();

    expect(tracing.resolve("alpha", ALPHA_OLD_HASH)).toEqual({
      status: "unavailable",
    });
    expect(warnings).toEqual([
      "[Langfuse skill tracing] skill list: transport failure",
    ]);
  });

  test("runs at most two requests at once", async () => {
    const { langfuse, tracing } = createTracing();
    for (const name of ["alpha", "beta", "gamma"]) {
      langfuse.add(name, 1, skillMd(name, ALPHA_OLD));
    }
    // Loads the list only: the name is not registered.
    tracing.resolve("missing", ALPHA_OLD_HASH);
    await settle();
    const pending: (() => void)[] = [];
    langfuse.intercept(
      () =>
        new Promise<Response>((resolve) => {
          pending.push(() => {
            resolve(json(500, {}));
          });
        }),
    );

    for (const name of ["alpha", "beta", "gamma"]) {
      tracing.resolve(name, ALPHA_OLD_HASH);
    }
    await settle();

    expect(langfuse.versionCalls()).toHaveLength(2);
    for (const release of pending.splice(0)) {
      release();
    }
    await settle();
    expect(langfuse.versionCalls()).toHaveLength(3);
    for (const release of pending.splice(0)) {
      release();
    }
    await settle();
  });
});

describe("Langfuse skill versions, kept and listed", () => {
  // The version records a name keeps, read from the cache's private state:
  // dropping old ones changes no result, only the memory held.
  const keptVersions = (tracing: SkillTracing, name: string) => {
    const names: unknown = Reflect.get(tracing, "names");
    const state: unknown = names instanceof Map ? names.get(name) : undefined;
    const records: unknown =
      typeof state === "object" && state !== null
        ? Reflect.get(state, "records")
        : undefined;
    if (!(records instanceof Map)) {
      throw new Error(`Expected the version records of ${name}`);
    }
    return Array.from(records.keys(), (version: unknown) =>
      Number(version),
    ).sort((a, b) => a - b);
  };

  test("keeps the records of the newest 200 versions only, up to the latest", async () => {
    const { langfuse, tracing, clock, warm } = createTracing();
    const add = (from: number, to: number) => {
      for (let version = from; version <= to; version += 1) {
        langfuse.add(
          "alpha",
          version,
          skillMd("alpha", `# Alpha\n\nVersion ${version.toString()}.`),
        );
      }
    };
    const unregistered = sha256("# Alpha\n\nNo version has this body.");
    add(1, 3);
    expect(await warm("alpha", unregistered)).toEqual({
      status: "not_registered",
    });
    expect(keptVersions(tracing, "alpha")).toEqual([1, 2, 3]);

    // 200 newer versions, seen once the list is read again.
    add(4, 203);
    clock.now += 45_001;
    await warm("alpha", unregistered);
    expect(await warm("alpha", unregistered)).toEqual({
      status: "unavailable",
    });
    expect(keptVersions(tracing, "alpha")).toEqual(
      Array.from({ length: 200 }, (_, index) => index + 4),
    );

    // The newer half is deleted: the list's latest version goes down to 100
    // and versions 3 to 1 are read again.
    for (let version = 101; version <= 203; version += 1) {
      langfuse.remove("alpha", version);
    }
    clock.now += 45_001;
    await warm("alpha", unregistered);
    expect(await warm("alpha", unregistered)).toEqual({
      status: "not_registered",
    });
    expect(keptVersions(tracing, "alpha")).toEqual(
      Array.from({ length: 100 }, (_, index) => index + 1),
    );
  });

  // While the deletion is listed, lookups are answered from the records and
  // read no version; the version number is then used again.
  test.each([
    {
      label: "a deleted version",
      deleted: [3],
      whileDeleted: { status: "matched", version: 1 },
    },
    {
      label: "a deleted skill",
      deleted: [1, 2, 3],
      whileDeleted: { status: "not_registered" },
    },
  ])(
    "does not match the body of $label once its version number is used again",
    async ({ deleted, whileDeleted }) => {
      const { langfuse, clock, warm } = createTracing();
      const body = (text: string) => `# Alpha\n\n${text}`;
      for (const version of [1, 2, 3]) {
        langfuse.add(
          "alpha",
          version,
          skillMd("alpha", body(`Version ${version.toString()}.`)),
        );
      }
      const first = sha256(body("Version 1."));
      const oldThird = sha256(body("Version 3."));
      const newThird = sha256(body("Version 3, rewritten."));
      expect(await warm("alpha", first)).toEqual({
        status: "matched",
        version: 1,
      });

      for (const version of deleted) {
        langfuse.remove("alpha", version);
      }
      clock.now += 45_001;
      await warm("alpha", first);
      expect(await warm("alpha", first)).toEqual(whileDeleted);

      langfuse.add("alpha", 3, skillMd("alpha", body("Version 3, rewritten.")));
      langfuse.add("alpha", 4, skillMd("alpha", body("Version 4.")));
      clock.now += 45_001;
      await warm("alpha", oldThird);
      expect(await warm("alpha", oldThird)).toEqual({
        status: "not_registered",
      });
      expect(await warm("alpha", newThird)).toEqual({
        status: "matched",
        version: 3,
      });
    },
  );

  test("is unavailable, not not_registered, when a later page of the list is gone", async () => {
    const { langfuse, warm, warnings } = createTracing();
    langfuse.server.pageSize = 1;
    langfuse.add("alpha", 1, skillMd("alpha", ALPHA_OLD));
    langfuse.add("beta", 1, skillMd("beta", ALPHA_OLD));
    langfuse.intercept((url) =>
      url.pathname === SKILLS_PATH && url.searchParams.get("page") === "2"
        ? Promise.resolve(json(404, { message: "Not found" }))
        : undefined,
    );

    expect(await warm("beta", ALPHA_OLD_HASH)).toEqual({
      status: "unavailable",
    });
    expect(langfuse.versionCalls()).toEqual([]);
    expect(warnings).toEqual(["[Langfuse skill tracing] skill list: HTTP 404"]);
  });
});

const parseEntries = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        version: Schema.optional(Schema.Number),
      }),
    ),
  ),
);

describe("skills_available", () => {
  test("filters by the available ids, sorts by name and keeps exactly one entry for the loaded skill", () => {
    const catalog = [
      { name: "gamma" },
      { name: "beta", version: 1 },
      { name: "alpha", version: 2 },
      { name: "delta", version: 4 },
    ];

    expect(
      buildSkillsAvailable({
        catalog,
        availableIds: new Set(["alpha", "beta", "gamma"]),
        loaded: { name: "beta", version: 3 },
      }),
    ).toEqual({
      available:
        '[{"name":"alpha","version":2},{"name":"beta","version":3},{"name":"gamma"}]',
      truncated: false,
    });
    expect(
      buildSkillsAvailable({ catalog, loaded: { name: "epsilon" } }),
    ).toEqual({
      available:
        '[{"name":"alpha","version":2},{"name":"beta","version":1},{"name":"delta","version":4},{"name":"epsilon"},{"name":"gamma"}]',
      truncated: false,
    });
    expect(
      buildSkillsAvailable({ catalog, availableIds: new Set() }),
    ).toBeUndefined();
  });

  test("leaves out entries Langfuse would not accept, and writes nothing for such a loaded skill", () => {
    // Langfuse drops the whole list for one name outside 1 to 128 UTF-16
    // code units or one version outside the integers 1 to 2^31 - 1.
    const longest = "y".repeat(128);
    const astral = "😀".repeat(64);
    const catalog = [
      { name: "" },
      { name: "x".repeat(129), version: 1 },
      { name: "😀".repeat(65) },
      { name: longest, version: 1 },
      { name: astral },
      { name: "zero", version: 0 },
      { name: "fraction", version: 1.5 },
      { name: "too-new", version: 2_147_483_648 },
      { name: "newest", version: 2_147_483_647 },
    ];

    expect(buildSkillsAvailable({ catalog })).toEqual({
      available: JSON.stringify([
        { name: "newest", version: 2_147_483_647 },
        { name: longest, version: 1 },
        { name: astral },
      ]),
      truncated: false,
    });
    for (const loaded of [
      { name: "x".repeat(129) },
      { name: "" },
      { name: "alpha", version: 0 },
      { name: "alpha", version: 2_147_483_648 },
    ]) {
      expect(buildSkillsAvailable({ catalog, loaded })).toBeUndefined();
    }
  });

  test("keeps at most 100 entries in name order and always the loaded skill", () => {
    const catalog = Array.from({ length: 150 }, (_, index) => ({
      name: `skill-${index.toString().padStart(3, "0")}`,
      version: 1,
    }));

    const built = buildSkillsAvailable({
      catalog,
      loaded: { name: "skill-149", version: 7 },
    });

    expect(parseEntries(built?.available)).toEqual([
      ...catalog.slice(0, 99),
      { name: "skill-149", version: 7 },
    ]);
    expect(built?.truncated).toBe(true);
  });

  test("keeps at most 64 KiB of serialized UTF-8 and always the loaded skill", () => {
    // 100 names of 128 characters can pass 64 KiB only through JSON escapes:
    // each control character is written as 6 bytes (\u0001) and each € as 3
    // bytes of UTF-8. About 701 bytes per entry: 93 entries fit, while
    // counting characters instead of bytes would keep all 100.
    const catalog = Array.from({ length: 100 }, (_, index) => ({
      name: `${index.toString().padStart(3, "0")}${"\u0001".repeat(100)}${"€".repeat(25)}`,
      version: 1,
    }));
    expect(catalog.every((entry) => entry.name.length === 128)).toBe(true);
    const loaded = { name: catalog.at(-1)?.name ?? "", version: 2 };

    const built = buildSkillsAvailable({ catalog, loaded });

    const available = built?.available ?? "";
    expect(Buffer.byteLength(available, "utf8")).toBeLessThanOrEqual(64 * 1024);
    const entries = parseEntries(available);
    expect(entries.length).toBeGreaterThan(80);
    expect(entries).toEqual([...catalog.slice(0, entries.length - 1), loaded]);
    // One more entry in name order would not have fit.
    expect(
      Buffer.byteLength(
        JSON.stringify([...catalog.slice(0, entries.length), loaded]),
        "utf8",
      ),
    ).toBeGreaterThan(64 * 1024);
    expect(built?.truncated).toBe(true);
  });
});
