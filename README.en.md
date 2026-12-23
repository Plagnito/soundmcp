# SoundMCP

[Documentation française](README.md) · [Toolsets, recipes, and release checks](docs/workflows.en.md) · [Changelog](CHANGELOG.md)

SoundMCP composes instrumental music and generates sound effects and looping ambiences for games and media. It runs locally on Node.js 18 or later. The Studio palette includes recorded instruments.

Run the server from PyPI with `uvx soundmcp`, or install it with
`pip install soundmcp` and run `soundmcp`. Use Python 3.10+ and Node.js 18+ on PATH.
The Python launcher writes renders to `~/.soundmcp/output` by default. Set
`SOUNDMCP_OUTPUT_DIR` to choose a different default for the server.

## Run in English

Set `SOUNDMCP_LANG=en` before starting the server or CLI and restart any running MCP server to apply it. Regional values such as `en-GB` and `en-US` also work. French is the default.

For an MCP client that uses `mcpServers`, add an `env` entry to the SoundMCP configuration. For a source checkout, replace the command with `node` and give the full path to `src/index.js` as the argument.

```json
{
  "mcpServers": {
    "soundmcp": {
      "command": "npx",
      "args": ["-y", "@plagnito/soundmcp"],
      "env": {
        "SOUNDMCP_LANG": "en"
      }
    }
  }
}
```

For the CLI, run these commands from a source checkout.

```bash
SOUNDMCP_LANG=en node src/cli.js help
SOUNDMCP_LANG=en node src/cli.js list
```

```powershell
$env:SOUNDMCP_LANG = 'en'
node src/cli.js help
node src/cli.js list
```

## Make music

1. Call `draft_music` with a brief such as “30 seconds for nighttime exploration, with a quiet flute and harp in D Lydian.” Add a `seed` to reproduce the arrangement. Use `instrument_roles` to assign a particular instrument to the melody, pad, arpeggio, bass, or countermelody.
2. Choose a candidate and use its `project_path` with `preview_music` or `inspect_score`. Set `inline_audio: true` for a short clip if your MCP client supports it.
3. Call `edit_music` for changes, or compare two arrangement choices at matched loudness with `compare_music_choices`.
4. Call `finish_music` with the chosen `project_path`. Use `format: "both"` for WAV and MIDI, `stems: true` for separate parts, and `bit_depth: 24` with `sampling_rate: 48000` for a production master. For game music, `adaptive` can export intro, loop, and outro WAVs with a manifest.

Briefs and key names accept English and French in either display language. For a stored project, use the section name from `inspect_score` or its one-based index. The aliases `Intro`, `Theme`, `Bridge`, and `Outro` work with the default draft sections.

### Develop an excerpt

Send `draft_music` a new `brief` and `source_excerpt: {"project_path": "...", "region": {"start_bar": 3, "bars": 3}}`. The draft carries over up to two bars of melody, the region’s dominant instruments, and its chords by default. Set `source_excerpt.preserve` to keep a subset of `motif`, `instruments`, and `harmony`. Use `inspect_score` to find the bars.

### Compare loop joins

Call `compare_music_choices` with `criterion: "loop"`. Each ranked WAV plays two turns at matched loudness near the join. An inline clip centers on the join. Limit the search with `region` or `section` and set `max_seconds` to the longest acceptable turn. Copy the chosen `files[].adaptive` into `finish_music` with the original `project_path` to export the three segments.

The [Web Audio example](examples/web-audio-adaptive/) loads the resulting manifest and schedules intro, loop, and outro on the audio clock. It has a dedicated music gain for game mixers.

### Web studio and MCP over HTTP

`npm start` serves the studio and the `/mcp` endpoint at `http://127.0.0.1:3000/`, reachable from this machine only. Paths received over HTTP must stay inside the output directory. The stdio server keeps unrestricted access to your files.

| Variable | Effect |
|---|---|
| `SOUNDMCP_HTTP_HOST` | Listening address, `127.0.0.1` by default. `0.0.0.0` opens it to the network and requires a token. |
| `SOUNDMCP_HTTP_TOKEN` | Token of at least 16 characters. MCP clients send it as `Authorization: Bearer`. Browsers ask for it as the password, with any user name. |
| `SOUNDMCP_HTTP_ALLOWED_HOSTS` | Accepted domain names, comma-separated, for example behind a proxy. Also requires a token. |

The studio speaks unencrypted HTTP. Outside a trusted network, put it behind an HTTPS proxy.

To render directly from a style, use `create_music` or the CLI.

```bash
node src/cli.js music ambient --dur 30 --key "D lydian" --seed 7 --no-loop --both --project
```

## Make sound effects and ambiences

- Use `list_catalog` with `category` set to `music`, `sfx`, `ambiences`, or `sounds` to find IDs.
- Use `create_sfx` for a one-shot effect and `create_ambience` for a seamless background loop. For multiple takes of an effect, set `variants.count` from 2 to 12.
- Use `design_sound` to create an editable patch. Audition it with `play_sound` or use `compare_sounds` to compare patches at matched loudness.
- Use `manage_outputs` with the render's `output_dir` to find registered files. Pass the relevant `file_id` back as `source_file_id` to revise a saved effect or ambience.

```bash
node src/cli.js sfx footstep --seed 7 --variants 4
node src/cli.js ambience rain --dur 30 --seed 7
```

The MCP tool catalog includes English parameter and result descriptions when English is enabled. The [French reference](README.md) contains more arrangement and synthesis examples.

## License

[MIT](LICENSE) · [Studio sample credits and licenses](banks/studio/CREDITS.md)
