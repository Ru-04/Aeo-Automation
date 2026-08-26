# Citation Rules

## Target site input and site-wide matching

The human supplies the target site to match. Accept either a bare domain such as `example.com` or any URL on that site such as `https://www.example.com/services/printing`. Normalize that value to the hostname before classification.

Matching is **site-wide by hostname**, not homepage-only and not path-only. If the approved target hostname is `example.com`, citations to all of the following can count as target citations:

```text
https://example.com/
https://example.com/about-us/
https://example.com/services/fine-art-printing/
https://www.example.com/blog/post
https://shop.example.com/product/x
```

Do not pre-crawl the target website merely to build a list of allowed paths. Instead, inspect the URLs actually cited by the AI answer and match their hostname against the approved target domain. When a company uses a genuinely different second domain, do not assume it belongs to the target; require explicit user approval.

## Target decision

Classify only actual links structurally associated with the generated answer or its source panel.

Create a comparison copy of each destination:

- lowercase the hostname;
- remove leading `www.`;
- remove fragment;
- decode a redirect parameter only for a known redirector host with a deterministic destination parameter (see [script-contracts.md](script-contracts.md)); a `url=`/`u=` parameter on any other host is part of that host's URL, not a redirect;
- record a known-opaque redirector or link shortener as unresolved instead of classifying it by the redirector's own hostname;
- ignore common tracking parameters in the comparison copy;
- preserve the raw URL and exact cleaned destination for evidence/output.

Write `Y` only when at least one answer citation destination hostname equals the approved target domain or ends with `.` plus the target domain.

Write `N` when the company/domain appears only as plain text, is non-clickable, appears outside the answer citation area, or links to another domain.

Use `EXTRACTION_REVIEW` when link association or destination cannot be established confidently.

An empty captured-link set is not evidence of `N`. Declare `--citations-rendered` on every classification: `no` (the answer rendered no citation area) supports `N`; `yes` with nothing captured, or `unknown`, is `EXTRACTION_REVIEW`. `scripts/classify_citations.py` returns `citation: null` in that case and it must not be written as `Y` or `N`.

## Target URL output

- Preserve unique target URLs in answer order.
- Leave the target URL field blank for `N` unless the approved workbook contract says otherwise.
- Write **one target cited URL per line inside the single target-URL cell**. Never join multiple URLs with commas, semicolons, or spaces on one line.
- For live Google Sheets, use an in-cell newline; for uploaded workbooks, join URL values with `\n`. The workbook writer enables wrap text for multiline cells.
- Do not output a platform redirect URL when its final destination is known.

## Other cited providers

Default rule:

> Include an external cited organization only when the answer structurally presents it as a provider or recommendation for the same requested service.

Exclude:

- approved target domain;
- the AI platform;
- generic search/navigation;
- social networks and maps;
- government sites;
- purely informational publishers;
- ads unless the user explicitly includes sponsored results.

Use `COMPETITOR_REVIEW` when the relationship is unclear. Do not force a business classification using unstated assumptions.

`scripts/classify_citations.py` is deterministic only in its exclusions. Every surviving domain is returned in `other_provider_candidates` with `requires_judgment: true`; the provider decision stays supervised.

### Output format

Write **one competitor/provider per line inside a single cell** — never place the next provider immediately after the previous one on the same line and never use a semicolon-separated list. Each line is `Display Name — domain`; use the domain alone when the display name is unclear.

```text
Colourgenics — colourgenics.com
Colour Systems Inc. — coloursystems.ca
QSQ Giclée Boutique — qsq.ca
```

- **Live Google Sheet:** type the first name, press **Ctrl+Enter** to start a new
  line inside the same cell, type the next, and repeat. Do not press Enter, which
  commits the cell and moves to the next row.
- **Uploaded workbook:** pass the value with `
` between entries.
  `scripts/update_workbook.py` writes the newlines and enables wrap text so the
  lines actually display; without wrap text the newlines are stored but render as
  a single line.
- **Excel desktop** uses **Alt+Enter** for the same in-cell newline.

Order lines as the answer presents the providers. Leave the cell blank when the
answer names no other provider.

