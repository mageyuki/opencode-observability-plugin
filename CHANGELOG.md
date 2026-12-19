# Changelog

This changelog covers the unofficial `@mageyuki/opencode-observability-plugin`
fork. For upstream changes see the
[upstream releases](https://github.com/langfuse/opencode-observability-plugin/releases).

## 0.7.0-mageyuki.3

Based on upstream `v0.7.0` (`e7596bd8b15596eb1ce8c443059fbc0920abdbd4`).

### Added

- Skill tracing for OpenCode 2, off unless the plugin option
  `"skillTracing": { "enabled": true }` is set; see
  [Skill Tracing](./README.md#skill-tracing). Generations get
  `langfuse.observation.skills_available`, the skills the agent could load
  (filtered by the `<available_skills>` list of the system prompt), and each
  successful `skill` tool call gets the same list with the loaded skill at the
  Langfuse skill version whose `SKILL.md` body matches the body OpenCode
  loaded, plus `skillLink` metadata (`name`, `status`, `version`, `sha12`).
  Langfuse uses this to count loads per registered skill version. The call's
  input (`{"id": …}`) is recorded unchanged.
- The versions are read from the Langfuse skills API (`/api/public/skills`)
  with the configured credentials; only hashes of the bodies are kept.
  Tracing never waits for that API or for OpenCode's skill list.
- Invalid `skillTracing` options, including any key other than `enabled`
  (`inputNameAlias` is not supported), log one warning and disable only skill
  tracing.
- Without the option the spans are the same as `0.7.0-mageyuki.2` apart from
  `langfuse.plugin.version`. OpenCode 1 is not supported.

## 0.7.0-mageyuki.2

Based on upstream `v0.7.0` (`e7596bd8b15596eb1ce8c443059fbc0920abdbd4`).

### Fixed

- Compatibility with consumers that find the plugin through the global
  OpenTelemetry API. `0.7.0-mageyuki.1` followed upstream `v0.7.0` and never
  registered the plugin's tracer provider globally, so `evaluation-grains`'
  route check failed and its evaluation tasks were no longer sent. The plugin
  now registers its tracer provider as the global OpenTelemetry tracer
  provider when the process has none at the moment the plugin creates its
  client. When route verification succeeds, spans started on the provider
  under the plugin's tracer scope (such as evaluation tasks) are exported and
  stamped with prompt versions again.
- When a global tracer provider is already registered (for example by the
  host), nothing changes from `0.7.0-mageyuki.1` and upstream `v0.7.0`: the
  plugin leaves that provider in place, does not try to register, and exports
  its own telemetry independently. Consumers of the global API do not find
  the plugin in that case.
- Only the tracer provider is registered; the global context manager and
  propagator are left as they are. A component that registers its own global
  tracer provider after the plugin has taken the place is rejected by
  OpenTelemetry.
- Route verification still requires a matching Langfuse destination and
  environment and 3–5 span processors. A pre-existing global OpenTelemetry
  API registry with a different `@opentelemetry/api` 1.x patch version
  prevents the plugin from registering its provider. See
  [FORK.md](./FORK.md#global-tracer-provider) for both limits.

## 0.7.0-mageyuki.1

Based on upstream `v0.7.0` (`e7596bd8b15596eb1ce8c443059fbc0920abdbd4`).

### Changed

- Rebased onto upstream `v0.7.0`. For upstream's changes since `v0.5.2`
  see the `v0.6.0` and `v0.7.0`
  [upstream releases](https://github.com/langfuse/opencode-observability-plugin/releases);
  among them are Effect 4, the Langfuse JS SDK v6, bundled dependencies and
  isolated plugin tracing, structured tool observation outputs, a new
  message history shape on generations, zero `cost_details` omitted on
  generations, observation nesting kept across plugin reloads, linking of
  child sessions prompted before their creation event, and the `tags`
  option.
- `promptLinking`, `promptVersions` and the location-scoped cleanup are
  unchanged in their options, attributes and statuses. Without
  `promptLinking` and `promptVersions` options the spans are the same as
  upstream `v0.7.0` apart from `langfuse.plugin.version`.
- Since upstream `v0.7.0`, hooks and the step-start event wait on OpenCode
  (the parent session lookup and stored parent contexts) before they write.
  The plugin checks again after each wait, so a disposal in the meantime
  leaves no open span or session hold, and a session deletion in the
  meantime leaves no open span, session hold or stored parent context. A
  hook or event that starts after its session was deleted does nothing
  (`0.5.2-mageyuki.4` wrote such late callbacks as state that nothing
  ended).
- The plugin's tracer provider is no longer registered as the global
  OpenTelemetry provider (upstream `v0.7.0`). Spans that other plugins start
  through the global OpenTelemetry API (for example evaluation tasks) are
  neither exported by this plugin nor stamped with prompt versions, and a
  consumer that looks for the plugin's provider through the global API (such
  as `evaluation-grains`' route check) does not find it.

### Removed

- The OpenTelemetry exporter range constraint of `0.5.2-mageyuki.3` (direct
  dependencies on `@opentelemetry/exporter-trace-otlp-http` and
  `@opentelemetry/otlp-exporter-base` limited to `>=0.202.0 <0.300.0`). The
  package now bundles `@langfuse/otel`, OpenTelemetry and Effect into `dist`
  and declares no runtime dependencies, so installs resolve no OpenTelemetry
  package.

## 0.5.2-mageyuki.4

Based on upstream `v0.5.2` (`24389efd13decfb72e103950526669addcb245e8`).

### Fixed

- In an OpenCode 2 server with several locations (directories or
  worktrees), the disposal of an idle location ended the open turns,
  generations and tools of sessions at the other locations and cleared the
  prompt version history and parent session links of every session. Turns
  were cut off early, evaluation tasks lost their `langfuse.release`, and
  child sessions that continued later became root traces. A disposal now
  ends and forgets only the sessions its plugin instance holds, and keeps
  their version history and parent links. A late hook from a location that
  a session moved away from is still traced but no longer takes the session
  from the instance that holds it; run events of an instance while another
  instance holds the session, and hooks and run events after a disposal,
  are ignored.

### Changed

- With `promptVersions`, a window that has no value determined inside it or
  before it (for example a session first seen after a restart) is stamped
  `agentsMdStatus=unavailable` instead of getting no prompt version
  attributes. This includes spans of a new session before its first
  generation and turns without a determined generation; no release is
  written for them, as before. A reset of the plugin's whole state makes the
  windows that start before it `unavailable`.
- Dependency ranges are the same as `0.5.2-mageyuki.3`.

## 0.5.2-mageyuki.3

Based on upstream `v0.5.2` (`24389efd13decfb72e103950526669addcb245e8`).

### Fixed

- A fresh `npm install` of `0.5.2-mageyuki.1` or `.2` resolved
  `@langfuse/otel@5.14.0`, whose peer range `>=0.202.0 <1.0.0` admits
  `@opentelemetry/exporter-trace-otlp-http@0.300.0` and
  `@opentelemetry/otlp-exporter-base@0.300.0` (OpenTelemetry JS 3.x, which
  needs `@opentelemetry/api >=1.10.0 <1.11.0`). The plugin keeps
  `@opentelemetry/api` at 1.9.x with the 2.x SDK packages, so loading failed
  with `SyntaxError: ... '@opentelemetry/api' does not provide an export named
'SeverityNumber'`. The package now declares both exporter packages as direct
  dependencies with the range `>=0.202.0 <0.300.0` (still inside the
  `@langfuse/otel` peer range), so installs resolve the OpenTelemetry 2.x
  compatible line (`0.221.0` in the lockfile). No source change.
- `0.5.2-mageyuki.2` is deprecated for this reason; use
  `0.5.2-mageyuki.3` or later.

## 0.5.2-mageyuki.2

Based on upstream `v0.5.2` (`24389efd13decfb72e103950526669addcb245e8`).

### Added

- Opt-in prompt version attribution for OpenCode 2 through the
  `promptVersions` plugin option. Generations, turns and every other span of
  the same session get the `AGENTS.md` version that was actually loaded
  (`langfuse.release`, for example `policy/AGENTS@51`) and the agent prompt
  version (`langfuse.version`, for example `agents/reviewer@12`), plus status
  metadata. See [Prompt Versions](./README.md#prompt-versions).
- The instruction prompt (for example `policy/AGENTS`) is indexed from its
  newest 50 versions, without model/variant constraints, so it stays usable
  past 200 versions. Agent prompts keep the existing rules.

### Changed

- No new span processor: the existing app-root processor stamps the other
  spans of a session. Without `promptVersions` options the spans are the same
  as `0.5.2-mageyuki.1` apart from `langfuse.plugin.version`.

## 0.5.2-mageyuki.1

Based on upstream `v0.5.2` (`24389efd13decfb72e103950526669addcb245e8`).

### Added

- Opt-in prompt linking for OpenCode 2 through the `promptLinking` plugin
  option. A generation whose system part equals a Langfuse prompt version gets
  `langfuse.observation.prompt.name` and `langfuse.observation.prompt.version`,
  and judged generations get `promptLink` metadata. See
  [Prompt Linking](./README.md#prompt-linking).

### Changed

- Published as `@mageyuki/opencode-observability-plugin`. Without
  `promptLinking` options the spans are the same as upstream `v0.5.2` apart
  from `langfuse.plugin.version`.
