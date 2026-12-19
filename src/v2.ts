import type { Plugin } from "@opencode/plugin";
import type { SessionHooks } from "@opencode/plugin/promise/session";
import { Effect, Schema } from "effect";

import type { ToolDefinition } from "./langfuse.js";
import { PROMPT_LINKING } from "./prompt-link.js";
import { createLangfuseRuntime, decodePluginTags } from "./runtime.js";
import { openSessionHolds } from "./session-holds.js";
import { openSkillTracing } from "./skill-tracing.js";
import { PLUGIN_VERSION } from "./version.js";

const SpanContextSchema = Schema.Struct({
  traceId: Schema.String.check(Schema.isPattern(/^(?!0{32}$)[0-9a-f]{32}$/)),
  spanId: Schema.String.check(Schema.isPattern(/^(?!0{16}$)[0-9a-f]{16}$/)),
  traceFlags: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: 255 }),
  ),
});
const TraceContextSchema = Schema.fromJsonString(
  Schema.Struct({
    turn: Schema.optional(SpanContextSchema),
    generation: Schema.optional(SpanContextSchema),
  }),
);
const PLUGIN_ID = "langfuse.observability";
const traceStoragePrefix = `${PLUGIN_ID}/tracing/${PLUGIN_VERSION}`;

// The events of a run that this plugin applies; they come many times per
// session and change its state (spec D3 R3).
const RUN_EVENTS: ReadonlySet<string> = new Set([
  "session.step.started",
  "session.text.ended",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.step.ended",
  "session.step.failed",
  "session.retry.scheduled",
  "session.execution.failed",
  "session.execution.succeeded",
  "session.execution.interrupted",
]);

function formatMessages(messages: SessionHooks["context"]["messages"]) {
  return messages.map((message) => ({
    role: message.role,
    content: message.content.map((part) => {
      if (part.type === "tool-call") {
        const { id, name, ...rest } = part;
        return { ...rest, toolCallId: id, toolName: name };
      }
      if (part.type === "tool-result") {
        const { id, name, result, ...rest } = part;
        return {
          ...rest,
          toolCallId: id,
          toolName: name,
          output:
            result.type === "error"
              ? { ...result, type: "error-text" }
              : result,
          ...(result.type === "error" ? { isError: true } : {}),
        };
      }
      return part;
    }),
  }));
}

const LangfusePlugin = {
  id: PLUGIN_ID,
  async setup(ctx) {
    const disableTracing = (error: { readonly message: string }) =>
      Effect.sync(() => {
        console.warn(`[Langfuse tracing disabled] ${error.message}`);
      }).pipe(Effect.as(undefined));

    const tags = decodePluginTags(ctx.options);
    if (ctx.options.tags !== undefined && tags === undefined) {
      console.warn(
        `[Langfuse] Ignoring invalid plugin option "tags"; expected an array of non-empty strings`,
      );
    }

    const langfuse = await Effect.runPromise(
      createLangfuseRuntime({ opencodeVersion: ctx.app.version, tags }).pipe(
        Effect.catchTag("MissingLangfuseCredentials", disableTracing),
      ),
    );
    if (!langfuse) {
      return;
    }

    // Only a client built by this package carries the marker; a client that
    // another build already shares in this process is used without linking.
    const promptLinking: unknown = Reflect.get(langfuse, PROMPT_LINKING);
    const options: unknown = ctx.options;
    if (
      typeof promptLinking === "object" &&
      promptLinking !== null &&
      "register" in promptLinking &&
      typeof promptLinking.register === "function"
    ) {
      Reflect.apply(promptLinking.register, promptLinking, [options]);
    }

    // This location's skill tracing, when its options enable it (undefined
    // otherwise, and for a client of another build). The skill list is read
    // through ctx.skill.list: an older OpenCode or a test context may not
    // have one, and a test context may throw from its getter.
    const skillTracing = openSkillTracing(langfuse, {
      options,
      listSkills: (() => {
        try {
          const skill: unknown = Reflect.get(ctx, "skill");
          const list: unknown =
            typeof skill === "object" && skill !== null
              ? Reflect.get(skill, "list")
              : undefined;
          if (typeof list !== "function") {
            return undefined;
          }
          return async () => {
            const result: unknown = await Reflect.apply(list, skill, []);
            return result;
          };
        } catch {
          return undefined;
        }
      })(),
    });
    // Marks the generation skills this instance computes: the shared client
    // writes them only on a generation this instance starts, never on one
    // started by an instance without skill tracing or at another location.
    // Without skill tracing the calls carry no owner and stay as they were.
    const instanceOwner = Symbol("skill tracing owner");
    const skillsOwner =
      skillTracing === undefined ? {} : { skillsOwner: instanceOwner };

    // The sessions this instance holds in the shared client (spec D3). The
    // location is read once: an older OpenCode or a test context may not have
    // one, and a test context may throw from its getter.
    const location = (() => {
      try {
        return Reflect.get(ctx, "location");
      } catch {
        return undefined;
      }
    })();
    const holds = openSessionHolds(langfuse, location);
    // Set first thing on disposal: OpenCode may still call a hook it took
    // before the hook was disposed, and the event loop may still deliver an
    // event. Hooks and run events do nothing afterwards; the one-time
    // session facts are still recorded while the loop drains (spec D3 R1,
    // rev5).
    const instance = { disposed: false };
    // Since upstream v0.7.0 callbacks wait on OpenCode, so each one checks
    // again in the same synchronous step as its writes (design §11).
    // A hook writes while its instance is live and the session is not
    // deleted, whoever holds the session (R1, R2, R4) ...
    const hookMayWrite = (sessionID: string) =>
      !instance.disposed && holds?.gone(sessionID) !== true;
    // ... and takes the hold in the step that writes, if the session is at
    // this location (R2, design §11 L2).
    const admitHook = (sessionID: string) => {
      if (!hookMayWrite(sessionID)) {
        return false;
      }
      holds?.hook(sessionID);
      return true;
    };
    // A run event admitted by R3 goes on after a wait only while the hold
    // that admitted it lasts; it does not claim again (design §11 L3).
    const stillAdmitted = (
      sessionID: string,
      grant: ReturnType<NonNullable<typeof holds>["grant"]>,
    ) => holds === undefined || holds.current(sessionID, grant);

    // Storage survives plugin replacement; live spans and event subscriptions do not.
    // Reads a stored parent context; it writes nothing (design §11 L1).
    const readTraceContext = async (
      sessionID: string,
      messageID: string | undefined,
    ) => {
      try {
        const key =
          messageID !== undefined ? `generation/${messageID}` : "turn";
        const stored = await ctx.storage.get(
          `${traceStoragePrefix}/${sessionID}/${key}`,
        );
        return stored === undefined
          ? undefined
          : Schema.decodeUnknownSync(TraceContextSchema)(stored);
      } catch (error) {
        console.warn(
          `Langfuse parent context restore failed: ${String(error)}`,
        );
        return undefined;
      }
    };
    // Applies a context that was read, in the caller's write step.
    const applyTraceContext = (
      sessionID: string,
      messageID: string | undefined,
      context: Awaited<ReturnType<typeof readTraceContext>>,
    ) => {
      if (context !== undefined) {
        try {
          langfuse.restoreTraceContext({ sessionID, messageID, context });
        } catch (error) {
          console.warn(
            `Langfuse parent context restore failed: ${String(error)}`,
          );
        }
      }
    };
    const persistTraceContext = async (
      sessionID: string,
      messageID: string | undefined,
    ) => {
      try {
        const key = `${traceStoragePrefix}/${sessionID}/${
          messageID !== undefined ? `generation/${messageID}` : "turn"
        }`;
        const context = langfuse.getTraceContext(sessionID, messageID);
        if (context.turn || context.generation) {
          await ctx.storage.set(
            key,
            Schema.encodeSync(TraceContextSchema)(context),
          );
          // A deletion may have scanned the session's keys while this write
          // was in flight (design §11 L5).
          if (holds?.gone(sessionID) === true) {
            await ctx.storage.remove(key);
          }
        }
      } catch (error) {
        console.warn(
          `Langfuse parent context persistence failed: ${String(error)}`,
        );
      }
    };

    const abort = new AbortController();
    const registrations: { dispose: () => Promise<void> }[] = [];
    const userMessageIDs = new Map<string, string>();
    const resolvedSessionParents = new Set<string>();
    const generationDetails = new Map<
      string,
      {
        sessionID: string;
        agent: string;
        model: { id: string; providerID: string; variant?: string };
        started: number;
        content: SessionHooks["context"]["messages"][number]["content"][number][];
        toolNames: Map<string, string>;
      }
    >();

    registrations.push(
      await ctx.session.hook("prompt", async (input) => {
        if (!hookMayWrite(input.sessionID)) {
          return;
        }
        // OpenCode can prompt a child session before session.created reaches the event loop.
        let session: Awaited<ReturnType<typeof ctx.session.get>> | undefined;
        if (!resolvedSessionParents.has(input.sessionID)) {
          try {
            session = await ctx.session.get({
              sessionID: input.sessionID,
            });
          } catch (error) {
            console.warn(
              `Langfuse session parent lookup failed: ${String(error)}`,
            );
          }
        }
        // The looked-up parent is written with the prompt, or not at all
        // (design §11 L2).
        if (!admitHook(input.sessionID)) {
          return;
        }
        if (session !== undefined) {
          langfuse.rememberSessionParent({
            sessionID: input.sessionID,
            parentSessionID: session.parentID,
          });
          resolvedSessionParents.add(input.sessionID);
        }
        userMessageIDs.set(input.sessionID, input.messageID);
        langfuse.traceUserPrompt({
          sessionID: input.sessionID,
          messageID: input.messageID,
          content: [
            { type: "text", text: input.prompt.text },
            ...(input.prompt.files ?? []).map((file) => ({
              type: "file",
              filename: file.name,
              url: file.uri,
            })),
            ...(input.prompt.agents ?? []).map((agent) => ({
              type: "agent",
              name: agent.name,
            })),
          ],
        });
        await persistTraceContext(input.sessionID, undefined);
      }),
    );

    registrations.push(
      await ctx.session.hook("context", (input) => {
        if (!admitHook(input.sessionID)) {
          return;
        }
        const tools: ToolDefinition[] = Object.entries(input.tools).map(
          ([name, tool]) => ({
            name,
            description: tool.description,
            parameters: tool.input,
          }),
        );
        const snapshot = {
          system: input.system,
          messages: formatMessages(input.messages),
          tools,
        };
        const skills = skillTracing?.generation(input.sessionID, input.system);
        // Without skills the call is the same as without skill tracing.
        if (skills === undefined) {
          langfuse.setGenerationInputSnapshot(input.sessionID, snapshot);
        } else {
          langfuse.setGenerationInputSnapshot(input.sessionID, snapshot, {
            owner: instanceOwner,
            skills,
          });
        }
      }),
    );

    registrations.push(
      await ctx.tool.hook("execute.before", async (input) => {
        if (!hookMayWrite(input.sessionID)) {
          return;
        }
        // Starts reading the skill's versions now, without waiting, so they
        // may be known when the call ends.
        if (input.tool === "skill") {
          skillTracing?.toolStarted(input.input);
        }
        const generation = await readTraceContext(
          input.sessionID,
          input.messageID,
        );
        const turn = await readTraceContext(input.sessionID, undefined);
        if (!admitHook(input.sessionID)) {
          return;
        }
        applyTraceContext(input.sessionID, input.messageID, generation);
        applyTraceContext(input.sessionID, undefined, turn);
        const content = generationDetails.get(input.messageID)?.content;
        if (
          content &&
          !content.some(
            (part) => part.type === "tool-call" && part.id === input.id,
          )
        ) {
          content.push({
            type: "tool-call",
            id: input.id,
            name: input.tool,
            input: input.input,
            // Replayed calls carry false; omission changes transcript message identity.
            providerExecuted: false,
          });
        }
        langfuse.rememberToolCall({
          callID: input.id,
          messageID: input.messageID,
          sessionID: input.sessionID,
          tool: input.tool,
          args:
            typeof input.input === "object" && input.input !== null
              ? { ...input.input }
              : {},
        });
        langfuse.traceToolStart({
          sessionID: input.sessionID,
          messageID: input.messageID,
          callID: input.id,
          tool: input.tool,
          args: input.input,
          ...skillsOwner,
        });
        await persistTraceContext(input.sessionID, input.messageID);
      }),
    );

    registrations.push(
      await ctx.tool.hook("execute.after", async (input) => {
        if (!hookMayWrite(input.sessionID)) {
          return;
        }
        const generation = await readTraceContext(
          input.sessionID,
          input.messageID,
        );
        const turn = await readTraceContext(input.sessionID, undefined);
        if (!admitHook(input.sessionID)) {
          return;
        }
        applyTraceContext(input.sessionID, input.messageID, generation);
        applyTraceContext(input.sessionID, undefined, turn);
        if (input.status === "error") {
          langfuse.traceToolError({
            sessionID: input.sessionID,
            messageID: input.messageID,
            callID: input.id,
            tool: input.tool,
            args: input.input,
            error: input.error.message,
            completed: Date.now(),
            ...skillsOwner,
          });
          return;
        }

        const content = input.result.content;
        const output =
          typeof content === "string"
            ? content
            : (content ?? [])
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n\n");
        const skills =
          input.tool === "skill"
            ? skillTracing?.toolEnded(input.sessionID, input.input, output)
            : undefined;
        langfuse.traceToolEnd({
          sessionID: input.sessionID,
          messageID: input.messageID,
          callID: input.id,
          tool: input.tool,
          args: input.input,
          title: input.tool,
          output,
          ...(skills === undefined ? {} : { skills }),
          ...skillsOwner,
        });
      }),
    );

    const events = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: abort.signal,
        })) {
          // Facts that are told once are recorded whoever holds the session,
          // also after the disposal started; they do not end or change any
          // observation (spec D3 F, R4). A deleted session takes none
          // (design §11 L4).
          if (event.type === "session.created") {
            if (holds?.gone(event.data.sessionID) !== true) {
              langfuse.rememberSessionParent({
                sessionID: event.data.sessionID,
                parentSessionID: event.data.parentID,
              });
              resolvedSessionParents.add(event.data.sessionID);
            }
            continue;
          }

          // The skills of this location changed: its list is read again.
          if (event.type === "skill.updated") {
            skillTracing?.skillsUpdated();
            continue;
          }

          if (event.type === "session.moved") {
            // Moves of a session are ordered by their durable sequence; read
            // loosely so that an event without one cannot end this loop.
            const durable: unknown = Reflect.get(event, "durable");
            const seq: unknown =
              typeof durable === "object" && durable !== null
                ? Reflect.get(durable, "seq")
                : undefined;
            holds?.moved(
              event.data.sessionID,
              Reflect.get(event.data, "location"),
              typeof seq === "number" ? seq : event.created,
            );
            continue;
          }

          if (event.type === "session.deleted") {
            // Marks the session deleted for every instance first, then
            // forgets it (R4, design §11 L4).
            if (holds === undefined) {
              langfuse.clearSessionTraceState(event.data.sessionID);
            } else {
              holds.deleted(event.data.sessionID);
            }
            skillTracing?.forget(event.data.sessionID);
            resolvedSessionParents.delete(event.data.sessionID);
            try {
              let after: string | undefined;
              do {
                const page = await ctx.storage.scan({
                  prefix: `${traceStoragePrefix}/${event.data.sessionID}/`,
                  ...(after !== undefined ? { after } : {}),
                });
                await Promise.all(
                  page.entries.map(({ key }) => ctx.storage.remove(key)),
                );
                after = page.next;
              } while (after !== undefined);
            } catch (error) {
              console.warn(
                `Langfuse parent context cleanup failed: ${String(error)}`,
              );
            }
            continue;
          }

          // Any other event changes the session's state only on the instance
          // that holds it; a late event of an instance the session left is
          // dropped (R3).
          if (
            instance.disposed ||
            !RUN_EVENTS.has(event.type) ||
            ("sessionID" in event.data &&
              typeof event.data.sessionID === "string" &&
              holds?.event(event.data.sessionID) === false)
          ) {
            continue;
          }

          if (event.type === "session.step.started") {
            // The hold that admitted this event: read in the gate's
            // synchronous step, before the first wait (no `await` may come
            // between the gate and this line).
            const grant = holds?.grant(event.data.sessionID);
            const turn = await readTraceContext(
              event.data.sessionID,
              undefined,
            );
            // While this waited the session may have been taken, released,
            // deleted, moved away, or lost and taken again (design §11 L3).
            if (!stillAdmitted(event.data.sessionID, grant)) {
              continue;
            }
            applyTraceContext(event.data.sessionID, undefined, turn);
            generationDetails.set(event.data.assistantMessageID, {
              sessionID: event.data.sessionID,
              agent: event.data.agent,
              model: event.data.model,
              started: event.created,
              content: [],
              toolNames: new Map(),
            });
            langfuse.startActiveGenerationStep({
              sessionID: event.data.sessionID,
              assistantMessageID: event.data.assistantMessageID,
              agent: event.data.agent,
              model: event.data.model,
              started: event.created,
              snapshot: event.data.snapshot,
              ...skillsOwner,
            });
            await persistTraceContext(
              event.data.sessionID,
              event.data.assistantMessageID,
            );
          }

          if (event.type === "session.text.ended") {
            generationDetails
              .get(event.data.assistantMessageID)
              ?.content.push({ type: "text", text: event.data.text });
          }

          if (event.type === "session.reasoning.ended") {
            generationDetails
              .get(event.data.assistantMessageID)
              ?.content.push({ type: "reasoning", text: event.data.text });
          }

          if (event.type === "session.tool.input.started") {
            generationDetails
              .get(event.data.assistantMessageID)
              ?.toolNames.set(event.data.id, event.data.name);
          }

          if (event.type === "session.tool.called") {
            const details = generationDetails.get(
              event.data.assistantMessageID,
            );
            const name = details?.toolNames.get(event.data.id);
            if (details && name !== undefined) {
              const call = {
                type: "tool-call" as const,
                id: event.data.id,
                name,
                input: event.data.input,
                providerExecuted: event.data.executed,
              };
              const index = details.content.findIndex(
                (part) =>
                  part.type === "tool-call" && part.id === event.data.id,
              );
              // Execution hooks can run after the step has already been finalized.
              if (index < 0) {
                details.content.push(call);
              } else {
                details.content[index] = call;
              }
            }
          }

          if (event.type === "session.step.ended") {
            const details = generationDetails.get(
              event.data.assistantMessageID,
            );
            if (!details) {
              continue;
            }

            langfuse.traceGeneration({
              sessionID: event.data.sessionID,
              messageID: event.data.assistantMessageID,
              parentID: userMessageIDs.get(event.data.sessionID) ?? "",
              modelID: details.model.id,
              providerID: details.model.providerID,
              agent: details.agent,
              mode: details.agent,
              created: details.started,
              completed: event.created,
              finish: event.data.finish,
              cost: event.data.cost,
              tokens: event.data.tokens,
              output: formatMessages([
                {
                  role: "assistant",
                  content: details.content,
                },
              ]),
              ...skillsOwner,
            });
            generationDetails.delete(event.data.assistantMessageID);
          }

          if (event.type === "session.step.failed") {
            langfuse.traceFailedGenerationStep({
              id: event.id,
              sessionID: event.data.sessionID,
              assistantMessageID: event.data.assistantMessageID,
              completed: event.created,
              error: event.data.error,
            });
            generationDetails.delete(event.data.assistantMessageID);
          }

          if (event.type === "session.retry.scheduled") {
            langfuse.traceEvent({
              id: event.id,
              sessionID: event.data.sessionID,
              name: "opencode.generation.retry",
              timestamp: event.created,
              output: event.data.error,
              metadata: { attempt: event.data.attempt },
            });
          }

          if (event.type === "session.execution.failed") {
            langfuse.traceSessionError({
              sessionID: event.data.sessionID,
              error: {
                name: event.data.error.type,
                message: event.data.error.message,
              },
            });
            for (const [messageID, details] of generationDetails) {
              if (details.sessionID === event.data.sessionID) {
                generationDetails.delete(messageID);
              }
            }
            await Effect.runPromise(langfuse.forceFlush);
          }

          if (
            event.type === "session.execution.succeeded" ||
            event.type === "session.execution.interrupted"
          ) {
            langfuse.endActiveToolObservations(event.data.sessionID);
            langfuse.endActiveGenerationSteps(event.data.sessionID);
            langfuse.endActiveTurnObservations(event.data.sessionID);
            for (const [messageID, details] of generationDetails) {
              if (details.sessionID === event.data.sessionID) {
                generationDetails.delete(messageID);
              }
            }
            await Effect.runPromise(langfuse.forceFlush);
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          console.error(`Langfuse event subscription failed: ${String(error)}`);
        }
      }
    })();

    return async () => {
      instance.disposed = true;
      holds?.close();
      skillTracing?.close();
      abort.abort();
      // Hooks are not awaited: a hook may be waiting on the host that is
      // being disposed, and it does nothing when it resumes (design §11 L2).
      await Promise.all(
        registrations.map((registration) => registration.dispose()),
      );
      await events;
      // Ends and forgets only the sessions this instance holds: the client is
      // shared with the instances of other locations (spec D4). A client
      // without holds is only flushed (D7).
      holds?.release();
      // The tracer provider is process-wide and cannot be registered twice,
      // so an instance disposal must not tear it down (see runtime.ts).
      await Effect.runPromise(langfuse.forceFlush);
    };
  },
} satisfies Plugin.Plugin;

export default LangfusePlugin;
