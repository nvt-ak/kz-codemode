---
version: 1
slug: "src-manager-page-ts"
primary_target: "src/manager-page.ts"
related_targets: []
---

# MCP Manager design system

## Approved direction

Operate mode · **Sổ đăng ký kết nối / Connection registry**. Human-approved brief supplied by Lead t22y. A local operator must identify the scope, configured connection, gateway verification state, and permission state without conflating them.

## Surface

`src/manager-page.ts` owns the local authenticated MCP Manager. A slate-blue shell anchors a compact all-scope inventory. Desktop pairs the registry with a persistent detail pane; at 760px and below the detail follows the inventory in document order. No external assets or fonts.

## Visual language

- System UI typography, 15px body, 30px desktop title, 19px section headings; mono only for JSON entry.
- Slate ink `#1c304b`, muted slate `#52647b`, shell `#233c5c`, action blue `#244f83`, pale working ground `#f3f6fa`, white editing surface.
- Rows use thin separators and explicit selected fill, not independent floating cards. Health and grants have separate written labels; color is supplementary.
- Small 4–5px control corners; 40px minimum buttons; visible blue focus ring. No decorative gradients, shadows, hero graphics, or animations.

## Interaction contracts

Scope is repeated in inventory rows, detail, and confirmation. User-provided names and upstream tool names render only as text. Saved URLs, commands, headers, environment, and OAuth secrets are never filled into browser forms. Blank edit fields preserve saved values. JSON objects explicitly replace header/environment maps. Preview names affected fields without echoing secrets. Confirmation states the affected-scope restart and restoration behavior. Permission review remains separate from connection activation; new connections gain no grants.

Gateway verification describes the managed gateway, not a promise of per-upstream connectivity. Offline configured rows remain visible. Narrow layouts preserve native controls and document order; reduced-motion preferences suppress transitions.
