#!/usr/bin/env python3
"""Records what Django's schedule code answers, as fixtures for the new server's port (#119).

Runs with Django's requirements (croniter comes with procrastinate):
	python -I scripts/record-schedule-fixtures.py > server/src/shared/jobs/schedule-fixtures.json
	(cd server && bunx biome format --write src/shared/jobs/schedule-fixtures.json)

The validation half repeats CrontabValidator.validate_cron(policy=True) from
backend/task/src/config_schedule.py; the dispatch half repeats the due rule of
backend/task/src/schedule.py dispatch_schedules. Both call croniter as Django does.
"""

import json
import random
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from croniter import croniter


def validate(cron_expression):
	# CrontabValidator.validate_cron(cron_expression, policy=True)
	if not cron_expression or cron_expression == "auto":
		return None
	if cron_expression == "off":
		return None
	cron_fields = cron_expression.removeprefix("custom:").split()
	if len(cron_fields) != 3:
		return "expected three cron schedule fields"
	minute, hour, day_of_week = cron_fields
	if not minute.isascii() or not minute.isdecimal():
		return "Invalid value for minutes. Must be an integer."
	if not 0 <= int(minute) <= 59:
		return "Invalid minutes. Must be between 0 and 59."
	try:
		if "/" in hour or "/" in day_of_week:
			raise ValueError("step expressions are unsupported")
		croniter(f"{minute} {hour} * * {day_of_week}")
	except ValueError as err:
		return f"invalid crontab: {err}"
	return None


def due(schedule, zone, last_run_at, minute):
	"""Django's answer, and the answer of the same occurrence compared as an instant.

	Django compares two datetimes of one zone, which Python does by their wall clocks. In the hour the clocks
	repeat that fires some occurrences early (every minute until the clocks reach them again) and others late;
	the port compares instants and fires each occurrence once, when it comes.
	"""
	fields = schedule.removeprefix("custom:").split()
	cron = " ".join((fields[0], fields[1], "*", "*", fields[2]))
	if last_run_at is None:
		matched = croniter.match(cron, minute)
		return matched, matched
	following = croniter(cron, last_run_at.astimezone(zone)).get_next(datetime)
	return following <= minute, following.astimezone(timezone.utc) <= minute.astimezone(timezone.utc)


VALIDATION = [
	"", "auto", "off", "inherit", "custom:", "custom:auto", "custom:off", "custom:0 5/2 *", "custom:15 2,4 mon-fri",
	"0 8 *", "15 20 1", "0 12 *", "0 18 0", "0 0 * * *", "0 0", "0", "* * *", "0,30 * *", "0,1,2 * *", "-1 * *",
	"60 * *", "61 * *", "0 /1 *", "0 0/1 *", "\u00b2 5 *", "0 5 8", "007 5 1", "0 25 *", "0 24 *", "0 23 *", "0 a *",
	"0 1-3 *", "0 3-1 *", "0 1,2,3 *", "0 * mon-fri", "0 * 7", "0 * sun", "0 * MON", "0 * Mon-Fri", "0 * 1#2",
	"0 * L", "0 * 5L", "0 * l5", "0 * ?", "0 ? *", "0 H *", "0 h *", "0 * 1-7", "0 * fri-mon", "0 , *", "0 1, *",
	"0 -1 *", "0 01 *", "0 * 0-0", "0 * mon,wed", "0 * mon-", "0 * */2", "0 *-1 *", "0 1-* *", "0 1--2 *",
	"0 1 sat-sun", "0 1 6-0", "0 1 2-5,7", "0 1 monday", "0 1 0x1", "0 1 +1", "0 1 1.0", "0 1 1#6", "0 1 1#0",
	"0 1 7#1", "0 1 mon#1", "0 1 1-3#2", "0 1 1#2,3", "0 1 1#2,1#3", "0 1 jan#1", "0 1 jan", "0 1-1 *",
	"0 1 mon-mon", "0 1 0-7", "0 1 1-8", "0 1 9-1", "0 1 ?x", "0 1 1,?", "0 \u0663 *", "0 1 \u0663",
	"0 1 *,1#2", "0 1 l7", "0 1 l8", "0 1 l0", "0 1 2#5", "0 1 sun#5", "0 ** *", "0 1 **", "0 1 -", "0 - *",
	"0 1-2-3 *", "0 1 1-2-3", "0 1-23 *", "0 0-23 0-6", "0 1 l", "0 23-0 *", "0 22-2 *",
	"0\t1\t*", " 0 1 * ", "0 1 * extra", "custom:0  1  *",
]

ZONES = ["UTC", "Europe/Berlin", "America/New_York", "Australia/Lord_Howe"]

CRONS = [
	"0 3 *", "30 2 *", "0 11 *", "15 20 1", "0 18 0", "0 1-3 *", "0 22-2 *", "0 * mon-fri", "45 * *",
	"0 0 1#2", "30 2 l0", "0 12 sat-sun", "5 2,3 *", "custom:0 11,15 *", "0 4 2#5", "59 23 6", "0 0 mon-mon",
	"0 1 6-0", "0 2 sun",
]

# Instants around the zones' clock changes and ordinary days.
ANCHORS = [
	datetime(2025, 3, 30, 0, 0, tzinfo=timezone.utc), datetime(2025, 10, 26, 0, 0, tzinfo=timezone.utc),
	datetime(2025, 3, 9, 5, 0, tzinfo=timezone.utc), datetime(2025, 11, 2, 4, 0, tzinfo=timezone.utc),
	datetime(2025, 4, 5, 14, 0, tzinfo=timezone.utc), datetime(2025, 10, 4, 14, 0, tzinfo=timezone.utc),
	datetime(2026, 1, 5, 11, 0, tzinfo=timezone.utc), datetime(2026, 2, 27, 23, 0, tzinfo=timezone.utc),
	datetime(2024, 2, 29, 0, 0, tzinfo=timezone.utc), datetime(2026, 12, 31, 22, 0, tzinfo=timezone.utc),
]


TRANSITIONS = {
	"UTC": ANCHORS[0:2],
	"Europe/Berlin": ANCHORS[0:2],
	"America/New_York": ANCHORS[2:4],
	"Australia/Lord_Howe": ANCHORS[4:6],
}


def iso(value):
	return None if value is None else value.astimezone(timezone.utc).isoformat()


def case(schedule, zone_name, last, minute):
	django, instant = due(schedule, ZoneInfo(zone_name), last, minute)
	return [schedule, zone_name, iso(last), iso(minute), django, instant]


def dispatch_cases():
	rng = random.Random(119)
	cases = []
	for zone_name in ZONES:
		zone = ZoneInfo(zone_name)
		for schedule in CRONS:
			for anchor in ANCHORS:
				for _ in range(2):
					minute = (anchor + timedelta(minutes=rng.randrange(0, 6 * 60))).astimezone(zone)
					minute = minute.replace(second=0, microsecond=0)
					choice = rng.random()
					if choice < 0.2:
						last = None
					elif choice < 0.6:
						last = minute - timedelta(minutes=rng.randrange(1, 3 * 60))
					elif choice < 0.9:
						last = minute - timedelta(seconds=rng.randrange(60, 9 * 24 * 3600))
					else:
						last = minute - timedelta(days=rng.randrange(9, 800), seconds=rng.randrange(0, 86400))
					cases.append(case(schedule, zone_name, last, minute))
	# Every half hour across each zone's own clock changes, with no, a recent and an hour-old last run.
	for zone_name, anchors in TRANSITIONS.items():
		zone = ZoneInfo(zone_name)
		for schedule in ["30 2 *", "0 3 *", "0 2 *", "30 1 *", "0 1-3 *"]:
			for anchor in anchors:
				start = anchor - timedelta(hours=6)
				for step in range(0, 18 * 60, 30):
					minute = (start + timedelta(minutes=step)).astimezone(zone)
					for last in (None, minute - timedelta(minutes=30), minute - timedelta(hours=1)):
						cases.append(case(schedule, zone_name, last, minute))
	return cases


def rows(items):
	return ",\n".join("\t\t" + json.dumps(item, ensure_ascii=False) for item in items)


print("{")
print('\t"$comment": "Recorded by scripts/record-schedule-fixtures.py from Django\'s validator and croniter; do not edit.",')
print('\t"validation_columns": ["schedule", "error"],')
print('\t"validation": [')
print(rows([value, validate(value)] for value in VALIDATION))
print("\t],")
print('\t"dispatch_columns": ["schedule", "zone", "last_run_at", "minute", "django", "due"],')
print('\t"dispatch": [')
print(rows(dispatch_cases()))
print("\t]")
print("}")
