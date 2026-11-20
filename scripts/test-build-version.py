"""UTC run identity stays stable regardless of publication date or attempt."""
import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location("build_version", Path(__file__).with_name("build-version.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
version = module.build_version
assert version("2026-11-17T00:30:00+02:00", 2027) == "v2026.11.16.2027"
assert version("2026-11-16T22:30:00Z", 2027) == "v2026.11.16.2027"
assert version("2026-11-16T22:30:00Z", 2028).endswith(".2028")
for stamp, run in (("2026-11-17", 1), ("bad", 1), ("2026-11-17T00:00:00Z", "1x")):
    try:
        version(stamp, run)
    except ValueError:
        pass
    else:
        raise AssertionError((stamp, run))
print("UTC original-run CalVer checks passed")
