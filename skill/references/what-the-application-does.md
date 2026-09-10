# What the Application Does

Background only. This exists so you can explain a result, answer "how does it
decide that?", and recognise when an answer does not look right. You never
perform any of it, and there is no tool here for you to call.

## The division of labour

| The application does | You do |
|---|---|
| Opens the browsers, on its own machine | Nothing with a browser, ever |
| Asks each question, once, in a fresh conversation | Ask the person what they want measured |
| Waits for the answer and its sources to settle | Explain that it is still working |
| Reads the links and decides whether the target was cited | Explain the decision it made |
| Takes the screenshot and stores the proof | Say what evidence exists |
| Writes the results into a copy of the workbook, then reads them back | Say which rows are confirmed |
| Keeps the queue and recovers interrupted runs | Ask for the two approvals, and ask for help when it is blocked |

## What gets measured

The plan carries a **task scope**, which is what the run measures. It is a
setting on the machine, not something you choose or send: `create_run_plan`
returns it as `taskScope`, and gate 1 freezes it into the plan.

| Scope | In plain words |
|---|---|
| `FULL` | Was the site cited, which of its pages, who else was named, plus a screenshot and its share link |
| `CITATION_ONLY` | Was the site cited — yes or no |
| `CITATION_AND_URLS` | Was the site cited, and which of its pages |
| `SCREENSHOT_ONLY` | Just the proof picture; no citation judgement |

Ask the person what they want measured **before** planning, then check the
`taskScope` the plan comes back with. If it does not match what they asked for,
say so plainly and tell them the setting has to be changed on the machine by
whoever runs the application. Do not try to send a scope, do not work around it,
and do not present a `SCREENSHOT_ONLY` run as a citation benchmark.

## How a citation is decided

The person gives a target hostname — `example.com`. Matching is **site-wide by
hostname**, so a citation to any page on that site counts, not just the home
page:

```text
https://example.com/
https://example.com/about-us/
https://example.com/services/fine-art-printing/
https://www.example.com/blog/a-post
https://shop.example.com/product/x
```

The application only considers links that are structurally part of the generated
answer or its sources panel. It normalises each destination before comparing —
lower-cases the hostname, drops a leading `www.`, drops the fragment, ignores
common tracking parameters, and resolves a redirect only for redirectors it
knows. A link shortener it cannot resolve is recorded as unresolved rather than
credited to the shortener's own domain.

- **Yes** — at least one answer citation points at the target hostname, or at a
  subdomain of it.
- **No** — the business appears only as plain text, or is not clickable, or sits
  outside the answer's citation area, or the link goes somewhere else.
- **Needs review** — the link or its destination could not be established
  confidently. This is recorded as review, never as a yes or a no.

An empty set of captured links is not by itself a "no". The application records
whether the answer rendered a citation area at all, and if it cannot tell, the
row goes to review.

Because a second domain may or may not belong to the same business, the
application does not assume it does. That is why display names are asked for
rather than guessed.

## Other named providers

A company other than the target is only counted when the answer presents it as a
provider or recommendation for the same requested service. The AI platform
itself, search and navigation sites, social networks, maps, government sites and
purely informational publishers are excluded. Where the relationship is unclear,
the row is marked for review instead of guessed at.

## How results are written

The original file is never modified. The application writes into a new copy:

- only the approved output cells, cell by cell — never a whole row;
- never clearing a good earlier value because a later step failed;
- preserving formulas, formatting, comments and unrelated content;
- refusing outright when a target cell is merged, a range is protected, or a
  value would be read as a formula — in which case nothing is written at all;
- writing multiple values one per line inside a single cell, not joined with
  commas.

After writing, it reopens the file and compares every intended cell with what is
actually there. Only then does the row reach `VERIFIED`, and only a verified
output is registered for download. That is why "written" and "finished" are not
the same thing, and why you must wait for `VERIFIED`.

## What never leaves the application

The workbook's question text is never returned by any operation. Neither are
file paths, browser profiles, page content, or raw errors. This is deliberate:
the status you read is safe to repeat, and if something looks missing from it,
that is the design rather than a fault.

Do not fill those gaps in. Do not paraphrase a question you were never shown, do
not reconstruct a path, and do not describe the machine's configuration. Refer
to rows by number.
