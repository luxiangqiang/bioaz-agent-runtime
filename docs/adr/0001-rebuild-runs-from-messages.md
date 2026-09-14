# Rebuild each Run from persisted Messages

Status: Accepted

## Context

A persistent LangGraph checkpointer would create a second durable conversation state and another multi-user isolation boundary.

## Decision

Runtime reconstructs each Deep Agent invocation from the current User's recent Runtime Message rows. It does not use a persistent LangGraph checkpoint or long-term store in the MVP.

## Consequences

PostgreSQL remains the only durable conversation authority. Browser disconnection does not cancel accepted Runs. On restart, all previous queued/running Runs are marked failed with RUNTIME_INTERRUPTED rather than resumed; saved drafts and events remain readable, and long histories will later need an explicit summarization policy.

See [background execution ADR](../../../bioaz-agent-web/docs/adr/0008-background-run-execution.md) for scheduling, replay, and restart boundaries.
