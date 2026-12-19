import { LangfuseSpanProcessor } from "@langfuse/otel";
import type { Hooks } from "@opencode-ai/plugin";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type { Span as ApiSpan, Tracer } from "@opentelemetry/api";
import type { Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import {
  defaultResource,
  detectResources,
  envDetector,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { Context as EffectContext, Effect } from "effect";

import {
  PROMPT_LINKING,
  PromptLinking,
  type PromptLinkResult,
} from "./prompt-link.js";
import { SessionVersionHistory } from "./prompt-version-history.js";
import {
  addToPromptVersionSummary,
  buildPromptVersionValue,
  combinePromptVersionValues,
  emptyPromptVersionSummary,
  instructionChanged,
  promptVersionAttributes,
  promptVersionStamp,
  promptVersionSummaryValue,
  scanInstruction,
  unavailablePromptVersionAttributes,
  type AgentsMdResult,
  type InstructionScan,
  type PromptVersionsConfig,
  type TurnPromptVersionSummary,
} from "./prompt-versions.js";
import { SESSION_HOLDS, SessionHoldTable } from "./session-holds.js";
import {
  SKILL_TRACING,
  SkillTracing,
  type buildSkillsAvailable,
  type SkillLink,
} from "./skill-tracing.js";
import { PLUGIN_VERSION } from "./version.js";

// Parent spans stay local to the plugin, even when the host has its own provider.
const context = new AsyncLocalStorageContextManager();

function getCostAttributes(cost: number) {
  // Custom/proxy providers without per-model pricing in opencode.json
  // can report cost: 0 on completed assistant messages / generation steps.
  // Omit these costs so Langfuse can calculate them from its model pricing instead.
  // OpenCode's pricing fallback: https://github.com/anomalyco/opencode/blob/4c9a4309ce7f4f5926416792a30a3b27281d9923/packages/opencode/src/provider/provider.ts#L1502-L1509
  if (cost > 0) {
    return {
      "langfuse.observation.cost_details": JSON.stringify({ total: cost }),
    };
  }
  return {};
}

// The same bound as the version history's sessions (spec D5).
const MAX_SESSION_PARENTS = 2000;

export class LangfuseClient {
  readonly baseUrl: string;
  readonly forceFlush: Effect.Effect<void, unknown>;
  // Plugin instances reach prompt linking through this marker only, so a
  // client created by another build of the plugin is never asked to link.
  readonly [PROMPT_LINKING]: PromptLinking;
  // Which plugin instance holds a session; a client of another build has
  // none (spec D3, D7).
  readonly [SESSION_HOLDS]: SessionHoldTable;
  // Plugin instances open their skill tracing through this marker; only the
  // Langfuse skill versions are shared between them.
  readonly [SKILL_TRACING]: SkillTracing;
  private readonly traceState: LangfuseTraceState;
  private readonly assistantParents = new Map<
    string,
    { sessionID: string; parentID: string }
  >();
  private readonly promptLinking: PromptLinking;
  private readonly versionHistory: SessionVersionHistory;
  private readonly promptVersionFault: (error: unknown) => void;
  // Prompt version state of the open turns, by turn span ID. Constant size
  // per turn; deleted when the turn is finalized or its session is cleared.
  private readonly turnVersionSummaries = new Map<string, TurnVersionState>();
  private readonly stampedTurnSpans = new WeakSet<ApiSpan>();
  // The message, call, event and reasoning keys each session added to the
  // trace state, so that forgetting a session reaches them (spec D5).
  private readonly sessionKeys = new Map<string, SessionKeys>();

  constructor(input: {
    baseUrl: string;
    traceState: LangfuseTraceState;
    forceFlush: Effect.Effect<void, unknown>;
    promptLinking: PromptLinking;
    skillTracing: SkillTracing;
    versionHistory: SessionVersionHistory;
    promptVersionFault: (error: unknown) => void;
  }) {
    this.baseUrl = input.baseUrl;
    this.traceState = input.traceState;
    this.forceFlush = input.forceFlush;
    this.promptLinking = input.promptLinking;
    this.versionHistory = input.versionHistory;
    this.promptVersionFault = input.promptVersionFault;
    this[PROMPT_LINKING] = input.promptLinking;
    this[SKILL_TRACING] = input.skillTracing;
    this[SESSION_HOLDS] = new SessionHoldTable({
      end: (sessionID) => {
        this.endActiveToolObservations(sessionID);
        this.endActiveGenerationSteps(sessionID);
        this.endActiveTurnObservations(sessionID);
      },
      forget: (sessionID, keepSessionFacts) => {
        this.forgetSession(sessionID, { keepSessionFacts });
      },
    });
  }

  /** Test-only, read-only view of the prompt version state. */
  debugPromptVersionState() {
    return {
      turnSummaries: this.turnVersionSummaries.size,
      maxDistinctReleases: Array.from(
        this.turnVersionSummaries.values(),
      ).reduce((max, state) => Math.max(max, state.summary.releases.length), 0),
      pending: (sessionID: string) =>
        this.versionHistory.debugSize(sessionID).pending,
    };
  }

  /**
   * Test-only, read-only count of the state one session has in the client.
   * `ids` are the message, call and event IDs the session used; they are
   * looked up directly, independently of the client's own index.
   */
  debugSessionState(sessionID: string, ids: readonly string[] = []) {
    const state = this.traceState;
    const bySession = [
      state.abortedSessions,
      state.activeGenerationSteps,
      state.generationParentSpans,
      state.generationInputsBySession,
      state.generationInputSnapshotsBySession,
      state.generationSkillsBySession,
      state.latestTurnObservationsBySession,
      state.sessionHistories,
      state.pendingUserMessageIdsBySession,
      this.sessionKeys,
    ].filter((entries) => entries.has(sessionID)).length;
    const byValue = [
      ...state.activeToolObservations.values(),
      ...state.activeGenerationStepsByMessageId.values(),
      ...state.turnObservationsByMessageId.values(),
      ...this.turnVersionSummaries.values(),
      ...this.assistantParents.values(),
      ...Array.from(state.assistantParts.values()).flatMap((parts) =>
        Array.from(parts.values()),
      ),
    ].filter((entry) => entry.sessionID === sessionID).length;
    const byID = ids.flatMap((id) =>
      [
        state.tracedMessageIds,
        state.tracedGenerationIds,
        state.tracedEventIds,
        state.generationSpansByMessageId,
        state.activeGenerationStepsByMessageId,
        state.turnObservationsByMessageId,
        state.assistantParts,
        state.toolMessageIdsByCallId,
        state.activeToolObservations,
        state.finalizedToolCallIds,
      ]
        .filter((entries) => entries.has(id))
        .concat(
          state.tracedReasoningIds.has(`${sessionID}:${id}`)
            ? [state.tracedReasoningIds]
            : [],
        ),
    ).length;

    return {
      entries: bySession + byValue + byID,
      historyRuns: this.versionHistory.debugSize(sessionID).runs,
      parent: state.sessionParentIds.get(sessionID),
      ...this[SESSION_HOLDS].debugSession(sessionID),
    };
  }

  clearTraceState() {
    this.assistantParents.clear();
    this.versionHistory.clear();
    this.sessionKeys.clear();
    this[SESSION_HOLDS].clear();
    this.turnVersionSummaries.clear();
    this.traceState.assistantParts.clear();
    this.traceState.abortedSessions.clear();
    this.traceState.tracedEventIds.clear();
    this.traceState.tracedReasoningIds.clear();
    this.traceState.generationSpansByMessageId.clear();
    this.traceState.activeGenerationStepsByMessageId.clear();
    this.traceState.toolMessageIdsByCallId.clear();
    this.traceState.generationParentSpans.clear();
    this.traceState.generationInputsBySession.clear();
    this.traceState.generationInputSnapshotsBySession.clear();
    this.traceState.generationSkillsBySession.clear();
    this.traceState.turnObservationsByMessageId.clear();
    this.traceState.latestTurnObservationsBySession.clear();
    this.traceState.finalizedToolCallIds.clear();
    this.traceState.sessionParentIds.clear();
    this.traceState.sessionHistories.clear();
    this.traceState.pendingUserMessageIdsBySession.clear();
  }

  getTraceContext(sessionID: string, messageID: string | undefined) {
    const turn = this.getTurnObservation(sessionID, undefined);
    const generation =
      (messageID != null
        ? this.traceState.generationSpansByMessageId.get(messageID)
        : undefined) ?? this.traceState.generationParentSpans.get(sessionID);
    const turnContext = turn?.span.spanContext();
    const generationContext = generation?.spanContext();
    return {
      ...(turnContext
        ? {
            turn: {
              traceId: turnContext.traceId,
              spanId: turnContext.spanId,
              traceFlags: turnContext.traceFlags,
            },
          }
        : {}),
      ...(generationContext
        ? {
            generation: {
              traceId: generationContext.traceId,
              spanId: generationContext.spanId,
              traceFlags: generationContext.traceFlags,
            },
          }
        : {}),
    };
  }

  restoreTraceContext(input: {
    sessionID: string;
    messageID?: string;
    context: ReturnType<LangfuseClient["getTraceContext"]>;
  }) {
    if (
      input.context.turn &&
      !this.traceState.latestTurnObservationsBySession.has(input.sessionID)
    ) {
      this.traceState.latestTurnObservationsBySession.set(input.sessionID, {
        sessionID: input.sessionID,
        span: trace.wrapSpanContext(input.context.turn),
      });
    }
    if (input.context.generation && input.messageID != null) {
      if (!this.traceState.generationSpansByMessageId.has(input.messageID)) {
        this.traceState.generationSpansByMessageId.set(
          input.messageID,
          trace.wrapSpanContext(input.context.generation),
        );
        // A restored context may be the only state of its message, so it is
        // indexed like the keys the session added itself (spec D5).
        this.indexKey(input.sessionID, "messages", input.messageID);
      }
    }
  }

  // Clears what OpenCode 1 clears when a session goes idle; the
  // deduplication sets of its message IDs stay (spec D5).
  clearSessionTraceState(sessionID: string) {
    this.clearSessionMaps(sessionID, true);
    this.sessionKeys.delete(sessionID);
    this[SESSION_HOLDS].drop(sessionID, true);
  }

  /**
   * Forgets everything the client keeps for a session. With
   * `keepSessionFacts` (a disposal, spec D4), its version history, its link
   * to its parent session and its current location stay, because they are
   * still true when the session continues at another location.
   */
  forgetSession(sessionID: string, options: { keepSessionFacts: boolean }) {
    this.clearSessionMaps(sessionID, !options.keepSessionFacts);
    const state = this.traceState;
    const keys = this.sessionKeys.get(sessionID);
    this.sessionKeys.delete(sessionID);
    for (const messageID of keys?.messages ?? []) {
      state.tracedMessageIds.delete(messageID);
      state.tracedGenerationIds.delete(messageID);
      state.generationSpansByMessageId.delete(messageID);
      state.activeGenerationStepsByMessageId.delete(messageID);
      state.turnObservationsByMessageId.delete(messageID);
      state.assistantParts.delete(messageID);
    }
    for (const callID of keys?.calls ?? []) {
      state.toolMessageIdsByCallId.delete(callID);
      state.activeToolObservations.delete(callID);
      state.finalizedToolCallIds.delete(callID);
    }
    for (const eventID of keys?.events ?? []) {
      state.tracedEventIds.delete(eventID);
      state.tracedGenerationIds.delete(eventID);
    }
    for (const reasoningKey of keys?.reasoning ?? []) {
      state.tracedReasoningIds.delete(reasoningKey);
    }
    for (const [callID, observation] of state.activeToolObservations) {
      if (observation.sessionID === sessionID) {
        state.activeToolObservations.delete(callID);
      }
    }
    if (!options.keepSessionFacts) {
      state.sessionParentIds.delete(sessionID);
    }
    this[SESSION_HOLDS].drop(sessionID, options.keepSessionFacts);
  }

  private indexKey(sessionID: string, kind: keyof SessionKeys, key: string) {
    let keys = this.sessionKeys.get(sessionID);
    if (keys === undefined) {
      keys = {
        messages: new Set(),
        calls: new Set(),
        events: new Set(),
        reasoning: new Set(),
      };
      this.sessionKeys.set(sessionID, keys);
    }
    keys[kind].add(key);
  }

  private clearSessionMaps(sessionID: string, dropHistory: boolean) {
    for (const [messageID, parent] of this.assistantParents) {
      if (parent.sessionID === sessionID) {
        this.assistantParents.delete(messageID);
      }
    }
    const sessionMessageIds = new Set<string>();

    if (dropHistory) {
      this.versionHistory.drop(sessionID);
    }
    for (const [turnSpanID, state] of this.turnVersionSummaries) {
      if (state.sessionID === sessionID) {
        this.turnVersionSummaries.delete(turnSpanID);
      }
    }

    for (const [messageID, parts] of this.traceState.assistantParts) {
      if (
        Array.from(parts.values()).some((part) => part.sessionID === sessionID)
      ) {
        sessionMessageIds.add(messageID);
        this.traceState.assistantParts.delete(messageID);
      }
    }

    for (const [messageID, step] of this.traceState
      .activeGenerationStepsByMessageId) {
      if (step.sessionID === sessionID) {
        sessionMessageIds.add(messageID);
        this.traceState.activeGenerationStepsByMessageId.delete(messageID);
      }
    }

    for (const [messageID, observation] of this.traceState
      .turnObservationsByMessageId) {
      if (observation.sessionID === sessionID) {
        sessionMessageIds.add(messageID);
        this.traceState.turnObservationsByMessageId.delete(messageID);
      }
    }

    for (const messageID of sessionMessageIds) {
      this.traceState.tracedMessageIds.delete(messageID);
      this.traceState.tracedGenerationIds.delete(messageID);
      this.traceState.generationSpansByMessageId.delete(messageID);
    }

    for (const [callID, messageID] of this.traceState.toolMessageIdsByCallId) {
      if (sessionMessageIds.has(messageID)) {
        this.traceState.toolMessageIdsByCallId.delete(callID);
      }
    }

    for (const reasoningID of this.traceState.tracedReasoningIds) {
      if (reasoningID.startsWith(`${sessionID}:`)) {
        this.traceState.tracedReasoningIds.delete(reasoningID);
      }
    }

    this.traceState.abortedSessions.delete(sessionID);
    this.traceState.activeGenerationSteps.delete(sessionID);
    this.traceState.generationParentSpans.delete(sessionID);
    this.traceState.generationInputsBySession.delete(sessionID);
    this.traceState.generationInputSnapshotsBySession.delete(sessionID);
    this.traceState.generationSkillsBySession.delete(sessionID);
    this.traceState.latestTurnObservationsBySession.delete(sessionID);
    this.traceState.sessionHistories.delete(sessionID);
    this.traceState.pendingUserMessageIdsBySession.delete(sessionID);
  }

  endActiveToolObservations(sessionID?: string, error?: SessionErrorInfo) {
    for (const [callID, observation] of this.traceState
      .activeToolObservations) {
      if (sessionID != null && observation.sessionID !== sessionID) {
        continue;
      }

      if (error && error.name !== "MessageAbortedError") {
        const message = this.getSessionErrorMessage(error);

        observation.span.setStatus({
          code: SpanStatusCode.ERROR,
          message,
        });
        observation.span.recordException({ message, name: error.name });
      }

      observation.span.end();
      this.traceState.activeToolObservations.delete(callID);
      this.traceState.finalizedToolCallIds.add(callID);
      this.indexKey(observation.sessionID, "calls", callID);
      this.traceState.toolMessageIdsByCallId.delete(callID);
    }
  }

  endActiveGenerationSteps(sessionID?: string, error?: SessionErrorInfo) {
    const activeSteps = new Set([
      ...this.traceState.activeGenerationSteps.values(),
      ...this.traceState.activeGenerationStepsByMessageId.values(),
    ]);

    for (const step of activeSteps) {
      if (sessionID != null && step.sessionID !== sessionID) {
        continue;
      }

      if (error && error.name !== "MessageAbortedError") {
        const message = this.getSessionErrorMessage(error);

        step.span.setStatus({
          code: SpanStatusCode.ERROR,
          message,
        });
        step.span.recordException({ message, name: error.name });
      }

      // A placeholder that no step adopted ends as its creator left it.
      this.settlePlaceholderSkills(step, step.placeholderSkills?.creator);
      this.finalizeGeneration(step);
      step.span.end();
    }

    for (const [activeSessionID, step] of this.traceState
      .activeGenerationSteps) {
      if (sessionID == null || step.sessionID === sessionID) {
        this.traceState.activeGenerationSteps.delete(activeSessionID);
        this.traceState.generationParentSpans.delete(activeSessionID);
      }
    }

    for (const [messageID, step] of this.traceState
      .activeGenerationStepsByMessageId) {
      if (sessionID == null || step.sessionID === sessionID) {
        this.traceState.activeGenerationStepsByMessageId.delete(messageID);
      }
    }
  }

  endActiveTurnObservations(sessionID?: string) {
    const observations = new Set([
      ...this.traceState.latestTurnObservationsBySession.values(),
      ...this.traceState.turnObservationsByMessageId.values(),
    ]);

    for (const observation of observations) {
      if (sessionID != null && observation.sessionID !== sessionID) {
        continue;
      }

      this.finalizeTurn(observation);
      observation.span.end();
    }

    for (const [messageID, observation] of this.traceState
      .turnObservationsByMessageId) {
      if (sessionID == null || observation.sessionID === sessionID) {
        this.traceState.turnObservationsByMessageId.delete(messageID);
      }
    }

    for (const [activeSessionID, observation] of this.traceState
      .latestTurnObservationsBySession) {
      if (sessionID == null || observation.sessionID === sessionID) {
        this.traceState.latestTurnObservationsBySession.delete(activeSessionID);
      }
    }
  }

  rememberSessionParent(input: {
    sessionID: string;
    parentSessionID?: string;
  }) {
    if (input.parentSessionID != null) {
      const parents = this.traceState.sessionParentIds;
      parents.delete(input.sessionID);
      parents.set(input.sessionID, input.parentSessionID);
      for (const oldest of parents.keys()) {
        if (parents.size <= MAX_SESSION_PARENTS) {
          break;
        }
        parents.delete(oldest);
      }
    } else {
      this.traceState.sessionParentIds.delete(input.sessionID);
    }
  }

  traceEvent(input: {
    id: string;
    sessionID: string;
    name: string;
    timestamp: number;
    input?: unknown;
    output?: unknown;
    metadata?: unknown;
    parentSpan?: ApiSpan;
  }) {
    if (this.traceState.tracedEventIds.has(input.id)) {
      return;
    }

    this.traceState.tracedEventIds.add(input.id);
    this.indexKey(input.sessionID, "events", input.id);

    const startEvent = () => {
      const span = this.traceState.tracer.startSpan(
        input.name,
        {
          attributes: {
            "langfuse.observation.type": "event",
            "session.id": input.sessionID,
            ...(input.input === undefined
              ? {}
              : { "langfuse.observation.input": JSON.stringify(input.input) }),
            ...(input.output === undefined
              ? {}
              : {
                  "langfuse.observation.output": JSON.stringify(input.output),
                }),
            "langfuse.observation.metadata": JSON.stringify(input.metadata),
          },
          startTime: new Date(input.timestamp),
        },
        context.active(),
      );

      span.end(new Date(input.timestamp));
    };

    if (input.parentSpan) {
      context.with(
        trace.setSpan(context.active(), input.parentSpan),
        startEvent,
      );
      return;
    }

    this.withObservationParent(input.sessionID, startEvent);
  }

  rememberReasoning(input: {
    reasoningID: string;
    sessionID: string;
    timestamp: number;
    text: string;
    messageID?: string;
  }) {
    if (!input.text.trim()) {
      return;
    }

    const reasoningTraceKey = `${input.sessionID}:${input.reasoningID}`;

    if (this.traceState.tracedReasoningIds.has(reasoningTraceKey)) {
      return;
    }

    this.traceState.tracedReasoningIds.add(reasoningTraceKey);
    this.indexKey(input.sessionID, "reasoning", reasoningTraceKey);

    if (input.messageID == null) {
      return;
    }

    const parts =
      this.traceState.assistantParts.get(input.messageID) ??
      new Map<string, MessagePart>();
    this.indexKey(input.sessionID, "messages", input.messageID);
    parts.set(input.reasoningID, {
      id: input.reasoningID,
      sessionID: input.sessionID,
      messageID: input.messageID,
      type: "reasoning",
      text: input.text,
      time: { start: input.timestamp, end: input.timestamp },
    });
    this.traceState.assistantParts.set(input.messageID, parts);
  }

  traceReasoningPart(part: MessagePart) {
    if (
      part.type !== "reasoning" ||
      typeof part.id !== "string" ||
      typeof part.sessionID !== "string" ||
      typeof part.messageID !== "string" ||
      typeof part.text !== "string"
    ) {
      return;
    }

    const completed = getCompletedReasoningTimestamp(part);

    if (completed === undefined) {
      return;
    }

    this.rememberReasoning({
      reasoningID: part.id,
      sessionID: part.sessionID,
      timestamp: completed,
      text: part.text,
      messageID: part.messageID,
    });
  }

  startActiveGenerationStep(input: {
    sessionID: string;
    assistantMessageID?: string;
    agent: string;
    model: NonNullable<ActiveGenerationStep["model"]>;
    started: number;
    snapshot?: string;
    // The OpenCode 2 instance with skill tracing that starts the step.
    skillsOwner?: symbol;
  }) {
    const messageID = input.assistantMessageID;
    if (messageID != null) {
      this.indexKey(input.sessionID, "messages", messageID);
    }
    const existingMessageStep =
      messageID != null
        ? this.traceState.activeGenerationStepsByMessageId.get(messageID)
        : undefined;
    const existingStep = this.traceState.activeGenerationSteps.get(
      input.sessionID,
    );

    if (messageID != null && !existingMessageStep) {
      const restored =
        this.traceState.generationSpansByMessageId.get(messageID);
      if (restored !== undefined) {
        // A tool call's hooks may have restored the placeholder as this
        // message's generation: this step adopts it all the same.
        if (
          existingStep?.placeholderSkills !== undefined &&
          (existingStep.messageID === messageID ||
            existingStep.span.spanContext().spanId ===
              restored.spanContext().spanId)
        ) {
          this.settlePlaceholderSkills(existingStep, input.skillsOwner);
        }
        return;
      }
    }

    if (existingMessageStep && messageID != null) {
      const updatedStep = {
        ...existingMessageStep,
        agent: input.agent,
        model: {
          ...input.model,
          variant: input.model.variant ?? existingMessageStep.model?.variant,
        },
        snapshot: input.snapshot ?? existingMessageStep.snapshot,
      };
      const promptLink = this.judgePromptLink(
        existingMessageStep.span,
        updatedStep.promptLink,
        updatedStep,
        "start",
      );
      this.judgePromptVersion(updatedStep, "start");

      existingMessageStep.span.setAttribute(
        "langfuse.observation.model.name",
        input.model.id,
      );
      existingMessageStep.span.setAttribute(
        "langfuse.observation.metadata",
        JSON.stringify({
          agent: updatedStep.agent,
          providerID: updatedStep.model.providerID,
          variant: updatedStep.model.variant,
          snapshot: updatedStep.snapshot,
          ...promptLink,
          ...skillsMetadata(updatedStep.skills),
        }),
      );
      this.traceState.activeGenerationStepsByMessageId.set(
        messageID,
        updatedStep,
      );

      if (!existingStep || existingStep.messageID === messageID) {
        this.traceState.activeGenerationSteps.set(input.sessionID, updatedStep);
      }

      return;
    }

    if (existingStep && existingStep.messageID == null && messageID != null) {
      // The instance that starts the step adopts the placeholder.
      this.settlePlaceholderSkills(existingStep, input.skillsOwner);
      const updatedStep = {
        ...existingStep,
        sessionID: input.sessionID,
        messageID,
        agent: input.agent,
        model: {
          ...input.model,
          variant: input.model.variant ?? existingStep.model?.variant,
        },
        snapshot: input.snapshot ?? existingStep.snapshot,
      };
      const promptLink = this.judgePromptLink(
        existingStep.span,
        updatedStep.promptLink,
        input,
        "start",
      );
      this.judgePromptVersion(updatedStep, "start");

      existingStep.span.setAttribute(
        "langfuse.observation.model.name",
        input.model.id,
      );
      existingStep.span.setAttribute(
        "langfuse.observation.metadata",
        JSON.stringify({
          agent: input.agent,
          providerID: input.model.providerID,
          variant: input.model.variant,
          snapshot: input.snapshot,
          ...promptLink,
          ...skillsMetadata(existingStep.skills),
        }),
      );
      this.traceState.activeGenerationSteps.set(input.sessionID, updatedStep);
      this.traceState.activeGenerationStepsByMessageId.set(
        messageID,
        updatedStep,
      );
      this.traceState.generationSpansByMessageId.set(
        messageID,
        existingStep.span,
      );

      return;
    }

    if (messageID == null && existingStep) {
      return;
    }

    if (!this.getTurnObservation(input.sessionID, undefined)) {
      return;
    }

    const stepPromptLink = this.capturePromptLink(input.sessionID);
    const stepPromptVersion = this.capturePromptVersion(input.sessionID);
    const generationInput = this.consumeGenerationInput(
      input.sessionID,
      input.assistantMessageID,
    );
    const skills = this.consumeGenerationSkills(
      input.sessionID,
      input.skillsOwner,
    );
    const promptLink = this.judgePromptLink(
      undefined,
      stepPromptLink,
      input,
      "start",
    );

    this.withTurnParent(input.sessionID, undefined, () => {
      const span = this.traceState.tracer.startSpan(
        "opencode.generation",
        {
          attributes: {
            "langfuse.observation.type": "generation",
            "session.id": input.sessionID,
            "langfuse.observation.model.name": input.model.id,
            ...(generationInput
              ? {
                  "langfuse.observation.input": JSON.stringify(generationInput),
                }
              : {}),
            "langfuse.observation.metadata": JSON.stringify({
              agent: input.agent,
              providerID: input.model.providerID,
              variant: input.model.variant,
              snapshot: input.snapshot,
              ...promptLink,
              ...skillsMetadata(skills),
            }),
            ...promptAttributes(stepPromptLink?.result),
            ...skillsAttributes(skills),
          },
          startTime: new Date(input.started),
        },
        context.active(),
      );

      const newStep: ActiveGenerationStep = {
        sessionID: input.sessionID,
        messageID,
        agent: input.agent,
        model: input.model,
        span,
        snapshot: input.snapshot,
        promptLink: stepPromptLink,
        promptVersion: stepPromptVersion,
        skills,
      };
      this.traceState.activeGenerationSteps.set(input.sessionID, newStep);
      if (messageID != null) {
        const step = this.traceState.activeGenerationSteps.get(input.sessionID);
        if (step) {
          this.traceState.activeGenerationStepsByMessageId.set(messageID, step);
          this.traceState.generationSpansByMessageId.set(messageID, span);
        }
      }
      this.traceState.generationParentSpans.set(input.sessionID, span);
      this.beginPromptVersion(newStep, undefined);
      this.judgePromptVersion(newStep, "start");
    });
  }

  traceUserMessage(input: {
    sessionID: string;
    messageID?: string;
    agent?: string;
    model?: { providerID: string; modelID: string };
    parts: MessagePart[];
    tools?: ToolDefinition[];
  }) {
    this.traceFormattedUserMessage({
      ...input,
      content: input.parts.map(formatUserMessagePart),
    });
  }

  traceUserPrompt(input: {
    sessionID: string;
    messageID?: string;
    content: FormattedMessagePart[];
    tools?: ToolDefinition[];
  }) {
    this.traceFormattedUserMessage(input);
  }

  setPendingToolDefinitions(sessionID: string, tools: ToolDefinition[]) {
    const messages = this.traceState.generationInputsBySession.get(sessionID);
    if (!messages || tools.length === 0) {
      return;
    }

    this.traceState.generationInputsBySession.set(
      sessionID,
      withToolDefinitions(messages, tools),
    );
  }

  // `pending` is the generation's skills_available, computed by an OpenCode 2
  // instance with skill tracing enabled; it is consumed with the snapshot,
  // and written only by a generation that the same instance starts.
  setGenerationInputSnapshot(
    sessionID: string,
    input: unknown,
    pending?: PendingSkills,
  ) {
    this.traceState.generationInputSnapshotsBySession.set(sessionID, input);
    if (pending === undefined) {
      this.traceState.generationSkillsBySession.delete(sessionID);
    } else {
      this.traceState.generationSkillsBySession.set(sessionID, pending);
    }
  }

  private traceFormattedUserMessage(input: {
    sessionID: string;
    messageID?: string;
    agent?: string;
    model?: { providerID: string; modelID: string };
    content: FormattedMessagePart[];
    tools?: ToolDefinition[];
  }) {
    if (
      input.messageID != null &&
      this.traceState.tracedMessageIds.has(input.messageID)
    ) {
      return;
    }

    this.traceState.abortedSessions.delete(input.sessionID);

    const formattedMessage = { role: "user" as const, content: input.content };
    const generationInput = [
      {
        ...formattedMessage,
        ...((input.tools?.length ?? 0) > 0 ? { tools: input.tools } : {}),
      },
    ];

    this.traceState.generationInputsBySession.set(
      input.sessionID,
      generationInput,
    );

    if (input.messageID != null) {
      this.indexKey(input.sessionID, "messages", input.messageID);
      this.traceState.tracedMessageIds.add(input.messageID);
      this.traceState.pendingUserMessageIdsBySession.set(
        input.sessionID,
        input.messageID,
      );
    }

    const previousTurn = this.traceState.latestTurnObservationsBySession.get(
      input.sessionID,
    );

    if (previousTurn) {
      this.finalizeTurn(previousTurn);
      previousTurn.span.end();
      this.traceState.latestTurnObservationsBySession.delete(input.sessionID);
    }

    this.traceState.generationParentSpans.delete(input.sessionID);

    const parentSessionID = this.traceState.sessionParentIds.get(
      input.sessionID,
    );
    const parentSpan = this.getSessionParentSpan(input.sessionID);
    const startTurn = () => {
      const span = this.traceState.tracer.startSpan(
        "opencode.turn",
        {
          attributes: {
            "langfuse.observation.type": "agent",
            "langfuse.internal.is_app_root": !parentSpan,
            "session.id": input.sessionID,
            "langfuse.observation.input": JSON.stringify([formattedMessage]),
            "langfuse.observation.metadata": JSON.stringify({
              messageID: input.messageID,
              agent: input.agent,
              providerID: input.model?.providerID,
              modelID: input.model?.modelID,
              parentSessionID,
            }),
          },
        },
        context.active(),
      );

      if (parentSpan) {
        span.setAttribute("langfuse.internal.is_app_root", false);
      }
      this.openTurnVersion(input.sessionID, span);

      const observation = {
        span,
        sessionID: input.sessionID,
        messageID: input.messageID,
      } satisfies TurnObservation;

      if (input.messageID != null) {
        this.traceState.turnObservationsByMessageId.set(
          input.messageID,
          observation,
        );
      }

      this.traceState.latestTurnObservationsBySession.set(
        input.sessionID,
        observation,
      );

      context.with(trace.setSpan(context.active(), span), () => {
        const event = this.traceState.tracer.startSpan(
          "opencode.message.user",
          {
            attributes: {
              "langfuse.observation.type": "event",
              "session.id": input.sessionID,
              "langfuse.observation.input": JSON.stringify([formattedMessage]),
              "langfuse.observation.metadata": JSON.stringify({
                messageID: input.messageID,
                agent: input.agent,
                providerID: input.model?.providerID,
                modelID: input.model?.modelID,
                parentSessionID,
              }),
            },
          },
          context.active(),
        );

        event.end();
      });
    };

    if (parentSpan) {
      context.with(trace.setSpan(context.active(), parentSpan), startTurn);
    } else {
      startTurn();
    }
  }

  rememberAssistantPart(part: MessagePart) {
    if (!part.id || !part.messageID) {
      return;
    }

    const parts =
      this.traceState.assistantParts.get(part.messageID) ??
      new Map<string, MessagePart>();

    parts.set(part.id, part);
    this.traceState.assistantParts.set(part.messageID, parts);
    this.indexKey(part.sessionID, "messages", part.messageID);

    if (part.type === "tool") {
      this.traceState.toolMessageIdsByCallId.set(part.callID, part.messageID);
      this.indexKey(part.sessionID, "calls", part.callID);
    }
  }

  rememberToolCall(input: {
    callID: string;
    messageID: string;
    sessionID: string;
    tool: string;
    args: Record<string, unknown>;
  }) {
    this.traceState.toolMessageIdsByCallId.set(input.callID, input.messageID);
    this.indexKey(input.sessionID, "calls", input.callID);
    this.indexKey(input.sessionID, "messages", input.messageID);

    const parts =
      this.traceState.assistantParts.get(input.messageID) ??
      new Map<string, MessagePart>();
    parts.set(`tool:${input.callID}`, {
      id: `tool:${input.callID}`,
      sessionID: input.sessionID,
      messageID: input.messageID,
      type: "tool",
      callID: input.callID,
      tool: input.tool,
      state: { status: "pending", input: input.args, raw: "" },
    });
    this.traceState.assistantParts.set(input.messageID, parts);
  }

  traceGeneration(input: {
    sessionID: string;
    messageID: string;
    parentID: string;
    modelID: string;
    providerID: string;
    agent?: string;
    mode: string;
    created: number;
    completed: number;
    finish?: string;
    cost: number;
    output?: unknown;
    tokens: {
      total?: number;
      input: number;
      output: number;
      reasoning: number;
      cache: { read: number; write: number };
    };
    // The OpenCode 2 instance with skill tracing that traces the step.
    skillsOwner?: symbol;
  }) {
    if (this.traceState.abortedSessions.has(input.sessionID)) {
      return;
    }

    if (this.traceState.tracedGenerationIds.has(input.messageID)) {
      return;
    }

    this.traceState.tracedGenerationIds.add(input.messageID);
    this.indexKey(input.sessionID, "messages", input.messageID);
    this.assistantParents.set(input.messageID, {
      sessionID: input.sessionID,
      parentID: input.parentID,
    });

    const output = input.output ?? this.getAssistantMessage(input.messageID);
    const turn = this.getTurnObservation(input.sessionID, input.parentID);

    if (input.mode !== "compaction") {
      turn?.span.setAttribute(
        "langfuse.observation.output",
        JSON.stringify(output),
      );
    }
    const activeStep = this.traceState.activeGenerationSteps.get(
      input.sessionID,
    );
    const step =
      this.traceState.activeGenerationStepsByMessageId.get(input.messageID) ??
      (activeStep?.messageID === input.messageID ||
      activeStep?.messageID == null
        ? activeStep
        : undefined);

    if (step) {
      // A placeholder no step adopted yet is adopted by this one.
      this.settlePlaceholderSkills(step, input.skillsOwner);
      const promptLink = this.judgePromptLink(
        step.span,
        step.promptLink,
        {
          agent: input.agent ?? step.agent,
          model: {
            id: input.modelID,
            providerID: input.providerID,
            variant: step.model?.variant,
          },
        },
        "end",
      );
      step.span.setAttribute("langfuse.observation.model.name", input.modelID);
      step.span.setAttribute(
        "langfuse.observation.output",
        JSON.stringify(output),
      );
      step.span.setAttribute(
        "langfuse.observation.usage_details",
        JSON.stringify({
          input: input.tokens.input,
          output: input.tokens.output,
          reasoning: input.tokens.reasoning,
          cache_read: input.tokens.cache.read,
          cache_write: input.tokens.cache.write,
          total:
            input.tokens.total ??
            input.tokens.input + input.tokens.output + input.tokens.reasoning,
        }),
      );
      step.span.setAttributes(getCostAttributes(input.cost));
      step.span.setAttribute(
        "langfuse.observation.metadata",
        JSON.stringify({
          messageID: input.messageID,
          parentID: input.parentID,
          agent: input.agent,
          providerID: input.providerID,
          mode: input.mode,
          finish: input.finish,
          variant: step.model?.variant,
          snapshot: step.snapshot,
          ...promptLink,
          ...skillsMetadata(step.skills),
        }),
      );

      this.traceState.generationSpansByMessageId.set(
        input.messageID,
        step.span,
      );
      this.finalizeGeneration(step, input.agent ?? step.agent);
      step.span.end(new Date(input.completed));
      this.traceState.activeGenerationStepsByMessageId.delete(input.messageID);

      if (activeStep === step) {
        this.traceState.activeGenerationSteps.delete(input.sessionID);
      }

      return;
    }

    if (!turn) {
      return;
    }

    const stepPromptLink = this.capturePromptLink(input.sessionID);
    const stepPromptVersion = this.capturePromptVersion(input.sessionID);
    const generationInput = this.consumeGenerationInput(
      input.sessionID,
      input.messageID,
    );
    const skills = this.consumeGenerationSkills(
      input.sessionID,
      input.skillsOwner,
    );
    const promptLink = this.judgePromptLink(
      undefined,
      stepPromptLink,
      {
        agent: input.agent,
        model: { id: input.modelID, providerID: input.providerID },
      },
      "start",
    );

    this.withTurnParent(input.sessionID, input.parentID, () => {
      const span = this.traceState.tracer.startSpan(
        "opencode.generation",
        {
          attributes: {
            "langfuse.observation.type": "generation",
            "session.id": input.sessionID,
            "langfuse.observation.model.name": input.modelID,
            ...(generationInput
              ? {
                  "langfuse.observation.input": JSON.stringify(generationInput),
                }
              : {}),
            "langfuse.observation.output": JSON.stringify(output),
            "langfuse.observation.usage_details": JSON.stringify({
              input: input.tokens.input,
              output: input.tokens.output,
              reasoning: input.tokens.reasoning,
              cache_read: input.tokens.cache.read,
              cache_write: input.tokens.cache.write,
              total:
                input.tokens.total ??
                input.tokens.input +
                  input.tokens.output +
                  input.tokens.reasoning,
            }),
            ...getCostAttributes(input.cost),
            "langfuse.observation.metadata": JSON.stringify({
              messageID: input.messageID,
              parentID: input.parentID,
              agent: input.agent,
              providerID: input.providerID,
              mode: input.mode,
              finish: input.finish,
              ...promptLink,
              ...skillsMetadata(skills),
            }),
            ...promptAttributes(stepPromptLink?.result),
            ...skillsAttributes(skills),
          },
          startTime: new Date(input.created),
        },
        context.active(),
      );

      // Written after startSpan returned, so after every processor's onStart
      // (LANGFUSE_RELEASE cannot override it), and determined once.
      const oneShot = {
        sessionID: input.sessionID,
        span,
        agent: input.agent,
        model: { id: input.modelID, providerID: input.providerID },
        promptLink: stepPromptLink,
        promptVersion: stepPromptVersion,
      };
      this.beginPromptVersion(oneShot, input.parentID);
      this.judgePromptVersion(oneShot, "end");

      this.traceState.generationParentSpans.set(input.sessionID, span);
      this.traceState.generationSpansByMessageId.set(input.messageID, span);
      span.end(new Date(input.completed));
    });
  }

  traceFailedGenerationStep(input: {
    id: string;
    sessionID: string;
    assistantMessageID?: string;
    completed: number;
    error: { message: string };
  }) {
    if (this.traceState.tracedGenerationIds.has(input.id)) {
      return;
    }

    this.traceState.tracedGenerationIds.add(input.id);
    this.indexKey(input.sessionID, "events", input.id);

    const activeStep = this.traceState.activeGenerationSteps.get(
      input.sessionID,
    );
    const step =
      input.assistantMessageID != null
        ? (this.traceState.activeGenerationStepsByMessageId.get(
            input.assistantMessageID,
          ) ??
          (activeStep?.messageID === input.assistantMessageID ||
          activeStep?.messageID == null
            ? activeStep
            : undefined))
        : activeStep;

    if (step) {
      // A failure adopts nothing: a placeholder ends as its creator left it.
      this.settlePlaceholderSkills(step, step.placeholderSkills?.creator);
      const promptLink = this.judgePromptLink(
        step.span,
        step.promptLink,
        step,
        "end",
      );
      step.span.setAttribute(
        "langfuse.observation.output",
        JSON.stringify({ error: input.error }),
      );
      step.span.setAttribute(
        "langfuse.observation.metadata",
        JSON.stringify({
          agent: step.agent,
          providerID: step.model?.providerID,
          variant: step.model?.variant,
          snapshot: step.snapshot,
          ...promptLink,
          ...skillsMetadata(step.skills),
        }),
      );
      step.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: input.error.message,
      });
      step.span.recordException(input.error);
      this.finalizeGeneration(step);
      step.span.end(new Date(input.completed));
      const messageID = input.assistantMessageID ?? step.messageID;
      if (messageID != null) {
        this.traceState.activeGenerationStepsByMessageId.delete(messageID);
      }

      if (activeStep === step) {
        this.traceState.activeGenerationSteps.delete(input.sessionID);
      }

      return;
    }

    if (!this.getTurnObservation(input.sessionID, undefined)) {
      return;
    }

    this.withTurnParent(input.sessionID, undefined, () => {
      const span = this.traceState.tracer.startSpan(
        "opencode.generation.failed",
        {
          attributes: {
            "langfuse.observation.type": "generation",
            "session.id": input.sessionID,
            "langfuse.observation.output": JSON.stringify({
              error: input.error,
            }),
          },
          startTime: new Date(input.completed),
        },
        context.active(),
      );

      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: input.error.message,
      });
      span.recordException(input.error);
      this.traceState.generationParentSpans.set(input.sessionID, span);
      span.end(new Date(input.completed));
    });
  }

  traceSessionError(input: { sessionID: string; error?: SessionErrorInfo }) {
    this.endActiveToolObservations(input.sessionID, input.error);
    this.endActiveGenerationSteps(input.sessionID, input.error);

    if (input.error?.name === "MessageAbortedError") {
      this.traceState.abortedSessions.add(input.sessionID);
    }

    const turn = this.getTurnObservation(input.sessionID, undefined);

    if (!turn) {
      this.traceState.generationParentSpans.delete(input.sessionID);

      return;
    }

    if (input.error) {
      turn.span.setAttribute(
        "langfuse.observation.output",
        JSON.stringify({ error: input.error }),
      );

      if (input.error.name !== "MessageAbortedError") {
        const message = this.getSessionErrorMessage(input.error);

        turn.span.setStatus({
          code: SpanStatusCode.ERROR,
          message,
        });
        turn.span.recordException({ message, name: input.error.name });
      }
    }

    this.finalizeTurn(turn);
    turn.span.end();

    if (turn.messageID != null) {
      this.traceState.turnObservationsByMessageId.delete(turn.messageID);
    }

    this.traceState.latestTurnObservationsBySession.delete(input.sessionID);
    this.traceState.generationParentSpans.delete(input.sessionID);
  }

  traceToolStart(input: {
    sessionID: string;
    callID: string;
    tool: string;
    args: unknown;
    messageID?: string;
    started?: number;
    // The OpenCode 2 instance with skill tracing that traces the call.
    skillsOwner?: symbol;
  }) {
    if (
      this.traceState.finalizedToolCallIds.has(input.callID) ||
      this.traceState.activeToolObservations.has(input.callID)
    ) {
      return;
    }

    const messageID =
      input.messageID ??
      this.traceState.toolMessageIdsByCallId.get(input.callID);
    if (
      messageID == null ||
      !this.traceState.generationSpansByMessageId.has(messageID)
    ) {
      this.ensureGenerationParent(input.sessionID, input.skillsOwner);
    }

    this.withObservationParent(
      input.sessionID,
      () => {
        const span = this.traceState.tracer.startSpan(
          input.tool,
          {
            attributes: {
              "langfuse.observation.type": "tool",
              "session.id": input.sessionID,
              "langfuse.observation.input": JSON.stringify(input.args),
              "langfuse.observation.metadata": JSON.stringify({
                callID: input.callID,
                tool: input.tool,
              }),
            },
            ...(input.started === undefined
              ? {}
              : { startTime: new Date(input.started) }),
          },
          context.active(),
        );

        this.traceState.activeToolObservations.set(input.callID, {
          span,
          sessionID: input.sessionID,
          tool: input.tool,
        });
        this.indexKey(input.sessionID, "calls", input.callID);
      },
      messageID,
    );
  }

  traceToolEnd(input: {
    sessionID: string;
    callID: string;
    tool: string;
    args: unknown;
    title: string;
    output: string;
    messageID?: string;
    started?: number;
    completed?: number;
    // A successful `skill` call's link and, when Langfuse can accept one, its
    // skills_available (OpenCode 2 with skill tracing enabled). The call's
    // input is recorded unchanged.
    skills?: Partial<GenerationSkills> & { link: SkillLink };
    // The OpenCode 2 instance with skill tracing that traces the call.
    skillsOwner?: symbol;
  }) {
    if (this.traceState.finalizedToolCallIds.has(input.callID)) {
      return;
    }

    if (!this.traceState.activeToolObservations.has(input.callID)) {
      this.traceToolStart({
        sessionID: input.sessionID,
        callID: input.callID,
        tool: input.tool,
        args: input.args,
        messageID: input.messageID,
        started: input.started,
        skillsOwner: input.skillsOwner,
      });
    }

    const span = this.traceState.activeToolObservations.get(input.callID)?.span;

    if (!span) {
      return;
    }

    span.setAttribute(
      "langfuse.observation.output",
      JSON.stringify({
        role: "tool",
        name: input.tool,
        tool_call_id: input.callID,
        content: input.output,
      } satisfies ChatMlMessage),
    );
    span.setAttribute(
      "langfuse.observation.metadata",
      JSON.stringify({
        callID: input.callID,
        tool: input.tool,
        ...(input.skills === undefined
          ? {}
          : { skillLink: input.skills.link, ...skillsMetadata(input.skills) }),
      }),
    );
    span.setAttributes(skillsAttributes(input.skills));

    span.end(
      input.completed === undefined ? undefined : new Date(input.completed),
    );
    this.rememberToolResult({
      sessionID: input.sessionID,
      callID: input.callID,
      tool: input.tool,
      content: input.output,
      messageID: input.messageID,
    });
    this.traceState.activeToolObservations.delete(input.callID);
    this.traceState.finalizedToolCallIds.add(input.callID);
    this.indexKey(input.sessionID, "calls", input.callID);
  }

  traceToolError(input: {
    callID: string;
    error: string;
    completed: number;
    sessionID?: string;
    tool?: string;
    args?: unknown;
    messageID?: string;
    started?: number;
    // The OpenCode 2 instance with skill tracing that traces the call.
    skillsOwner?: symbol;
  }) {
    if (this.traceState.finalizedToolCallIds.has(input.callID)) {
      return;
    }

    if (
      !this.traceState.activeToolObservations.has(input.callID) &&
      input.sessionID != null &&
      input.tool != null
    ) {
      this.traceToolStart({
        sessionID: input.sessionID,
        callID: input.callID,
        tool: input.tool,
        args: input.args,
        messageID: input.messageID,
        started: input.started,
        skillsOwner: input.skillsOwner,
      });
    }

    const observation = this.traceState.activeToolObservations.get(
      input.callID,
    );
    const span = observation?.span;

    if (!span) {
      return;
    }

    span.setAttribute(
      "langfuse.observation.output",
      JSON.stringify({
        role: "tool",
        name: input.tool ?? observation.tool,
        tool_call_id: input.callID,
        content: input.error,
      } satisfies ChatMlMessage),
    );
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: input.error,
    });
    span.recordException({ message: input.error });
    span.end(new Date(input.completed));
    this.rememberToolResult({
      sessionID: observation.sessionID,
      callID: input.callID,
      tool: input.tool ?? observation.tool,
      content: input.error,
      messageID: input.messageID,
    });
    this.traceState.activeToolObservations.delete(input.callID);
    this.traceState.finalizedToolCallIds.add(input.callID);
    this.indexKey(observation.sessionID, "calls", input.callID);
  }

  private ensureGenerationParent(sessionID: string, skillsOwner?: symbol) {
    if (
      this.traceState.activeGenerationSteps.has(sessionID) ||
      this.traceState.generationParentSpans.has(sessionID)
    ) {
      return;
    }

    if (!this.getTurnObservation(sessionID, undefined)) {
      return;
    }

    this.withTurnParent(sessionID, undefined, () => {
      const promptLink = this.capturePromptLink(sessionID);
      const promptVersion = this.capturePromptVersion(sessionID);
      const generationInput = this.consumeGenerationInput(sessionID);
      // Written when a step adopts the placeholder, or when it ends.
      const pending = this.takeGenerationSkills(sessionID);
      const span = this.traceState.tracer.startSpan(
        "opencode.generation",
        {
          attributes: {
            "langfuse.observation.type": "generation",
            "session.id": sessionID,
            ...(generationInput
              ? {
                  "langfuse.observation.input": JSON.stringify(generationInput),
                }
              : {}),
          },
        },
        context.active(),
      );

      const step: ActiveGenerationStep = {
        sessionID,
        span,
        promptLink,
        promptVersion,
        ...(pending === undefined
          ? {}
          : { placeholderSkills: { pending, creator: skillsOwner } }),
      };
      this.traceState.activeGenerationSteps.set(sessionID, step);
      this.traceState.generationParentSpans.set(sessionID, span);
      // Judged when a step adopts the span, or when it ends.
      this.beginPromptVersion(step, undefined);
    });
  }

  // Keeps the hashes of the system parts that are about to be consumed as the
  // generation input. Nothing is kept while prompt linking is disabled.
  private capturePromptLink(sessionID: string): StepPromptLink | undefined {
    const hashes = this.promptLinking.hashSystem(
      this.traceState.generationInputSnapshotsBySession.get(sessionID),
    );
    return hashes === undefined ? undefined : { hashes, judgedAtEnd: false };
  }

  // Decides the link without waiting for the prompt API. A result that is not
  // final yet (no usable snapshot, or no match) is judged once more when the
  // step ends; a match adds the prompt attributes to the generation span.
  private judgePromptLink(
    span: ApiSpan | undefined,
    link: StepPromptLink | undefined,
    input: Pick<ActiveGenerationStep, "agent" | "model">,
    phase: "start" | "end",
  ) {
    if (link === undefined) {
      return {};
    }

    const status = link.result?.status;
    const final =
      status === "matched" ||
      status === "ambiguous" ||
      status === "not_registered";
    if (!final && !(phase === "end" && link.judgedAtEnd)) {
      link.judgedAtEnd = phase === "end";
      link.result = this.promptLinking.judge({
        hashes: link.hashes,
        agent: input.agent,
        model: input.model,
      });
      span?.setAttributes(promptAttributes(link.result));
    }

    return link.result === undefined ? {} : { promptLink: link.result };
  }

  // Keeps only the scan result of the instruction block, never its text.
  private capturePromptVersion(
    sessionID: string,
  ): StepPromptVersion | undefined {
    const config = this.promptLinking.versionsConfig;
    if (config === undefined) {
      return undefined;
    }
    try {
      const snapshot =
        this.traceState.generationInputSnapshotsBySession.get(sessionID);
      const field = (key: string): unknown =>
        typeof snapshot === "object" && snapshot !== null
          ? Reflect.get(snapshot, key)
          : undefined;
      return {
        scan: scanInstruction(field("system"), config.instructionPath),
        changed: instructionChanged(field("messages"), config.instructionPath),
        stamped: false,
      };
    } catch (error) {
      this.promptVersionFault(error);
      return undefined;
    }
  }

  private openTurnVersion(sessionID: string, span: ApiSpan) {
    if (this.promptLinking.versionsConfig === undefined) {
      return;
    }
    try {
      this.turnVersionSummaries.set(span.spanContext().spanId, {
        sessionID,
        startMs: Date.now(),
        summary: emptyPromptVersionSummary(),
      });
    } catch (error) {
      this.promptVersionFault(error);
    }
  }

  // A generation entry exists from its span's start until its value is final;
  // until then, windows of its session are undecided.
  private beginPromptVersion(
    step: PromptVersionStep,
    turnMessageID: string | undefined,
  ) {
    const version = step.promptVersion;
    if (version === undefined) {
      return;
    }
    try {
      version.entryId = step.span.spanContext().spanId;
      version.turnSpanId = this.getTurnObservation(
        step.sessionID,
        turnMessageID,
      )?.span.spanContext().spanId;
      this.versionHistory.begin(step.sessionID, version.entryId);
    } catch (error) {
      version.stamped = true;
      this.promptVersionFault(error);
    }
  }

  // Determines the generation's value. At start it is used only when nothing
  // can change it later; at the end it is used whatever it is. The span gets
  // it exactly once.
  private judgePromptVersion(
    step: PromptVersionStep,
    phase: "start" | "end",
    agent = step.agent,
  ) {
    const version = step.promptVersion;
    if (
      version === undefined ||
      version.stamped ||
      version.entryId === undefined
    ) {
      return;
    }
    const entryId = version.entryId;

    try {
      const config = this.promptLinking.versionsConfig;
      if (config === undefined) {
        version.stamped = true;
        this.versionHistory.abandon(step.sessionID, entryId);
        return;
      }

      // Linking can be turned off for the process after the step started; a
      // link result from before that is not used then (spec D6).
      const linkingEnabled =
        step.promptLink !== undefined && this.promptLinking.linkingEnabled;
      const agentsMd: AgentsMdResult =
        version.scan.status === "found"
          ? this.promptLinking.lookupInstruction(
              config.instructionPrompt,
              version.scan.hash,
            )
          : { status: version.scan.status };
      const value = buildPromptVersionValue({
        prompt: config.instructionPrompt,
        agentsMd,
        changed: version.changed,
        otherCount: version.scan.otherCount,
        agent,
        link: linkingEnabled
          ? this.agentPromptLink(step, phase, agent)
          : undefined,
        linkingEnabled,
      });
      if (
        phase === "start" &&
        !(
          FINAL_AGENTS_MD.has(value.agentsMdStatus) &&
          (value.agentPromptStatus === undefined ||
            FINAL_AGENT_PROMPT.has(value.agentPromptStatus))
        )
      ) {
        return;
      }

      version.stamped = true;
      promptVersionStamp.write(step.span, promptVersionAttributes(value));
      this.versionHistory.finish(step.sessionID, entryId, value);
      const turn =
        version.turnSpanId === undefined
          ? undefined
          : this.turnVersionSummaries.get(version.turnSpanId);
      if (turn !== undefined) {
        addToPromptVersionSummary(turn.summary, value);
      }
    } catch (error) {
      version.stamped = true;
      try {
        this.versionHistory.abandon(step.sessionID, entryId);
      } catch {
        // The fault below is reported once either way.
      }
      this.promptVersionFault(error);
    }
  }

  // The agent prompt result for a prompt version. At the end, a result that
  // is not final and was not judged at the end yet (bulk end, turn end,
  // one-shot) is judged once more, for the prompt version only: the span's
  // prompt link attributes and metadata stay as they are.
  private agentPromptLink(
    step: PromptVersionStep,
    phase: "start" | "end",
    agent: string | undefined,
  ) {
    const link = step.promptLink;
    if (
      link === undefined ||
      phase === "start" ||
      link.judgedAtEnd ||
      (link.result !== undefined && FINAL_LINK.has(link.result.status))
    ) {
      return link?.result;
    }
    return this.promptLinking.judge({
      hashes: link.hashes,
      agent,
      model: step.model,
    });
  }

  private finalizeGeneration(step: ActiveGenerationStep, agent = step.agent) {
    this.judgePromptVersion(step, "end", agent);
  }

  // Called right before a turn span ends, on every end path; idempotent.
  private finalizeTurn(observation: TurnObservation) {
    if (this.stampedTurnSpans.has(observation.span)) {
      return;
    }
    this.stampedTurnSpans.add(observation.span);

    let turnSpanID: string | undefined;
    try {
      turnSpanID = observation.span.spanContext().spanId;
      const config = this.promptLinking.versionsConfig;
      if (config === undefined) {
        return;
      }

      for (const step of new Set([
        ...this.traceState.activeGenerationSteps.values(),
        ...this.traceState.activeGenerationStepsByMessageId.values(),
      ])) {
        if (
          step.sessionID === observation.sessionID &&
          step.promptVersion?.turnSpanId === turnSpanID
        ) {
          this.finalizeGeneration(step);
        }
      }

      const state = this.turnVersionSummaries.get(turnSpanID);
      if (state === undefined) {
        return;
      }
      const value = promptVersionSummaryValue(
        state.summary,
        config.instructionPrompt,
      );
      const attributes =
        value === undefined
          ? historyAttributes(
              this.versionHistory,
              config,
              observation.sessionID,
              state.startMs,
            )
          : promptVersionAttributes(value);
      if (attributes !== undefined) {
        promptVersionStamp.write(observation.span, attributes);
      }
    } catch (error) {
      this.promptVersionFault(error);
    } finally {
      if (turnSpanID !== undefined) {
        this.turnVersionSummaries.delete(turnSpanID);
      }
    }
  }

  private withTurnParent<T>(
    sessionID: string,
    messageID: string | undefined,
    fn: () => T,
  ) {
    const parentSpan = this.getTurnObservation(sessionID, messageID)?.span;

    return parentSpan
      ? context.with(trace.setSpan(context.active(), parentSpan), fn)
      : fn();
  }

  private getTurnObservation(sessionID: string, messageID: string | undefined) {
    return (
      (messageID != null
        ? this.traceState.turnObservationsByMessageId.get(messageID)
        : undefined) ??
      this.traceState.latestTurnObservationsBySession.get(sessionID)
    );
  }

  private getSessionParentSpan(sessionID: string) {
    const parentSessionID = this.traceState.sessionParentIds.get(sessionID);

    if (parentSessionID == null) {
      return undefined;
    }

    return (
      this.traceState.activeGenerationSteps.get(parentSessionID)?.span ??
      this.traceState.generationParentSpans.get(parentSessionID) ??
      this.traceState.latestTurnObservationsBySession.get(parentSessionID)?.span
    );
  }

  private withObservationParent<T>(
    sessionID: string,
    fn: () => T,
    messageID?: string,
  ) {
    const parentSpan =
      (messageID != null
        ? this.traceState.generationSpansByMessageId.get(messageID)
        : undefined) ??
      this.traceState.activeGenerationSteps.get(sessionID)?.span ??
      this.traceState.generationParentSpans.get(sessionID);

    return parentSpan
      ? context.with(trace.setSpan(context.active(), parentSpan), fn)
      : fn();
  }

  private getAssistantMessage(messageID: string) {
    const messages = splitAssistantSteps(
      Array.from(this.traceState.assistantParts.get(messageID)?.values() ?? []),
    ).flatMap((step) => buildAssistantMessage(step) ?? []);
    return messages.length > 0 ? messages : undefined;
  }

  setSessionHistory(sessionID: string, history: SessionHistory) {
    this.traceState.sessionHistories.set(sessionID, history);
  }

  hasSessionHistory(sessionID: string) {
    return this.traceState.sessionHistories.has(sessionID);
  }

  private getHistoryPrefix(sessionID: string, assistantMessageID?: string) {
    const history = this.traceState.sessionHistories.get(sessionID);

    if (!history) {
      return [];
    }

    if (assistantMessageID == null) {
      return history.messages;
    }

    const startIndex =
      history.assistantMessages.get(assistantMessageID)?.startIndex;

    return startIndex == null
      ? history.messages
      : history.messages.slice(0, startIndex);
  }

  // True only when the snapshot provably holds that message. A failed refresh
  // leaves the previous snapshot in place, and that one predates the request.
  private snapshotHolds(sessionID: string, messageID: string | undefined) {
    if (messageID == null) {
      return false;
    }

    return (
      this.traceState.sessionHistories
        .get(sessionID)
        ?.messageIds.has(messageID) === true
    );
  }

  // Taken where the generation input snapshot is consumed.
  private takeGenerationSkills(sessionID: string) {
    const pending = this.traceState.generationSkillsBySession.get(sessionID);
    this.traceState.generationSkillsBySession.delete(sessionID);
    return pending;
  }

  // The skills a generation that `owner` starts may write. Another instance
  // (disabled, or at another location with its own skills) takes them away
  // without writing them.
  private consumeGenerationSkills(sessionID: string, owner?: symbol) {
    const pending = this.takeGenerationSkills(sessionID);
    return owner !== undefined && pending?.owner === owner
      ? pending.skills
      : undefined;
  }

  // Decides a placeholder's skills once: written if `owner` (the adopting
  // instance, or the creating one when nothing adopts it) computed them,
  // dropped otherwise. Nothing was written to the span before, so another
  // instance's skills never reach it.
  private settlePlaceholderSkills(
    step: ActiveGenerationStep,
    owner: symbol | undefined,
  ) {
    const placeholder = step.placeholderSkills;
    if (placeholder === undefined) {
      return;
    }
    step.placeholderSkills = undefined;
    if (owner === undefined || placeholder.pending.owner !== owner) {
      return;
    }
    step.skills = placeholder.pending.skills;
    step.span.setAttributes({
      ...skillsAttributes(step.skills),
      // A placeholder has no other metadata; an adopting or failing step
      // writes its whole metadata again afterwards.
      ...(step.skills.truncated
        ? {
            "langfuse.observation.metadata": JSON.stringify(
              skillsMetadata(step.skills),
            ),
          }
        : {}),
    });
  }

  private consumeGenerationInput(
    sessionID: string,
    assistantMessageID?: string,
  ) {
    const snapshot =
      this.traceState.generationInputSnapshotsBySession.get(sessionID);
    this.traceState.generationInputSnapshotsBySession.delete(sessionID);
    const pending = this.traceState.generationInputsBySession.get(sessionID);
    this.traceState.generationInputsBySession.delete(sessionID);
    const sourceMessageIds = new Set<string>();
    for (const message of pending ?? []) {
      if (message.role !== "tool") {
        continue;
      }
      const messageID = this.traceState.toolMessageIdsByCallId.get(
        message.tool_call_id,
      );
      if (messageID != null) {
        sourceMessageIds.add(messageID);
      }
      this.traceState.toolMessageIdsByCallId.delete(message.tool_call_id);
    }
    if (snapshot !== undefined) {
      return snapshot;
    }

    const pendingUserMessageID =
      this.traceState.pendingUserMessageIdsBySession.get(sessionID);

    const unplacedToolCallIds = new Set<string>();
    const prefix = (() => {
      const storedPrefix = this.getHistoryPrefix(sessionID, assistantMessageID);
      if (sourceMessageIds.size === 0) {
        return storedPrefix;
      }

      const history = this.traceState.sessionHistories.get(sessionID);
      const rebuiltMessages = new Map<string, ChatMlMessage[]>();
      // Live message order is independent of the order tools finish in.
      const orderedSourceMessageIds = new Set([
        ...Array.from(this.traceState.assistantParts.keys()).filter(
          (messageID) => sourceMessageIds.has(messageID),
        ),
        ...sourceMessageIds,
      ]);
      for (const sourceMessageID of orderedSourceMessageIds) {
        const source = history?.assistantMessages.get(sourceMessageID);
        const liveParts = Array.from(
          this.traceState.assistantParts.get(sourceMessageID)?.values() ?? [],
        );
        const parts = [...(source?.parts ?? [])];
        let previousIndex: number | undefined;

        // Tool hooks and message events use different part IDs for the same call.
        // Step markers anchor live deltas without collapsing sequential calls
        // into one assistant message or losing snapshot-only parts after a restart.
        const partKey = (part: MessagePart) =>
          part.type === "tool" ? `tool:${part.callID}` : part.id;
        for (const [liveIndex, part] of liveParts.entries()) {
          const storedIndex = parts.findIndex(
            (stored) => partKey(stored) === partKey(part),
          );
          if (storedIndex >= 0) {
            const stored = parts[storedIndex];
            previousIndex = storedIndex;
            if (
              stored.type === "tool" &&
              part.type === "tool" &&
              (stored.state.status === "completed" ||
                stored.state.status === "error") &&
              (part.state.status === "pending" ||
                part.state.status === "running")
            ) {
              continue;
            }
            if (
              (stored.type === "text" || stored.type === "reasoning") &&
              (part.type === "text" || part.type === "reasoning") &&
              stored.text.startsWith(part.text)
            ) {
              continue;
            }
            parts[storedIndex] = part;
            continue;
          }

          const insertionIndex = (() => {
            if (previousIndex !== undefined) {
              if (part.type === "step-start") {
                // Snapshot-only parts still belong to the preceding step.
                const searchStartIndex = previousIndex + 1;
                const nextStepIndex = parts.findIndex(
                  (stored, index) =>
                    index >= searchStartIndex && stored.type === "step-start",
                );
                return nextStepIndex < 0 ? parts.length : nextStepIndex;
              }
              return previousIndex + 1;
            }
            const nextKeys = new Set(
              liveParts.slice(liveIndex + 1).map(partKey),
            );
            const nextStoredIndex = parts.findIndex((stored) =>
              nextKeys.has(partKey(stored)),
            );
            if (nextStoredIndex >= 0) {
              return nextStoredIndex;
            }
            return parts.length;
          })();
          parts.splice(insertionIndex, 0, part);
          previousIndex = insertionIndex;
        }

        const rebuilt = buildSessionHistory([
          { info: { id: sourceMessageID, role: "assistant" }, parts },
        ]).messages;
        rebuiltMessages.set(sourceMessageID, rebuilt);
      }

      const replacements: (Pick<
        NonNullable<ReturnType<SessionHistory["assistantMessages"]["get"]>>,
        "startIndex" | "endIndex"
      > & { messages: ChatMlMessage[] })[] = [];
      for (const [messageID, source] of history?.assistantMessages ?? []) {
        const rebuilt = rebuiltMessages.get(messageID);
        if (!rebuilt || source.endIndex > storedPrefix.length) {
          continue;
        }
        replacements.push({ ...source, messages: rebuilt });
        rebuiltMessages.delete(messageID);
      }
      for (const [messageID, rebuilt] of rebuiltMessages) {
        const parentID = this.assistantParents.get(messageID)?.parentID;
        const parentIndex =
          parentID == null ? undefined : history?.userMessages.get(parentID);
        const userCount = storedPrefix.filter(
          (message) => message.role === "user",
        ).length;
        if (parentIndex === undefined && userCount > 1) {
          // Without a parent anchor, assigning this group to a turn would be a guess.
          for (const message of rebuilt) {
            if (message.role === "assistant") {
              for (const call of message.tool_calls ?? []) {
                unplacedToolCallIds.add(call.id);
              }
            }
          }
          continue;
        }
        const nextUserIndex =
          parentIndex === undefined
            ? -1
            : storedPrefix.findIndex(
                (message, index) =>
                  index > parentIndex && message.role === "user",
              );
        const insertionIndex =
          nextUserIndex < 0 ? storedPrefix.length : nextUserIndex;
        replacements.push({
          startIndex: insertionIndex,
          endIndex: insertionIndex,
          messages: rebuilt,
        });
      }
      const merged: ChatMlMessage[] = [];
      let cursor = 0;
      for (const replacement of replacements.sort(
        (a, b) => a.startIndex - b.startIndex || a.endIndex - b.endIndex,
      )) {
        merged.push(
          ...storedPrefix.slice(cursor, replacement.startIndex),
          ...replacement.messages,
        );
        cursor = replacement.endIndex;
      }
      merged.push(...storedPrefix.slice(cursor));
      return merged;
    })();

    if (prefix.length === 0 && pending === undefined) {
      return undefined;
    }

    // Taking the user message from both sources would list it twice, so it
    // comes from the live buffer only when the snapshot does not hold it -
    // after a failed refresh, or when the store had not caught up yet. The
    // buffer's copy already carries this request's tool definitions.
    const pendingUserMessages = this.snapshotHolds(
      sessionID,
      pendingUserMessageID,
    )
      ? []
      : (pending ?? []).filter((message) => message.role === "user");
    const existingToolResultIds = new Set(
      prefix
        .filter((message) => message.role === "tool")
        .map((message) => message.tool_call_id),
    );
    const combined = [...prefix];
    for (const message of pending ?? []) {
      if (
        message.role !== "tool" ||
        unplacedToolCallIds.has(message.tool_call_id) ||
        existingToolResultIds.has(message.tool_call_id)
      ) {
        continue;
      }
      existingToolResultIds.add(message.tool_call_id);
      const assistantIndex = combined.findIndex(
        (assistant) =>
          assistant.role === "assistant" &&
          assistant.tool_calls?.some(
            (call) => call.id === message.tool_call_id,
          ) === true,
      );
      if (assistantIndex < 0) {
        combined.push(message);
        continue;
      }
      let resultIndex = assistantIndex + 1;
      while (combined[resultIndex]?.role === "tool") {
        resultIndex++;
      }
      combined.splice(resultIndex, 0, message);
    }
    combined.push(...pendingUserMessages);

    if (pendingUserMessages.length > 0) {
      return combined;
    }

    // Tool definitions describe this request, not the stored conversation, so
    // they ride on its newest user message.
    const tools = pending?.find(
      (message): message is Extract<ChatMlMessage, { role: "user" }> =>
        message.role === "user" && "tools" in message,
    )?.tools;

    return tools === undefined
      ? combined
      : withToolDefinitions(combined, tools);
  }

  private rememberToolResult(input: {
    sessionID: string;
    callID: string;
    tool: string;
    content: string;
    messageID?: string;
  }) {
    const messageID =
      input.messageID ??
      this.traceState.toolMessageIdsByCallId.get(input.callID);
    const toolResults =
      this.traceState.generationInputsBySession.get(input.sessionID) ?? [];
    toolResults.push({
      role: "tool",
      name: input.tool,
      tool_call_id: input.callID,
      content: input.content,
    });
    this.traceState.generationInputsBySession.set(input.sessionID, toolResults);

    if (messageID != null) {
      this.traceState.toolMessageIdsByCallId.set(input.callID, messageID);
    }
  }

  private getSessionErrorMessage(error: SessionErrorInfo) {
    if ("message" in error && typeof error.message === "string") {
      return error.message;
    }

    if (
      "data" in error &&
      typeof error.data === "object" &&
      "message" in error.data &&
      typeof error.data.message === "string"
    ) {
      return error.data.message;
    }

    return error.name;
  }
}

export type LangfuseTraceState = {
  tracerName: string;
  tracer: Tracer;
  abortedSessions: Set<string>;
  tracedMessageIds: Set<string>;
  tracedGenerationIds: Set<string>;
  tracedEventIds: Set<string>;
  tracedReasoningIds: Set<string>;
  generationSpansByMessageId: Map<string, ApiSpan>;
  activeGenerationStepsByMessageId: Map<string, ActiveGenerationStep>;
  toolMessageIdsByCallId: Map<string, string>;
  assistantParts: Map<string, Map<string, MessagePart>>;
  turnObservationsByMessageId: Map<string, TurnObservation>;
  latestTurnObservationsBySession: Map<string, TurnObservation>;
  activeToolObservations: Map<string, ToolObservation>;
  finalizedToolCallIds: Set<string>;
  activeGenerationSteps: Map<string, ActiveGenerationStep>;
  generationParentSpans: Map<string, ApiSpan>;
  generationInputsBySession: Map<string, ChatMlMessage[]>;
  generationInputSnapshotsBySession: Map<string, unknown>;
  generationSkillsBySession: Map<string, PendingSkills>;
  sessionParentIds: Map<string, string>;
  sessionHistories: Map<string, SessionHistory>;
  pendingUserMessageIdsBySession: Map<string, string>;
};

export type MessagePart = Extract<
  Parameters<NonNullable<Hooks["event"]>>[0]["event"],
  { type: "message.part.updated" }
>["properties"]["part"];

export type SessionHistory = {
  messages: ChatMlMessage[];
  userMessages: Map<string, number>;
  assistantMessages: Map<
    string,
    { startIndex: number; endIndex: number; parts: MessagePart[] }
  >;
  // Which messages the snapshot actually holds. A stale snapshot - the last
  // refresh failed, or it ran before the message existed - does not contain
  // the request that triggered the generation, and the live buffer has to
  // supply it.
  messageIds: Set<string>;
};

function splitAssistantSteps(parts: MessagePart[]) {
  const steps: MessagePart[][] = [];
  let current: MessagePart[] = [];

  for (const part of parts) {
    if (part.type === "step-start" && current.length > 0) {
      steps.push(current);
      current = [];
      continue;
    }

    if (part.type !== "step-start") {
      current.push(part);
    }
  }

  if (current.length > 0) {
    steps.push(current);
  }

  return steps;
}

function toolResultContent(
  state: Extract<MessagePart, { type: "tool" }>["state"],
) {
  if ("output" in state) {
    return state.output;
  }

  return "error" in state ? state.error : "";
}

function toolResultsOfStep(parts: MessagePart[]): ChatMlMessage[] {
  return parts
    .filter(
      (part): part is Extract<MessagePart, { type: "tool" }> =>
        part.type === "tool" &&
        (part.state.status === "completed" || part.state.status === "error"),
    )
    .map((part) => ({
      role: "tool" as const,
      name: part.tool,
      tool_call_id: part.callID,
      content: toolResultContent(part.state),
    }));
}

export function buildSessionHistory(
  messages: readonly {
    info: { id: string; role: string };
    parts: MessagePart[];
  }[],
): SessionHistory {
  const history: ChatMlMessage[] = [];
  const assistantMessages: SessionHistory["assistantMessages"] = new Map();
  const userMessages: SessionHistory["userMessages"] = new Map();
  const messageIds = new Set<string>();

  for (const message of messages) {
    messageIds.add(message.info.id);

    if (message.info.role === "user") {
      userMessages.set(message.info.id, history.length);
      history.push(formatUserMessage(message.parts));
      continue;
    }

    const startIndex = history.length;

    for (const step of splitAssistantSteps(message.parts)) {
      const assistant = buildAssistantMessage(step);

      if (assistant) {
        history.push(...assistant);
      }

      history.push(...toolResultsOfStep(step));
    }
    assistantMessages.set(message.info.id, {
      startIndex,
      endIndex: history.length,
      parts: message.parts,
    });
  }

  return { messages: history, assistantMessages, userMessages, messageIds };
}

function withToolDefinitions(
  messages: ChatMlMessage[],
  tools: ToolDefinition[],
): ChatMlMessage[] {
  const newestUserIndex = messages.reduce(
    (found, message, index) => (message.role === "user" ? index : found),
    -1,
  );

  if (newestUserIndex < 0) {
    return messages;
  }

  return messages.map((message, index) =>
    index === newestUserIndex ? { ...message, tools } : message,
  );
}

function formatUserMessagePart(part: MessagePart): FormattedMessagePart {
  if (part.type === "text") {
    return { type: part.type, text: part.text };
  }

  if (part.type === "file") {
    return { type: part.type, filename: part.filename, url: part.url };
  }

  if (part.type === "agent") {
    return { type: part.type, name: part.name };
  }

  if (part.type === "subtask") {
    return { type: part.type, prompt: part.prompt, agent: part.agent };
  }

  if (part.type === "tool") {
    return {
      type: part.type,
      tool: part.tool,
      title: "title" in part.state ? part.state.title : undefined,
    };
  }

  return { type: part.type };
}

function formatUserMessage(parts: MessagePart[]) {
  return { role: "user" as const, content: parts.map(formatUserMessagePart) };
}

function buildAssistantMessage(parts: MessagePart[]) {
  const content = parts
    .filter(
      (part): part is Extract<MessagePart, { type: "text" }> =>
        part.type === "text" && part.text !== "",
    )
    .map((part) => part.text)
    .join("");
  const thinking = parts
    .filter(
      (part): part is Extract<MessagePart, { type: "reasoning" }> =>
        part.type === "reasoning" && part.text !== "",
    )
    .map((part) => ({ type: "thinking" as const, content: part.text }));
  const toolCallsById = new Map(
    parts
      .filter(
        (part): part is Extract<MessagePart, { type: "tool" }> =>
          part.type === "tool",
      )
      .map((part) => [part.callID, part] as const),
  );
  const toolCalls = Array.from(toolCallsById.values()).map((part) => ({
    id: part.callID,
    name: part.tool,
    arguments: JSON.stringify(part.state.input),
  }));

  if (!content && thinking.length === 0 && toolCalls.length === 0) {
    return undefined;
  }

  return [
    {
      role: "assistant" as const,
      ...(content ? { content } : {}),
      ...(thinking.length ? { thinking } : {}),
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    },
  ];
}

function getCompletedReasoningTimestamp(part: MessagePart) {
  if (!("time" in part) || !part.time || typeof part.time !== "object") {
    return undefined;
  }

  if ("completed" in part.time && typeof part.time.completed === "number") {
    return part.time.completed;
  }

  if ("end" in part.time && typeof part.time.end === "number") {
    return part.time.end;
  }

  return undefined;
}

type FormattedMessagePart =
  | { type: string; text: string }
  | { type: string; filename?: string; url?: string }
  | { type: string; name?: string }
  | { type: string; prompt?: string; agent?: string }
  | { type: string; tool?: string; title?: string }
  | { type: string };

type SessionError = Extract<
  Parameters<NonNullable<Hooks["event"]>>[0]["event"],
  { type: "session.error" }
>["properties"]["error"];

export type SessionErrorInfo =
  | NonNullable<SessionError>
  | { name: string; message?: string; data?: { message?: unknown } };

type UserMessageInput = {
  role: "user";
  content: FormattedMessagePart[];
  tools?: ToolDefinition[];
};

export type ToolDefinition = {
  name: string;
  description?: string;
  parameters?: object;
};

type ChatMlMessage =
  | UserMessageInput
  | {
      role: "tool";
      name: string;
      tool_call_id: string;
      content: string;
    }
  | NonNullable<ReturnType<LangfuseClient["getAssistantMessage"]>>[number];

export type TurnObservation = {
  span: ApiSpan;
  sessionID: string;
  messageID?: string;
};

export type ToolObservation = {
  span: ApiSpan;
  sessionID: string;
  tool: string;
};

export type ActiveGenerationStep = {
  sessionID: string;
  messageID?: string;
  agent?: string;
  model?: {
    id: string;
    providerID: string;
    variant?: string;
  };
  span: ApiSpan;
  snapshot?: string;
  promptLink?: StepPromptLink;
  promptVersion?: StepPromptVersion;
  skills?: GenerationSkills;
  // The skills of a placeholder generation (ensureGenerationParent), not
  // written yet: the instance that adopts the placeholder writes them if it
  // computed them, or, when nothing adopts it, the instance that created it.
  placeholderSkills?: { pending: PendingSkills; creator?: symbol };
};

// The skills_available of a generation, as the OpenCode 2 entry computed it.
type GenerationSkills = NonNullable<ReturnType<typeof buildSkillsAvailable>>;

// A generation's skills until its step starts, with the plugin instance that
// computed them.
type PendingSkills = { owner: symbol; skills: GenerationSkills };

const skillsAttributes = (skills: Partial<GenerationSkills> | undefined) =>
  skills?.available === undefined
    ? {}
    : { "langfuse.observation.skills_available": skills.available };

// Kept in every metadata write of the span: they replace the whole value.
const skillsMetadata = (skills: Partial<GenerationSkills> | undefined) =>
  skills?.truncated === true ? { skillsAvailableTruncated: true } : {};

// What the prompt version of one generation is determined from, held only by
// its step. Only the scan result is kept, never the instruction text.
type StepPromptVersion = {
  entryId?: string;
  turnSpanId?: string;
  readonly scan: InstructionScan;
  readonly changed: boolean;
  stamped: boolean;
};

type PromptVersionStep = Pick<
  ActiveGenerationStep,
  "sessionID" | "span" | "agent" | "model" | "promptLink" | "promptVersion"
>;

type SessionKeys = {
  readonly messages: Set<string>;
  readonly calls: Set<string>;
  readonly events: Set<string>;
  readonly reasoning: Set<string>;
};

type TurnVersionState = {
  readonly sessionID: string;
  readonly startMs: number;
  readonly summary: TurnPromptVersionSummary;
};

// Start determinations that nothing later can change (spec D5).
const FINAL_AGENTS_MD: ReadonlySet<string> = new Set([
  "matched",
  "absent",
  "ambiguous",
  "boundary_unknown",
]);
const FINAL_LINK: ReadonlySet<string> = new Set([
  "matched",
  "ambiguous",
  "not_registered",
]);
const FINAL_AGENT_PROMPT: ReadonlySet<string> = new Set([
  "matched",
  "ambiguous",
  "not_registered",
  "disabled",
]);

// The attributes a span covering [fromMs, now] gets from the session history.
const historyAttributes = (
  history: SessionVersionHistory,
  config: PromptVersionsConfig,
  sessionID: string,
  fromMs: number,
) => {
  const summary = history.summarize(sessionID, fromMs, Date.now());
  switch (summary.kind) {
    case "window": {
      const value = combinePromptVersionValues(
        summary.values,
        config.instructionPrompt,
      );
      return value === undefined ? undefined : promptVersionAttributes(value);
    }
    case "latest":
      return promptVersionAttributes(summary.value);
    case "unavailable":
      return unavailablePromptVersionAttributes;
  }
};

// One process-wide warning for internal errors of prompt versions. It names
// the error type only: a message could quote instruction text.
const createPromptVersionFault = () => {
  let warned = false;
  return (error: unknown) => {
    if (warned) {
      return;
    }
    warned = true;
    console.warn(
      `[Langfuse prompt versions] internal error (${
        error instanceof Error ? error.name : typeof error
      }); prompt version attributes skipped`,
    );
  };
};

// What the prompt link of one generation is judged from. The prompt text
// itself is not kept, only the hashes of the system parts.
type StepPromptLink = {
  readonly hashes: readonly string[];
  result?: PromptLinkResult;
  judgedAtEnd: boolean;
};

const promptAttributes = (result: PromptLinkResult | undefined) =>
  result?.status === "matched" && result.version !== undefined
    ? {
        "langfuse.observation.prompt.name": result.name,
        "langfuse.observation.prompt.version": result.version,
      }
    : {};

export class LangfuseClientService extends EffectContext.Service<
  LangfuseClientService,
  LangfuseClient
>()("LangfuseClientService") {}

const makeUserIdSpanProcessor = (userId: string) =>
  ({
    onStart: (span: Span) => {
      span.setAttribute("langfuse.user.id", userId);
    },
    onEnd: () => undefined,
    shutdown: () => Promise.resolve(),
    forceFlush: () => Promise.resolve(),
  }) satisfies SpanProcessor;

const makeTagsSpanProcessor = (tags: string[]) =>
  ({
    onStart: (span: Span) => {
      span.setAttribute("langfuse.trace.tags", tags);
    },
    onEnd: () => undefined,
    shutdown: () => Promise.resolve(),
    forceFlush: () => Promise.resolve(),
  }) satisfies SpanProcessor;

const makePluginVersionSpanProcessor = () =>
  ({
    onStart: (span: Span) => {
      span.setAttribute("langfuse.plugin.version", PLUGIN_VERSION);
    },
    onEnd: () => undefined,
    shutdown: () => Promise.resolve(),
    forceFlush: () => Promise.resolve(),
  }) satisfies SpanProcessor;

const makeOpencodeVersionSpanProcessor = (version: string) =>
  ({
    onStart: (span: Span) => {
      span.setAttribute(
        "langfuse.observation.metadata.opencodeVersion",
        version,
      );
    },
    onEnd: () => undefined,
    shutdown: () => Promise.resolve(),
    forceFlush: () => Promise.resolve(),
  }) satisfies SpanProcessor;

// Langfuse's OTEL processor may auto-mark exported spans as app roots, this overrides that.
// It runs after LangfuseSpanProcessor, so the prompt versions it stamps on the
// other spans of a session are not overridden by LANGFUSE_RELEASE.
const makeAppRootSpanProcessor = (
  tracerName: string,
  stamp: (span: Span) => void,
) =>
  ({
    onStart: (span: Span) => {
      if (span.instrumentationScope.name !== tracerName) {
        return;
      }

      span.setAttribute(
        "langfuse.internal.is_app_root",
        span.name === "opencode.turn",
      );
      stamp(span);
    },
    onEnd: () => undefined,
    shutdown: () => Promise.resolve(),
    forceFlush: () => Promise.resolve(),
  }) satisfies SpanProcessor;

// Where every copy of @opentelemetry/api 1.x keeps its global registrations.
const OTEL_API_REGISTRY = Symbol.for("opentelemetry.js.api.1");

// The registry is read directly because the API cannot answer this:
// trace.getTracerProvider() returns a proxy whether or not one is registered,
// and its delegate goes stale when another copy of the API (the plugin bundles
// its own) removes the registration.
const hasGlobalTracerProvider = () => {
  const registry: unknown = Reflect.get(globalThis, OTEL_API_REGISTRY);
  return (
    typeof registry === "object" &&
    registry !== null &&
    "trace" in registry &&
    registry.trace != null
  );
};

export const createLangfuseClient = (input: {
  publicKey: string;
  secretKey: string;
  baseUrl: string;
  environment: string;
  userId?: string;
  serviceName?: string;
  tags?: string[];
  opencodeVersion?: string;
}) =>
  Effect.sync(() => {
    const tracerName = "opencode-langfuse-plugin";
    const promptLinking = new PromptLinking({
      baseUrl: input.baseUrl,
      publicKey: input.publicKey,
      secretKey: input.secretKey,
    });
    const skillTracing = new SkillTracing({
      baseUrl: input.baseUrl,
      publicKey: input.publicKey,
      secretKey: input.secretKey,
    });
    const versionHistory = new SessionVersionHistory({
      startedAtMs: Date.now(),
      now: Date.now,
    });
    const promptVersionFault = createPromptVersionFault();
    // Generations and turns are stamped by the client when their value is
    // final; every other span of a session gets the value of its window.
    const stampSessionSpan = (span: Span) => {
      try {
        const config = promptLinking.versionsConfig;
        if (
          config === undefined ||
          span.name.startsWith("opencode.generation") ||
          span.name.startsWith("opencode.turn")
        ) {
          return;
        }
        const sessionID = span.attributes["session.id"];
        if (typeof sessionID !== "string") {
          return;
        }
        const [seconds, nanoseconds] = span.startTime;
        const attributes = historyAttributes(
          versionHistory,
          config,
          sessionID,
          seconds * 1000 + nanoseconds / 1e6,
        );
        if (attributes !== undefined) {
          promptVersionStamp.write(span, attributes);
        }
      } catch (error) {
        promptVersionFault(error);
      }
    };

    const processor = new LangfuseSpanProcessor({
      publicKey: input.publicKey,
      secretKey: input.secretKey,
      baseUrl: input.baseUrl,
      environment: input.environment,
      shouldExportSpan: ({ otelSpan }) =>
        otelSpan.instrumentationScope.name === tracerName,
    });
    const provider = new NodeTracerProvider({
      // Honor OTEL resource configuration.
      resource: defaultResource()
        .merge(detectResources({ detectors: [envDetector] }))
        .merge(
          input.serviceName != null
            ? resourceFromAttributes({ "service.name": input.serviceName })
            : null,
        ),
      spanProcessors: [
        makePluginVersionSpanProcessor(),
        ...(input.opencodeVersion != null
          ? [makeOpencodeVersionSpanProcessor(input.opencodeVersion)]
          : []),
        ...(input.userId != null
          ? [makeUserIdSpanProcessor(input.userId)]
          : []),
        ...(input.tags != null && input.tags.length > 0
          ? [makeTagsSpanProcessor(input.tags)]
          : []),
        processor,
        makeAppRootSpanProcessor(tracerName, stampSessionSpan),
      ],
    });
    // Consumers that find the plugin through the global OpenTelemetry API
    // (evaluation-grains verifies this provider there and emits through it)
    // need it registered. A provider that is already registered stays: the
    // plugin then traces on its own provider only, as upstream does. Only the
    // tracer provider is registered; the context manager and the propagator
    // stay private, so NodeTracerProvider.register() is not used.
    if (!hasGlobalTracerProvider()) {
      trace.setGlobalTracerProvider(provider);
    }
    const traceState: LangfuseTraceState = {
      tracerName,
      tracer: provider.getTracer(tracerName, PLUGIN_VERSION),
      abortedSessions: new Set<string>(),
      tracedMessageIds: new Set<string>(),
      tracedGenerationIds: new Set<string>(),
      tracedEventIds: new Set<string>(),
      tracedReasoningIds: new Set<string>(),
      generationSpansByMessageId: new Map<string, ApiSpan>(),
      activeGenerationStepsByMessageId: new Map<string, ActiveGenerationStep>(),
      toolMessageIdsByCallId: new Map<string, string>(),
      assistantParts: new Map<string, Map<string, MessagePart>>(),
      turnObservationsByMessageId: new Map<string, TurnObservation>(),
      latestTurnObservationsBySession: new Map<string, TurnObservation>(),
      activeToolObservations: new Map<string, ToolObservation>(),
      finalizedToolCallIds: new Set<string>(),
      activeGenerationSteps: new Map<string, ActiveGenerationStep>(),
      generationParentSpans: new Map<string, ApiSpan>(),
      generationInputsBySession: new Map<string, ChatMlMessage[]>(),
      generationInputSnapshotsBySession: new Map<string, unknown>(),
      generationSkillsBySession: new Map<string, PendingSkills>(),
      sessionParentIds: new Map<string, string>(),
      sessionHistories: new Map<string, SessionHistory>(),
      pendingUserMessageIdsBySession: new Map<string, string>(),
    };

    return new LangfuseClient({
      baseUrl: input.baseUrl,
      traceState,
      forceFlush: Effect.tryPromise(() => processor.forceFlush()),
      promptLinking,
      skillTracing,
      versionHistory,
      promptVersionFault,
    });
  });
