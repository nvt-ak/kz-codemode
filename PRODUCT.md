# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Local kz-codemode operators managing which MCP upstreams their gateway connects to and which tools clients may call.

## Product Purpose

The browser-based MCP Manager lets operators find every configured MCP across managed scopes, inspect its current state, maintain connections, and grant or revoke exact tool permissions.

## Operating Context

Operators launch the local browser manager from the CLI. The administrative session is separate from the MCP endpoint. Configuration and changes belong to a managed scope; an identical MCP name in another scope does not refer to the same connection.

## Capabilities and Constraints

- The inventory includes configured upstreams even if paused or unreachable. Connection health and permission state are distinct.
- Existing exact tool allowlists and the ability to pause and resume without losing selected grants remain available.
- Adding, editing, or removing a connection requires preview and explicit confirmation before restarting only the affected gateway. Verify the candidate and restore the prior configuration if activation fails.
- New connections do not implicitly grant tools. Do not expose saved credentials in the browser.

## Product Principles

- Make scope and target unambiguous before a change.
- Show configured state separately from verified running state.
- Make disruption and its recovery clear before committing a change.
