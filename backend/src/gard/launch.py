"""Read only per-service secrets mounted by the isolated Compose project."""

import asyncio
import os
import sys
from pathlib import Path


def main(role):
    for path in Path("/run/secrets").iterdir():
        if path.name in {
            "DEEPSEEK_API_KEY",
            "GARD_TRACE_PUBLIC",
            "GARD_TRACE_SECRET",
            "PYTHON_ES_API_KEY",
            "LOT_ES_USER",
            "LOT_ES_PASSWORD",
            "RAGFLOW_API_KEY",
            "GARD_SESSION_SECRET",
        }:
            os.environ[path.name] = path.read_text().strip()
    if role == "worker":
        from gard.chat_worker import serve

        asyncio.run(serve())
    elif role == "evaluate":
        import runpy

        sys.argv = ["gard.evaluate", *sys.argv[2:]]
        runpy.run_module("gard.evaluate", run_name="__main__")
    elif role == "api":
        import uvicorn

        uvicorn.run("gard.api:app", host="0.0.0.0", port=3002, access_log=False)
    else:
        raise ValueError("Unknown service")


if __name__ == "__main__":
    main(sys.argv[1])
