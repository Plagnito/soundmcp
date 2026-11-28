# SoundMCP

SoundMCP is a local MCP server for composing instrumental music and creating
sound effects and looping ambiences for games and media. It exports WAV and
MIDI and includes the Studio sample banks.

## Run the server

Use Python 3.10 or later and install Node.js 18 or later. Make sure `node`
is on PATH. The Python distribution includes the JavaScript engine and its banks.

```sh
uvx soundmcp
```

You can also run `pip install soundmcp` and start the server with `soundmcp`.
For a client that uses the `mcpServers` configuration, add this entry.

```json
{
  "mcpServers": {
    "soundmcp": {
      "command": "uvx",
      "args": ["soundmcp"],
      "env": {
        "SOUNDMCP_LANG": "en"
      }
    }
  }
}
```

The server communicates over standard input and output. Renders go to
`~/.soundmcp/output` by default. Set `SOUNDMCP_OUTPUT_DIR` to change the
default, or pass `output_dir` to a tool for an individual render.

[English guide](https://github.com/Plagnito/soundmcp/blob/master/README.en.md) ·
[Documentation française](https://github.com/Plagnito/soundmcp/blob/master/README.md) ·
[Studio bank credits](https://github.com/Plagnito/soundmcp/blob/master/banks/studio/CREDITS.md)
