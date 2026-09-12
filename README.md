# SEO Playwright

Workbook-driven SEO citation automation for ChatGPT, Gemini, and Perplexity. Uses headed Playwright browsers to run prompts, capture answers and citation evidence, classify results, and write an output workbook copy.

Built with TypeScript, Playwright, SQLite, and Python workbook utilities. Includes a CLI, an MCP server, and a background job worker, with checkpoints and recovery support.

## Setup

Requires Node.js 22–24, Python 3 with `openpyxl`, and Google Chrome for Chrome-based profiles. Browser runs require an interactive desktop and manually authenticated profiles.

```powershell
npm ci
npx playwright install chromium
python -m pip install openpyxl
Copy-Item config/runtime.example.json config/runtime.local.json
```

For a fresh checkout, copy the example configuration; preserve any existing local configuration. Edit `config/runtime.local.json` to set `workspaceDir` to your absolute workspace path and configure the browser profiles and optional Screencast destination.

```powershell
npm run build
npm run probe:no-browser -- --config config/runtime.local.json
```

Register the required profiles with `npm run register-profile` and sign in manually before live runs. See the [profile setup instructions](deploy/windows/README.md#fresh-browser-profile-sign-ins).

## Commands

| Command | Purpose |
| --- | --- |
| `npm test` | Build and run unit tests |
| `npm run typecheck` | Check TypeScript types |
| `npm run lint` | Run ESLint |
| `npm run test:e2e` | Run Playwright end-to-end tests |
| `npm run probe -- --config config/runtime.local.json` | Check environment and browser readiness |
| `npm run mcp:dev` | Build and start the local MCP server |
| `npm run worker:start -- --config config/runtime.local.json` | Start the job worker after building |

Run the MCP server and worker in separate terminals using the same configuration. The example MCP configuration uses a loopback-only development identity. Live platform tests require configured accounts and can submit real prompts.

## Project layout

- `src/` — application workflow, browser adapters, persistence, CLI, MCP, and worker.
- `tools/workbook/` — Python workbook inspection, classification, and update utilities.
- `tests/` and `e2e/` — automated tests.
- `config/` — runtime configuration examples.
- `input/`, `output/`, `artifacts/`, `runs/`, `profiles/` — workbooks, evidence, run state, and browser sessions.

## Documentation

- [Local MCP setup](docs/LOCAL_MCP.md)
- [Authentication modes](docs/AUTH_MODES.md)
- [Production deployment](docs/PRODUCTION_DEPLOYMENT.md)
- [Windows VM deployment](deploy/windows/README.md)
