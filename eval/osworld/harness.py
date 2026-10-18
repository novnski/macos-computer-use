"""Runs MacArena's own OSWorld-port setup and grading code on the host (docs/features/evaluation.md,
"OSWorld port").

Upstream's harness talks HTTP to a Flask server it starts in the guest (vm_files/server/main.py) and
CDP to the guest's Chrome. Here every request for that server is replayed instead through the
runner's SSH connection to the episode's guest: the runner (eval/lib/osworld.ts) answers our "exec"
messages with guest.exec, and eval/osworld/guest-bridge.py hands each request to upstream's own
Flask app with its test client, one process per request. Nothing else in upstream's code changes:
setup steps run through SetupController.setup, grading through DesktopEnv.evaluate.

Protocol (one JSON object per line): we write {"type": "exec", "command", "timeoutMs", "input"} to
stdout and read {"code", "stdout", "stderr", "ms"} from stdin; the last line we write is
{"type": "result", ...}. Upstream's logging and prints go to stderr.

    python -I -B harness.py check --macarena <dir> --tasks <dir>        support of every task (no VM)
    python -I -B harness.py setup|evaluate --macarena <dir> --task <json> --cache <dir> --vm-ip <ip>
        [--agent-failed]
"""

import argparse
import base64
import faulthandler
import json
import logging
import os
import signal
import sys
import time
import traceback
import types
from urllib.parse import urlparse

SERVER_PORT = 5000
CHROMIUM_PORT = 9222
GUEST_DIR = "/tmp/mcu-osworld"
# Upstream's install.sh starts main.py in this conda environment (vm_files/install.sh).
ACTIVATE = "source /opt/homebrew/Caskroom/miniconda/base/bin/activate server"

# Modules upstream imports at module level for graders no OSWorld-port task uses (OCR, audio and
# video comparison, Google Drive) or for its own .env loading. A stub fails only when called.
STUBBED = ["easyocr", "librosa", "acoustid", "fastdtw", "pydrive", "pydrive.auth", "pydrive.drive"]


class Unavailable:
    def __init__(self, name):
        self.name = name

    def __call__(self, *args, **kwargs):
        raise RuntimeError(f"{self.name} is not installed for the OSWorld-port harness")

    def __getattr__(self, attribute):
        return stub_attribute(self.name, attribute)


def stub_attribute(name, attribute):
    # Introspection (inspect.getmodule reads every module's __file__, as Playwright does for its
    # call stacks) must see a plain module: a callable __file__ hangs Playwright's driver start.
    if attribute.startswith("__"):
        raise AttributeError(attribute)
    return Unavailable(f"{name}.{attribute}")


def install_stubs():
    for name in STUBBED:
        module = types.ModuleType(name)
        module.__path__ = []
        module.__getattr__ = lambda attribute, name=name: stub_attribute(name, attribute)
        sys.modules[name] = module
    dotenv = types.ModuleType("dotenv")
    dotenv.load_dotenv = lambda *args, **kwargs: False
    sys.modules["dotenv"] = dotenv


class Runner:
    """The JSON-line channel to eval/lib/osworld.ts."""

    def __init__(self):
        self.out = os.fdopen(os.dup(1), "w", buffering=1)
        os.dup2(2, 1)
        sys.stdout = sys.stderr
        self.calls = []

    def exec(self, command, timeout_ms=150000, stdin=None):
        self.out.write(json.dumps({"type": "exec", "command": command, "timeoutMs": timeout_ms, "input": stdin}) + "\n")
        line = sys.stdin.readline()
        if not line:
            raise RuntimeError("runner closed the channel")
        return json.loads(line)

    def result(self, value):
        self.out.write(json.dumps({"type": "result", **value}, default=str) + "\n")


def quote(value):
    return "'" + value.replace("'", "'\\''") + "'"


def stage_guest(runner, macarena):
    """Copies upstream's server code and the bridge into the guest (outside the user's home)."""
    here = os.path.dirname(os.path.abspath(__file__))
    files = {
        "main.py": os.path.join(macarena, "vm_files/server/main.py"),
        "pyxcursor.py": os.path.join(macarena, "vm_files/server/pyxcursor.py"),
        "bridge.py": os.path.join(here, "guest-bridge.py"),
    }
    for name, path in files.items():
        with open(path, "rb") as handle:
            data = base64.b64encode(handle.read()).decode()
        reply = runner.exec(f"mkdir -p {GUEST_DIR} && base64 -D > {GUEST_DIR}/{name}", 60000, data)
        if reply["code"] != 0:
            raise RuntimeError(f"staging {name} in the guest failed: {reply['stderr'][-500:]}")


def install_bridge(runner, vm_ip, journal):
    """Routes every request for http://<vm_ip>:5000 through the guest bridge."""
    import requests

    original = requests.Session.send
    counter = {"n": 0}

    def send(session, request, **kwargs):
        url = urlparse(request.url)
        if url.hostname != vm_ip or (url.port or 80) != SERVER_PORT:
            return original(session, request, **kwargs)
        body = request.body
        if hasattr(body, "read"):
            body = body.read()
        if isinstance(body, str):
            body = body.encode()
        counter["n"] += 1
        n = counter["n"]
        path = url.path + (f"?{url.query}" if url.query else "")
        payload = json.dumps(
            {
                "method": request.method,
                "path": path,
                "headers": {key: value for key, value in request.headers.items() if key.lower() == "content-type"},
                "body": base64.b64encode(body or b"").decode(),
            }
        )
        req, resp = f"{GUEST_DIR}/req-{n}.json", f"{GUEST_DIR}/resp-{n}.json"
        # The bridge's own stdio go to a log file, so apps it starts never hold the SSH channel open.
        command = (
            f"cat > {req} && cd ~ && ( {ACTIVATE} >/dev/null 2>&1; python3 {GUEST_DIR}/bridge.py {req} {resp} )"
            f" </dev/null >>{GUEST_DIR}/bridge.log 2>&1; cat {resp}; rm -f {req} {resp}"
        )
        timeout = kwargs.get("timeout")
        if isinstance(timeout, tuple):
            timeout = timeout[-1]
        started = time.time()
        reply = runner.exec(command, int(max(150, (timeout or 0) + 30) * 1000), payload)
        entry = {"n": n, "method": request.method, "path": path, "sshCode": reply["code"], "ms": round((time.time() - started) * 1000)}
        response = requests.Response()
        response.url = request.url
        response.request = request
        try:
            answer = json.loads(reply["stdout"])
        except ValueError:
            answer = {"status": 502, "error": f"bridge gave no answer (ssh {reply['code']}): {reply['stderr'][-500:]}"}
        response.status_code = answer.get("status", 502)
        response.headers.update(answer.get("headers", {}))
        response._content = base64.b64decode(answer["body"]) if "body" in answer else (answer.get("error") or "").encode()
        response.encoding = "utf-8"
        entry["status"] = response.status_code
        if response.status_code != 200 or "error" in answer:
            entry["error"] = (answer.get("error") or response.text)[-600:]
        if path.endswith("/execute"):
            try:
                result = json.loads(response.content)
                entry["returncode"] = result.get("returncode")
                if result.get("returncode"):
                    entry["stderr"] = (result.get("error") or "")[-300:]
            except ValueError:
                pass
        journal.append(entry)
        return response

    requests.Session.send = send


def load_upstream(macarena):
    install_stubs()
    sys.path.insert(0, macarena)
    # proxy_pool reads its config relative to the working directory; a missing file means no proxies.
    from desktop_env.desktop_env import DesktopEnv
    from desktop_env.controllers.python import PythonController
    from desktop_env.controllers.setup import SetupController
    from desktop_env.evaluators import getters, metrics

    return DesktopEnv, PythonController, SetupController, getters, metrics


def make_env(macarena, vm_ip, cache, chromium_port=CHROMIUM_PORT):
    DesktopEnv, PythonController, SetupController, _, _ = load_upstream(macarena)

    class HarnessEnv(DesktopEnv):
        """DesktopEnv without a provider: the fields its __init__ sets for the UTM provider."""

        _platform = None

        @property
        def vm_platform(self):
            if self._platform is None:
                self._platform = self.controller.get_vm_platform()
            return self._platform

    env = HarnessEnv.__new__(HarnessEnv)
    env.provider_name = "utm"
    env.region = None
    env.client_password = "admin"
    env.screen_width = int(os.environ.get("SCREEN_WIDTH", 1920))
    env.screen_height = int(os.environ.get("SCREEN_HEIGHT", 1080))
    env.server_port, env.chromium_port, env.vnc_port, env.vlc_port = SERVER_PORT, chromium_port, 8006, 8080
    env.enable_proxy = False
    env.current_use_proxy = False
    env.os_type = "macOS"
    env.cache_dir_base = cache
    env.is_environment_used = False
    env.require_a11y_tree = False
    env.require_terminal = False
    env.action_space = "pyautogui"
    env._traj_no, env._step_no = 0, 0
    env.action_history = []
    env.vm_ip = vm_ip
    env.controller = PythonController(vm_ip=vm_ip, server_port=SERVER_PORT)
    env.setup_controller = SetupController(
        vm_ip=vm_ip,
        server_port=SERVER_PORT,
        chromium_port=chromium_port,
        vlc_port=8080,
        cache_dir=cache,
        client_password="admin",
        screen_width=env.screen_width,
        screen_height=env.screen_height,
    )
    return env


def check(macarena, tasks_dir):
    """Static support of every task: each setup step, getter and metric resolves in upstream's code."""
    _, _, SetupController, getters, metrics = load_upstream(macarena)
    results = []
    for directory, _, files in sorted(os.walk(tasks_dir)):
        for name in sorted(files):
            if not name.endswith(".json"):
                continue
            path = os.path.join(directory, name)
            with open(path) as handle:
                task = json.load(handle)
            reasons = []
            evaluator = task.get("evaluator", {})
            for step in (task.get("config") or []) + (evaluator.get("postconfig") or []):
                method = f"_{step.get('type')}_setup"
                if not hasattr(SetupController, method):
                    reasons.append(f"setup step {step.get('type')} has no upstream implementation")
            funcs = evaluator.get("func")
            funcs = funcs if isinstance(funcs, list) else [funcs]
            for func in funcs:
                if func != "infeasible" and not hasattr(metrics, str(func)):
                    reasons.append(f"metric {func} is not in upstream's metrics")
            for key in ("result", "expected"):
                configs = evaluator.get(key)
                configs = configs if isinstance(configs, list) else [configs]
                for config in configs:
                    if config and not hasattr(getters, f"get_{config.get('type')}"):
                        reasons.append(f"{key} getter {config.get('type')} is not in upstream's getters")
            results.append({"id": task.get("id"), "file": os.path.relpath(path, tasks_dir), "reasons": reasons})
    return results


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("phase", choices=["check", "setup", "evaluate"])
    parser.add_argument("--macarena", required=True)
    parser.add_argument("--tasks")
    parser.add_argument("--task")
    parser.add_argument("--cache")
    parser.add_argument("--vm-ip")
    parser.add_argument("--chromium-port", type=int, default=9222)
    parser.add_argument("--agent-failed", action="store_true")
    args = parser.parse_args()
    logging.basicConfig(stream=sys.stderr, level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
    # `kill -USR1 <pid>` writes every thread's Python stack to the log (for a phase that hangs).
    faulthandler.register(signal.SIGUSR1, all_threads=True)
    runner = Runner()
    if args.phase == "check":
        runner.result({"tasks": check(os.path.abspath(args.macarena), args.tasks)})
        return
    journal = []
    started = time.time()
    try:
        with open(args.task) as handle:
            task = json.load(handle)
        macarena = os.path.abspath(args.macarena)
        # The guest's Chrome port 9222 as the host reaches it (a lab VM forwards it to another port).
        env = make_env(macarena, args.vm_ip, os.path.abspath(args.cache), args.chromium_port)
        install_bridge(runner, args.vm_ip, journal)
        stage_guest(runner, macarena)
        env._set_task_info(task)
        env.setup_controller.reset_cache_dir(env.cache_dir)
        if args.phase == "setup":
            ok = env.setup_controller.setup(env.config, False)
            runner.result({"phase": "setup", "ok": bool(ok), "steps": len(env.config), "requests": journal, "seconds": round(time.time() - started, 1)})
        else:
            # Upstream grades "infeasible" by the agent's last action and scores 0 after any FAIL.
            env.action_history = ["FAIL"] if args.agent_failed else ["DONE"]
            score = env.evaluate()
            if isinstance(score, tuple):
                score = score[0]
            runner.result({"phase": "evaluate", "ok": True, "score": float(score), "requests": journal, "seconds": round(time.time() - started, 1)})
    except BaseException as error:  # noqa: BLE001 - reported to the runner, which decides
        traceback.print_exc()
        runner.result({"phase": args.phase, "ok": False, "error": f"{type(error).__name__}: {error}"[:2000], "requests": journal, "seconds": round(time.time() - started, 1)})


if __name__ == "__main__":
    main()
