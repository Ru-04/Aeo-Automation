# SEO Playwright

## Overview

Checking whether a site is cited by AI assistants means typing the same prompts into ChatGPT, Gemini and Perplexity, reading each answer and recording the result in a spreadsheet. This tool does that from a workbook: it runs the prompts in real browser sessions, captures the answer and citation evidence, classifies the result and writes an updated copy of the workbook.

It includes a CLI, an MCP server and a background worker, and keeps checkpoints so an interrupted batch can be resumed.

## Features

- Browser adapters for ChatGPT, Gemini and Perplexity using headed Playwright
- Workbook inspection, classification and update through Python utilities
- A pilot run and explicit approvals before a full batch starts
- SQLite checkpoints for resume and recovery
- Evidence capture for each prompt

The MCP server exposes 11 tools: `upload_workbook`, `inspect_workbook`, `create_run_plan`, `approve_run_plan`, `check_readiness`, `start_pilot`, `approve_pilot`, `start_batch`, `resume_run`, `get_run_status` and `download_output`.

## Technology stack

TypeScript, Node.js, Playwright, Model Context Protocol SDK, SQLite, Zod, and Python with `openpyxl`.

## Workflow

```mermaid
flowchart LR
    W[Workbook] --> I[Inspect] --> P[Run plan] --> A1{Approve} --> R[Readiness check] --> T[Pilot]
    T --> A2{Approve} --> B[Batch] --> O[Output workbook and evidence]
    B <--> C[(SQLite checkpoints)]
```

## Project structure

```text
src/             application workflow, browser adapters, persistence, CLI, MCP, worker
tools/workbook/  Python workbook utilities
tests/, e2e/     unit and end-to-end tests
config/          example runtime configuration
deploy/windows/  Windows VM deployment
docs/            MCP setup, authentication and deployment notes
input/ output/ artifacts/ runs/ profiles/   local run data (not committed)
```

## Installation

Needs Node.js 22 to 24, Python 3, and Google Chrome for Chrome-based profiles. Browser runs need an interactive desktop.

```powershell
git clone https://github.com/Ru-04/Aeo-Automation.git
cd Aeo-Automation
npm ci
npx playwright install chromium
python -m pip install openpyxl
Copy-Item config/runtime.example.json config/runtime.local.json
```

In `config/runtime.local.json`, set `workspaceDir` to the absolute path of your workspace and configure the browser profiles.

## Running

```powershell
npm run build
npm run probe:no-browser -- --config config/runtime.local.json
```

Register the profiles with `npm run register-profile` and sign in manually; see the [profile setup instructions](deploy/windows/README.md#fresh-browser-profile-sign-ins). Then start the server and the worker in separate terminals with the same configuration:

```powershell
npm run mcp:dev
npm run worker:start -- --config config/runtime.local.json
```

The example MCP configuration uses a loopback-only development identity. Live runs submit real prompts from your accounts.

> Browser profiles and session captures contain signed-in account data. Keep them out of version control.

## Testing

```powershell
npm test
npm run typecheck
npm run test:e2e
```

On Linux without a browser, 677 of 680 unit tests pass, 2 fail (environment and directory checks) and 1 is skipped; the type check is clean. `npm run lint` reports 339 errors, all in `scripts/`. End-to-end tests and live runs against the three platforms have not been run.

## Limitations

- Depends on the current page structure of each platform, which changes without notice.
- Sign-in is manual.
- Some package scripts use Windows-only syntax.

## Future improvements

- Fix the two failing tests and the lint errors in `scripts/`.
- Make the platform-specific scripts run on Linux and macOS.

## Documentation

- [Architecture](ARCHITECTURE.md)
- [Local MCP setup](docs/LOCAL_MCP.md)
- [Authentication modes](docs/AUTH_MODES.md)
- [Production deployment](docs/PRODUCTION_DEPLOYMENT.md)
- [Windows VM deployment](deploy/windows/README.md)

## Author

GitHub: https://github.com/Ru-04

With contributions from MrJash.
