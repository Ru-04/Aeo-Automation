# Execution Modes

## Purpose

Distinguish the Claude-orchestrated, MCP-driven workflow from a future standalone Playwright application. Both ultimately use Playwright to drive a browser; the difference is who is in the loop and whether a human can see and intervene in the session.

## Mode A: Claude skill with Playwright MCP

Use for the first supervised implementation, and for ongoing runs at moderate volume.

Runtime flow:

1. Claude reads the workbook in its file environment.
2. Claude calls the Playwright MCP server's tools (navigate, accessibility-tree/snapshot read, click, type, screenshot, tab management) to operate a dedicated **headed** Chrome/Chromium profile, launched with a **persistent user-data-dir** so it opens already signed in to ChatGPT, Gemini, Perplexity, Google Sheets, and Screencast.
3. The skill provides exact rules, gates, and classifications; Claude decides what to submit and when, and reads back what the MCP tools return.
4. Workbook scripts inspect files, classify URLs, and create an updated workbook copy.

Because the browser window is visible and the profile is already authenticated, a human can watch the run and step in for a login prompt, OTP, or CAPTCHA exactly as in the original Claude-in-Chrome flow — the MCP server is just the mechanism driving the same visible session instead of the Claude in Chrome extension.

Advantages:

- works inside a normal Claude Code / VS Code session once the MCP server is registered;
- reuses one long-lived, already-signed-in browser profile across runs;
- supports supervised approval and manual handling of security challenges, same as before;
- deterministic element location and DOM/accessibility-tree reads (Playwright's actual strength) instead of pixel-based computer-control.

Limitations:

- still bounded by the conversation's tool-call budget for very long batches — checkpoint and resume between windows;
- consumer-platform session/usage limits can still interrupt a batch;
- Google Sheets browser writes are still less deterministic than API cell updates;
- requires the MCP server to be installed and registered before the session starts (see the project README/MCP setup notes) — it is not available by default the way Claude in Chrome is.

## Mode B: Standalone local Playwright runner

Build only after the MCP-driven pilot demonstrates a scale or repeatability need that no longer benefits from a human/Claude in the loop per row.

Runtime flow:

1. A local Node.js application reads the workbook or Google Sheets API — no Claude session involved.
2. Playwright launches a dedicated local Chrome/Chromium profile directly (no MCP layer).
3. One platform adapter per site opens a fresh conversation, submits the exact prompt, waits for completion, extracts links, and captures screenshots.
4. The runner uploads evidence through a Screencast adapter.
5. It writes cell-level results through the Google Sheets API or a workbook library.
6. A manifest stores state so retries resume at the failed stage.

Required adapters:

```text
Workbook/Sheets reader
  -> row dispatcher
  -> ChatGPT | Gemini | Perplexity adapter
  -> citation classifier
  -> screenshot capture
  -> Screencast adapter
  -> workbook/Sheets writer
  -> checkpoint manifest
```

Do not embed this standalone runner inside Version 1's Claude session, and do not claim it is supervised in the same way Mode A is — it runs unattended, so it must not be used on rows/platforms where a login, OTP, or CAPTCHA is possible.

## Selection rule

- 1–10 executions, or anything where a human should watch the run: use Mode A (Playwright MCP).
- Repeated or large unattended batches with no expected auth challenges: evaluate Mode B.
- No MCP browser tools available: perform only workbook audit/classification and stop before site operation.

