import fcntl
import hashlib
import json
import os
import pathlib
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import termios
import time


def candidate_version(target, app, candidate):
    versions = {"220": "2.2.0+moonug.plugins.1", "221": "2.2.1+moonug.plugins.1", "221-p2": "2.2.1+moonug.plugins.2", "221-p3": "2.2.1+moonug.plugins.3", "241": "2.4.1+moonug.effect-stack.1"}
    assert candidate in versions, "Unsupported candidate version"
    version = versions[candidate]
    assert target in [str(app / "releases" / version), str(app / "releases" / (version + ".staging"))], "Only the exact candidate may run"
    return version


plugins = ["planning", "ponytail/package/.opencode/plugins", "ensemble", "agterm/opencode-v2", "vibeguard", "direnv", "auto-permissions"]
xdg = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]


def write_profile_config(config, paths, fixture, settings, phase):
    settings["plugins"] = paths
    (config / "opencode.json").write_text(json.dumps(settings))
    tui = [
        {"package": item, "options": {"manualFallback": True, "debug": True, "model": "fixture/review-failure", "timeoutMs": 10000}}
        if item == paths[-1] else item for item in [paths[0], paths[2], paths[-1]]
    ] + [{"package": str(fixture), "options": {"phase": phase}}]
    (config / "cli.json").write_text(json.dumps({"plugins": tui, "attention": {"notifications": False, "sound": False}}))


def run_tui(command, root, env, evidence, phase=None):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 48, 150, 0, 0))
    child = subprocess.Popen(command, cwd=root / "workspace", env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    output = bytearray()
    started = time.monotonic()
    sent = set()
    ready = None if phase else started
    failure = None
    try:
        while time.monotonic() - started < (150 if phase else 35) and child.poll() is None:
            marker = root / ("profile-" + str(phase) + ".json")
            if phase and ready is None and marker.exists():
                result = json.loads(marker.read_text())
                assert result.get("ok") is True, result
                ready = time.monotonic()
            progress = root / ("profile-" + str(phase) + "-progress.json")
            if phase and ready is None and time.monotonic() - started > 20 and not progress.exists():
                raise AssertionError("Fixture setup was not reached within 20s; inspect plugin config and terminal evidence")
            age = time.monotonic() - ready if ready is not None else -1
            schedule = [(0, b"/plugins"), (0.5, b"\r"), (4, b"\x1b"), (5, b"\x03"), (7, b"\x03")] if phase else [(12, b"/plugins"), (14, b"\r"), (27, b"\x1b"), (29, b"\x03"), (31, b"\x03")]
            for at, data in schedule:
                if age >= at and at not in sent:
                    os.write(master, data)
                    sent.add(at)
            if select.select([master], [], [], 0.2)[0]:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                output.extend(chunk)
                if b"\x1b[6n" in chunk:
                    os.write(master, b"\x1b[1;1R")
                if b"\x1b[c" in chunk:
                    os.write(master, b"\x1b[?1;2c")
        assert ready is not None, "Profile fixture did not complete"
    except Exception as error:
        failure = str(error)
        raise
    finally:
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGTERM)
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
        os.close(master)
        evidence.mkdir(exist_ok=True)
        (evidence / "terminal.raw").write_bytes(output)
        text = re.sub(r"\x1b\[[0-9;]*[Hf]", "\n", output.decode(errors="replace"))
        text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)", "", text)
        (evidence / "terminal.txt").write_text(text)
        progress = root / ("profile-" + str(phase) + "-progress.json")
        (evidence / "result.json").write_text(json.dumps({"exit": child.returncode, "elapsed": time.monotonic() - started, "sent": sorted(sent), "bytes": len(output), "failure": failure,
            "progress": json.loads(progress.read_text()) if phase and progress.exists() else None}))
    assert ready is not None, "Profile fixture did not complete"
    assert child.returncode == 0, "Owned TUI did not exit cleanly"
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    for plugin in ["ensemble.tui", "opencode.auto-permissions", "plan-review.tui", "agterm.status", "ensemble", "opencode-direnv", "opencode-plan-review", "opencode-vibeguard", "opencode.auto-permissions.server", "ponytail"]:
        assert plugin in lines and lines[lines.index(plugin) + 1] == "local", "Plugin not active: " + plugin
    assert "LoadError" not in text and "TypeError" not in text, "TUI emitted a runtime error"
    print(json.dumps({"evidence": str(evidence), "exit": child.returncode, "bytes": len(output)}))


def profile(target, root, policy, version):
    provider = json.loads((root / "fixture/provider.json").read_text())["provider"]
    assert re.fullmatch(r"http://127\.0\.0\.1:[0-9]+/v1", provider)
    assert (target / "host/launcher.sh").is_file() and not (target / "host/launcher.sh").is_symlink(), "Candidate must bind host/launcher.sh"
    for mode in ["provided", "absent"]:
        home = root / mode
        home.mkdir()
        app = home / ".local/share/opencode2"
        config = home / ".config/opencode2"
        data = app / "data/opencode"
        state = home / ".local/state/opencode2/opencode"
        cache = home / ".cache/opencode2/opencode"
        for directory in [app, config, data, state, cache, home / "workspace"]:
            directory.mkdir(parents=True, exist_ok=True)
        (app / "current").symlink_to(target, target_is_directory=True)
        shutil.copyfile(target / "host/launcher.sh", home / "launcher.sh")
        env = {"HOME": str(home), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "SHELL": "/bin/sh", "TERM": "xterm-256color", "COLORTERM": "truecolor",
               "OPENCODE_DISABLE_MODELS_FETCH": "1", "AGTERM_SESSION_ID": "", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"}
        ambient = [home / "ambient" / name for name in ["config", "data", "state", "cache"]]
        if mode == "provided":
            env.update(dict(zip(xdg, map(str, ambient))))
        sentinels = [directory / "opencode" for directory in ambient + [home / ".config", home / ".local/share", home / ".local/state", home / ".cache"]]
        for directory in sentinels:
            directory.mkdir(parents=True, exist_ok=True)
            (directory / "v1-sentinel").write_text("V1 acceptance sentinel\n")
        def snapshot():
            return {str(item): hashlib.sha256(item.read_bytes()).hexdigest() if item.is_file() else "directory"
                    for directory in sentinels for item in directory.rglob("*")}
        before = snapshot()
        paths = [str(target / "plugins" / name) for name in plugins]
        settings = {
            "model": "fixture/preference-a",
            "experimental": {"todo": True, "schedules": False, "image_generate": False, "media_blob": False},
            "agents": {"auto-permissions-reviewer": {"permissions": [{"action": "*", "resource": "*", "effect": "deny"}]}},
            "providers": {"fixture": {"package": "@opencode/ai/providers/openai-compatible", "settings": {"baseURL": provider, "apiKey": "fixture-only"},
                "models": {name: {"limit": {"context": 16000, "output": 1000}, "variants": [{"id": "low"}, {"id": "high"}]} for name in ["preference-a", "preference-b", "review-failure", "manual-deny", "manual-failure"]}}},
            "policies": [{"action": "provider.use", "resource": "*", "effect": "deny"}, {"action": "provider.use", "resource": "fixture", "effect": "allow"},
                         {"action": "integration.use", "resource": "mcp:*", "effect": "deny"}, {"action": "integration.use", "resource": "plugin:*", "effect": "deny"}] +
                        [{"action": "integration.use", "resource": "plugin:" + item, "effect": "allow"} for item in paths + [str(root / "fixture")]],
        }
        (state / "model.json").write_text(json.dumps({"recent": [{"providerID": "fixture", "modelID": "preference-a"}, {"providerID": "fixture", "modelID": "preference-b"}], "favorite": [], "variant": {}, "acceptanceUnknown": {"preserved": True}}))
        command = ["/usr/bin/sandbox-exec", "-p", policy, "/bin/sh", str(home / "launcher.sh")]
        for phase in [1, 2]:
            write_profile_config(config, paths, root / "fixture", settings, phase)
            printed = subprocess.run(command + ["--version"], cwd=home, env=env, capture_output=True, text=True, timeout=30)
            assert printed.returncode == 0 and printed.stdout.strip() == "opencode v" + version
            debug = subprocess.run(command + ["debug", "paths"], cwd=home, env=env, capture_output=True, text=True, timeout=30)
            assert debug.returncode == 0, debug.stderr
            actual = dict(line.split(None, 1) for line in debug.stdout.strip().splitlines())
            for key, value in {"data": data, "config": config, "state": state, "cache": cache}.items():
                assert actual[key].strip() == str(value), (key, actual)
            run_tui(command + ["--standalone"], home, env, home / ("phase-" + str(phase)), phase)
            assert snapshot() == before, "V1 sentinel paths were modified"
        shell = dict(line.split("=", 1) for line in (home / "workspace/shell-env.txt").read_text().splitlines() if "=" in line)
        for key in xdg:
            assert shell.get(key) == env.get(key), (key, "Launcher or shell changed ambient XDG")
        for file in [data / "opencode.db", data / "ensemble.db", state / "model.json", state / "auto-permissions/decisions.jsonl"]:
            assert file.is_file(), "Missing dedicated path: " + str(file)
        assert not (config / "ensemble.db").exists()


def main():
    os.umask(0o077)
    assert len(sys.argv) in (4, 5), "Expected target, isolated home, sandbox policy and optional version"
    candidate = sys.argv[4] if len(sys.argv) == 5 else "220"
    app = pathlib.Path.home() / ".local/share/opencode2"
    version = candidate_version(sys.argv[1], app, candidate)
    target = pathlib.Path(sys.argv[1])
    assert target.resolve(strict=True) == target
    (app / "checks").mkdir(parents=True, exist_ok=True, mode=0o700)
    root = pathlib.Path(sys.argv[2])
    assert str(root) == sys.argv[2] and root.resolve(strict=True) == root and root.parent == app / "checks" and re.fullmatch("upgrade-" + candidate + "-tui-[A-Za-z0-9-]+", root.name)
    policy = sys.argv[3]
    if candidate == "221-p3":
        profile(target, root, policy, version)
        return
    for name in ["config", "data", "state", "cache", "tmp", "workspace", "xdg"]:
        (root / name).mkdir()
    paths = [str(target / "plugins" / name) for name in plugins]
    (root / "config/opencode.json").write_text(json.dumps({
        "plugins": paths,
        **({"experimental": {"schedules": False, "image_generate": False, "media_blob": False}} if candidate in ("221", "221-p2") else {}),
        "agents": {"auto-permissions-reviewer": {"permissions": [{"action": "*", "resource": "*", "effect": "deny"}]}},
        "policies": [{"action": "provider.use", "resource": "*", "effect": "deny"}, {"action": "integration.use", "resource": "plugin:*", "effect": "deny"}] +
                    [{"action": "integration.use", "resource": "plugin:" + item, "effect": "allow"} for item in paths],
    }))
    env = {
        "HOME": str(root), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "SHELL": "/bin/sh", "TERM": "xterm-256color", "COLORTERM": "truecolor",
        "XDG_CONFIG_HOME": str(root / "xdg"), "XDG_DATA_HOME": str(root / "data"), "XDG_STATE_HOME": str(root / "state"), "XDG_CACHE_HOME": str(root / "cache"), "TMPDIR": str(root / "tmp"),
        "OPENCODE_CONFIG_DIR": str(root / "config"), "OPENCODE_DB": str(root / "data/opencode/opencode.db"),
        "OPENCODE_DATA_DIR": str(root / "data/opencode"), "OPENCODE_STATE_DIR": str(root / "state/opencode"), "OPENCODE_CACHE_DIR": str(root / "cache/opencode"),
        "OPENCODE_CONFIG_PROJECT_DISABLE": "1", "OPENCODE_DISABLE_MODELS_FETCH": "1", "OPENCODE_DISABLE_CLAUDE_CODE": "1",
        "AGTERM_SESSION_ID": "", "AGTERM_STATUS_WRAPPER": str(target / "plugins/agterm/agterm-agent-status.sh"), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
    }
    command = ["/usr/bin/sandbox-exec", "-p", policy, str(target / "host/bin/opencode")]
    printed = subprocess.run(command + ["--version"], cwd=root, env=env, capture_output=True, text=True, timeout=30)
    assert printed.returncode == 0 and printed.stdout.strip() == "opencode v" + version, "Candidate version check failed"
    run_tui(command + ["--standalone"], root, env, root)


if __name__ == "__main__":
    main()
