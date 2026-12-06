"""Check the mapping checker of scripts/django-schema.py without a database."""

import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "django_schema", Path("scripts/django-schema.py")
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

RECORD = """
### Library

#### `video_video` → `video` (renamed)

| Column | Target | Action | Reason |
| --- | --- | --- | --- |
| `id` | `video.id` | kept | Video ID. |
| `title` | `video.title` | kept | Title. |

#### `django_session` → none (dropped)

| Column | Target | Action | Reason |
| --- | --- | --- | --- |
| `session_key` | none | dropped | Sessions end. |

## Spike findings

| `not_a_column` | x | kept | Outside any mapping. |
"""

mapping, errors = module.parse_mapping(RECORD)
assert errors == [], errors
assert mapping == {
    "video_video": {
        "action": "renamed",
        "columns": {"id": "kept", "title": "kept"},
    },
    "django_session": {
        "action": "dropped",
        "columns": {"session_key": "dropped"},
    },
}, mapping

live = [
    ("video_video", "id", "character varying"),
    ("video_video", "title", "text"),
    ("django_session", "session_key", "character varying"),
]
assert module.compare(live, mapping) == []

drift = [
    ("video_video", "id", "character varying"),
    ("video_video", "podcast", "boolean"),
    ("task_jobstate", "id", "bigint"),
]
assert module.compare(drift, mapping) == [
    "unmapped table task_jobstate",
    "unmapped column video_video.podcast",
    "mapped table django_session not in database",
    "mapped column video_video.title not in database",
], module.compare(drift, mapping)

_, bad = module.parse_mapping(
    "#### `a` → `b` (moved)\n\n| `c` | d | copied |  |\n"
)
assert bad == [
    "line 1: a has no valid action",
    "line 3: a.c action",
    "line 3: a.c reason",
], bad
print("django-schema mapping checks passed")
