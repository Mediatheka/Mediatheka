"""The recorded HTTP contract lists every route Django resolves."""

import json
from pathlib import Path

from django.urls import URLResolver, get_resolver

ROUTES = Path(__file__).resolve().parents[3] / "contract" / "routes.json"


def _patterns(patterns, prefix="/"):
    for pattern in patterns:
        if isinstance(pattern, URLResolver):
            yield from _patterns(
                pattern.url_patterns, prefix + str(pattern.pattern)
            )
        else:
            yield prefix + str(pattern.pattern)


def test_contract_inventory_matches_url_resolver():
    recorded = {
        route["django"]["pattern"]
        for route in json.loads(ROUTES.read_text())["routes"]
    }
    # first match wins, so a repeated pattern is the same route
    resolved = set(_patterns(get_resolver().url_patterns))
    assert recorded == resolved
