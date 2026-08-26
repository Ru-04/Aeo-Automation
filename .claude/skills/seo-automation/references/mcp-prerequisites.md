# Playwright MCP Prerequisites

This skill does not install or host Playwright MCP. The browser engine must already be connected to Claude Code before production execution.

## Required machine setup

1. Node.js/npm is installed and usable by the machine running Claude Code.
2. Microsoft Playwright MCP is registered as an MCP server in Claude Code.
3. Browser execution is headed/visible.
4. The operator has manually signed in to every AI platform used by the approved rows.
5. If Screencast is in scope, the operator is signed in and the approved destination folder/privacy setting is available.
6. Python plus `requirements.txt` dependencies are available when reading/writing `.xlsx` or `.xlsm` files.

## Browser-session choice

Choose exactly one browser mode and record it in preflight.

### Existing Chrome via Playwright MCP browser-extension mode

Use this when the workflow should reuse the operator's normal existing Chrome tabs, logins, and installed extensions. This is the preferred mode when the run depends on an already-installed Awesome Screenshot extension. The operator authorizes the Playwright MCP browser extension to the intended Chrome session/tabs.

Do not simultaneously assume a custom MCP `user-data-dir` controls this existing-browser session. Treat extension-connected Chrome and MCP-launched persistent-profile Chrome as separate operating modes.

### Dedicated persistent MCP browser profile

Use a dedicated persistent profile/user-data-dir when a separate automation browser is preferred. Logins must be completed manually in that profile before the run. If Awesome Screenshot is required, it must exist and work in that exact profile; do not assume extensions from the operator's normal Chrome profile are present.

## Awesome Screenshot prerequisite

Installing Awesome Screenshot is not enough by itself. Before production:

- confirm the extension exists in the exact controlled Chrome session/profile;
- configure the desired full-page/entire-page capture behavior;
- verify during readiness/pilot that the capture action can actually be invoked while Playwright is controlling the session;
- if Chrome toolbar/extension UI is not automation-accessible, use Playwright MCP's own full-page screenshot or mark manual capture as required rather than pretending the extension was used.

## Responsibility boundary

Claude is the orchestrator. Playwright MCP is the browser actor. Claude decides which row/platform/task comes next and interprets deterministic script outputs; Playwright opens AI sites, starts fresh chats, types prompts, opens source panels, captures evidence, navigates to Screencast, uploads files, and reads browser-visible share URLs.

The separate standalone/remote high-volume Playwright application described in `execution-modes.md` is not included in this ZIP. Build that only when the workflow must run outside a local Claude Code session or be shared as a hosted Remote MCP/service.
