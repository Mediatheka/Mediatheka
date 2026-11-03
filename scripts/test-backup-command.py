"""Check actual integration-test argument rewriting without a database."""

import ast
import os
from pathlib import Path

path = Path("backend/appsettings/tests/test_postgres_backup_integration.py")
tree = ast.parse(path.read_text())
assignments = [
    node for node in ast.walk(tree)
    if isinstance(node, ast.Assign)
    and isinstance(node.targets[0], ast.Subscript)
    and isinstance(node.targets[0].value, ast.Name)
    and node.targets[0].value.id == "sql"
]
assert len(assignments) == 2
code = compile(ast.Module(body=assignments, type_ignores=[]), str(path), "exec")
for user in ("admin", "postgres"):
    before = ["psql", "--host", "postgres", "--username", user,
              "--dbname", "postgres", "--command"]
    sql = before.copy()
    previous = os.environ.copy()
    try:
        os.environ.update(PG_ADMIN_USER=user, PG_ADMIN_DB="postgres")
        exec(code, {"sql": sql, "db": "isolated_fixture", "os": os})
    finally:
        os.environ.clear()
        os.environ.update(previous)
    expected = before.copy()
    expected[4] = "ta_app"
    expected[6] = "isolated_fixture"
    assert sql == expected, (sql, expected)
print("Backup command hostname/database and username collision checks passed")
