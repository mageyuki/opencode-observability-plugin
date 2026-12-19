# Fork notes

`@mageyuki/opencode-observability-plugin` is an unofficial fork of
[`@langfuse/opencode-observability-plugin`](https://github.com/langfuse/opencode-observability-plugin).
It is not maintained or supported by Langfuse. The upstream MIT license and
copyright notice in [LICENSE](./LICENSE) apply unchanged.

## Upstream base

- Upstream tag: `v0.7.0`
- Upstream commit: `e7596bd8b15596eb1ce8c443059fbc0920abdbd4`
- The lockfile is the upstream `v0.7.0` lockfile unchanged (the fork adds no
  dependency); build with `pnpm install --frozen-lockfile`.
- Earlier fork versions (`0.5.2-mageyuki.1` to `.4`) were based on upstream
  `v0.5.2` (`24389efd13decfb72e103950526669addcb245e8`).

## Changes from upstream

The fork keeps separate change sets on top of the upstream base:

1. **Prompt linking** (feature). Opt-in linking of OpenCode 2 generations to
   Langfuse Prompt Management versions through the `promptLinking` plugin
   option; see [Prompt Linking](./README.md#prompt-linking). It touches
   `src/prompt-link.ts`, `src/langfuse.ts`, `src/v2.ts`, the README section and
   the tests under `test/integration/`. This change set is kept free of fork
   identity so it can be ported to upstream on its own. The marker symbol that
   detects a shared client created by another build
   (`Symbol.for("langfuse.opencode.promptLinking.v1")`) exists only because the
   fork and upstream can share one process; an upstream port can drop it.
2. **Prompt versions** (feature, `0.5.2-mageyuki.2`). Opt-in attribution of
   the loaded `AGENTS.md` version and agent prompt version to
   `langfuse.release` / `langfuse.version` through the `promptVersions` plugin
   option; see [Prompt Versions](./README.md#prompt-versions). It adds
   `src/prompt-versions.ts` (option parsing, instruction scan, values and the
   single attribute writer) and `src/prompt-version-history.ts` (per-session
   history), adds the instruction prompt lookup and its owner rule to
   `src/prompt-link.ts`, wires the end paths and the existing app-root
   processor in `src/langfuse.ts`, and adds the README section and tests under
   `test/integration/`. It builds on the prompt linking change set and is not
   proposed upstream yet (the upstream proposal is tracked in
   `mageyuki/opencode-config#202`).
3. **OpenTelemetry dependency range** (fix in `0.5.2-mageyuki.3`, removed in
   `0.7.0-mageyuki.1`). `0.5.2-mageyuki.3` and `.4` declared
   `@opentelemetry/exporter-trace-otlp-http` and
   `@opentelemetry/otlp-exporter-base` as direct dependencies constrained to
   `>=0.202.0 <0.300.0`, because the `@langfuse/otel` peer range
   `>=0.202.0 <1.0.0` let a fresh install pick the OpenTelemetry JS 3.x line
   (`0.300.0`), which fails to load next to the 2.x SDK packages
   (`0.5.2-mageyuki.1` and `.2` are affected; `.2` is deprecated). Since
   upstream `v0.7.0` the package bundles `@langfuse/otel`, OpenTelemetry and
   Effect into `dist` and declares no runtime dependencies, so installs resolve
   no OpenTelemetry package and the constraint, with its `knip` ignore, is
   gone.
4. **Package identity**. Package name, version, description and repository
   links, this file, [CHANGELOG.md](./CHANGELOG.md), the README notice and the
   package name used by the tests to import the built package.
5. **Location-scoped cleanup** (fix, `0.5.2-mageyuki.4`). OpenCode 2 runs one
   plugin instance per location (directory or worktree) and disposes an
   instance when its location has been idle, while all instances of the
   process share one client. Upstream's disposal ends every open observation
   and clears the whole trace state, including the prompt version history and
   the links of child sessions to their parents, so evicting one location cut
   off the open turns of sessions running at other locations and left their
   evaluation tasks without a release. Here the shared client records which
   instance holds each session (`src/session-holds.ts`): a hook is traced
   whichever instance holds the session and moves the hold to its instance
   when the instance is at the
   session's current location (recorded from `session.moved`), and only the
   holder applies run events. A session that nobody holds can be taken by any
   instance, so a move lost in a disposal cannot strand it; the instance at
   the recorded location takes it back at its first hook. A disposal ends
   and forgets only the sessions its instance holds and keeps their version
   history, parent link and location; `session.deleted` forgets everything
   of the session. A window with no recorded history is
   `agentsMdStatus=unavailable` instead of unstamped, and a reset of the whole
   state invalidates the windows that start before it.

   Since upstream `v0.7.0`, hooks and the step-start event wait on OpenCode
   (the parent session lookup and stored parent contexts) before they write.
   After each wait the plugin checks again before it writes: a hook writes
   only while its instance is live and the session is not deleted, an event
   only while the hold that admitted it lasts without interruption (not after
   the session was taken by another instance, released, deleted or moved
   away, even if the same instance has taken it again since), and a stored
   parent context that lands after the session's deletion is removed. A hook
   or event that starts after its session was deleted does nothing. The
   details are in the design record
   [`docs/superpowers/specs/2026-10-24-location-scoped-cleanup-design.md`](./docs/superpowers/specs/2026-10-24-location-scoped-cleanup-design.md),
   §11.

   It touches `src/v2.ts`, `src/langfuse.ts`, `src/session-holds.ts`,
   `src/prompt-version-history.ts`, the README, the design record and the
   tests under `test/integration/`. The OpenCode 1 entry (`src/v1.ts`) is
   unchanged. Upstream has the same disposal behavior (as of `v0.7.0`); this
   fix is not proposed upstream. The marker symbol
   `Symbol.for("langfuse.opencode.sessionHolds.v1")` detects a shared client
   created by another build, which has no holds; the plugin then only
   flushes on disposal.

6. **Global tracer provider registration** (compatibility,
   `0.7.0-mageyuki.2`). Upstream `v0.7.0` stopped registering the plugin's
   tracer provider as the global OpenTelemetry provider, and
   `0.7.0-mageyuki.1` followed it. Consumers that find the plugin through the
   global OpenTelemetry API then no longer find it: `evaluation-grains`
   verifies the plugin's provider in the global registry before it emits
   evaluation tasks through it, so its tasks stopped. The fork registers its
   tracer provider globally again, but only when no global tracer provider is
   registered at the moment the plugin creates its client; see
   [Global tracer provider](#global-tracer-provider). It touches
   `src/langfuse.ts` and `test/integration/v2.test.ts` and is not proposed
   upstream.

7. **Skill tracing** (feature, `0.7.0-mageyuki.3`). Opt-in recording of the
   skills a generation could load and of the Langfuse skill version a
   successful `skill` call loaded, through the `skillTracing` plugin option;
   see [Skill Tracing](./README.md#skill-tracing). It adds
   `src/skill-tracing.ts` (option parsing, body hashes, the Langfuse skill
   version cache and the per-instance handle), exports the request limits and
   the bounded response reader of `src/prompt-link.ts` for reuse without
   changing them, adds the optional skills arguments of the generation input
   snapshot and of `traceToolEnd` in `src/langfuse.ts` (with the instance
   that owns a generation's skills, passed to `startActiveGenerationStep`,
   `traceGeneration` and the tool start, end and error calls only when skill
   tracing is on; a placeholder generation holds them unwritten until its
   owner is known, so another instance never writes them), wires the hooks and
   the `skill.updated` event in `src/v2.ts`, and adds the README section and
   tests under `test/integration/`. The OpenCode 1 entry (`src/v1.ts`) is
   unchanged. The Langfuse versions are shared by all instances of the
   process; the OpenCode skill list, the option and the sessions' latest
   generations are kept per instance, because each location has its own
   skills. The marker symbol
   `Symbol.for("langfuse.opencode.skillTracing.v1")` detects a shared client
   created by another build, which has no skill tracing; the plugin then
   traces without it. It is not proposed upstream.

Without `promptLinking`, `promptVersions` and `skillTracing` options the
plugin sends the same spans as upstream `v0.7.0` in a process with one
location; only the
`langfuse.plugin.version` attribute differs. With several locations, the
disposal of one location does not end the observations of sessions at other
locations, which upstream does (change set 5). In any process, a hook or event
that arrives after its session was deleted writes nothing. A hook that resumes
after its instance's disposal started writes nothing, and an event arriving
after disposal started is ignored; upstream can still start observations in
these cases (change set 5). An event already admitted before disposal started
can finish while the same hold lasts without interruption; releasing the hold
ends that permission. The plugin id (`langfuse.observability`), the tracer
scope (`opencode-langfuse-plugin`), the entrypoints (`.`, `./v1`, `./v2`) and
the span processors are unchanged.

## Global tracer provider

The plugin always traces on its own tracer provider, with its own context
manager, as upstream `v0.7.0` does. Since `0.7.0-mageyuki.2` it also registers
that provider as the global OpenTelemetry tracer provider when the process has
none at the moment the plugin creates its client (once per process, at the
first plugin instance). `0.7.0-mageyuki.1` never registered it.

- **No global tracer provider yet** (an OpenCode process where nothing else
  sets one up). The plugin attempts to register its provider globally so
  `evaluation-grains` can find it and verify the route, subject to the limits
  below. Once registered, spans started on it under the
  plugin's tracer scope (`opencode-langfuse-plugin`), such as evaluation
  tasks, are exported to Langfuse and stamped with prompt versions like the
  plugin's own spans. Spans that other code starts through the global API
  under any other scope are not exported, as before.
- **A global tracer provider is already registered** (for example by the
  host). The plugin leaves it in place and does not try to register. Its own
  telemetry is exported independently of that provider, exactly as in
  upstream `v0.7.0`. Spans started through the global API go to the other
  provider: this plugin neither exports nor stamps them, and
  `evaluation-grains`' route check does not find the plugin.

Only the tracer provider is registered. The global context manager and the
global propagator are left as they are (`0.5.2-mageyuki.*` registered all
three), so a span started through the global API is not parented to the
plugin's spans by the active context.

OpenTelemetry accepts one global tracer provider per process. If another
component tries to register its own after the plugin has taken the place,
OpenTelemetry rejects that later registration; a component that needs to be
the global provider has to register before the plugin starts.

- **Route verification.** Even after registration, `evaluation-grains`'
  `verifyRoute` requires the plugin's Langfuse destination and environment to
  match its configuration and the provider to have 3–5 span processors. In
  OpenCode 2 the plugin starts with four (plugin version, OpenCode version,
  Langfuse, and app-root). Setting both `userId` and nonempty `tags` adds two,
  so verification fails with `route_unverified`.
- **Registry version.** If another component initializes the global
  OpenTelemetry API registry first (for example, by registering a global
  context manager) with a different `@opentelemetry/api` 1.x patch version
  than the plugin bundles, OpenTelemetry refuses the plugin's tracer
  registration and the route remains unverified.

## Operational limits of prompt linking

These are accepted for this release; the README section
[Prompt Linking](./README.md#prompt-linking) is the user-facing description.

- **Demand-driven refresh.** No timers keep the cache warm. A generation that
  uses a prompt name refreshes it in the background once the cache is older
  than 45 seconds. After more than 60 seconds without a generation for that
  name, the next generation starts with a provisional `unavailable` and is
  judged once more at step end.
- **Provisional metadata.** The `promptLink` written at step start is replaced
  at step end or failure. A generation span closed without a step end (the
  plugin's `endActiveGenerationSteps`, for example when the session finishes
  first) keeps the start value, which can be `unavailable`.
- **Size limits.** At most 1 MiB of decoded prompt text (UTF-8 bytes) per
  version and at most 1 MiB + 64 KiB per serialized API response; at most 200
  versions per name. A prompt over these limits is recorded as `unavailable` in
  a completed snapshot, not treated as a failure, so it is not retried with
  backoff.
- **Bounds on retained state.** Only hashes of prompt text are kept. A
  `config.model` or `config.variant` that is present but not a non-empty string
  of at most 256 characters makes that version unlinkable instead of
  unconstrained. At most 64 prompt names are tracked per process, without
  eviction; later names report `unavailable` without requests and log one
  warning.
- **Warnings.** Invalid `promptLinking` options warn once per process. Fetch
  problems warn once per name and state change with an HTTP status or
  `transport failure` only.

## Version scheme

Versions are `<upstream version>-mageyuki.<N>`, starting at `N = 1` for each
upstream base (for example `0.7.0-mageyuki.1`). The plugin writes its package
version to `langfuse.plugin.version` on every span, so this keeps fork traces
distinguishable from upstream ones without claiming a future upstream version
number.

These are prerelease versions: publish them with an explicit dist-tag, for
example `npm publish <tarball> --access public --tag latest`. The release
workflow in `.github/workflows/` belongs to the upstream package and is not used
for fork releases.

## Following upstream

The fork does not follow upstream automatically. A newer upstream release is
adopted only after its output changes have been checked against the consumers
of these traces; the feature change set is then rebased onto that upstream tag
and released as `<upstream version>-mageyuki.1`.

## Upstream status

- Proposal: [langfuse discussion #18983](https://github.com/orgs/langfuse/discussions/18983).
- Upstream pull request: not opened yet.

If upstream ships an equivalent feature, consumers should move back to
`@langfuse/opencode-observability-plugin` and this fork stops publishing.
Published fork versions stay as they are.
