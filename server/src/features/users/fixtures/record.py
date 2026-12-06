"""Record how Django's UserMeConfigSerializer answers the inputs in django-serializer.json.

The users tests replay the recording, so the port keeps DRF's coercions and messages.
Run from the repository root with an interpreter that has requirements-dev.txt installed:

    env PYTHONPATH=backend APP_PASSWORD=x python server/src/features/users/fixtures/record.py
"""

import json
import os
from pathlib import Path

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")

import django  # noqa: E402

django.setup()

from django.http import QueryDict  # noqa: E402
from user.serializers import UserMeConfigSerializer  # noqa: E402
from user.src.user_config import UserConfig  # noqa: E402

FIXTURE = Path(__file__).with_name("django-serializer.json")


def update(data):
    try:
        serializer = UserMeConfigSerializer(data=data, partial=True)
        if serializer.is_valid():
            return {"valid": json.loads(json.dumps(serializer.validated_data))}
        return {"errors": json.loads(json.dumps(serializer.errors))}
    except Exception as error:  # noqa: BLE001 - Django answers these with 500
        return {"crash": type(error).__name__}


def represent(overrides):
    # get_config hands the serializer a complete dict: stored values over the defaults.
    stored = dict(UserConfig._DEFAULT_USER_SETTINGS)
    stored.update(overrides)
    try:
        return {"answer": UserMeConfigSerializer(stored).data}
    except Exception as error:  # noqa: BLE001 - Django answers these with 500
        return {"crash": type(error).__name__}


def main():
    fixture = json.loads(FIXTURE.read_text())
    fixture["defaults"] = UserConfig._DEFAULT_USER_SETTINGS
    for case in fixture["update"]:
        case["expect"] = update(case["input"])
    for case in fixture["form"]:
        case["expect"] = update(QueryDict(case["input"]))
    for case in fixture["represent"]:
        case["expect"] = represent(case["stored"])
    text = json.dumps(fixture, indent="\t", ensure_ascii=True)
    FIXTURE.write_text(text + "\n")


if __name__ == "__main__":
    main()
