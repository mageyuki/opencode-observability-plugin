import { createHash } from "node:crypto";

import { Result, Schema } from "effect";

import {
  BACKOFF_INITIAL_MS,
  BACKOFF_MAX_MS,
  LIST_PAGE_SIZE,
  MAX_BODY_BYTES,
  MAX_CONCURRENT_REQUESTS,
  MAX_LIST_PAGES,
  MAX_RESPONSE_BYTES,
  MAX_VERSIONS,
  readLimited,
  REQUEST_TIMEOUT_MS,
} from "./prompt-link.js";

/**
 * Records the skills an OpenCode 2 generation could load, and the version of
 * the skill a `skill` tool call loaded, as
 * `langfuse.observation.skills_available`, so that Langfuse can attribute the
 * load to a registered skill version.
 *
 * A version is the Langfuse skill version whose SKILL.md body (frontmatter
 * removed) has the same normalized SHA-256 as the body OpenCode used. The
 * versions are read from the public skills API with the existing credentials
 * and kept as hashes only. Tracing never waits for that API or for OpenCode's
 * skill list: anything not known yet is written without a version.
 */

// Marks clients built by this package; a client of another build has no
// skill tracing, and the plugin then traces without it.
export const SKILL_TRACING: unique symbol = Symbol.for(
  "langfuse.opencode.skillTracing.v1",
);

// The skill list is read again in the background once it is this old.
const LIST_STALE_MS = 45_000;
// An empty or failed OpenCode skill list is read again at most this often.
const CATALOG_RETRY_MS = 5_000;
const MAX_SKILL_NAMES = 200;
// Langfuse keeps at most 100 entries and 64 KiB of skills_available JSON,
// and drops the whole list for one entry whose name is not 1 to 128
// characters (UTF-16 code units) or whose version is not an integer from 1
// to 2^31 - 1.
const MAX_AVAILABLE_ENTRIES = 100;
const MAX_AVAILABLE_BYTES = 64 * 1024;
const MAX_SKILL_NAME_LENGTH = 128;
const MAX_SKILL_VERSION = 2_147_483_647;
// The same bound as the version history's sessions.
const MAX_SESSIONS = 2000;
const WARNING = "[Langfuse skill tracing]";

// The SHA-256 of a body with CRLF and CR made LF and both ends trimmed.
const skillBodyHash = (text: string) =>
  createHash("sha256")
    .update(text.replace(/\r\n?/g, "\n").trim(), "utf8")
    .digest("hex");

// The body of a SKILL.md: what follows a leading `---` ... `---` block, the
// same split as skill-sync.py uses when it registers the file.
const stripFrontmatter = (text: string) => {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.at(0)?.trimEnd() !== "---") {
    return text;
  }
  const end = lines.findIndex(
    (line, index) => index > 0 && line.trimEnd() === "---",
  );
  return end < 0 ? text : lines.slice(end + 1).join("\n");
};

const SkillTracingOptionsSchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
});

const decodeSkillTracingOptions = Schema.decodeUnknownResult(
  SkillTracingOptionsSchema,
  { onExcessProperty: "error" },
);

const parseSkillTracingOptions = (options: unknown) => {
  const skillTracing: unknown =
    typeof options === "object" && options !== null
      ? Reflect.get(options, "skillTracing")
      : undefined;

  if (skillTracing === undefined) {
    return { _tag: "Disabled" } as const;
  }

  const decoded = decodeSkillTracingOptions(skillTracing);
  if (
    Result.isFailure(decoded) ||
    typeof skillTracing !== "object" ||
    skillTracing === null ||
    Array.isArray(skillTracing)
  ) {
    return { _tag: "Invalid" } as const;
  }

  return decoded.success.enabled === true
    ? ({ _tag: "Enabled" } as const)
    : ({ _tag: "Disabled" } as const);
};

// OpenCode's `skill` tool output: `<skill_content name="X">`, a `# Skill: X`
// heading, the body, then the `Base directory for this skill:` lines and the
// file list, closed by `</skill_content>`. The body ends at the last Base
// directory line. An output without the closing tag was cut short: its last
// Base directory line may be one inside the body.
const SKILL_HEAD = /<skill_content name="([^"]*)">\n# Skill: [^\n]*\n/;
const BASE_DIRECTORY = "\nBase directory for this skill:";
const SKILL_CLOSE = "</skill_content>";

const extractLoadedSkill = (output: string) => {
  const text = output.replace(/\r\n?/g, "\n").trimEnd();
  const head = SKILL_HEAD.exec(text);
  if (head === null || !text.endsWith(SKILL_CLOSE)) {
    return undefined;
  }
  const start = head.index + head[0].length;
  const end = text.lastIndexOf(BASE_DIRECTORY);
  return end < start
    ? undefined
    : { name: head[1], body: text.slice(start, end) };
};

const acceptedByLangfuse = (entry: { name: string; version?: number }) =>
  entry.name.length >= 1 &&
  entry.name.length <= MAX_SKILL_NAME_LENGTH &&
  (entry.version === undefined ||
    (Number.isInteger(entry.version) &&
      entry.version >= 1 &&
      entry.version <= MAX_SKILL_VERSION));

/**
 * The skills_available JSON: the catalog, filtered by the agent's available
 * skill ids when the system prompt lists them, with the loaded skill as its
 * only entry of that name. Entries Langfuse would not accept are left out.
 * Entries are sorted by name and the last ones are dropped, never the loaded
 * skill, until at most 100 entries and 64 KiB of UTF-8 remain. Undefined when
 * nothing remains, or when the loaded skill cannot be written.
 */
export const buildSkillsAvailable = (input: {
  catalog: readonly { name: string; version?: number }[];
  availableIds?: ReadonlySet<string>;
  loaded?: { name: string; version?: number };
}) => {
  if (input.loaded !== undefined && !acceptedByLangfuse(input.loaded)) {
    return undefined;
  }
  const byName = new Map<string, { name: string; version?: number }>();
  for (const entry of input.catalog) {
    if (
      acceptedByLangfuse(entry) &&
      (input.availableIds === undefined ||
        input.availableIds.has(entry.name)) &&
      !byName.has(entry.name)
    ) {
      byName.set(entry.name, entry);
    }
  }
  if (input.loaded !== undefined) {
    byName.set(input.loaded.name, input.loaded);
  }

  const entries = Array.from(byName.values())
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((entry) => {
      const text = JSON.stringify({
        name: entry.name,
        ...(entry.version === undefined ? {} : { version: entry.version }),
      });
      return { name: entry.name, text, bytes: Buffer.byteLength(text, "utf8") };
    });

  // "[" plus every entry followed by "," or "]".
  let bytes = entries.reduce((sum, entry) => sum + entry.bytes + 1, 1);
  let truncated = false;
  for (
    let index = entries.length - 1;
    index >= 0 &&
    (entries.length > MAX_AVAILABLE_ENTRIES || bytes > MAX_AVAILABLE_BYTES);
    index -= 1
  ) {
    const entry = entries[index];
    if (entry.name === input.loaded?.name) {
      continue;
    }
    entries.splice(index, 1);
    bytes -= entry.bytes + 1;
    truncated = true;
  }

  // The loaded skill alone can still be too large.
  return entries.length === 0 || bytes > MAX_AVAILABLE_BYTES
    ? undefined
    : {
        available: `[${entries.map((entry) => entry.text).join(",")}]`,
        truncated,
      };
};

export type SkillLink = {
  name: string;
  status: "matched" | "not_registered" | "unavailable";
  version?: number;
  sha12?: string;
};

type Resolution =
  | { readonly status: "matched"; readonly version: number }
  | { readonly status: "not_registered" }
  | { readonly status: "unavailable" };

const UNAVAILABLE: Resolution = { status: "unavailable" };
const NOT_REGISTERED: Resolution = { status: "not_registered" };

// Versions never change, so a record is kept once read.
type VersionRecord =
  | { readonly kind: "body"; readonly hash: string }
  | { readonly kind: "absent" }
  | { readonly kind: "oversize" };

type FetchState = {
  building: boolean;
  nextRetryAt?: number;
  backoffMs: number;
  warned: boolean;
};

type CatalogItem = { readonly name: string; readonly hash?: string };

class SkillFetchError extends Error {}

const SkillListSchema = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({ name: Schema.String, latestVersion: Schema.Int }),
  ),
  meta: Schema.Struct({
    totalPages: Schema.optional(Schema.Number),
    hasNextPage: Schema.optional(Schema.Boolean),
  }),
});

const SkillVersionSchema = Schema.Struct({
  name: Schema.String,
  version: Schema.Int,
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      content: Schema.optional(Schema.String),
    }),
  ),
});

const decodeJson = <A>(schema: Schema.Decoder<A>, text: string) => {
  const decoded = Schema.decodeUnknownResult(Schema.fromJsonString(schema))(
    text,
  );
  if (Result.isFailure(decoded)) {
    throw new SkillFetchError("unexpected response");
  }
  return decoded.success;
};

// The newest version from `latest` down whose body has `hash` (with no hash:
// the newest readable version). Undefined while a version it needs is unread.
const judge = (
  records: ReadonlyMap<number, VersionRecord>,
  latest: number,
  hash: string | undefined,
): Resolution | undefined => {
  const floor = Math.max(1, latest - MAX_VERSIONS + 1);
  for (let version = latest; version >= floor; version -= 1) {
    const record = records.get(version);
    if (record === undefined) {
      return undefined;
    }
    if (record.kind === "oversize") {
      return UNAVAILABLE;
    }
    if (
      record.kind === "body" &&
      (hash === undefined || record.hash === hash)
    ) {
      return { status: "matched", version };
    }
  }
  return floor > 1 ? UNAVAILABLE : NOT_REGISTERED;
};

// An OpenCode skill list: `{ data: Skill.Info[] }` (OpenCode 2) or an array.
// The key is the skill id the `skill` tool is called with. `content` is the
// body without frontmatter already, and may itself start with a `---` rule.
const catalogItems = (result: unknown): CatalogItem[] => {
  const data: unknown = Array.isArray(result)
    ? result
    : typeof result === "object" && result !== null
      ? Reflect.get(result, "data")
      : undefined;
  if (!Array.isArray(data)) {
    throw new Error("unexpected skill list");
  }
  return data.flatMap((info: unknown) => {
    if (typeof info !== "object" || info === null) {
      return [];
    }
    const id: unknown = Reflect.get(info, "id");
    const name: unknown = Reflect.get(info, "name");
    const key =
      typeof id === "string" && id !== ""
        ? id
        : typeof name === "string" && name !== ""
          ? name
          : undefined;
    if (key === undefined) {
      return [];
    }
    const content: unknown = Reflect.get(info, "content");
    return [
      typeof content === "string"
        ? { name: key, hash: skillBodyHash(content) }
        : { name: key },
    ];
  });
};

const AVAILABLE_SKILLS = /<available_skills>([\s\S]*?)<\/available_skills>/g;
const SKILL_ID = /<id>([^<]*)<\/id>/g;

// The skill ids the agent may load, from `<available_skills>` in the system
// prompt; undefined when no system part lists them.
const availableSkillIds = (system: unknown) => {
  if (!Array.isArray(system)) {
    return undefined;
  }
  let ids: Set<string> | undefined;
  system.forEach((part: unknown) => {
    const text: unknown =
      typeof part === "object" && part !== null
        ? Reflect.get(part, "text")
        : undefined;
    if (typeof text !== "string") {
      return;
    }
    for (const block of text.matchAll(AVAILABLE_SKILLS)) {
      ids ??= new Set();
      for (const match of block[1].matchAll(SKILL_ID)) {
        const id = match[1].trim();
        if (id !== "") {
          ids.add(id);
        }
      }
    }
  });
  return ids;
};

// The skill id a `skill` tool call names: `id` (OpenCode 2), else `name`.
const skillId = (args: unknown) => {
  for (const key of ["id", "name"]) {
    const value: unknown =
      typeof args === "object" && args !== null
        ? Reflect.get(args, key)
        : undefined;
    if (typeof value === "string" && value !== "") {
      return value;
    }
  }
  return undefined;
};

export class SkillTracing {
  private readonly baseUrl: string;
  private readonly authorization: string;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;
  private readonly list: FetchState & {
    names?: ReadonlyMap<string, number>;
    completedAt?: number;
    failed: boolean;
  } = {
    building: false,
    backoffMs: BACKOFF_INITIAL_MS,
    warned: false,
    failed: false,
  };
  private readonly names = new Map<
    string,
    FetchState & { readonly records: Map<number, VersionRecord> }
  >();
  // Lookups made before the list was usable; looked up again once it is.
  private readonly waiting = new Map<string, string | undefined>();
  private readonly requestQueue: (() => void)[] = [];
  private activeRequests = 0;
  private warnedInvalidOptions = false;
  private warnedNameLimit = false;

  constructor(input: {
    baseUrl: string;
    publicKey: string;
    secretKey: string;
    fetch?: typeof fetch;
    now?: () => number;
    warn?: (message: string) => void;
  }) {
    this.baseUrl = input.baseUrl.replace(/\/+$/, "");
    this.authorization = `Basic ${Buffer.from(
      `${input.publicKey}:${input.secretKey}`,
    ).toString("base64")}`;
    this.fetch = input.fetch ?? globalThis.fetch;
    this.now = input.now ?? Date.now;
    this.warn =
      input.warn ??
      ((message) => {
        console.warn(message);
      });
  }

  /**
   * Opens skill tracing for one plugin instance, or returns undefined when
   * its options do not enable it. Unlike prompt linking, options are not
   * fixed by the first instance: each location has its own skill list, so
   * the handle keeps the list, the available ids and the sessions' latest
   * generation to itself. Only the Langfuse versions are shared.
   */
  register(input: { options: unknown; listSkills?: () => Promise<unknown> }) {
    const parsed = parseSkillTracingOptions(input.options);
    if (parsed._tag === "Invalid" && !this.warnedInvalidOptions) {
      this.warnedInvalidOptions = true;
      this.warn(
        `${WARNING} invalid skillTracing options; skill tracing is disabled`,
      );
    }
    if (parsed._tag !== "Enabled") {
      return undefined;
    }

    const { listSkills } = input;
    const catalog: {
      items?: readonly CatalogItem[];
      loading: boolean;
      stale: boolean;
      lastAttemptAt?: number;
      warned: boolean;
    } = { loading: false, stale: false, warned: false };
    // The skills computed from each session's latest model input, at the
    // versions known then: its `skill` calls list the same ones.
    const sessions = new Map<
      string,
      Parameters<typeof buildSkillsAvailable>[0]["catalog"]
    >();
    let closed = false;

    const warnCatalog = () => {
      if (!catalog.warned) {
        catalog.warned = true;
        this.warn(
          `${WARNING} the OpenCode skill list is unavailable; skills are recorded by name only`,
        );
      }
    };

    // An empty or failed read leaves no list, even one read before (after
    // `skill.updated` it may be stale): generations then name the available
    // ids only and the list is read again. OpenCode can answer [] right after
    // it starts. The handle may close while the list is read.
    const read = async (list: () => Promise<unknown>) => {
      try {
        const items = catalogItems(await list());
        if (!closed) {
          catalog.items = items.length > 0 ? items : undefined;
          for (const item of items) {
            this.prefetch(item.name, item.hash);
          }
        }
      } catch {
        catalog.items = undefined;
        warnCatalog();
      } finally {
        catalog.loading = false;
        if (catalog.stale) {
          load();
        }
      }
    };

    // Reads the list in the background.
    const load = () => {
      if (closed || catalog.loading) {
        return;
      }
      if (listSkills === undefined) {
        warnCatalog();
        return;
      }
      catalog.loading = true;
      catalog.stale = false;
      catalog.lastAttemptAt = this.now();
      void read(listSkills);
    };

    const currentItems = () => {
      if (
        catalog.items === undefined &&
        (catalog.lastAttemptAt === undefined ||
          this.now() - catalog.lastAttemptAt >= CATALOG_RETRY_MS)
      ) {
        load();
      }
      return catalog.items;
    };

    // A generation's skills: the list's, filtered by the available ids, at
    // the versions known now; the available ids by name only without a list.
    const generationSkills = (
      items: readonly CatalogItem[] | undefined,
      availableIds: ReadonlySet<string> | undefined,
    ) =>
      items === undefined
        ? Array.from(availableIds ?? [], (name) => ({ name }))
        : items
            .filter(
              (item) =>
                availableIds === undefined || availableIds.has(item.name),
            )
            .map((item) => ({
              name: item.name,
              version: this.versionOf(item),
            }));

    // Reads both lists once setup is done, unless a generation came first.
    setTimeout(() => {
      if (!closed) {
        this.listedNames();
        currentItems();
      }
    }, 0).unref();

    return {
      /** The skills of a generation whose system prompt is `system`. */
      generation: (sessionID: string, system: unknown) => {
        try {
          if (closed) {
            return undefined;
          }
          const skills = generationSkills(
            currentItems(),
            availableSkillIds(system),
          );
          sessions.delete(sessionID);
          sessions.set(sessionID, skills);
          for (const oldest of sessions.keys()) {
            if (sessions.size <= MAX_SESSIONS) {
              break;
            }
            sessions.delete(oldest);
          }
          return buildSkillsAvailable({ catalog: skills });
        } catch {
          return undefined;
        }
      },
      /** A `skill` call started: starts reading its versions, without waiting. */
      toolStarted: (args: unknown) => {
        try {
          const name = skillId(args);
          if (!closed && name !== undefined) {
            this.prefetch(
              name,
              catalog.items?.find((item) => item.name === name)?.hash,
            );
          }
        } catch {
          // Tracing goes on without the prefetch.
        }
      },
      /**
       * The skills and the link of a successful `skill` call: the skills
       * computed from the session's latest model input (none when this
       * instance saw no model input of the session), with only the loaded
       * skill's entry at the version its output resolves to. Without a list
       * Langfuse accepts, only the link is written, as `unavailable`.
       */
      toolEnded: (sessionID: string, args: unknown, output: string) => {
        try {
          const loaded = extractLoadedSkill(output);
          const name = skillId(args) ?? loaded?.name;
          if (closed || name === undefined) {
            return undefined;
          }
          let link: SkillLink = { name, status: "unavailable" };
          if (loaded !== undefined) {
            const hash = skillBodyHash(loaded.body);
            const resolution = this.resolve(name, hash);
            link = {
              name,
              status: resolution.status,
              ...(resolution.status === "matched"
                ? { version: resolution.version }
                : {}),
              sha12: hash.slice(0, 12),
            };
          }
          const built = buildSkillsAvailable({
            catalog: sessions.get(sessionID) ?? [],
            loaded: { name, version: link.version },
          });
          if (built === undefined) {
            const unlinked: SkillLink = {
              name,
              status: "unavailable",
              ...(link.sha12 === undefined ? {} : { sha12: link.sha12 }),
            };
            return { link: unlinked };
          }
          return { ...built, link };
        } catch {
          return undefined;
        }
      },
      /** `skill.updated`: reads this location's list again. */
      skillsUpdated: () => {
        if (!closed) {
          catalog.stale = true;
          load();
        }
      },
      forget: (sessionID: string) => {
        sessions.delete(sessionID);
      },
      close: () => {
        closed = true;
        sessions.clear();
        catalog.items = undefined;
      },
    };
  }

  /**
   * The registered version with this body, from what is already read; it
   * never waits. Whatever is missing is read in the background, so a later
   * lookup may find it.
   */
  resolve(name: string, hash: string) {
    try {
      return this.lookup(name, hash);
    } catch {
      return UNAVAILABLE;
    }
  }

  private versionOf(item: CatalogItem) {
    if (item.hash === undefined) {
      return undefined;
    }
    const resolution = this.resolve(item.name, item.hash);
    return resolution.status === "matched" ? resolution.version : undefined;
  }

  private prefetch(name: string, hash: string | undefined) {
    try {
      this.lookup(name, hash);
    } catch {
      // Nothing is read; a later lookup tries again.
    }
  }

  private lookup(name: string, hash: string | undefined) {
    const names = this.listedNames();
    if (names === undefined) {
      if (this.waiting.has(name) || this.waiting.size < MAX_SKILL_NAMES) {
        this.waiting.set(name, hash ?? this.waiting.get(name));
      }
      return UNAVAILABLE;
    }
    // Names that are not registered are never asked for.
    const latest = names.get(name);
    if (latest === undefined) {
      return NOT_REGISTERED;
    }
    const state = this.nameState(name);
    if (state === undefined) {
      return UNAVAILABLE;
    }
    const judged = judge(state.records, latest, hash);
    if (judged !== undefined) {
      return judged;
    }
    this.readVersions(name, state, latest, hash);
    return UNAVAILABLE;
  }

  // The listed names and their latest versions, while the last read
  // succeeded. A list older than 45 seconds is read again in the background.
  private listedNames() {
    const list = this.list;
    if (
      list.completedAt === undefined ||
      list.failed ||
      this.now() - list.completedAt > LIST_STALE_MS
    ) {
      void this.readList();
    }
    return list.failed ? undefined : list.names;
  }

  private async readList() {
    if (!this.mayFetch(this.list)) {
      return;
    }
    const result = await this.run(this.list, "skill list", () =>
      this.fetchList(),
    );
    if (!result.ok) {
      this.list.failed = true;
      return;
    }
    this.list.names = result.value;
    this.list.completedAt = this.now();
    this.list.failed = false;
    // Versions above a name's latest were deleted, and a name no longer
    // listed has none: their records go now, as a lookup that finds a cached
    // record reads no version again. A version number may be reused.
    for (const [name, state] of this.names) {
      const latest = result.value.get(name);
      for (const version of state.records.keys()) {
        if (latest === undefined || version > latest) {
          state.records.delete(version);
        }
      }
    }
    const waiting = Array.from(this.waiting);
    this.waiting.clear();
    for (const [name, hash] of waiting) {
      this.prefetch(name, hash);
    }
  }

  // Names are never evicted; past the limit new names are not read at all.
  private nameState(name: string) {
    const existing = this.names.get(name);
    if (existing !== undefined) {
      return existing;
    }
    if (this.names.size >= MAX_SKILL_NAMES) {
      if (!this.warnedNameLimit) {
        this.warnedNameLimit = true;
        this.warn(
          `${WARNING} more than ${MAX_SKILL_NAMES.toString()} skill names; further names have no version`,
        );
      }
      return undefined;
    }
    const created = {
      building: false,
      backoffMs: BACKOFF_INITIAL_MS,
      warned: false,
      records: new Map<number, VersionRecord>(),
    };
    this.names.set(name, created);
    return created;
  }

  // Reads versions from the newest down until one has `hash`.
  private readVersions(
    name: string,
    state: FetchState & { readonly records: Map<number, VersionRecord> },
    latest: number,
    hash: string | undefined,
  ) {
    if (!this.mayFetch(state)) {
      return;
    }
    void this.run(state, name, async () => {
      const floor = Math.max(1, latest - MAX_VERSIONS + 1);
      // Only the newest 200 versions are looked at; versions above the
      // latest were deleted.
      for (const version of state.records.keys()) {
        if (version < floor || version > latest) {
          state.records.delete(version);
        }
      }
      for (let version = latest; version >= floor; version -= 1) {
        let record = state.records.get(version);
        if (record === undefined) {
          record = await this.fetchVersion(name, version);
          state.records.set(version, record);
        }
        if (
          record.kind === "oversize" ||
          (record.kind === "body" &&
            (hash === undefined || record.hash === hash))
        ) {
          return;
        }
      }
    });
  }

  private mayFetch(state: FetchState) {
    return (
      !state.building &&
      (state.nextRetryAt === undefined || this.now() >= state.nextRetryAt)
    );
  }

  // Runs one background read. A failure backs off and warns once for the
  // name, with the HTTP status or `transport failure` only.
  private async run<T>(
    state: FetchState,
    label: string,
    task: () => Promise<T>,
  ) {
    state.building = true;
    try {
      const value = await task();
      state.nextRetryAt = undefined;
      state.backoffMs = BACKOFF_INITIAL_MS;
      return { ok: true, value } as const;
    } catch (error) {
      state.nextRetryAt = this.now() + state.backoffMs;
      state.backoffMs = Math.min(state.backoffMs * 2, BACKOFF_MAX_MS);
      if (!state.warned) {
        state.warned = true;
        this.warn(
          `${WARNING} ${label}: ${
            error instanceof SkillFetchError
              ? error.message
              : "transport failure"
          }`,
        );
      }
      return { ok: false } as const;
    } finally {
      state.building = false;
    }
  }

  private async fetchList() {
    const names = new Map<string, number>();
    for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
      const query = new URLSearchParams({
        page: page.toString(),
        limit: LIST_PAGE_SIZE.toString(),
      });
      const response = await this.request(
        `${this.baseUrl}/api/public/skills?${query.toString()}`,
      );
      // A Langfuse without the skills API has no skill registered. A later
      // page that is gone leaves the list incomplete: a failure.
      if (response === undefined) {
        if (page === 1) {
          return names;
        }
        throw new SkillFetchError("HTTP 404");
      }
      if (response === null) {
        throw new SkillFetchError("unexpected response");
      }
      const list = decodeJson(SkillListSchema, response);
      for (const item of list.data) {
        names.set(item.name, item.latestVersion);
      }
      if (!(list.meta.hasNextPage ?? page < (list.meta.totalPages ?? 0))) {
        return names;
      }
    }
    throw new SkillFetchError(
      `more than ${MAX_LIST_PAGES.toString()} pages of skills`,
    );
  }

  private async fetchVersion(name: string, version: number) {
    const query = new URLSearchParams({
      version: version.toString(),
      includeContent: "true",
    });
    const response = await this.request(
      `${this.baseUrl}/api/public/skills/${encodeURIComponent(name)}?${query.toString()}`,
      true,
    );
    // A deleted version.
    if (response === undefined) {
      return { kind: "absent" } as const;
    }
    if (response === null) {
      return { kind: "oversize" } as const;
    }

    const skill = decodeJson(SkillVersionSchema, response);
    const content = skill.files.find(
      (file) => file.path === "SKILL.md",
    )?.content;
    if (
      skill.name !== name ||
      skill.version !== version ||
      content === undefined
    ) {
      throw new SkillFetchError("unexpected response");
    }
    if (Buffer.byteLength(content, "utf8") > MAX_BODY_BYTES) {
      return { kind: "oversize" } as const;
    }
    return {
      kind: "body",
      hash: skillBodyHash(stripFrontmatter(content)),
    } as const;
  }

  /**
   * Returns the response text, undefined for 404, or null when the response
   * is larger than allowed. Credentials go only to the configured base URL:
   * redirects are refused.
   */
  private async request(url: string, allowOversize = false) {
    await this.acquireRequestSlot();
    const abort = new AbortController();
    const timer = setTimeout(() => {
      abort.abort();
    }, REQUEST_TIMEOUT_MS);
    timer.unref();

    try {
      let response: Response;
      try {
        response = await this.fetch(url, {
          headers: {
            Authorization: this.authorization,
            Accept: "application/json",
          },
          redirect: "error",
          signal: abort.signal,
        });
      } catch {
        throw new SkillFetchError("transport failure");
      }

      if (response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new SkillFetchError(`HTTP ${response.status.toString()}`);
      }

      let text: string | undefined;
      try {
        text = await readLimited(response, MAX_RESPONSE_BYTES);
      } catch {
        throw new SkillFetchError("transport failure");
      }
      if (text === undefined) {
        if (allowOversize) {
          return null;
        }
        throw new SkillFetchError("unexpected response");
      }
      return text;
    } finally {
      clearTimeout(timer);
      this.releaseRequestSlot();
    }
  }

  private acquireRequestSlot() {
    if (this.activeRequests < MAX_CONCURRENT_REQUESTS) {
      this.activeRequests += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.requestQueue.push(() => {
        this.activeRequests += 1;
        resolve();
      });
    });
  }

  private releaseRequestSlot() {
    this.activeRequests -= 1;
    this.requestQueue.shift()?.();
  }
}

/**
 * The skill tracing of a plugin instance, when the shared client has it and
 * its options enable it. The client may come from another build, so its
 * shape is checked at run time.
 */
export const openSkillTracing = (
  client: object,
  input: Parameters<SkillTracing["register"]>[0],
) => {
  const tracing: unknown = Reflect.get(client, SKILL_TRACING);
  if (typeof tracing !== "object" || tracing === null) {
    return undefined;
  }
  const register: unknown = Reflect.get(tracing, "register");
  if (typeof register !== "function") {
    return undefined;
  }
  const handle: unknown = Reflect.apply(register, tracing, [input]);
  return isSkillTracingHandle(handle) ? handle : undefined;
};

const isSkillTracingHandle = (
  value: unknown,
): value is NonNullable<ReturnType<SkillTracing["register"]>> =>
  typeof value === "object" &&
  value !== null &&
  (
    [
      "generation",
      "toolStarted",
      "toolEnded",
      "skillsUpdated",
      "forget",
      "close",
    ] as const
  ).every((key) => typeof Reflect.get(value, key) === "function");
