# Python service diagnostics

The development launcher sets `AIEMBODIED_DIAGNOSTICS_SPOOL_DIR` for the owned Python services. Each service adds
a local structured source alongside its existing readable logs. For a standalone service, set the same environment
variable to a directory the collector can read. The PowerShell start scripts install this shared package in the
service's environment. For a manual setup, install `../diagnostics` alongside the service package.

The recorder writes `<spool>/<service>/diagnostics.jsonl` and keeps up to four rotated files. Each file is capped at
20 MiB. A bounded writer queue keeps SQLite and observer availability out of service requests. A successful service
request does not imply that its diagnostic record was written. Spool write and overflow losses appear as
`spool.loss` records when the writer can resume.

Records use schema v1 with a per-process ID and source sequence. Records omit request bodies and HTTP headers.
Application logging can supply a safe structured summary in `diagnostic_message` where the readable line contains
content. Known credentials and content fields are removed before spooling. The collector also applies its own
redaction and retention policy.

HTTP traces use W3C Trace Context on loopback and forward only correlation IDs across owned service boundaries.
The workflows service uses Temporal's propagation-only OpenTelemetry plugin. Its worker emits one short span when
an activity attempt executes and tags the workflow, run, activity and attempt. The worker does not export spans
while replaying workflow history. An autonomous activity sends that context with its Switchboard act.

Install the package with test dependencies from this directory with `pip install -e ".[test]"`. Run
`python -m pytest` to exercise concurrent HTTP correlation, redaction, rotation and fail-open handling.
