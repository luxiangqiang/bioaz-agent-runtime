# Rebuild each Run from persisted Messages

Status: Accepted

## Context

A persistent LangGraph checkpointer would create a second durable conversation state and another multi-user isolation boundary.

## Decision

Runtime reconstructs each Deep Agent invocation from the current User's recent Runtime Message rows. It does not use a persistent LangGraph checkpoint or long-term store in the MVP.

## Consequences

PostgreSQL remains the only durable conversation authority. In-progress Runs are cancelled rather than resumed after process failure, and long histories will later need an explicit summarization policy.
