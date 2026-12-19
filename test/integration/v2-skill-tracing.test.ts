import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { gunzipSync } from "node:zlib";

import { trace } from "@opentelemetry/api";
import { Effect, Schema, SynchronizedRef } from "effect";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";

import { SKILL_TRACING } from "../../src/skill-tracing.js";

// Drives the built OpenCode 2 entrypoint against a local server that plays
// both the Langfuse OTLP collector and the public skills API, with a mock
// OpenCode context whose skill list the test controls.

const OtlpValueSchema = Schema.Struct({
  stringValue: Schema.optional(Schema.String),
  boolValue: Schema.optional(Schema.Boolean),
  intValue: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
});
const OtlpSpanSchema = Schema.Struct({
  name: Schema.String,
  attributes: Schema.Array(
    Schema.Struct({ key: Schema.String, value: OtlpValueSchema }),
  ),
});
const OtlpBodySchema = Schema.Struct({
  resourceSpans: Schema.Array(
    Schema.Struct({
      scopeSpans: Schema.Array(
        Schema.Struct({ spans: Schema.Array(OtlpSpanSchema) }),
      ),
    }),
  ),
});

type OtlpSpan = typeof OtlpSpanSchema.Type;

const SetupContextSchema = Schema.declare(
  (
    input,
  ): input is Parameters<
    (typeof import("../../src/v2.js"))["default"]["setup"]
  >[0] => typeof input === "object" && input !== null,
);
const PluginModuleSchema = Schema.declare(
  (
    input,
  ): input is { default: (typeof import("../../src/v2.js"))["default"] } =>
    typeof input === "object" &&
    input !== null &&
    "default" in input &&
    typeof input.default === "object",
);

type HookHandler = (input: unknown) => Promise<void> | void;

const originalEnvironment = {
  publicKey: process.env.LANGFUSE_PUBLIC_KEY,
  secretKey: process.env.LANGFUSE_SECRET_KEY,
  baseUrl: process.env.LANGFUSE_BASE_URL,
  legacyBaseUrl: process.env.LANGFUSE_BASEURL,
  environment: process.env.LANGFUSE_ENVIRONMENT,
  userId: process.env.LANGFUSE_USER_ID,
};

const SKILLS_PATH = "/api/public/skills";
const TIMESTAMP = "2026-12-01T00:00:00.000Z";

const otlpSpans: OtlpSpan[] = [];
const skillRequests: string[] = [];
// The skills registered in Langfuse: SKILL.md text by name and version.
const registered = new Map<string, Map<number, string>>();
let server: Server;
let plugin: (typeof import("../../src/v2.js"))["default"];
const cleanups: (() => Promise<void>)[] = [];
const stored = new Map<string, unknown>();

// Bodies as OpenCode loads them (frontmatter removed). The 12-hex prefixes
// of their sha256 were computed independently (Python hashlib).
const ALPHA_OLD = "# Alpha\n\nUse the old alpha steps.";
const ALPHA_NEW = "# Alpha\n\nUse the new alpha steps.";
const ALPHA_NEW_SHA12 = "c1953fccdd23";
const BETA = "# Beta\n\nBeta body.";
const GAMMA = "# Gamma\n\nGamma body.";
const GAMMA_SHA12 = "138c0b93b315";
const DELTA = "# Delta\n\nDelta body.";

const skillMd = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\n${body}\n`;

const register = (name: string, version: number, body: string) => {
  const versions = registered.get(name) ?? new Map<number, string>();
  versions.set(version, skillMd(name, body));
  registered.set(name, versions);
};

// One entry of OpenCode's skill list (Skill.Info).
const info = (id: string, content: string) => ({
  id,
  name: id,
  description: `The ${id} skill.`,
  path: `/home/user/.config/opencode/skills/${id}/SKILL.md`,
  content,
});

// The envelope OpenCode v2's `skill` tool writes around a loaded body.
const skillOutput = (name: string, body: string) =>
  [
    `<skill_content name="${name}">`,
    `# Skill: ${name}`,
    "",
    body,
    "",
    `Base directory for this skill: /home/user/.config/opencode/skills/${name}`,
    "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
    "Note: file list is sampled.",
    "",
    "<skill_files>",
    "</skill_files>",
    "</skill_content>",
  ].join("\n");

const availableSkills = (ids: readonly string[]) =>
  [
    "Skills provide specialized instructions and workflows for specific tasks.",
    "<available_skills>",
    ...ids.flatMap((id) => [
      "  <skill>",
      `    <id>${id}</id>`,
      `    <name>${id}</name>`,
      `    <description>The ${id} skill.</description>`,
      "  </skill>",
    ]),
    "</available_skills>",
  ].join("\n");

const readBody = (request: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      resolve(
        (request.headers["content-encoding"] === "gzip"
          ? gunzipSync(body)
          : body
        ).toString("utf8"),
      );
    });
    request.on("error", reject);
  });

const serveSkills = (url: URL, response: ServerResponse) => {
  const send = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };

  if (url.pathname === SKILLS_PATH) {
    const data = Array.from(registered, ([name, versions]) => ({
      name,
      description: `The ${name} skill.`,
      tags: [],
      latestVersion: Math.max(...versions.keys()),
      latestVersionCreatedAt: TIMESTAMP,
      latestVersionLastUpdatedAt: TIMESTAMP,
      productionVersion: null,
    }));
    send(200, {
      data,
      meta: {
        page: 1,
        limit: 100,
        totalItems: data.length,
        totalPages: 1,
        hasNextPage: false,
      },
    });
    return;
  }

  const name = decodeURIComponent(url.pathname.slice(SKILLS_PATH.length + 1));
  const version = Number(url.searchParams.get("version"));
  const text = registered.get(name)?.get(version);
  if (text === undefined) {
    send(404, { message: "Skill not found" });
    return;
  }
  send(200, {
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
    files: [
      {
        id: "file-1",
        path: "SKILL.md",
        blobId: "blob-1",
        sha256Hash: "AAAA",
        contentType: "text/markdown",
        contentLength: Buffer.byteLength(text),
        content: text,
      },
    ],
  });
};

const createEventQueue = () => {
  const items: unknown[] = [];
  const idleWaiters: (() => void)[] = [];
  let wake: (() => void) | undefined;

  return {
    subscribe: ({ signal }: { signal: AbortSignal }) => ({
      async *[Symbol.asyncIterator]() {
        while (!signal.aborted) {
          if (items.length > 0) {
            yield items.shift();
            continue;
          }

          for (const resolve of idleWaiters.splice(0)) {
            resolve();
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
            signal.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true },
            );
          });
          wake = undefined;
        }
      },
    }),
    push: (event: unknown) => {
      items.push(event);
      wake?.();
    },
    idle: () =>
      new Promise<void>((resolve) => {
        if (items.length === 0 && wake !== undefined) {
          resolve();
          return;
        }
        idleWaiters.push(resolve);
      }),
  };
};

// `skill` is the context's skill domain: an object, "absent" (an older
// OpenCode) or "throws" (a getter that fails).
const startInstance = async (input: {
  options?: unknown;
  directory?: string;
  skill?: object | "absent" | "throws";
}) => {
  const hooks = new Map<string, HookHandler>();
  const queue = createEventQueue();
  const registration = { dispose: () => Promise.resolve() };
  const context: Record<string, unknown> = {
    app: { version: "2.0.4" },
    options: input.options ?? {},
    location: { directory: input.directory ?? "/work/project" },
    session: {
      hook: (name: string, handler: HookHandler) => {
        hooks.set(`session.${name}`, handler);
        return Promise.resolve(registration);
      },
      get: ({ sessionID }: { sessionID: string }) =>
        Promise.resolve({ id: sessionID }),
    },
    tool: {
      hook: (name: string, handler: HookHandler) => {
        hooks.set(`tool.${name}`, handler);
        return Promise.resolve(registration);
      },
    },
    event: { subscribe: queue.subscribe },
    storage: {
      get: (key: string) => Promise.resolve(stored.get(key)),
      set: (key: string, value: unknown) => {
        stored.set(key, structuredClone(value));
        return Promise.resolve();
      },
      remove: (key: string) => {
        stored.delete(key);
        return Promise.resolve();
      },
      scan: ({ prefix }: { prefix: string }) =>
        Promise.resolve({
          entries: [...stored]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, value })),
        }),
    },
  };
  if (input.skill === "throws") {
    Object.defineProperty(context, "skill", {
      get: () => {
        throw new Error("The plugin used an unsupported mock host capability");
      },
    });
  } else if (typeof input.skill === "object") {
    context.skill = input.skill;
  }

  const cleanup = await plugin.setup(
    Schema.decodeUnknownSync(SetupContextSchema)(context),
  );
  let disposed = false;
  const dispose = async () => {
    if (disposed) {
      return;
    }
    disposed = true;
    await cleanup?.();
  };
  cleanups.push(dispose);

  const hook = async (name: string, hookInput: unknown) => {
    const handler = hooks.get(name);
    if (!handler) {
      throw new Error(`Expected the plugin to register the ${name} hook`);
    }
    await handler(hookInput);
  };
  const emit = async (event: unknown) => {
    queue.push(event);
    await queue.idle();
  };

  return { hook, emit };
};

type Instance = Awaited<ReturnType<typeof startInstance>>;

// A skill list that answers with `items()` at the time of each call.
const skillList = (items: () => unknown[]) => {
  const calls = { count: 0 };
  return {
    calls,
    skill: {
      list: () => {
        calls.count += 1;
        return Promise.resolve({
          location: { directory: "/work/project" },
          data: items(),
        });
      },
    },
  };
};

const model = { id: "model-1", providerID: "provider-1" };

const session = (instance: Instance, sessionID: string) => {
  let step = 0;
  let call = 0;
  let messageID = "";
  // The model input of the next generation, whose system prompt is `system`.
  const context = async (system: readonly string[]) => {
    await instance.hook("session.context", {
      sessionID,
      agent: "build",
      model,
      system: system.map((text) => ({ type: "text", text })),
      messages: [{ role: "user", content: [{ type: "text", text: "Do" }] }],
      tools: {
        skill: {
          description: "Load a skill",
          input: { type: "object", properties: {} },
        },
      },
      options: {},
    });
  };
  // Starts the next generation, left open.
  const startStep = async () => {
    step += 1;
    messageID = `${sessionID}-assistant-${step.toString()}`;
    await instance.emit({
      type: "session.step.started",
      id: `${messageID}-started`,
      created: 1_000 * step,
      data: {
        sessionID,
        assistantMessageID: messageID,
        agent: "build",
        model,
      },
    });
  };
  return {
    prompt: async () => {
      await instance.hook("session.prompt", {
        sessionID,
        messageID: `${sessionID}-user`,
        prompt: { text: "Do the task" },
      });
    },
    context,
    startStep,
    // Tool calls of the next generation, before its step has started.
    callsBeforeStep: () => {
      messageID = `${sessionID}-assistant-${(step + 1).toString()}`;
    },
    // One generation whose system prompt is `system`, left open.
    generate: async (system: readonly string[]) => {
      await context(system);
      await startStep();
    },
    // The session is now at `directory` (OpenCode's session.moved).
    moved: async (directory: string) => {
      await instance.emit({
        type: "session.moved",
        id: `${sessionID}-moved`,
        created: 500,
        durable: { aggregateID: sessionID, seq: 1, version: 1 },
        data: { sessionID, location: { directory }, projectID: "project-1" },
      });
    },
    toolBefore: async (tool: string, args: unknown) => {
      call += 1;
      await instance.hook("tool.execute.before", {
        id: `${sessionID}-call-${call.toString()}`,
        messageID,
        sessionID,
        tool,
        input: args,
      });
    },
    toolAfter: async (tool: string, args: unknown, output: string) => {
      await instance.hook("tool.execute.after", {
        status: "completed",
        id: `${sessionID}-call-${call.toString()}`,
        messageID,
        sessionID,
        tool,
        input: args,
        result: { content: output },
      });
    },
    toolFailed: async (tool: string, args: unknown, message: string) => {
      await instance.hook("tool.execute.after", {
        status: "error",
        id: `${sessionID}-call-${call.toString()}`,
        messageID,
        sessionID,
        tool,
        input: args,
        error: { message },
      });
    },
    endStep: async () => {
      await instance.emit({
        type: "session.step.ended",
        id: `${messageID}-ended`,
        created: 1_000 * step + 500,
        data: {
          sessionID,
          assistantMessageID: messageID,
          finish: "stop",
          cost: 0,
          tokens: {
            input: 1,
            output: 1,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        },
      });
    },
    finish: async () => {
      await instance.emit({
        type: "session.execution.succeeded",
        id: `${sessionID}-done`,
        created: 100_000,
        data: { sessionID },
      });
    },
    // The session fails, with no step ended.
    fail: async () => {
      await instance.emit({
        type: "session.execution.failed",
        id: `${sessionID}-failed`,
        created: 100_000,
        data: {
          sessionID,
          error: { type: "unknown", message: "Provider failed" },
        },
      });
    },
  };
};

const attributeValue = (value: OtlpSpan["attributes"][number]["value"]) =>
  value.stringValue ??
  value.boolValue ??
  (value.intValue === undefined ? undefined : Number(value.intValue));

const attribute = (span: OtlpSpan, key: string) => {
  const found = span.attributes.find((entry) => entry.key === key);
  return found === undefined ? undefined : attributeValue(found.value);
};

const metadata = (span: OtlpSpan) => {
  const value = attribute(span, "langfuse.observation.metadata");
  const parsed: unknown = JSON.parse(typeof value === "string" ? value : "{}");
  return parsed;
};

const SKILLS_AVAILABLE = "langfuse.observation.skills_available";

// The exported spans of a finished session. Its turn ends last and is
// exported in the same flush as the spans that ended before it.
const spansOf = async (sessionID: string) => {
  const of = () =>
    otlpSpans.filter((span) => attribute(span, "session.id") === sessionID);
  await vi.waitFor(() => {
    expect(of().map((span) => span.name)).toContain("opencode.turn");
  });
  return of();
};

const named = (spans: readonly OtlpSpan[], name: string) =>
  spans.filter((span) => span.name === name);

const one = (spans: readonly OtlpSpan[], name: string) => {
  const found = named(spans, name);
  if (found.length !== 1) {
    throw new Error(
      `Expected one ${name} span, got ${found.length.toString()}`,
    );
  }
  return found[0];
};

// An output cut before its Base directory line.
const cut = (output: string) =>
  output.slice(0, output.indexOf("\nBase directory"));

// Polls `done` until a deadline of two seconds on the monotonic clock.
// Unlike vi.waitFor, it does not move a faked Date forward while it waits.
const until = async (done: () => boolean) => {
  const deadline = performance.now() + 2_000;
  while (!done() && performance.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  expect(done()).toBe(true);
};

// How the plugin's shared client resolves a body now, from the Langfuse
// skill versions it has read (resolve never waits).
const resolved = (name: string, body: string) => {
  const shared = globalThis.langfuseOpencodeRuntimeState;
  const state =
    shared === undefined
      ? undefined
      : Effect.runSync(SynchronizedRef.get(shared));
  const tracing: unknown =
    state?._tag === "Ready"
      ? Reflect.get(state.client, SKILL_TRACING)
      : undefined;
  const resolve: unknown =
    typeof tracing === "object" && tracing !== null
      ? Reflect.get(tracing, "resolve")
      : undefined;
  if (typeof resolve !== "function") {
    throw new Error("Expected the plugin's skill tracing");
  }
  const hash = createHash("sha256").update(body, "utf8").digest("hex");
  const result: unknown = Reflect.apply(resolve, tracing, [name, hash]);
  return result;
};

// Waits until the plugin has asked Langfuse for `paths` by itself, then
// until it has read the list and `versions`. Resolving starts no read while
// the plugin's own is under way, and the plugin read these versions already.
const skillsRead = async (
  paths: readonly string[],
  versions: readonly { name: string; body: string; version: number }[] = [],
) => {
  await until(() => paths.every((path) => skillRequests.includes(path)));
  await until(() =>
    [
      { name: "never-registered", body: "", status: "not_registered" },
      ...versions.map((entry) => ({ ...entry, status: "matched" })),
    ].every((entry) => {
      const result = resolved(entry.name, entry.body);
      return (
        typeof result === "object" &&
        result !== null &&
        Reflect.get(result, "status") === entry.status &&
        Reflect.get(result, "version") === Reflect.get(entry, "version")
      );
    }),
  );
};

const versionPath = (name: string, version: number) =>
  `${SKILLS_PATH}/${name}?version=${version.toString()}&includeContent=true`;
const LIST_PATH = `${SKILLS_PATH}?page=1&limit=100`;

beforeAll(async () => {
  server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith(SKILLS_PATH)) {
      skillRequests.push(`${url.pathname}${url.search}`);
      serveSkills(url, response);
      return;
    }

    void readBody(request).then((body) => {
      if (url.pathname.endsWith("/v1/traces")) {
        const parsed = Schema.decodeUnknownSync(
          Schema.fromJsonString(OtlpBodySchema),
        )(body);
        otlpSpans.push(
          ...parsed.resourceSpans.flatMap((resourceSpan) =>
            resourceSpan.scopeSpans.flatMap((scopeSpan) => scopeSpan.spans),
          ),
        );
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected the test server to listen on a TCP port");
  }

  process.env.LANGFUSE_PUBLIC_KEY = "pk-lf-test";
  process.env.LANGFUSE_SECRET_KEY = "sk-lf-test-secret";
  process.env.LANGFUSE_BASE_URL = `http://127.0.0.1:${address.port.toString()}`;
  process.env.LANGFUSE_ENVIRONMENT = "integration-test";
  process.env.LANGFUSE_USER_ID = "test-user";
  delete process.env.LANGFUSE_BASEURL;

  const builtPlugin: unknown = await import(
    new URL("../../dist/v2/index.js", import.meta.url).href
  );
  plugin = Schema.decodeUnknownSync(PluginModuleSchema)(builtPlugin).default;
});

beforeEach(() => {
  stored.clear();
  otlpSpans.length = 0;
  skillRequests.length = 0;
  registered.clear();
});

afterEach(async () => {
  for (const dispose of cleanups.splice(0)) {
    await dispose();
  }
  trace.disable();
  globalThis.langfuseOpencodeRuntimeState = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
  for (const [name, value] of Object.entries({
    LANGFUSE_PUBLIC_KEY: originalEnvironment.publicKey,
    LANGFUSE_SECRET_KEY: originalEnvironment.secretKey,
    LANGFUSE_BASE_URL: originalEnvironment.baseUrl,
    LANGFUSE_BASEURL: originalEnvironment.legacyBaseUrl,
    LANGFUSE_ENVIRONMENT: originalEnvironment.environment,
    LANGFUSE_USER_ID: originalEnvironment.userId,
  })) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, name);
    } else {
      process.env[name] = value;
    }
  }
});

const ENABLED = { skillTracing: { enabled: true } };

// The names of a skills_available attribute, in order.
const availableNames = (span: OtlpSpan) =>
  Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Array(Schema.Struct({ name: Schema.String }))),
  )(attribute(span, SKILLS_AVAILABLE)).map((entry) => entry.name);

describe("OpenCode 2 skill tracing", { concurrent: false }, () => {
  test("records the available skills on generations and the loaded version on skill calls, without changing the call input", async () => {
    register("alpha", 1, ALPHA_OLD);
    register("alpha", 2, ALPHA_NEW);
    register("beta", 1, BETA);
    // The local alpha is the older registered body; gamma is not registered
    // and delta is not available to the agent.
    const list = skillList(() => [
      info("alpha", ALPHA_OLD),
      info("beta", BETA),
      info("gamma", GAMMA),
      info("delta", DELTA),
    ]);
    const instance = await startInstance({
      options: ENABLED,
      skill: list.skill,
    });
    await skillsRead(
      [
        LIST_PATH,
        versionPath("alpha", 2),
        versionPath("alpha", 1),
        versionPath("beta", 1),
      ],
      [
        { name: "alpha", body: ALPHA_OLD, version: 1 },
        { name: "beta", body: BETA, version: 1 },
      ],
    );

    const run = session(instance, "session-1");
    await run.prompt();
    await run.generate([
      "You are the builder.",
      availableSkills(["alpha", "beta", "gamma"]),
    ]);
    await run.toolBefore("skill", { id: "alpha" });
    await run.toolAfter(
      "skill",
      { id: "alpha" },
      skillOutput("alpha", ALPHA_NEW),
    );
    await run.toolBefore("skill", { id: "gamma" });
    await run.toolAfter("skill", { id: "gamma" }, skillOutput("gamma", GAMMA));
    await run.toolBefore("skill", { id: "beta" });
    await run.toolAfter(
      "skill",
      { id: "beta" },
      cut(skillOutput("beta", BETA)),
    );
    await run.toolBefore("read", { path: "README.md" });
    await run.toolAfter("read", { path: "README.md" }, "readme");
    await run.endStep();
    await run.finish();

    const spans = await spansOf("session-1");
    const generation = one(spans, "opencode.generation");
    expect(attribute(generation, SKILLS_AVAILABLE)).toBe(
      '[{"name":"alpha","version":1},{"name":"beta","version":1},{"name":"gamma"}]',
    );
    expect(metadata(generation)).not.toHaveProperty("skillsAvailableTruncated");

    expect(
      named(spans, "skill").map((span) => ({
        input: attribute(span, "langfuse.observation.input"),
        available: attribute(span, SKILLS_AVAILABLE),
        metadata: metadata(span),
      })),
    ).toEqual([
      {
        input: '{"id":"alpha"}',
        available:
          '[{"name":"alpha","version":2},{"name":"beta","version":1},{"name":"gamma"}]',
        metadata: {
          callID: "session-1-call-1",
          tool: "skill",
          skillLink: {
            name: "alpha",
            status: "matched",
            version: 2,
            sha12: ALPHA_NEW_SHA12,
          },
        },
      },
      {
        input: '{"id":"gamma"}',
        available:
          '[{"name":"alpha","version":1},{"name":"beta","version":1},{"name":"gamma"}]',
        metadata: {
          callID: "session-1-call-2",
          tool: "skill",
          skillLink: {
            name: "gamma",
            status: "not_registered",
            sha12: GAMMA_SHA12,
          },
        },
      },
      {
        input: '{"id":"beta"}',
        available:
          '[{"name":"alpha","version":1},{"name":"beta"},{"name":"gamma"}]',
        metadata: {
          callID: "session-1-call-3",
          tool: "skill",
          skillLink: { name: "beta", status: "unavailable" },
        },
      },
    ]);
    expect(attribute(one(spans, "read"), SKILLS_AVAILABLE)).toBeUndefined();
    // Names that are not registered are never asked for.
    expect(skillRequests.filter((path) => path !== LIST_PATH).sort()).toEqual([
      versionPath("alpha", 1),
      versionPath("alpha", 2),
      versionPath("beta", 1),
    ]);
  });

  test("marks a truncated skills_available on the generation and the skill call", async () => {
    const ids = Array.from(
      { length: 101 },
      (_, index) => `skill-${index.toString().padStart(3, "0")}`,
    );
    const list = skillList(() =>
      ids.map((id) => info(id, `# ${id}\n\nBody of ${id}.`)),
    );
    const instance = await startInstance({
      options: ENABLED,
      skill: list.skill,
    });
    await skillsRead([LIST_PATH]);

    const run = session(instance, "session-1");
    await run.prompt();
    await run.generate(["You are the builder."]);
    await run.toolBefore("skill", { id: "skill-100" });
    await run.toolAfter(
      "skill",
      { id: "skill-100" },
      skillOutput("skill-100", "# skill-100\n\nBody of skill-100."),
    );
    await run.endStep();
    await run.finish();

    const spans = await spansOf("session-1");
    const generation = one(spans, "opencode.generation");
    const call = one(spans, "skill");
    expect(availableNames(generation)).toEqual(ids.slice(0, 100));
    expect(availableNames(call)).toEqual([...ids.slice(0, 99), "skill-100"]);
    // The generation's metadata is written again when its step ends.
    expect(metadata(generation)).toMatchObject({
      finish: "stop",
      skillsAvailableTruncated: true,
    });
    expect(metadata(call)).toMatchObject({
      skillsAvailableTruncated: true,
      skillLink: { name: "skill-100", status: "not_registered" },
    });
  });

  test("attaches nothing to a failed skill call", async () => {
    register("alpha", 1, ALPHA_OLD);
    const list = skillList(() => [info("alpha", ALPHA_OLD)]);
    const instance = await startInstance({
      options: ENABLED,
      skill: list.skill,
    });
    await skillsRead(
      [LIST_PATH, versionPath("alpha", 1)],
      [{ name: "alpha", body: ALPHA_OLD, version: 1 }],
    );

    const run = session(instance, "session-1");
    await run.prompt();
    await run.generate(["You are the builder."]);
    await run.toolBefore("skill", { id: "alpha" });
    await run.toolFailed("skill", { id: "alpha" }, "Skill not found: alpha");
    await run.endStep();
    await run.finish();

    const spans = await spansOf("session-1");
    const call = one(spans, "skill");
    expect(attribute(one(spans, "opencode.generation"), SKILLS_AVAILABLE)).toBe(
      '[{"name":"alpha","version":1}]',
    );
    expect(attribute(call, SKILLS_AVAILABLE)).toBeUndefined();
    expect(metadata(call)).toEqual({
      callID: "session-1-call-1",
      tool: "skill",
    });
  });

  test.each([
    { label: "disabled", options: { skillTracing: { enabled: false } } },
    {
      label: "invalid",
      options: { skillTracing: { enabled: true, inputNameAlias: true } },
    },
  ])(
    "traces without skills and reads no skill list when skill tracing is $label",
    async ({ label, options }) => {
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      register("alpha", 1, ALPHA_OLD);
      const list = skillList(() => [info("alpha", ALPHA_OLD)]);
      const instance = await startInstance({ options, skill: list.skill });

      const run = session(instance, "session-1");
      await run.prompt();
      await run.generate([availableSkills(["alpha"])]);
      await run.toolBefore("skill", { id: "alpha" });
      await run.toolAfter(
        "skill",
        { id: "alpha" },
        skillOutput("alpha", ALPHA_OLD),
      );
      await run.endStep();
      await run.finish();

      const spans = await spansOf("session-1");
      expect(named(spans, "skill")).toHaveLength(1);
      for (const span of spans) {
        expect(attribute(span, SKILLS_AVAILABLE)).toBeUndefined();
        expect(metadata(span)).not.toHaveProperty("skillLink");
      }
      expect(list.calls.count).toBe(0);
      expect(skillRequests).toEqual([]);
      expect(warn.mock.calls).toEqual(
        label === "invalid"
          ? [
              [
                "[Langfuse skill tracing] invalid skillTracing options; skill tracing is disabled",
              ],
            ]
          : [],
      );
    },
  );

  test.each([
    { label: "absent", skill: "absent" as const },
    { label: "a getter that throws", skill: "throws" as const },
    {
      label: "a list that fails",
      skill: { list: () => Promise.reject(new Error("skill list failed")) },
    },
  ])(
    "records names from <available_skills> when the OpenCode skill list is $label",
    async ({ skill }) => {
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      register("alpha", 1, ALPHA_OLD);
      register("alpha", 2, ALPHA_NEW);
      const instance = await startInstance({ options: ENABLED, skill });
      await skillsRead([LIST_PATH]);

      const run = session(instance, "session-1");
      await run.prompt();
      await run.generate([availableSkills(["gamma", "alpha", "beta"])]);
      // The call starts reading alpha's newest version before it ends.
      await run.toolBefore("skill", { id: "alpha" });
      await skillsRead(
        [versionPath("alpha", 2)],
        [{ name: "alpha", body: ALPHA_NEW, version: 2 }],
      );
      await run.toolAfter(
        "skill",
        { id: "alpha" },
        skillOutput("alpha", ALPHA_NEW),
      );
      await run.endStep();
      await run.finish();

      const spans = await spansOf("session-1");
      expect(
        attribute(one(spans, "opencode.generation"), SKILLS_AVAILABLE),
      ).toBe('[{"name":"alpha"},{"name":"beta"},{"name":"gamma"}]');
      expect(attribute(one(spans, "skill"), SKILLS_AVAILABLE)).toBe(
        '[{"name":"alpha","version":2},{"name":"beta"},{"name":"gamma"}]',
      );
      expect(warn.mock.calls).toEqual([
        [
          "[Langfuse skill tracing] the OpenCode skill list is unavailable; skills are recorded by name only",
        ],
      ]);
    },
  );

  test("does not keep an empty OpenCode skill list and reads it again after 5 seconds", async () => {
    // Date stands still from the first read of the list; real timers run.
    const start = Date.parse("2026-12-20T00:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    const ids = Array.from(
      { length: 43 },
      (_, index) => `skill-${(index + 1).toString().padStart(2, "0")}`,
    );
    register("skill-01", 1, "# skill-01\n\nBody of skill-01.");
    // OpenCode answers [] right after it starts, and the 43 skills later.
    const list = skillList(() =>
      list.calls.count === 1
        ? []
        : ids.map((id) => info(id, `# ${id}\n\nBody of ${id}.`)),
    );
    const instance = await startInstance({
      options: ENABLED,
      skill: list.skill,
    });
    await until(() => list.calls.count === 1);
    await skillsRead([LIST_PATH]);

    const run = session(instance, "session-1");
    const system = [availableSkills(ids)];
    const counts: number[] = [];
    await run.prompt();
    for (const elapsed of [0, 4_999, 5_000]) {
      vi.setSystemTime(start + elapsed);
      await run.generate(system);
      counts.push(list.calls.count);
      await run.endStep();
    }
    await skillsRead(
      [versionPath("skill-01", 1)],
      [
        {
          name: "skill-01",
          body: "# skill-01\n\nBody of skill-01.",
          version: 1,
        },
      ],
    );
    await run.generate(system);
    counts.push(list.calls.count);
    await run.endStep();
    await run.finish();

    expect(counts).toEqual([1, 1, 2, 2]);
    const namesOnly = JSON.stringify(ids.map((id) => ({ name: id })));
    expect(
      named(await spansOf("session-1"), "opencode.generation").map((span) =>
        attribute(span, SKILLS_AVAILABLE),
      ),
    ).toEqual([
      namesOnly,
      namesOnly,
      namesOnly,
      JSON.stringify([
        { name: "skill-01", version: 1 },
        ...ids.slice(1).map((id) => ({ name: id })),
      ]),
    ]);
  });

  test("reads the skill list again after skill.updated", async () => {
    register("alpha", 1, ALPHA_OLD);
    register("alpha", 2, ALPHA_NEW);
    register("beta", 1, BETA);
    let skills = [info("alpha", ALPHA_OLD)];
    const list = skillList(() => skills);
    const instance = await startInstance({
      options: ENABLED,
      skill: list.skill,
    });
    await skillsRead(
      [LIST_PATH, versionPath("alpha", 2), versionPath("alpha", 1)],
      [{ name: "alpha", body: ALPHA_OLD, version: 1 }],
    );

    const run = session(instance, "session-1");
    await run.prompt();
    await run.generate(["You are the builder."]);
    await run.endStep();

    skills = [info("alpha", ALPHA_NEW), info("beta", BETA)];
    await instance.emit({
      type: "skill.updated",
      id: "event-skill-updated",
      created: 5_000,
      data: {},
    });
    // The plugin reads beta's versions as soon as it keeps the new list.
    await skillsRead(
      [versionPath("beta", 1)],
      [{ name: "beta", body: BETA, version: 1 }],
    );
    expect(list.calls.count).toBe(2);
    await run.generate(["You are the builder."]);
    await run.endStep();
    await run.finish();

    expect(
      named(await spansOf("session-1"), "opencode.generation").map((span) =>
        attribute(span, SKILLS_AVAILABLE),
      ),
    ).toEqual([
      '[{"name":"alpha","version":1}]',
      '[{"name":"alpha","version":2},{"name":"beta","version":1}]',
    ]);
  });

  test("keeps the skill lists and the option of instances at different locations apart", async () => {
    register("alpha", 1, ALPHA_OLD);
    register("beta", 1, BETA);
    const first = await startInstance({
      options: ENABLED,
      directory: "/work/a",
      skill: skillList(() => [info("alpha", ALPHA_OLD)]).skill,
    });
    const second = await startInstance({
      options: ENABLED,
      directory: "/work/b",
      skill: skillList(() => [info("beta", BETA)]).skill,
    });
    const third = await startInstance({
      options: {},
      directory: "/work/c",
      skill: skillList(() => [info("alpha", ALPHA_OLD)]).skill,
    });
    await skillsRead(
      [LIST_PATH, versionPath("alpha", 1), versionPath("beta", 1)],
      [
        { name: "alpha", body: ALPHA_OLD, version: 1 },
        { name: "beta", body: BETA, version: 1 },
      ],
    );

    const runs = {
      a: session(first, "session-a"),
      b: session(second, "session-b"),
      c: session(third, "session-c"),
    };
    for (const run of Object.values(runs)) {
      await run.prompt();
      await run.generate(["You are the builder."]);
    }
    await runs.b.toolBefore("skill", { id: "beta" });
    await runs.b.toolAfter("skill", { id: "beta" }, skillOutput("beta", BETA));
    for (const run of Object.values(runs)) {
      await run.endStep();
      await run.finish();
    }

    const available = async (sessionID: string, name: string) =>
      named(await spansOf(sessionID), name).map((span) =>
        attribute(span, SKILLS_AVAILABLE),
      );
    expect(await available("session-a", "opencode.generation")).toEqual([
      '[{"name":"alpha","version":1}]',
    ]);
    expect(await available("session-b", "opencode.generation")).toEqual([
      '[{"name":"beta","version":1}]',
    ]);
    expect(await available("session-b", "skill")).toEqual([
      '[{"name":"beta","version":1}]',
    ]);
    expect(await available("session-c", "opencode.generation")).toEqual([
      undefined,
    ]);
  });

  test.each([
    { label: "skill tracing disabled", options: {} },
    { label: "skill tracing of its own", options: ENABLED },
  ])(
    "does not write one instance's skills on a generation that an instance at another location with $label starts",
    async ({ options }) => {
      register("alpha", 1, ALPHA_OLD);
      const first = await startInstance({
        options: ENABLED,
        directory: "/work/a",
        skill: skillList(() => [info("alpha", ALPHA_OLD)]).skill,
      });
      const second = await startInstance({
        options,
        directory: "/work/b",
        skill: skillList(() => []).skill,
      });
      await skillsRead(
        [LIST_PATH, versionPath("alpha", 1)],
        [{ name: "alpha", body: ALPHA_OLD, version: 1 }],
      );

      // The session is at the second instance's location, which holds it.
      const atB = session(second, "session-1");
      await atB.prompt();
      await atB.moved("/work/b");
      // The first instance still builds the model input of a generation ...
      await session(first, "session-1").context([availableSkills(["alpha"])]);
      // ... that the second instance starts and ends.
      await atB.startStep();
      await atB.endStep();
      await atB.finish();

      const generation = one(await spansOf("session-1"), "opencode.generation");
      expect(attribute(generation, SKILLS_AVAILABLE)).toBeUndefined();
      expect(metadata(generation)).not.toHaveProperty(
        "skillsAvailableTruncated",
      );
    },
  );

  // A tool call that comes before its generation's step creates a
  // placeholder generation, which the step adopts when it starts. Only the
  // instance that computed the skills writes them: the adopting one, or,
  // when nothing adopts the placeholder, the one that created it.
  type Placeholder = {
    first: ReturnType<typeof session>;
    second: ReturnType<typeof session>;
  };
  const ALPHA_ONLY = '[{"name":"alpha","version":1}]';
  const readCall = { path: "README.md" };
  test.each([
    {
      label: "an instance at another location without skill tracing adopts it",
      options: {},
      expected: undefined,
      run: async ({ first, second }: Placeholder) => {
        await second.prompt();
        await second.moved("/work/b");
        await first.context([availableSkills(["alpha"])]);
        first.callsBeforeStep();
        await first.toolBefore("read", readCall);
        await second.startStep();
        await first.toolAfter("read", readCall, "readme");
        await second.endStep();
        await second.finish();
      },
    },
    {
      label:
        "an instance at another location with skill tracing of its own adopts it",
      options: ENABLED,
      expected: undefined,
      run: async ({ first, second }: Placeholder) => {
        await second.prompt();
        await second.moved("/work/b");
        await first.context([availableSkills(["alpha"])]);
        first.callsBeforeStep();
        await first.toolBefore("read", readCall);
        await second.startStep();
        await first.toolAfter("read", readCall, "readme");
        await second.endStep();
        await second.finish();
      },
    },
    {
      label: "the instance that computed the skills adopts it",
      options: {},
      expected: ALPHA_ONLY,
      run: async ({ first }: Placeholder) => {
        await first.prompt();
        await first.context([availableSkills(["alpha"])]);
        first.callsBeforeStep();
        await first.toolBefore("read", readCall);
        await first.startStep();
        await first.toolAfter("read", readCall, "readme");
        await first.endStep();
        await first.finish();
      },
    },
    {
      label: "nothing adopts it and it ends with the session",
      options: {},
      expected: ALPHA_ONLY,
      run: async ({ first }: Placeholder) => {
        await first.prompt();
        await first.context([availableSkills(["alpha"])]);
        first.callsBeforeStep();
        await first.toolBefore("read", readCall);
        await first.toolAfter("read", readCall, "readme");
        await first.finish();
      },
    },
    {
      label:
        "a call that ends without having started creates it and nothing adopts it",
      options: {},
      expected: ALPHA_ONLY,
      run: async ({ first }: Placeholder) => {
        await first.prompt();
        await first.context([availableSkills(["alpha"])]);
        first.callsBeforeStep();
        await first.toolAfter("read", readCall, "readme");
        await first.finish();
      },
    },
    {
      label:
        "a call that fails without having started creates it and nothing adopts it",
      options: {},
      expected: ALPHA_ONLY,
      run: async ({ first }: Placeholder) => {
        await first.prompt();
        await first.context([availableSkills(["alpha"])]);
        first.callsBeforeStep();
        await first.toolFailed("read", readCall, "File not found");
        await first.finish();
      },
    },
    // The call's after-hook restores the placeholder as its message's
    // generation, so the step finds that one instead of the placeholder.
    {
      label:
        "a call ends before an instance at another location without skill tracing starts it, and the session fails",
      options: {},
      expected: undefined,
      run: async ({ first, second }: Placeholder) => {
        await second.prompt();
        await second.moved("/work/b");
        await first.context([availableSkills(["alpha"])]);
        first.callsBeforeStep();
        await first.toolBefore("read", readCall);
        await first.toolAfter("read", readCall, "readme");
        await second.startStep();
        await second.fail();
      },
    },
    {
      label:
        "a call ends before the instance that computed the skills starts it, and the session fails",
      options: {},
      expected: ALPHA_ONLY,
      run: async ({ first }: Placeholder) => {
        await first.prompt();
        await first.context([availableSkills(["alpha"])]);
        first.callsBeforeStep();
        await first.toolBefore("read", readCall);
        await first.toolAfter("read", readCall, "readme");
        await first.startStep();
        await first.fail();
      },
    },
  ])(
    "writes a placeholder generation's skills only for their instance when $label",
    async ({ options, expected, run }) => {
      register("alpha", 1, ALPHA_OLD);
      const first = await startInstance({
        options: ENABLED,
        directory: "/work/a",
        skill: skillList(() => [info("alpha", ALPHA_OLD)]).skill,
      });
      const second = await startInstance({
        options,
        directory: "/work/b",
        skill: skillList(() => []).skill,
      });
      await skillsRead(
        [LIST_PATH, versionPath("alpha", 1)],
        [{ name: "alpha", body: ALPHA_OLD, version: 1 }],
      );

      await run({
        first: session(first, "session-1"),
        second: session(second, "session-1"),
      });

      const spans = await spansOf("session-1");
      const generation = one(spans, "opencode.generation");
      expect(attribute(generation, SKILLS_AVAILABLE)).toBe(expected);
      // The call belongs to the placeholder generation.
      expect(named(spans, "read")).toHaveLength(1);
    },
  );
});
