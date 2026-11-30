"""start backend python application, read env var"""

from os import environ
from uuid import uuid4

import uvicorn

LOG_LEVEL = "info" if environ.get("DJANGO_DEBUG") else "error"
PORT = int(environ.get("APP_PORT", 8000))

if __name__ == "__main__":
    # Spawned and replacement workers inherit the same launcher identity.
    environ["APP_START"] = uuid4().hex
    uvicorn.run(
        "config.asgi:application",
        host="0.0.0.0",
        port=PORT,
        workers=4,
        log_level=LOG_LEVEL,
        # Authorization callback queries contain codes/state, even in debug.
        access_log=False,
        reload=False,
    )
