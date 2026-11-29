#!/usr/bin/env python3
"""Repeatable local checks. This never grants microphone access or installs Docker."""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent
AUDIT = ROOT / ".audit"
AUDIT.mkdir(exist_ok=True)
checks = []


def run_check(name, command):
    completed = subprocess.run(command, cwd=ROOT, capture_output=True, text=True)
    (AUDIT / f"{name}.log").write_text(completed.stdout + completed.stderr)
    checks.append({"check": name, "passed": completed.returncode == 0})
    if completed.returncode:
        print(completed.stdout + completed.stderr)
        raise RuntimeError(f"{name} failed")


def http_status(url):
    try:
        with urlopen(url, timeout=2) as response:
            return response.status, response.read().decode("utf-8"), response.headers.get_content_type()
    except HTTPError as error:
        return error.code, "", ""


def check_fresh_start():
    scratch = Path(os.environ.get("NOTEBOOK_VERIFY_SCRATCH", str(AUDIT)))
    scratch.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="wage-keyless-", dir=scratch) as temporary:
        checkout = Path(temporary)
        shutil.copy2(ROOT / "run.py", checkout / "run.py")
        shutil.copy2(ROOT / "voice_proxy.py", checkout / "voice_proxy.py")
        shutil.copytree(ROOT / "speech", checkout / "speech", ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        shutil.copytree(ROOT / "web", checkout / "web")
        assert not (checkout / ".env").exists()
        environment = {key: value for key, value in os.environ.items() if not any(token in key.upper() for token in ("API_KEY", "ACCESS_TOKEN", "SECRET", "PYTHONPATH", "PYTHONHOME"))}
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        environment.update({"HOST": "127.0.0.1", "PORT": str(port)})
        process = subprocess.Popen([sys.executable, "-u", "run.py"], cwd=checkout, env=environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            base = f"http://127.0.0.1:{port}"
            for _ in range(40):
                try:
                    status, body, _ = http_status(base + "/")
                    if status == 200:
                        break
                except (URLError, ConnectionError, TimeoutError):
                    pass
                if process.poll() is not None:
                    raise RuntimeError("Fresh server exited before it was ready; see .audit/fresh-start.log")
                time.sleep(0.1)
            else:
                raise RuntimeError("Fresh server did not become ready")
            assert "<html" in body.lower() and 'id="mic"' in body and "hisaboo" in body, "Main screen is not the app"
            status, content, mime = http_status(base + "/api/voice/status")
            assert status == 200 and '"configured": false' in content.replace('":false', '": false'), "Keyless status must report hosted voice as not configured"
            for name in ("core.js", "parser.js", "speech.js", "recorder.js", "voice-client.js", "app.js", "style.css", "business.html", "biz-app.js", "biz.css", "speech-session.js", "money.js", "dom.js"):
                status, content, mime = http_status(base + "/" + name)
                assert status == 200 and content, f"Missing asset: {name}"
                if name.endswith(".js"):
                    assert mime in ("application/javascript", "text/javascript"), mime
            for name in (".env", "BRIEF.md", "../BRIEF.md", "tests/core.test.mjs"):
                assert http_status(base + "/" + name)[0] == 404, f"Exposed project file: {name}"
            checks.append({"check": "fresh_keyless_main_screen_and_assets", "passed": True, "env_file": False, "external_packages": False})
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
            output = process.stdout.read()
            (AUDIT / "fresh-start.log").write_text(output)


try:
    run_check("node-tests", ["node", "--test", *[str(path.relative_to(ROOT)) for path in sorted((ROOT / "tests").glob("*.test.mjs"))]])
    for source in sorted((ROOT / "web").rglob("*.js")):
        if "vendor" not in source.relative_to(ROOT / "web").parts:
            name = str(source.relative_to(ROOT / "web")).replace("/", "-")
            run_check(f"syntax-{name}", ["node", "--check", str(source)])
    compile((ROOT / "run.py").read_text(), "run.py", "exec")
    compile((ROOT / "voice_proxy.py").read_text(), "voice_proxy.py", "exec")
    run_check("python-tests", [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py"])
    checks.append({"check": "python_server_syntax", "passed": True})
    check_fresh_start()
    checks.append({"check": "docker_execution", "passed": None, "reason": "Not exercised by this helper. Verify container startup separately; ci/github-actions.yml is an optional workflow template, not proof of a completed run."})
    checks.append({"check": "real_microphone_and_hindi_voice_audition", "passed": None, "reason": "Requires explicit microphone permission and a real-device listening test; mocks and typed input do not establish this."})
    result = {"local_checks_passed": True, "checks": checks}
except Exception as error:
    result = {"local_checks_passed": False, "error": str(error), "checks": checks}
    print(json.dumps(result, indent=2))
    (AUDIT / "verification.json").write_text(json.dumps(result, indent=2))
    sys.exit(1)
(AUDIT / "verification.json").write_text(json.dumps(result, indent=2))
print(json.dumps(result, indent=2))
