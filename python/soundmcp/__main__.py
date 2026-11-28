import argparse
from importlib.metadata import version
import os
from pathlib import Path
import shutil
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser(description="Start the local SoundMCP stdio server. Requires Node.js 18+.")
    parser.add_argument("--version", action="version", version=version("soundmcp"))
    parser.parse_args()

    node = shutil.which("node")
    if node is None:
        print("SoundMCP requires Node.js 18 or newer on PATH.", file=sys.stderr)
        return 1

    try:
        check = subprocess.run(
            [node, "-p", "Number(process.versions.node.split('.')[0]) >= 18"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=True,
        )
        if check.stdout.strip() != b"true":
            print("SoundMCP requires Node.js 18 or newer on PATH.", file=sys.stderr)
            return 1

        entry = Path(__file__).resolve().parent / "_engine" / "src" / "index.js"
        env = os.environ.copy()
        if not env.get("SOUNDMCP_OUTPUT_DIR"):
            env["SOUNDMCP_OUTPUT_DIR"] = str(Path.home() / ".soundmcp" / "output")
        command = [node, str(entry)]
        if os.name != "nt":
            os.execve(node, command, env)
        return subprocess.call(command, env=env)
    except (OSError, subprocess.CalledProcessError) as error:
        print(f"SoundMCP could not start Node.js: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
