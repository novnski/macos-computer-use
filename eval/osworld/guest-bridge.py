"""Answers one request for MacArena's guest server (vm_files/server/main.py) with upstream's own Flask
app, through its test client (docs/features/evaluation.md, "OSWorld port"). Runs inside the
disposable guest, in the conda environment upstream starts that server in, one process per request:

    python3 bridge.py <request.json> <response.json>

The request is {"method", "path", "headers", "body" (base64)}; the response is {"status", "headers",
"body" (base64)} or {"status": 599, "error"}.
"""

import base64
import json
import os
import sys
import traceback

request_path, response_path = sys.argv[1], sys.argv[2]
with open(request_path) as handle:
    request = json.load(handle)
try:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import main

    with main.app.test_client() as client:
        reply = client.open(
            request["path"],
            method=request["method"],
            headers=request["headers"],
            data=base64.b64decode(request["body"]),
        )
        answer = {
            "status": reply.status_code,
            "headers": {key: value for key, value in reply.headers.items() if key.lower() == "content-type"},
            "body": base64.b64encode(reply.get_data()).decode(),
        }
except BaseException as error:  # noqa: BLE001 - reported to the host harness
    answer = {"status": 599, "error": f"{type(error).__name__}: {error}\n{traceback.format_exc()[-1500:]}"}
with open(response_path, "w") as handle:
    json.dump(answer, handle)
