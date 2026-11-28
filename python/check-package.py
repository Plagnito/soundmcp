"""Check the installed SoundMCP console script from outside the source tree."""

import base64
from importlib.metadata import version
import json
import os
from pathlib import Path
import subprocess
import sysconfig
from tempfile import TemporaryDirectory


def request(launcher, cwd, env, method, **params):
    messages = [
        {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
        {"method": "notifications/initialized"},
        {"id": 2, "method": method, "params": params},
    ]
    result = subprocess.run(
        [launcher],
        cwd=cwd,
        env=env,
        input="".join(json.dumps({"jsonrpc": "2.0", **message}) + "\n" for message in messages),
        capture_output=True,
        encoding="utf-8",
        timeout=60,
    )
    assert result.returncode == 0, result.stderr
    initialized, reply = [json.loads(line) for line in result.stdout.splitlines()]
    assert initialized["result"]["serverInfo"] == {"name": "soundmcp", "version": version("soundmcp")}
    assert "error" not in reply, reply
    assert not reply["result"].get("isError"), reply
    return reply["result"]


def main():
    launcher = Path(sysconfig.get_path("scripts")) / ("soundmcp.exe" if os.name == "nt" else "soundmcp")
    with TemporaryDirectory(prefix="soundmcp-") as directory:
        root = Path(directory).resolve()
        home = root / "user home"
        home.mkdir()
        env = {**os.environ, "HOME": str(home), "USERPROFILE": str(home), "SOUNDMCP_TOOLSET": "compact"}
        env.pop("SOUNDMCP_OUTPUT_DIR", None)

        tools = request(launcher, root, env, "tools/list")["tools"]
        assert any(tool["name"] == "audition_sound" for tool in tools)
        render = request(
            launcher, root, env, "tools/call", name="audition_sound",
            arguments={"mode": "catalog", "sounds": ["piano", "harp", "strings"], "seed": 7},
        )
        wav = Path(render["structuredContent"]["path"])
        assert wav.resolve().is_relative_to(home / ".soundmcp" / "output"), wav
        data = wav.read_bytes()
        assert len(data) > 44 and data[:4] == b"RIFF" and data[8:12] == b"WAVE"
        uri = next(part["uri"] for part in render["content"] if part["type"] == "resource_link")
        resource = request(launcher, root, env, "resources/read", uri=uri.split("?")[0])["contents"][0]
        assert base64.b64decode(resource["blob"]) == data

        env["SOUNDMCP_OUTPUT_DIR"] = str(root / "custom output")
        render = request(
            launcher, root, env, "tools/call", name="audition_sound",
            arguments={"mode": "catalog", "sounds": ["piano"], "seed": 7},
        )
        assert Path(render["structuredContent"]["path"]).resolve().is_relative_to(root / "custom output")

        missing_node = subprocess.run([launcher], cwd=root, env={**env, "PATH": ""}, capture_output=True, timeout=10)
        assert missing_node.returncode == 1 and missing_node.stdout == b"", missing_node
        assert b"Node.js 18" in missing_node.stderr, missing_node.stderr

    print(f"SoundMCP {version('soundmcp')}: installed CLI, MCP, Studio WAV, resource read, output roots, and Node.js check passed.")


if __name__ == "__main__":
    main()
