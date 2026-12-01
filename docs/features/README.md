# Feature Designs

This directory contains design documents for potential future features of the Embodied ChatGPT Assistant.

## Status Legend

| Status | Meaning |
|--------|---------|
| **Design Draft** | Initial brainstorm, not yet reviewed |
| **Under Review** | Being discussed for implementation |
| **Approved** | Ready for implementation |
| **In Progress** | Currently being built |
| **Shipped** | Available in the app |

## Feature Index

| # | Feature | Priority | Status | Description |
|---|---------|----------|--------|-------------|
| 01 | [Plugin/Tool System](./01-plugin-tool-system.md) | High | Draft | External tool integration with Home Assistant MCP |
| 02 | [Custom Voice Personas](./02-custom-voice-personas.md) | Medium | Draft | Multiple personalities with unique voices and memories |
| 03 | [Scheduled Actions](./03-scheduled-actions.md) | Medium | Draft | Reminders, routines, and time-based triggers |
| 04 | [Activity, diagnostics and live observation](./04-activity-diagnostics.md) | High | In Progress | One store and screen for activities, traces and logs across the app and services, with a read-only agent tap |
| — | [Diagnostics for agents](./diagnostics-for-agents.md) | High | Shipped | How an agent reads the central logs: tap, token, MCP adapter, queries, raw files |
| — | [Talking to the avatars as an agent](./talking-to-avatars-for-agents.md) | High | Shipped | How an agent says a line to the avatars as if Kevin typed it, and reads the replies |
| — | [Quick decisions](./quick-decisions.md) | High | Shipped | Fast typed judgements from a small local model (Laya): routing, triage, gating |
| — | [Models and servers](./models-and-servers.md) | High | Shipped | One pop-up for every model job: server, model, backups and keys |
| — | [Stations](./stations.md) | Medium | In Progress | Tools that live at an object in a 3D room; the avatar walks there while the tool runs |
| — | [Sit lab](./sit-lab.md) | Low | In Progress | Dev-only harness comparing sit-pose correction methods (`experiments/sit-lab`) |
| — | [Reading](./reading.md) | Medium | In Progress | A character reads on its own at a station, on its own model, and keeps notes |
| — | [Agent time](./agent-time.md) | High | In Progress | Agents plan their own time: reminders, watches, goals, their own flows and sleep, run by Temporal |
| — | [Places](./places.md) | High | In Progress | Every screen is a place; avatars walk out of one and into another (`{room:}`), and can be called back |
| — | [Terminal](./terminal.md) | Medium | In Progress | A virtual bash (Mirage) for the avatars: their own files, read-only parts of the repo, deletes approved on the card |

## Feature Dependencies

```
┌─────────────────────────────────────────────────────────┐
│                                                         │
│   Plugin/Tool System (01)                               │
│          │                                              │
│          │ enables                                      │
│          ▼                                              │
│   Scheduled Actions (03) ──► tool triggers at times    │
│          │                                              │
│          │ can use                                      │
│          ▼                                              │
│   Custom Personas (02) ──► persona-specific schedules  │
│                                                         │
└─────────────────────────────────────────────────────────┘
```

## Suggested Implementation Order

1. **Plugin/Tool System** - Foundation for external integrations
2. **Scheduled Actions** - Depends on tool system for automation
3. **Custom Personas** - Enhances UX, can bind scheduled actions

## Contributing

When adding a new feature design:

1. Create a new numbered markdown file (e.g., `04-feature-name.md`)
2. Use the existing templates as a guide
3. Include: Overview, Goals, Data Model, Architecture, UI, Phases
4. Update this README's index table
5. Consider dependencies on other features
