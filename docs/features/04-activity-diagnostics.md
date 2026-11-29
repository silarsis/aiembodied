# Activity, diagnostics and live observation

Status: In Progress. Delivery steps 1 and 2 and the local agent tap are built; see [What is built](#what-is-built).

## Overview

Provide one **Activity & Diagnostics** screen for following the agents, inspecting an individual activity,
searching logs and controlling recording detail. Give authorised agents a read-only observation API over the
same records, so they can watch a running instance without scraping the screen or following unrelated files.

The foundation is shared structured context and reliable query/stream semantics. A central viewer alone cannot
reconstruct relationships that were never recorded. Preserve the useful existing logging, Switchboard journal
and workflow instrumentation, and connect them through explicit activity and trace identifiers.

The first useful milestone is: select an Echo activity, see its trigger and outcome, and open every available
related log in one place. Missing sources and incomplete traces must be visible.

## What is built

As of 2026-11-29. The design below is the target; this section says what runs now.

- **Store and query** (`app/main/src/diagnostics/`): `DiagnosticsService` keeps `<userData>/diagnostics/diagnostics.db`
  (SQLite, WAL) in a worker thread (`diagnostic-store-worker.ts`). It does `query`, `snapshot`, `trace`, `watch`
  (long poll with cursors, gaps and resets), `health`, capture policy and a five-minute detailed capture. Records are
  normalised and redacted in `diagnostic-record.ts` before they are queued. `DiagnosticsRuntime` (`runtime.ts`) owns
  it all for one main process and is built once main holds the single-instance lock.
- **App sources**: every Winston record (the logger's `data` event), OpenTelemetry spans (`tracing.ts`, exported to the
  same logger), and preload/renderer messages through `diagnostics:preload-log`, which now has one owner
  (`preload-log.ts`), registered by main.ts before any window loads.
- **Python services**: `services/diagnostics` (`aiembodied-diagnostics`) adds a redacted JSONL spool and W3C trace
  context to coder, memory, motion, speech, switchboard and workflows. `SpoolCollector` follows
  `<AIEMBODIED_DIAGNOSTICS_SPOOL_DIR>/<service>/diagnostics.jsonl` and its rotations as source `service:<name>`,
  committing a file-identity and offset checkpoint with each batch. A checkpointed file that rotated away is a
  coverage gap; unreadable lines count as rejected. `pnpm dev:run` sets the spool directory to
  `.dev-home/diagnostics/spool`; without it main logs that service records are not collected.
- **Switchboard journal**: `SwitchboardSource` pages `GET /v1/events` after its checkpoint (the last stored event id)
  into source `switchboard`, metadata only (type, producer, addresses, transaction and its state, avatar and workflow
  ids; never the payload). A new store starts a day back. Pruned journal history is not yet detected as a gap.
- **Traces**: voice turns (`voice.turn`) and agent acts (`agent.act`) are spans with activity start and finish records.
  Workflow activity attempts are spans in the workflows service; `run_act` sends the trace and the workflow run,
  activity and attempt in the act payload's `traceContext`, and the app act handler continues that trace. Speech and
  memory-engine requests carry `traceparent`. A failed act is logged at `warn`; `busy` stays `info` with its outcome.
- **Screen**: `ActivityDiagnosticsPanel` (Activity, Logs, Recording, with trace view, export and observer
  credentials) sits at the end of the Status and diagnostics pop-up on bija. Satellites do not show it: the
  `diagnostics:*` channels are `unavailable` there.
- **Agent tap**: `ObserverAccess` serves `/v1/diagnostics/{capabilities,snapshot,query,trace,watch,health}` on the
  room hub listener, loopback only, behind bearer credentials (hashes in the key store) that the Recording
  section creates and revokes; the tap is off until enabled there. A credential reads every source, or is scoped to
  one avatar or one source. While the tap is on the hub listens on loopback even with no room paired. `app/main/scripts/diagnostics-mcp.mjs` is the
  MCP/stdio adapter (`AIEMBODIED_DIAGNOSTICS_TOKEN`, optional `AIEMBODIED_DIAGNOSTICS_URL`). How to use it as an agent:
  [Reading diagnostics as an agent](./diagnostics-for-agents.md).

Not built yet: satellite collection and forwarding, Switchboard prune-gap detection, external-server and job-output
adapters, per-producer acknowledgement of capture changes, and remote (non-loopback) observation.

## Goals and boundaries

- One interface for live activity, historical investigation, traces, logs and recording controls.
- Follow an agent across conversation, autonomous work, model requests, memory, tools, approvals and rooms.
- Separate what a viewer displays from what producers record.
- Allow both the UI and authorised observing agents to query, subscribe, reconnect and inspect details.
- Keep collection local-first, bounded and independent of the success of the work being observed.
- Preserve useful records across reconnects and application restarts, within explicit retention limits.
- Identify the originating machine, process, agent and room; support satellites without mixing identities.
- Reuse existing libraries and services; avoid requiring a new observability stack to run the app.

This feature does not execute tools, approve actions, control an avatar, or make an observer an administrator.
It does not replace Temporal execution history, the Switchboard command/event bus, conversation memory or
domain state. It records observable decisions, actions and outcomes; hidden model reasoning is not a requirement.
Screen/audio recording and remote model-server internals are outside the initial scope.

## Current system and review findings

These are source-level findings, not results of a live load or failure test.

| Area | Existing implementation | Limit for this design |
|---|---|---|
| Electron main | [Winston logger](../../app/main/src/logging/logger.ts), JSON files and console; ordinary files rotate at 20 MB with 14-day retention; exception/rejection files have 30-day retention | One default logger level selected at startup; component and activity context varies by caller |
| Renderer/preload | [Electron diagnostics](../../app/main/src/logging/app-diagnostics.ts) captures console messages when diagnostics are enabled; [preload](../../app/main/src/preload.ts) also forwards messages through IPC | Startup switches govern console capture; object context can be reduced to text |
| Python services | Standard Python logging in speech, motion, memory, coder and Switchboard; [launcher](../../scripts/local-services.mjs) redirects stdout/stderr to `.dev-home/logs/<service>.log` and `.err.log` | Different formatting and controls; no rotation in the launcher's redirection path |
| Agent events | [Switchboard](../../services/switchboard/README.md) journals events in SQLite, tracks transactions, queries history and streams/replays events; default retention is 30 days | Rich domain events, but not a complete diagnostic trace or common log store |
| Workflows | [Workflow logging](../../services/workflows/src/aiembodied_workflows/logs.py) supplies workflow labels and its own rotating file; [interceptor](../../services/workflows/src/aiembodied_workflows/interceptors.py) logs activity start/finish and duration | Execution identity and timing are not consistently joined to downstream app/service records |
| Motion | [Main sink](../../app/main/src/logging/motion-trace.ts) and [renderer producer](../../app/renderer/src/rooms/motion-trace.ts) batch JSONL records; UI checkbox and environment override | Separate schema, controls and files; specialised high-volume data |
| Metrics | [Prometheus collector](../../app/main/src/metrics/prometheus-collector.ts) exposes process metrics and three voice latency histograms | Useful aggregates, without an individual activity's causal history |
| UI | [Status panel](../../app/renderer/src/App.tsx), [Switchboard view](../../app/renderer/src/status/switchboard-status.tsx), workflow status and Temporal UI link | Status snapshots distributed across panels; Switchboard view shows at most ten transactions and ten decisions |
| Other jobs/devices | Blender/face job logs, wake-word training logs, external model-server output and satellite-local diagnostics | Require source adapters; not all sources can supply structured traces |

### Gaps to address

1. **Context stops at process and feature boundaries.** [Workflow acts](../../services/workflows/src/aiembodied_workflows/acts.py)
   carry `workflowId` in a payload, but the [app act handler](../../app/main/src/agent-time/act-handler.ts) does not
   retain it in its execution request. Its completion log includes `txn`, while the avatar, operation and duration
   are embedded in prose. Workflow journal events have workflow/avatar IDs but no transaction relationship. Voice
   turns use `requestId`. No project-wide trace/span propagation was found.
2. **Duplicate preload logging.** `main.ts` registers an early `diagnostics:preload-log` listener, then
   [diagnostics IPC](../../app/main/src/diagnostics/ipc.ts) registers another listener on the same channel. Both
   write to the same logger; enabled console capture can add another copy. Preserve early coverage with one owner.
3. **Severity does not reliably identify problems.** The act handler logs successful and failed acts at `info`.
   Outcome needs a structured field, with severity chosen deliberately: expected busy/cancelled outcomes are not
   necessarily errors, but execution failures must appear in the Problems view.
4. **Loss is incompletely reported.** The [Switchboard client](../../app/main/src/switchboard/client.ts) uses an
   in-memory queue, default 1,000 events, and drops oldest entries under pressure. Motion tracing silently drops
   overflow and swallows write failures. A logger directory-creation failure is also swallowed. Non-blocking
   diagnostics must expose failure and loss rather than implying complete history.
5. **Recording controls are scattered.** Environment flags, startup log levels, renderer localStorage, workflow
   settings and per-service command-line arguments govern different paths. Ordinary renderer console collection
   depends on diagnostics being enabled. [Satellite classification](../../app/main/src/shared/satellite/channels.ts)
   keeps diagnostics, motion tracing and latency observation local to each machine.
6. **Centralisation needs a content policy.** The [Switchboard mirror](../../app/main/src/switchboard/mirror.ts)
   clips tool arguments/results but does not apply a general redaction policy. Central collection must not silently
   widen access to these payloads. A `private` audience label alone is not access enforcement.

The existing Switchboard observer stream is useful groundwork, but it is not the final agent tap: it covers only
bus events, has no authentication by default, and its socket protocol also supports publishing. Agent time now
uses `agent.act`/`agent.act.result` operationally, despite older architecture text describing the bus as mirror-only.
Diagnostic collection must not add load-dependent failure to that operational path.

## Proposed architecture

### Before and after

```text
Today
  main --------------------> Winston files/console
  renderer ----------------> console capture / preload IPC
  services ----------------> stdout/stderr files + service-specific files
  agent events ------------> Switchboard journal + small Status view
  workflows ---------------> workflow files + Temporal UI
  motion ------------------> motion-trace.jsonl

Proposed
  main / renderer / services / satellite collectors / external job output
                          |
                structured records + trace context
                          |
          diagnostics ingestion, validation, redaction, batching
                          |
                 local diagnostics SQLite store
                          |
           shared query / snapshot / trace / subscription API
                    /                         \
       Activity & Diagnostics UI       authorised read-only agent tap

  Switchboard journal ----> independent observation adapter ----> ingestion
  Prometheus metrics -----> health/metrics view (retain existing exporter)
```

### Ownership and boundaries

- Extend `app/main/src/diagnostics/` into the owner of collection, storage, queries, subscriptions, source health and
  recording policy. Keep the logger bootstrap and transports in `logging/`; the diagnostics owner attaches sinks
  through dependency injection. Neither module imports its caller or another feature's private state.
- Put pure record, query and bridge contracts in `app/main/src/shared/diagnostics/`. Keep Electron, Node, database
  and OpenTelemetry SDK dependencies out of shared code.
- Put the screen, filters and named subscription hooks in `app/renderer/src/diagnostics/`. The renderer reaches
  main only through the preload bridge. Main owns sensitive data and enforces filtering before delivering it.
- Register feature IPC through `diagnostics/ipc.ts`, using the existing `HandleIpc` pattern. Classify all new
  satellite channels and extend the hub allowlist only for explicitly scoped operations.
- Keep a separate `<userData>/diagnostics/diagnostics.db` with WAL. Diagnostic retention and write volume must
  not compete with the conversation-memory schema. Batch work off latency-sensitive paths; use a dedicated
  writer worker where needed to keep SQLite writes, indexing and pruning off Electron's main event loop.
- Keep Winston and standard Python logging. The common layer adds context, capture policy, redaction and
  delivery; it is not a collection of pass-through logger wrappers. Python services need one reusable logging
  support package with shared contract fixtures, rather than copied implementations.
- The Switchboard remains the authority for its journal/transactions; Temporal remains the execution authority.
  Diagnostics owns a disposable, retained observation index. Rebuilding it does not replay commands or actions.

The initial collector/query owner lives in main. No new always-on service or Grafana stack is required. Services
and satellites keep bounded local records while main is absent; main catches up when it starts. Consequently,
**the initial agent tap is unavailable while the main process is down**. A disconnected observer must report that,
not infer inactivity. Observing service-only operation during an app outage would require a separately hosted
collector/query service, which is a later deployment decision, not a promise of this initial design.

## Records, activities and traces

Use a versioned record envelope with a small indexed core and bounded structured attributes. Not every log has
an agent or trace; missing context remains absent rather than being guessed from nearby timestamps.

| Field group | Proposed contents |
|---|---|
| Identity | `schemaVersion`, stable `recordId`, `sourceId`, `sourceSequence`, `processInstanceId` |
| Origin | `nodeId`, app/profile identity, service, component, optional `avatarId` and `placeId` |
| Time | producer `occurredAt` in UTC; collector `receivedAt`; monotonic duration measured within its source |
| Meaning | `kind` (log, activity event, span event, source health), event name, severity, message, outcome |
| Correlation | optional `activityId`, `traceId`, `spanId`, `parentSpanId`, causal links |
| Existing references | optional request, Switchboard event/transaction, task, workflow, workflow run and activity-attempt IDs |
| Detail | bounded attributes and structured error name/message/stack; content classification; truncation marker |

`nodeId` is a stable registered identity, not just a display hostname. `processInstanceId` changes on process
restart, preventing sequence reuse. Retried delivery preserves `recordId`. Switchboard adapters preserve the
original event ID and use a stable identity so replay and a live copy cannot create duplicate records.

An **activity** is a user-meaningful unit: a conversation turn, a reading session, a reminder firing, or a flow run.
A **span** is a timed operation inside it. Keep activity identity separate from individual execution attempts and
from business transaction identity. Preserve links to the originating event and to child activities.

Example, illustrative rather than an existing complete trace:

```text
Echo: reminder fired
  workflow wake-up
  app act accepted
  wait for the speaking slot
  memory recall
  model request
    tool call
      wait for approval
      execute tool
    model continuation
  sentence synthesis
  renderer playback
  activity finished
```

Record accepted/queued, started, waiting and terminal states separately. A successful `say` act currently means
the speech was queued; it does not prove the renderer played it. A failed model attempt followed by a successful
fallback remains visible as a failed child attempt under a successful activity. Cancellation, timeout, expected
busy, failure and unknown/incomplete termination are distinct outcomes.

### Trace propagation

Use OpenTelemetry SDK trace context and W3C Trace Context rather than inventing a wire trace ID format. Adapt
SDK output to the local store; the stored envelope is an internal representation, not a claim to implement OTLP.
An external OTLP exporter/collector can be added when there is an actual backend requirement.

- Create a root at the earliest instrumented turn/trigger boundary and carry context across renderer IPC, room
  links, app-to-service HTTP and Switchboard envelopes. Mark partial coverage when a boundary is uninstrumented.
- Context follows each asynchronous execution, not a mutable global "current avatar". Shared model clients must
  retain the context of their individual callers. Validate supplied context and derive producer identity from
  the authenticated source, not arbitrary fields sent by a page or satellite.
- Preserve workflow ID, run ID, activity ID and attempt. Use Temporal-supported context/interceptor seams;
  instrumentation must respect workflow determinism and avoid duplicate emissions during history replay.
- Use short traces for each life decision or action. An agent's continuous life is a timeline of linked traces,
  not one span lasting weeks. Continue-as-new and retries keep causal links while distinguishing executions.
- Instrument model route selection, selected server/model, queueing, duration, fallback and token usage where
  the provider supplies it. Instrument memory, tools, approvals, pursuits, synthesis and playback explicitly.
- For external servers that cannot participate, record a client-side span and label their raw output separately.
  Do not claim complete server-side causality or infer it from timestamps alone.
- Use producer time for display and collector sequence for delivery. Clock skew between devices must not create
  negative durations; relative timing across unsynchronised machines is approximate.

**Trace parentage must not reuse Switchboard transaction parentage.** The
[ledger](../../services/switchboard/src/switchboard/ledger.py) cancels open child transactions when a parent closes.
Trace relationships are observational. For example, a coding task can outlive its initiating conversation and
should link back to that turn without acquiring cancellation semantics from the diagnostic relationship.

## Collection, storage and failure handling

1. Producers create bounded records with context and apply content policy before writing/exporting. They never
   wait for a remote observer. Renderer/frame/audio paths use small bounded queues and asynchronous batches.
2. Main attaches a structured sink to Winston and accepts validated renderer batches. Choose one canonical
   preload delivery path; console capture remains a fallback for uninstrumented output, not another copy of
   the same structured event. Essential renderer errors should not require verbose lifecycle diagnostics.
3. Owned Python services emit the shared JSON schema alongside readable console formatting as appropriate.
   Main ingests rotated files/spools with durable checkpoints. Existing plain logs use labelled adapters during
   migration, preserving multiline errors and flagging parsing failures instead of silently discarding them.
4. Switchboard observation is read-only. Persist its ingestion checkpoint with committed diagnostic records.
   If a source replay has been pruned, report an explicit coverage gap. Source publication losses before the
   journal cannot be recovered by replay; collect producer drop counters too.
5. Satellite collectors batch/spool locally and forward through the authenticated room connection with explicit
   ingestion scope. A device may submit only its own source identity. Acknowledgements follow durable commit;
   resend unacknowledged batches with the same record IDs. Browser-only buffering is best effort and cannot
   promise survival after its page is closed.
6. External process capture handles rotation, truncation, restarts and multiline output. Collect a service's
   structured file or its duplicate redirected output as the canonical source, rather than counting both.
7. The store assigns an opaque cursor backed by a database generation and monotonically increasing committed
   sequence. Queries use indexes for time, source, severity, agent, activity and trace; text search is bounded.
   A span's start/end updates are append-only records, with derived query projections.
8. Persist before notifying subscribers. A subscriber's acknowledgement never controls an agent's execution.
   Source ingestion and observer delivery have separate queues and budgets.

Show source health: connected/stale, last received record, last successful checkpoint, backlog, dropped/rejected
records, clock uncertainty, disk status and effective capture policy. "No matching events" differs from "source
unavailable". Source health and loss counters are machine-readable through the same API.

On disk-full/write failure, expose degraded collection through an independent in-memory health channel and
rate-limited stderr fallback; do not recursively log the logger's failure into itself. Bounded overflow favours
important lifecycle/error records over debug detail, but cannot guarantee preservation during an unlimited outage.
Record the affected source/range and count where known; never invent exact counts when loss is unmeasurable.

Proposed initial budgets, to be validated with representative traffic:

- Ordinary searchable records and activity/span summaries: 14 days, subject to a 1 GiB total store budget.
- Verbose motion/debug detail: 24 hours and at most 256 MiB within that budget; detailed capture expires after
  five minutes by default. Keep links to retained job artifacts where useful rather than embedding large files.
- Owned service/satellite spools: at most 100 MiB per source, with explicit eviction/loss reporting.
- Query page: at most 500 records; record payload: at most 64 KiB after encoding; slow-reader buffers are bounded.

Prune in batches and account for the WAL and disk headroom. Enforce byte budgets as well as age. Prefer pruning
complete old activities where practical, but hard limits win; retained fragments must be marked incomplete.
Historical raw files are not automatically promised unlimited import. A bounded import can label its coverage.

## Activity & Diagnostics screen

| View | Behaviour |
|---|---|
| Activity | Live agent timeline with triggers, decisions, waiting states, tools and outcomes; select an activity to inspect it |
| Trace | Expand timed steps, retries and related activities; jump to associated logs; show incomplete coverage and source health |
| Logs | Search and combine severity, outcome, component, agent, machine, room, time and trace filters; pause auto-follow without stopping recording |
| Recording | Capture levels, temporary detailed sessions, effective settings, retention/storage use, source health and export |

Saved views include Echo, Problems, Voice and Background activity. Problems combines execution outcomes and log
severity, so a failure is not hidden merely because an older producer labelled it `info`. Filters are composable;
display preferences belong to the viewer, not to the global collector.

Recording settings belong to the application configuration, with per-component overrides and optional agent or
source scope. A recording policy change is versioned and acknowledged by each capable producer. Show requested
and effective levels, unsupported controls and disconnected producers. Environment overrides are displayed with
their origin, not silently overridden by a checkbox. Services without runtime configuration say "restart required".
An observer cannot increase capture detail by asking for a broader filter.

Export a selected time window/activity with records, schema version, source coverage, capture settings and gap
metadata. Apply the same redaction and access rules as live queries. Recording off never means deleting domain
events required by Switchboard workflows or suppressing operational actions.

## The agent observation tap

### Shared read-only interface

Design the internal read interface with the first UI increment; it must not depend on React or screen state.
The names below describe proposed operations, not endpoints or tools already implemented.

| Operation | Input | Result |
|---|---|---|
| `capabilities` | Observer identity/scope | Schema/protocol version, supported filters, limits and permitted detail |
| `snapshot` | Filters | Current projected activities, source health, coverage and a committed watermark cursor |
| `query` | Filters, time range/cursor, limit | Bounded history, continuation cursor and coverage/gap metadata |
| `trace` | Trace or activity ID, bounded detail/cursor | Spans, causal links, related records and completeness information |
| `subscribe` | Filters, cursor | Record batches, progress/heartbeat frames, source changes and explicit gaps |

Filters cover record/event kind, minimum severity, outcome, component/service, avatar, place, node, process
instance, activity/trace and existing workflow/task references. Server-side limits apply to all operations.
Queries and exports are scoped too; withholding a live event while exposing it through trace lookup is not safe.

An observing agent can ask "watch Echo's failed or slow activities" and inspect a trace when one arrives.
Where latency thresholds cannot be filtered initially, advertise that in capabilities and let a bounded client
filter numeric durations. Avoid a model call per log line: consume structured batches and investigate meaningful
transitions. A model-backed interpretation remains an observer's responsibility, not work done in the collector.

### Snapshot, replay and live handoff

1. Authenticate, resolve scopes and obtain capabilities. The server enforces access before applying filters.
2. Obtain a consistent snapshot of the retained projection at committed watermark `H`.
3. Subscribe strictly after `H`. Replay committed matching records after that point, then continue live, using
   one ordered stream without a query/subscribe race. Apply the same handoff rule inside the UI.
4. Return each batch with stable record IDs and the cursor through which the server scanned. Progress frames can
   advance across nonmatching records; a quiet filter must not accumulate an unbounded replay backlog.
5. After processing a batch, the observer stores its cursor. Reconnect from that cursor with at-least-once
   delivery; consumers deduplicate by record ID. Do not promise exactly-once processing by an external agent.
6. A cursor from another store generation, outside retention, or beyond available coverage produces an explicit
   gap/reset response. The client obtains a new snapshot and reports the missing interval. Changing filters also
   requires a new snapshot/replay choice; an old cursor does not recover previously excluded history.

The snapshot is a view of collected evidence, not an atomic snapshot of every running process. Include its
coverage and source freshness. A process disappearing leaves open work interrupted/unknown until reconciled;
absence of a completion event must not be interpreted as success or definitive cancellation.

Use heartbeat/progress frames even when nothing matches, initially every five seconds. A stalled/slow subscriber
gets a bounded backlog followed by an explicit backpressure disconnect and resume cursor; it never stalls the
producer or other subscribers. Shutdown/restart and source-disconnected are distinguishable from an idle agent.
Unknown record kinds can be skipped while still advancing the cursor; incompatible protocol versions fail clearly.

### Transport and access

The UI uses the preload bridge. A future local agent adapter exposes bounded query/trace/snapshot calls and a
bounded `watch` (long-poll) operation through MCP/stdio, suitable for agents whose tools cannot hold an endless
subscription. The adapter uses the same subscription service and returns a cursor and timeout/health status on
every call. A native client can use a persistent stream. No observer needs direct access to the database files.

For an external process to reach main, add a narrowly scoped, authenticated local observation transport when
the adapter is implemented. Prefer attaching observation routes to the existing hub HTTP/WebSocket server
without routing through generic room `call` operations. Support loopback access initially; remote access requires
explicit enablement and the existing Tailscale peer checks plus observer authentication. If the hub is disabled,
report the tap unavailable rather than silently opening an unauthenticated fallback port.

Observer credentials are distinct from satellite device tokens. Store credential material in the key store,
authenticate every connection, support revocation, and scope reads by agent/place/source and permitted content.
Pairing a room does not grant access to all household diagnostics. Observation credentials cannot publish events,
ingest records, change recording settings, read secrets, invoke arbitrary IPC, approve tools or control devices.
Do not expose the Switchboard's unauthenticated observe/publish socket as this API.

The desktop recording UI uses a separate authorised control interface. Collection credentials may only ingest
their own sources. A future external diagnostic agent that needs temporary capture changes requires a separate
explicit control capability; read access alone is insufficient.

### Prevent feedback and unsafe interpretation

Treat messages, tool results and imported logs as untrusted data. They can contain text that looks like
instructions; an observer should inspect it as evidence, never treat it as permission to run commands or reveal
secrets. Redact credentials before local persistence and again at the delivery boundary where necessary.

Default collection includes metadata, outcomes and bounded summaries. Full prompts, transcripts, tool arguments
and results require an explicit content-capture policy and access scope. Redact known credential fields and
headers, avoid secrets in trace baggage, and limit propagation to trusted internal services. Truncation alone
does not protect sensitive values. Historical source files can contain older content; normalisation must redact
them too, and this does not retroactively erase the source originals.

Tag observer-related work with its observer identity and causal origin. Suppress routine tap-read/access traffic
from that observer's default feed and aggregate it separately, so watching does not create an endless stream of
"observer read a log". Do not publish diagnostic telemetry into agent inboxes. Any later automation that reacts
to observations belongs in agent time, with explicit triggers, deduplication, rate limits and the normal action
approval rules. No automatic agent watcher is created by this design.

## Delivery plan

### 1. Useful viewer and shared observation contract

- Define the versioned envelope, capture/content rules, query cursors and snapshot/subscription semantics.
- Build the separate local store and query service with bounded retention and visible collection health.
- Ingest structured app logs and Switchboard history/live events; provide activity/log views and agent filters.
- Fix duplicate preload delivery, misleading act severity and silent collection failure reporting.
- Include the read-only interface and an in-process subscriber in verification. The external MCP/network tap
  need not ship yet, but the UI must already exercise the same core contract.
- Label inferred/partial legacy activity associations; do not fabricate full traces during import.

Acceptance: select an Echo activity, inspect available events/logs, pause/resume following, restart and retrieve
retained history. Disabled or unavailable sources and retained-history gaps are visible.

### 2. Complete traces for representative activities

- Instrument one voice turn and one autonomous life/flow activity across renderer, main and owned services.
- Propagate trace context, workflow/run/attempt IDs, tool-call IDs and links to approvals/pursuits.
- Capture queueing, model fallback, memory, synthesis and playback; expose the trace view.
- Standardise the Python producers participating in these paths and verify redaction before persistence.

Acceptance: concurrent Echo/Sage work stays separate; retries, tool approval waits and interrupted playback are
represented honestly. A queued speech act is distinguishable from completed playback. Trace parentage never
changes Switchboard transaction state or the underlying action's behaviour.

### 3. Project-wide collection and external agent tap

- Migrate remaining owned services; add satellite and external-server/job-output adapters with replay/checkpoints.
- Unify capture controls and effective-setting acknowledgements; apply store/spool budgets and export policy.
- Implement the scoped local transport and MCP/stdio adapter over the established read interface.
- Add remote observation only with explicit scoped authentication and peer checks.

Acceptance: an external agent watches a live instance, investigates a selected trace, reconnects after a break
and identifies an expired cursor or missing source. Its credential is rejected for every mutation operation.
Closing the UI does not stop collection or observation while main remains running.

## Verification and rollout

Test behaviour through public ingestion/query/subscription interfaces. The implementation should include:

- Consistent snapshot/live handoff during concurrent writes, filtered cursor progress and duplicate replay.
- Cursor expiry, database reset, source restart, clock skew, late/out-of-order arrival and missing span endings.
- Storage write failure, spool overflow, file rotation/truncation, malformed records and slow subscribers.
- Two simultaneous agents sharing a model client, nested tools, fallback, approvals, cancellation and retries.
- Temporal replay/continue-as-new without duplicate diagnostics or changes to workflow behaviour.
- Scope enforcement for history, traces, subscriptions and exports; credential revocation; identity spoofing.
- Redaction in nested attributes, exception text and imported logs; explicit truncation and payload-size limits.
- Observer self-traffic suppression and isolation between a slow observer and normal voice/motion operation.
- One preload record per emission, renderer errors with verbose diagnostics off, and correct Problems filtering.
- Satellite channel classification/allowlist checks, offline replay and page-only buffering limitations.

Measure baseline versus enabled collection during voice turns, motion playback and a burst of service logs.
Record CPU/memory, write throughput, queue growth, ingest-to-view latency and impact on voice latency. Proposed
initial target: routine live batches appear within one second on bija, with no synchronous filesystem/network
work in the frame/audio path and bounded resource use under a stalled collector. Set quantitative regression
thresholds from the measured baseline before broad rollout.

Keep existing local logging available during migration. Switch sources to their canonical structured path one
at a time, with coverage shown in the UI. Rollback disables the diagnostics sink/adapter without disabling domain
events or agent execution. Run the repository's relevant TypeScript/Python checks and feature tests for each
implementation increment; this document itself changes no runtime behaviour.

## Decisions and remaining questions

Proposed decisions in this draft:

- One read model serves humans and authorised agent observers.
- Main owns the first local collector/store; separate service hosting is deferred until observation during main
  downtime is a requirement.
- Use standard trace context, retaining the existing logging libraries and operational event systems.
- Separate display filters, recording controls, collection credentials and observation credentials.
- Keep trace links independent of transaction ownership and execution control.
- Make partial coverage, record loss, capture policy and source freshness part of the public observation contract.

Resolve during implementation: final schema/API names, the minimal reusable Python package location, writer-worker
mechanism, measured storage budgets, rollout of dynamic controls to each service, and the exact local adapter
transport. Validate the Temporal SDK integration before selecting interceptors. These choices must not weaken
the read-only, bounded-delivery or replay guarantees above.

## References

- [Project architecture](../architecture.md), [agent time](agent-time.md), [room link protocol](room-link-protocol.md).
- [Switchboard API](../../services/switchboard/API.md) and [workflows service](../../services/workflows/README.md).
- [OpenTelemetry context propagation](https://opentelemetry.io/docs/concepts/context-propagation/): standard context
  crossing process boundaries and correlation between traces and logs.
- [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/): an optional later collection/export component;
  it does not itself supply this project's activity UI, durable query store or observer permissions.
