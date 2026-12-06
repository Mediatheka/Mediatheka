#!/usr/bin/env python3
"""List every table and column of a Django-migrated database.

With --check, compare them with the table mapping of the rewrite
architecture record and fail when a table or column is unmapped, mapped
without a valid action, or mapped but absent from the database.

Connects like Django: POSTGRES_HOST, POSTGRES_PORT, POSTGRES_DB,
POSTGRES_USER and POSTGRES_PASSWORD (or POSTGRES_PASSWORD_FILE).
"""

import argparse
import os
import re
import sys
from pathlib import Path

ACTIONS = {"kept", "renamed", "transformed", "dropped"}
HEADING = re.compile(r"^#{3,4} `([a-z0-9_]+)` (?:→|->) (.+)$")
ROW = re.compile(r"^\| `([a-z0-9_]+)` \|([^|]*)\|([^|]*)\|([^|]*)\|\s*$")
QUERY = """
SELECT c.table_schema, c.table_name, c.column_name, c.data_type
FROM information_schema.columns c
JOIN information_schema.tables t
  ON t.table_schema = c.table_schema AND t.table_name = c.table_name
WHERE t.table_type = 'BASE TABLE'
  AND c.table_schema NOT IN ('pg_catalog', 'information_schema')
ORDER BY c.table_schema, c.table_name, c.ordinal_position
"""


def database_columns() -> list[tuple[str, str, str]]:
    """Return (table, column, type); non-public schemas prefix the table."""
    import psycopg

    password = os.environ.get("POSTGRES_PASSWORD")
    password_file = os.environ.get("POSTGRES_PASSWORD_FILE")
    if password is None and password_file:
        password = Path(password_file).read_text().strip()
    with psycopg.connect(
        host=os.environ.get("POSTGRES_HOST", "postgres"),
        port=int(os.environ.get("POSTGRES_PORT", "5432")),
        dbname=os.environ.get("POSTGRES_DB", "youtube_archivar"),
        user=os.environ.get("POSTGRES_USER", "app"),
        password=password,
        connect_timeout=5,
    ) as connection:
        rows = connection.execute(QUERY).fetchall()
    return [
        (table if schema == "public" else f"{schema}.{table}", column, kind)
        for schema, table, column, kind in rows
    ]


def parse_mapping(text: str) -> tuple[dict, list[str]]:
    """Map each documented table to its action and column actions."""
    tables: dict[str, dict] = {}
    errors: list[str] = []
    current = None
    for number, line in enumerate(text.splitlines(), start=1):
        heading = HEADING.match(line)
        if heading:
            current = heading.group(1)
            if current in tables:
                errors.append(f"line {number}: {current} mapped twice")
            action = heading.group(2).rsplit("(", 1)[-1].rstrip(")").strip()
            if action not in ACTIONS:
                errors.append(f"line {number}: {current} has no valid action")
            tables[current] = {"action": action, "columns": {}}
            continue
        if line.startswith("#"):
            current = None
            continue
        row = ROW.match(line)
        if row and current:
            column = row.group(1)
            action = row.group(3).strip()
            reason = row.group(4).strip()
            if action not in ACTIONS:
                errors.append(f"line {number}: {current}.{column} action")
            if not reason:
                errors.append(f"line {number}: {current}.{column} reason")
            if column in tables[current]["columns"]:
                errors.append(f"line {number}: {current}.{column} twice")
            tables[current]["columns"][column] = action
    return tables, errors


def compare(columns, mapping: dict) -> list[str]:
    """Report unmapped database columns and stale mapping entries."""
    problems = []
    live: dict[str, set[str]] = {}
    for table, column, _ in columns:
        live.setdefault(table, set()).add(column)
    for table, names in sorted(live.items()):
        if table not in mapping:
            problems.append(f"unmapped table {table}")
            continue
        for column in sorted(names - mapping[table]["columns"].keys()):
            problems.append(f"unmapped column {table}.{column}")
    for table, entry in sorted(mapping.items()):
        if table not in live:
            problems.append(f"mapped table {table} not in database")
            continue
        for column in sorted(entry["columns"].keys() - live[table]):
            problems.append(f"mapped column {table}.{column} not in database")
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--check",
        type=Path,
        metavar="RECORD",
        help="architecture record whose table mapping must cover the schema",
    )
    args = parser.parse_args()
    columns = database_columns()
    if not columns:
        print("no tables found; run the Django migrations first")
        return 1
    if not args.check:
        for table, column, kind in columns:
            print(f"{table}\t{column}\t{kind}")
        return 0
    mapping, errors = parse_mapping(args.check.read_text())
    problems = errors + compare(columns, mapping)
    for problem in problems:
        print(problem)
    tables = len({table for table, _, _ in columns})
    if problems:
        noun = "problem" if len(problems) == 1 else "problems"
        print(f"{len(problems)} {noun} in {args.check}")
        return 1
    print(f"{tables} tables and {len(columns)} columns mapped in {args.check}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
