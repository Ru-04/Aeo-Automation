#!/usr/bin/env python3
"""Deterministically classify target-domain citations from a JSON URL list.

Contract: references/script-contracts.md
Run with --print-schema to emit the input/output JSON schema.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlencode, unquote, urlparse, urlunparse

SCHEMA_VERSION = "1.2.0"

HOSTNAME_RE = re.compile(r"^(?=.{1,253}$)([a-z0-9_-]{1,63}\.)+[a-z]{2,63}$")

# Redirectors whose destination parameter is deterministic. host suffix -> params.
KNOWN_REDIRECTORS: dict[str, tuple[str, ...]] = {
    "duckduckgo.com": ("uddg",),
    "l.facebook.com": ("u",),
    "lm.facebook.com": ("u",),
    "l.instagram.com": ("u",),
    "out.reddit.com": ("url",),
    "away.vk.com": ("to",),
    "steamcommunity.com": ("url",),
}

# Redirectors that cannot be resolved from the URL alone. Never classified by
# their own hostname; recorded as unresolved so the operator can review.
OPAQUE_REDIRECTORS = frozenset(
    {
        "vertexaisearch.cloud.google.com",
        "news.google.com",
        "r.search.yahoo.com",
        "bing.com",
        "bit.ly",
        "t.co",
        "tinyurl.com",
        "goo.gl",
        "ow.ly",
        "lnkd.in",
        "buff.ly",
        "rebrand.ly",
        "cutt.ly",
        "is.gd",
        "t.ly",
        "shorturl.at",
        "trib.al",
        "dlvr.it",
    }
)

GOOGLE_REDIRECT_RE = re.compile(r"^google\.[a-z]{2,3}(\.[a-z]{2,3})?$")
GOOGLE_REDIRECT_PARAMS = ("url", "q")

TRACKING_KEYS = frozenset(
    {
        "gclid", "fbclid", "msclkid", "yclid", "wbraid", "gbraid", "srsltid",
        "mc_cid", "mc_eid", "igshid", "ref_src", "ref_url", "_hsenc", "_hsmi",
        "vero_id", "oly_enc_id", "oly_anon_id", "s_kwcid", "dclid",
    }
)
TRACKING_PREFIXES = ("utm_",)

EXCLUSIONS: dict[str, frozenset[str]] = {
    "PLATFORM": frozenset(
        {
            "chatgpt.com", "openai.com", "oaiusercontent.com", "gemini.google.com",
            "bard.google.com", "perplexity.ai", "pplx.ai", "claude.ai",
            "anthropic.com", "copilot.microsoft.com",
        }
    ),
    "SEARCH_NAV": frozenset(
        {
            "google.com", "bing.com", "duckduckgo.com", "yahoo.com", "yandex.com",
            "baidu.com", "ecosia.org", "search.brave.com", "startpage.com",
        }
    ),
    "SOCIAL": frozenset(
        {
            "facebook.com", "instagram.com", "x.com", "twitter.com", "linkedin.com",
            "youtube.com", "youtu.be", "tiktok.com", "pinterest.com", "reddit.com",
            "threads.net", "snapchat.com", "whatsapp.com", "vk.com",
        }
    ),
    "MAPS": frozenset({"mapquest.com", "waze.com", "openstreetmap.org", "here.com"}),
}

GOV_SUFFIXES = (".gov", ".mil", ".gov.uk", ".gc.ca", ".gov.au", ".govt.nz", ".gov.in", ".gouv.fr")

# Government and intergovernmental sites that carry no government suffix. This list
# is deliberately short and non-exhaustive: anything not matched here falls through
# to other_provider_candidates with requires_judgment, never to a silent competitor
# classification.
GOV_DOMAINS = frozenset({"canada.ca", "europa.eu", "un.org", "who.int", "nhs.uk", "gob.mx"})


class ClassifierError(SystemExit):
    """Fatal, operator-actionable input error."""


def normalize_domain(value: Any) -> str:
    """Reduce any of domain / domain+path / URL / www-prefixed form to a bare host."""
    text = str(value or "").strip().lower()
    if not text:
        return ""
    if "://" not in text:
        text = "//" + text.lstrip("/")
    host = urlparse(text).hostname or ""
    host = host.strip().rstrip(".")
    if host.startswith("www."):
        host = host[4:]
    return host


def host_matches(host: str, suffix: str) -> bool:
    return bool(host) and (host == suffix or host.endswith("." + suffix))


def is_government(host: str) -> bool:
    if any(host_matches(host, domain) for domain in GOV_DOMAINS):
        return True
    return any(host == suffix.lstrip(".") or host.endswith(suffix) for suffix in GOV_SUFFIXES)


def redirect_params_for(host: str) -> tuple[str, ...]:
    bare = host[4:] if host.startswith("www.") else host
    if GOOGLE_REDIRECT_RE.match(bare):
        return GOOGLE_REDIRECT_PARAMS
    for suffix, params in KNOWN_REDIRECTORS.items():
        if host_matches(host, suffix):
            return params
    return ()


def is_opaque_redirector(host: str) -> bool:
    return any(host_matches(host, suffix) for suffix in OPAQUE_REDIRECTORS)


def is_tracking_key(key: str) -> bool:
    lowered = key.lower()
    return lowered in TRACKING_KEYS or lowered.startswith(TRACKING_PREFIXES)


def resolve_redirects(raw_url: str, extra: dict[str, tuple[str, ...]], max_hops: int) -> dict[str, Any]:
    """Follow only deterministic in-URL redirect parameters. Never performs network I/O."""
    chain: list[str] = []
    current = raw_url.strip()
    for _ in range(max_hops):
        parsed = urlparse(current)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            break
        host = parsed.hostname.lower()
        params = redirect_params_for(host)
        for suffix, extra_params in extra.items():
            if host_matches(host, suffix):
                params = params + extra_params
        if not params:
            if is_opaque_redirector(host):
                return {"url": current, "chain": chain, "resolved": False, "reason": "OPAQUE_REDIRECT"}
            break
        query = dict(parse_qsl(parsed.query, keep_blank_values=True))
        nxt = ""
        for key in params:
            candidate = unquote(query.get(key, "") or "")
            candidate_parsed = urlparse(candidate)
            if candidate_parsed.scheme in {"http", "https"} and candidate_parsed.hostname:
                nxt = candidate
                break
        if not nxt:
            if is_opaque_redirector(host):
                return {"url": current, "chain": chain, "resolved": False, "reason": "OPAQUE_REDIRECT"}
            break
        chain.append(current)
        current = nxt
    return {"url": current, "chain": chain, "resolved": True, "reason": None}


def clean_url(destination: str) -> tuple[str, str]:
    """Strip tracking params and fragment. Preserve path/query case and shape."""
    parsed = urlparse(destination)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return destination, ""
    pairs = parse_qsl(parsed.query, keep_blank_values=True)
    retained = [(key, value) for key, value in pairs if not is_tracking_key(key)]
    query = parsed.query if len(retained) == len(pairs) else urlencode(retained)
    netloc = parsed.hostname.lower()
    if parsed.port:
        netloc = f"{netloc}:{parsed.port}"
    cleaned = urlunparse((parsed.scheme, netloc, parsed.path, parsed.params, query, ""))
    return cleaned, normalize_domain(parsed.hostname)


def dedup_key(cleaned: str) -> str:
    parsed = urlparse(cleaned)
    host = normalize_domain(parsed.hostname or "")
    path = parsed.path.rstrip("/") or "/"
    query = urlencode(sorted(parse_qsl(parsed.query, keep_blank_values=True)))
    return f"{host}{path}?{query}"


def exclusion_reason(host: str, target: str) -> str | None:
    if host == target or host.endswith("." + target):
        return "TARGET"
    if is_government(host):
        return "GOVERNMENT"
    for reason, domains in EXCLUSIONS.items():
        if any(host_matches(host, domain) for domain in domains):
            return reason
    bare = host[4:] if host.startswith("www.") else host
    if GOOGLE_REDIRECT_RE.match(bare):
        return "SEARCH_NAV"
    return None


def load_urls(path: Path) -> tuple[list[dict[str, Any]], str | None]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ClassifierError(f"Cannot read URL input {path}: {exc}") from exc
    declared = None
    if isinstance(data, dict):
        raw = data.get("urls")
        declared = data.get("citations_rendered")
    else:
        raw = data
    if not isinstance(raw, list):
        raise ClassifierError("URL input must be a JSON list or an object with a 'urls' list")
    items: list[dict[str, Any]] = []
    for entry in raw:
        if isinstance(entry, dict):
            if "url" not in entry:
                raise ClassifierError("Every URL object requires a 'url' field")
            items.append({"url": str(entry["url"]), "anchor_text": entry.get("anchor_text")})
        else:
            items.append({"url": str(entry), "anchor_text": None})
    return items, (str(declared) if declared else None)


def parse_extra_redirects(values: list[str]) -> dict[str, tuple[str, ...]]:
    extra: dict[str, tuple[str, ...]] = {}
    for value in values:
        if "=" not in value:
            raise ClassifierError(f"--allow-redirect-host expects host=param, got: {value}")
        host, _, param = value.partition("=")
        host = normalize_domain(host)
        if not host or not param:
            raise ClassifierError(f"--allow-redirect-host expects host=param, got: {value}")
        extra[host] = extra.get(host, ()) + (param,)
    return extra


SCHEMA = {
    "script": "classify_citations.py",
    "schema_version": SCHEMA_VERSION,
    "input": {
        "type": ["object", "array"],
        "description": "Either a JSON array of URLs, or an object with a 'urls' list.",
        "properties": {
            "urls": {
                "type": "array",
                "items": {
                    "oneOf": [
                        {"type": "string", "description": "Absolute href exactly as rendered"},
                        {
                            "type": "object",
                            "required": ["url"],
                            "properties": {
                                "url": {"type": "string"},
                                "anchor_text": {"type": ["string", "null"]},
                            },
                        },
                    ]
                },
            },
            "citations_rendered": {"enum": ["yes", "no", "unknown"]},
        },
        "required": ["urls"],
    },
    "output": {
        "type": "object",
        "required": ["schema_version", "status", "target_domain", "citation", "target_urls"],
        "properties": {
            "schema_version": {"type": "string"},
            "status": {"enum": ["CLASSIFIED", "EXTRACTION_REVIEW"]},
            "target_input": {"type": "string"},
            "target_domain": {"type": "string"},
            "citations_rendered": {"enum": ["yes", "no", "unknown"]},
            "citation": {"enum": ["Y", "N", None]},
            "provisional_citation": {"enum": ["Y", "N"]},
            "target_urls": {"type": "array", "items": {"type": "string"}},
            "other_provider_candidates": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "domain": {"type": "string"},
                        "display_name": {"type": ["string", "null"]},
                        "urls": {"type": "array", "items": {"type": "string"}},
                        "requires_judgment": {"const": True},
                    },
                },
            },
            "other_providers_complete": {"type": "boolean"},
            "competitor_review_required": {"type": "boolean"},
            "excluded": {"type": "array"},
            "unresolved": {"type": "array"},
            "review_reasons": {"type": "array", "items": {"type": "string"}},
            "warnings": {"type": "array", "items": {"type": "string"}},
            "evidence": {"type": "array"},
        },
    },
}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--target", help="Target domain. Accepts bare domain, domain+path, or full URL.")
    parser.add_argument("--urls-json", type=Path, help="Path to the captured citation-link JSON.")
    parser.add_argument(
        "--citations-rendered",
        choices=("yes", "no", "unknown"),
        help="Operator declaration: did the answer render a citation/source area at all?",
    )
    parser.add_argument("--extraction-uncertain", action="store_true", help="Force EXTRACTION_REVIEW.")
    parser.add_argument("--allow-redirect-host", action="append", default=[], metavar="HOST=PARAM")
    parser.add_argument("--max-redirect-hops", type=int, default=3)
    parser.add_argument("--print-schema", action="store_true")
    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    if args.print_schema:
        print(json.dumps(SCHEMA, indent=2))
        return
    for required in ("target", "urls_json", "citations_rendered"):
        if not getattr(args, required):
            parser.error(f"--{required.replace('_', '-')} is required")

    warnings: list[str] = []
    target = normalize_domain(args.target)
    if not target or not HOSTNAME_RE.match(target):
        raise ClassifierError(
            f"Target domain is invalid after normalization: {args.target!r} -> {target!r}. "
            "Supply a registrable hostname such as example.com."
        )
    if target != str(args.target).strip().lower():
        warnings.append(
            f"Target input {args.target!r} was normalized to host {target!r}. "
            "Path, scheme, port and www. components are ignored for matching."
        )

    items, declared = load_urls(args.urls_json)
    citations_rendered = args.citations_rendered
    if declared and declared != citations_rendered:
        warnings.append(
            f"Input file declared citations_rendered={declared!r}; CLI value "
            f"{citations_rendered!r} takes precedence."
        )
    extra_redirects = parse_extra_redirects(args.allow_redirect_host)
    if extra_redirects:
        warnings.append(f"Operator-approved redirect hosts applied: {sorted(extra_redirects)}")

    evidence: list[dict[str, Any]] = []
    unresolved: list[dict[str, Any]] = []
    target_urls: list[str] = []
    seen_targets: set[str] = set()
    providers: dict[str, dict[str, Any]] = {}
    excluded: list[dict[str, Any]] = []
    seen_excluded: set[tuple[str, str]] = set()

    for item in items:
        raw = item["url"]
        resolution = resolve_redirects(raw, extra_redirects, max(1, args.max_redirect_hops))
        record: dict[str, Any] = {
            "raw": raw,
            "anchor_text": item["anchor_text"],
            "redirect_chain": resolution["chain"],
            "resolved": resolution["resolved"],
        }
        if not resolution["resolved"]:
            record.update(
                {"cleaned": resolution["url"], "hostname": "", "is_target": False, "reason": resolution["reason"]}
            )
            unresolved.append({"raw": raw, "reason": resolution["reason"]})
            evidence.append(record)
            continue
        cleaned, hostname = clean_url(resolution["url"])
        record.update({"cleaned": cleaned, "hostname": hostname})
        if not hostname:
            record.update({"is_target": False, "reason": "NON_HTTP"})
            unresolved.append({"raw": raw, "reason": "NON_HTTP"})
            evidence.append(record)
            continue
        is_target = hostname == target or hostname.endswith("." + target)
        record["is_target"] = is_target
        if is_target:
            key = dedup_key(cleaned)
            if key not in seen_targets:
                seen_targets.add(key)
                target_urls.append(cleaned)
        else:
            reason = exclusion_reason(hostname, target)
            if reason:
                record["excluded_reason"] = reason
                if (hostname, reason) not in seen_excluded:
                    seen_excluded.add((hostname, reason))
                    excluded.append({"domain": hostname, "reason": reason})
            else:
                bucket = providers.setdefault(
                    hostname,
                    {"domain": hostname, "display_name": None, "urls": [], "requires_judgment": True},
                )
                if item["anchor_text"] and not bucket["display_name"]:
                    bucket["display_name"] = str(item["anchor_text"]).strip() or None
                if cleaned not in bucket["urls"]:
                    bucket["urls"].append(cleaned)
        evidence.append(record)

    provisional = "Y" if target_urls else "N"
    review_reasons: list[str] = []
    if args.extraction_uncertain:
        review_reasons.append("EXTRACTION_DECLARED_UNCERTAIN")
    if citations_rendered == "unknown":
        review_reasons.append("CITATION_AREA_STATE_UNKNOWN")
    if not items and citations_rendered == "yes":
        review_reasons.append("CITATIONS_RENDERED_BUT_NONE_CAPTURED")
    if items and citations_rendered == "no":
        review_reasons.append("CONTRADICTORY_CITATION_STATE")
    if unresolved and provisional == "N":
        review_reasons.append("UNRESOLVED_LINKS_WITH_NO_TARGET_MATCH")

    status = "EXTRACTION_REVIEW" if review_reasons else "CLASSIFIED"
    if unresolved:
        warnings.append(
            f"{len(unresolved)} link(s) could not be resolved deterministically; "
            "the other-provider list may be incomplete."
        )

    result = {
        "schema_version": SCHEMA_VERSION,
        "status": status,
        "target_input": str(args.target),
        "target_domain": target,
        "citations_rendered": citations_rendered,
        "citation": None if status == "EXTRACTION_REVIEW" else provisional,
        "provisional_citation": provisional,
        "target_urls": target_urls,
        "other_provider_candidates": [providers[key] for key in sorted(providers)],
        "other_providers_complete": not unresolved,
        "competitor_review_required": bool(providers),
        "excluded": excluded,
        "unresolved": unresolved,
        "review_reasons": review_reasons,
        "warnings": warnings,
        "evidence": evidence,
    }
    print(json.dumps(result, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except ClassifierError as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(2) from exc
