"""Record how Django's AppConfigSerializer answers the inputs in django-serializer.json.

The settings tests replay the recording, so the port keeps DRF's coercions and messages.
Run from the repository root with an interpreter that has requirements-dev.txt installed:

    env PYTHONPATH=backend APP_PASSWORD=x python server/src/features/settings/fixtures/record.py
"""

import json
import os
from pathlib import Path

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")

import django  # noqa: E402

django.setup()

from appsettings.serializers import AppConfigSerializer  # noqa: E402
from appsettings.views import AppConfigApiView  # noqa: E402
from django.contrib.auth.models import AnonymousUser  # noqa: E402

FIXTURE = Path(__file__).with_name("django-serializer.json")


def update(data):
    try:
        serializer = AppConfigSerializer(data=data, partial=True)
        if serializer.is_valid():
            return {"valid": json.loads(json.dumps(serializer.validated_data))}
        return {"errors": json.loads(json.dumps(serializer.errors))}
    except Exception as error:  # noqa: BLE001 - Django answers these with 500
        return {"crash": type(error).__name__}


def represent(stored, admin):
    try:
        if admin:
            return {"answer": AppConfigSerializer(stored).data}
        viewer = AnonymousUser()
        return {"answer": AppConfigApiView._serialize_config(stored, viewer)}
    except Exception as error:  # noqa: BLE001 - Django answers these with 500
        return {"crash": type(error).__name__}


def main():
    fixture = json.loads(FIXTURE.read_text())
    for case in fixture["update"]:
        case["expect"] = update(case["input"])
    for case in fixture["represent"]:
        case["admin"] = represent(case["stored"], True)
        case["viewer"] = represent(case["stored"], False)
    text = json.dumps(fixture, indent="\t", ensure_ascii=True)
    FIXTURE.write_text(text + "\n")


if __name__ == "__main__":
    main()
