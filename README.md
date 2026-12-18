# opencad

**Describe a part. Get a checked, printable or machinable model.** opencad is an AI CAD agent for your
terminal: the model writes a parametric CAD script, builds it with a real CAD kernel, looks at it,
measures it, checks it against your spec, and exports STL, 3MF or STEP. Swap the model (Claude,
OpenAI, Gemini, local models) and swap the kernel (build123d, CadQuery, FreeCAD, smlibquery,
OpenSCAD) the same way.

```sh
opencad login anthropic      # or any other provider; or use a local model
opencad --view "a wall bracket for a 25 mm pipe, two M4 screw holes, printable without supports"
```

![The live view: the part, its spec checks and a slider for every dimension](docs/media/live-view.png)

`--view` (or `/view` in a session) opens the **live view** in your browser. It updates as the agent
builds, and every number at the top of the script becomes a slider: drag one and the part rebuilds in
tens of milliseconds, with the spec checks re-run each time. "Save to script" writes the values back.
See [CAD mode](#cad-mode).

![The design board: requirements proven by tool results, parts with their builds, decisions with what they were chosen over](docs/media/design-board.png)

Next to the 3D view is the **design board**. Before building anything that matters, the agent draws
the plan there: what the design must do, with numbers; the parts and how they join; and each decision
with the options it passed over and the check that will prove it. You approve the plan, or put
stickers on it ("why?", "lighter", "not needed", "use the low wing instead"), and the agent
re-plans. Every tool result lands on the board as evidence, and a requirement only turns green when a
result meets its number ("under 1.2 kg" is checked against the measured 1,087 g). A claim the result
contradicts gets the red pen. See [The design board](#the-design-board).

opencad is built on **coco**, a general coding agent, which is the same program: `coco` starts it for
code, `opencad` (or `coco --cad`) for parts.

## coco

A coding agent for your terminal. It reads and edits files, runs commands, searches your code and checks its own work, using Claude (Claude Haiku 5.5 by default), another hosted model (OpenAI, Gemini, xAI, Mistral, DeepSeek, Groq, OpenRouter and others), or a **local model** served by Ollama, LM Studio, llama.cpp, vLLM or any OpenAI-compatible endpoint. With a local model, nothing leaves your machine unless you ask it to fetch a web page; with a hosted model, your prompts and the files coco reads are sent to that provider.

```
✻ coco v0.1.0
  qwen3-coder:30b · ollama · 32k context
  ~/code/my-project

> fix the failing test in the parser

● Bash(npm test)
  └ Exit code 1
● Read(src/parser.ts)
  └ Read 212 lines
● Edit(src/parser.ts)
  └ Replaced 1 occurrence (+3 -1)
● Bash(npm test)
  └ 14 lines of output

● Fixed. `parseHeader` dropped the last field when the line had no trailing
  newline (src/parser.ts:88). All 42 tests pass now.
```

Its one runtime dependency is Anthropic's official SDK (`@anthropic-ai/sdk`), used to talk to Claude. Everything else, including the OpenAI-compatible and Ollama clients, is plain Node.js.

## Install

Requires Node.js 22.18 or newer and a running model server.

```bash
git clone https://github.com/ghanemja/cococode.git
cd cococode
npm install
npm link
```

`npm link` puts `coco` on your PATH. You can also run it in place with `node bin/coco.js`.

## Quick start

Start a model server and pull a model that supports tool calling:

```bash
ollama pull qwen3-coder
```

Then, in a project directory:

```bash
coco
```

coco finds the server, asks which model to use the first time, and remembers the answer. To run one prompt and exit:

```bash
coco -p "explain what src/index.ts does"
```

```bash
git diff | coco -p "write a commit message for this"
```

Check your setup at any time:

```bash
coco doctor
```

## Choosing a model

The model matters more than anything else. Three things to get right:

**Tool calling.** The agent works by calling tools. Models trained for it (Qwen3 / Qwen3-Coder, Devstral, Llama 3.1+, Mistral, gpt-oss, Gemma 4) are far more reliable. Models without native tool calling still work through a text protocol, which coco switches to automatically, but expect more mistakes.

**Context window.** The system prompt and tool definitions take about 3k tokens before any of your code is read. coco asks for a **32k** window by default and is comfortable at 64k:

```bash
coco --context 65536
```

On Ollama this matters especially. Ollama chooses a default context from your GPU memory (4k on cards under 24 GB), and a prompt that does not fit is truncated silently, so the model loses its instructions and tools without any error. coco talks to Ollama's native API and sets `num_ctx` on every request, which avoids this. If you point coco at Ollama's `/v1` endpoint instead, it cannot set the context and will warn you.

For LM Studio and llama.cpp the context is fixed when the model is loaded; set it there (`--ctx-size 32768` for `llama-server`). coco reads the loaded size and plans around it.

**Size.** Small models (under ~8B parameters) can handle single-step tasks but lose the thread on multi-step work. Use the largest model your hardware runs at a usable speed.

## Claude and other hosted models

When an Anthropic API key is available, coco uses **Claude Haiku 5.5** (`claude-haiku-5-5`) unless you name another model:

```bash
coco login anthropic                   # paste the key; it is checked, then saved (or: export ANTHROPIC_API_KEY=...)
coco                                   # Claude Haiku 5.5
coco --model claude-sonnet-5-5         # another Claude model
coco --model anthropic/claude-opus-5-5 # provider/model also works
```

`coco login <provider>` (or `/login` in a session) checks a key with the provider before saving it in
`~/.coco/credentials.json`, readable only by you and kept apart from settings files so it is never
committed by accident. `coco keys` shows which providers have one; `coco logout <provider>` removes it.
An environment variable or a key in settings wins over a saved one. `/model` lists the models of every
provider with a key, alongside local ones, Claude first.

The key can also go in settings (`providers.anthropic.apiKey`). Without an Anthropic key, coco looks for a running local server, then for any other hosted provider with a key set. Choose one explicitly with `--provider`:

| Provider | `--provider` | Key read from |
| --- | --- | --- |
| Anthropic (Claude) | `anthropic` | `ANTHROPIC_API_KEY` |
| OpenAI | `openai` | `OPENAI_API_KEY` |
| Google Gemini | `gemini` | `GEMINI_API_KEY` |
| xAI | `xai` | `XAI_API_KEY` |
| Mistral | `mistral` | `MISTRAL_API_KEY` |
| DeepSeek | `deepseek` | `DEEPSEEK_API_KEY` |
| Groq | `groq` | `GROQ_API_KEY` |
| OpenRouter | `openrouter` | `OPENROUTER_API_KEY` |
| Together | `together` | `TOGETHER_API_KEY` |
| Fireworks | `fireworks` | `FIREWORKS_API_KEY` |

Claude is reached through the Anthropic Messages API: native tool calling, image input, prompt caching and adaptive thinking, with the reasoning summaries shown as coco works. `thinking` in settings takes an effort level (`low`, `medium`, `high`, `xhigh`, `max`). For Claude Haiku 5.5, coco plans around a 100k-token context (the size up to which its lower price applies) and compacts before that; for other Claude models, 200k. Set `contextWindow` to change it. The other hosted providers use their OpenAI-compatible endpoints.

## Model servers

| Server | How coco finds it | Notes |
| --- | --- | --- |
| Ollama | `http://127.0.0.1:11434`, or `OLLAMA_HOST` | Native API; context window set per request |
| LM Studio | `http://127.0.0.1:1234/v1` | Start the local server from the Developer tab |
| llama.cpp | `http://127.0.0.1:8080/v1` | Run `llama-server` with `--jinja` |
| vLLM | `http://127.0.0.1:8000/v1` | |
| Jan, KoboldCpp, TabbyAPI | their default ports | |
| Anything OpenAI-compatible | `--base-url http://host:port/v1` | Add `--api-key` if it needs one |

Running servers are detected automatically. To be explicit:

```bash
coco --provider lmstudio --model qwen/qwen3-coder-30b
```

```bash
coco --base-url http://gpu-box:8000/v1 --model my-model
```

`coco models` lists every model on every server it can reach.

## Using it

Type a request and press enter. While the model works you can keep typing; messages are queued and delivered when it reaches a stopping point.

| Input | What it does |
| --- | --- |
| `@path` | Attach a file or directory listing (tab completes) |
| `/command` | Run a slash command (tab completes) |
| `!command` | Run a shell command yourself; the model sees the output |
| `#note` | Save a note to a memory file |
| `\` + enter, alt+enter, ctrl+j | New line |

| Key | What it does |
| --- | --- |
| esc | Interrupt the model. Twice on an empty prompt: rewind |
| shift+tab | Cycle permission mode: ask → accept edits → plan |
| ctrl+o | Toggle verbose tool output |
| ctrl+c | Clear input or interrupt; twice to exit |
| up / down | Prompt history. While the model works, up takes back the last queued message |
| ctrl+r | Search prompt history |
| ctrl+g, ctrl+x ctrl+e | Edit the prompt in `$VISUAL` / `$EDITOR` |
| ctrl+b | Move a running shell command to the background |
| ctrl+s | Stash the prompt; on an empty prompt, bring it back |
| ctrl+t | Show or hide the task list |
| ctrl+_ | Undo the last edit to the prompt |
| ctrl+a/e/k/u/w/y, alt+b/f/d | Line editing as in a shell |
| alt+p, alt+t | Switch model; turn thinking on or off |
| ? | On an empty prompt: show the shortcuts |
| ctrl+z | Suspend; `fg` resumes |
| ctrl+l | Clear the screen |

### Slash commands

| Command | Purpose |
| --- | --- |
| `/help` | Commands and shortcuts |
| `/model [name]` | Switch model |
| `/mode [name]`, `/plan` | Change permission mode |
| `/permissions [allow\|deny\|ask\|remove <rule>]` | View or edit permission rules |
| `/context` | What is using the context window |
| `/compact [focus]` | Summarize the conversation to free context |
| `/clear` | Start a new conversation |
| `/resume [id]` | Continue an earlier conversation |
| `/rewind` | Go back to an earlier message and/or undo file edits |
| `/init` | Generate a `COCO.md` for the project |
| `/memory` | Edit memory files |
| `/review [target]` | Review uncommitted changes or a branch |
| `/usage` | Tokens, speed and duration for the session |
| `/status`, `/doctor [probe]` | What is configured, and whether it is healthy; `probe` tests the model with live tool calls |
| `/config [get\|set]` | View or change settings |
| `/think [on\|off\|level]` | Model reasoning |
| `/output-style [name]` | default, explanatory, learning, or your own |
| `/agents`, `/skills`, `/hooks`, `/mcp` | List what is installed |
| `/todos`, `/bashes` | The task list and background shells |
| `/add-dir <path>` | Allow work in another directory |
| `/export [file]`, `/copy` | Save the conversation as Markdown; copy the last reply |
| `/rename <name>`, `/branch [name]` | Name the session; continue in a copy of it |
| `/diff` | Uncommitted changes in the project |
| `/btw <question>` | A side question that stays out of the conversation |
| `/recap` | Summarize the session so far |
| `/cd <dir>` | Change the working directory |
| `/autocompact [on\|off]` | Automatic summarizing |
| `/security-review` | Review pending changes for security problems |
| `/reload-skills` | Re-read commands, skills, agents and memory from disk |
| `/verbose`, `/exit` | |

## CAD mode

`opencad` (the same as `coco --cad`) is the CAD agent. The model writes a parametric script, builds
it with a CAD kernel, looks at the result, checks it against a spec, and exports files for printing or
machining.

```sh
opencad                         # auto: picks the kernel each task needs
opencad --kernel build123d      # or fix one; /kernel switches mid-session (/kernel auto goes back)
opencad --view                  # and open the live view
opencad doctor                  # which kernels are installed, and how to add the others
```

Kernels are swappable, like models:

| Kernel | Language | Exact solids | Exports | Install |
| --- | --- | --- | --- | --- |
| `build123d` | Python | yes | STEP, STL | `pip install build123d` |
| `smlibpy` | Python (build123d-style, on NVIDIA SMLib) | yes | STEP, STL | `pip install smlibpy` (Linux, macOS, Windows) |
| `smlibquery` | Python (CadQuery-style, on NVIDIA SMLib) | yes | STL | from [caddy](https://github.com/ghanemja/caddy) (`pip install smlibquery` once it is on PyPI); Python 3.12, Linux and Windows |
| `cadquery` | Python | yes | STEP, STL, 3MF | `pip install cadquery` (in its own environment if build123d is installed) |
| `freecad` | Python (Part workbench) | yes | STEP, STL, IGES | FreeCAD 1.0; uses FreeCAD's own Python |
| `openscad` | OpenSCAD | no (mesh) | STL, 3MF | your package manager |

**Auto mode** (the default, `/kernel auto`) picks the kernel per task from what the task needs, and
says why in one line. For example:

- "send it to the machine shop" needs STEP, so OpenSCAD is ruled out;
- "sheet metal with a flat pattern" picks FreeCAD;
- "a NACA wing" picks build123d for its lofts;
- "class-A NURBS surface" picks smlibpy;
- "USD for Isaac Sim" picks smlibquery;
- "as an OpenSCAD file" picks OpenSCAD.

The choice is made from rules, not by the model, so it is the same every time, and the system prompt
(and its cache) stays the same across tasks. When a kernel you need is not installed, it says what is
missing.

Every kernel can also write **3MF**, the format slicers prefer: kernels that cannot write it natively get
one made from their mesh. `/slice` writes the part as 3MF and opens it in your slicer (Bambu Studio,
OrcaSlicer, PrusaSlicer, Cura or SuperSlicer, whichever is installed, or `cad.slicer` in settings); the
live view has the same button.

The Python kernels stay loaded between builds, so a rebuild takes milliseconds rather than the second
or two it takes to load OpenCascade. Each kernel can have its own Python (`cad.kernels.<name>.python`),
since CadQuery and build123d often need different versions of OpenCascade.

Any other kernel, such as Onshape or a commercial one, can be added with a command that speaks the
same small JSON protocol as `drivers/coco_cad_driver.py`:

```json
{
  "mode": "cad",
  "cad": {
    "kernel": "build123d",
    "python": "/path/to/venv/bin/python",
    "kernels": {
      "cadquery": { "python": "/path/to/other/venv/bin/python" },
      "freecad": { "python": "/Applications/FreeCAD.app/Contents/Resources/bin/python" },
      "onshape": { "command": ["onshape-bridge"], "label": "Onshape", "formats": ["step", "stl"], "brep": true }
    }
  }
}
```

The CAD tools:

- **CadRun** builds a script and reports each body's size, volume and faces, or the error with its line.
- **CadRender** draws four views. Models that accept images see the picture; the others get a
  written description built from cross-sections, so vision is optional.
- **CadInspect** takes a section, measures wall thickness, or finds overhangs.
- **CadCheck** checks the part against a spec file: size, volume, holes, bed fit, minimum wall and
  overhang for printing, and exact solids and STEP output for machining.
- **CadExport** writes STL, 3MF or STEP where you want them.
- **MeshAnalyze** measures any mesh or scan (STL, OBJ, PLY, XYZ point clouds). It finds the flat
  faces, cylinders and spheres the part is made of, thicknesses between opposite faces, hole
  patterns and the standard size each hole matches, in a frame where the part rests on z = 0.
  It also cuts sections, and compares a rebuilt model with the original after aligning the two:
  the deviation is painted on the part in the live view, and the differences are named as
  features ("Boss at (0, 0, 8): ⌀18 in the scan, ⌀17 in the CAD. Likely boss_d = 17; try
  boss_d = 18", "The scan has a ⌀3.4 hole at (23, 13) that the CAD does not: M3 clearance").
- **PartLookup** knows standard parts and the feature that receives each: clearance and tap
  holes, heat-set inserts (hole, depth, minimum thickness), socket, countersunk and hex screws
  (counterbores), nuts (nut traps), washers, ball and roller bearings (seats and shoulders),
  O-rings and glands, DIN 471/472 circlips, keys and G pipe threads. Say "M3 heat-set insert" or
  "608 bearing" and the agent models the right hole. The tables come from
  [bd_warehouse](https://github.com/gumyr/bd_warehouse) (Apache-2.0, in `data/parts`).

- **CadSimulate** runs a stress analysis on the part (finite elements on a voxel model, a few
  seconds): say where it is held and where the load goes in words ("the x- face", "the four
  holes"), pick a material, and it reports the safety factor, the weakest spot and how far the
  part bends, with the stress painted on the part. Checked against beam theory: tip deflection
  within 0.5%, stress within 3% (see [docs/fea-validation.md](docs/fea-validation.md)). Printed
  parts are also checked for layer adhesion.
- **CadDrawing** makes the drawing a machine shop asks for: orthographic views with hidden lines,
  a section, an isometric, dimensions from a datum, hole callouts (`4× Ø6.6 THRU / CBORE Ø11
  DEEP 5.4`), ISO 2768 general tolerances and a title block, as SVG and PDF, plus DXF profiles for
  laser and waterjet cutting.
- **CadAssembly** checks several parts together: where they collide and by how much (painted red
  in the live view), the gaps between them, how far a lid opens or a slide travels before it
  hits something, a bill of materials with mass per part, and the centre of gravity. With a body named `wing`,
  it reports the CoG as a percentage of the mean aerodynamic chord, and says what to move to balance the plane.
- **CadStackup** answers "will it always fit?": worst-case, RSS and Monte Carlo stack-ups with
  each dimension's share of the variation, and ISO 286 limits and fits (`8H7/g6`) and ISO 2768
  general tolerances computed, not looked up.

![Deviation between a scan and a rebuild, painted on the part](docs/media/deviation-map.png)

![A drawing made by CadDrawing](docs/media/drawing-example.png)

![Stress in a printed shelf bracket under a 75 N load: safety factor 0.54, it needs a deeper arm](docs/media/stress-map.png)

Builds run as a separate program, so coco asks before running a Python script, as it does for shell
commands. OpenSCAD scripts cannot touch your files and run without asking. Build output goes to
`.coco/cad/`.

### From a photo

Give a vision model a picture of the part (`@photo.jpg` in a session, `--image photo.jpg` with `-p`):
a broken clip, a bracket, a sketch on paper. It describes the features it sees, uses a coin, ruler or
card in the picture for scale or asks you for the one or two measurements that matter, writes the
measured ones into the spec with tight tolerances, and compares its render with the photo before it
is done.

### From a mesh or a scan

Hand it an STL you downloaded, or a scan from a phone or a structured-light scanner, and ask for an
editable model. It doesn't wrap the triangles in a STEP file. It measures the mesh with
`MeshAnalyze` and writes down the design intent, for example: "8 mm plate, ⌀18 boss, 4 × M3
clearance on 46 × 26". It then rebuilds that as a parametric script and checks the rebuild against
the original surface. You get a deviation figure (95% of the surface within 0.05 mm, say) and the
places that still differ.

### Built-in CAD skills

CAD mode loads skills that hold the workflows and the standard sizes a designer would otherwise look
up:

| Skill | What it covers |
| --- | --- |
| `mesh-to-cad` | Reverse engineering a mesh or scan into features, snapping measurements to design values, proving the rebuild |
| `reconstruct-from-images` | Photos, sketches and drawings: scale references, projection methods, measured and estimated dimensions |
| `parametric-design` | Parameters and ranges, derived values, feature order, robust references, part families |
| `design-for-3d-printing` | FDM, SLA and SLS rules: orientation, walls, overhangs, bridges, holes, clearances |
| `design-for-machining` | CNC rules, setups and datums, ISO 2768 general tolerances, the STEP hand-off |
| `fits-and-fasteners` | ISO 273 clearance holes, tap drills, screws, nuts, heat-set inserts, bearings, ISO 286 fits |
| `sheet-metal` | Bend radius, K-factor and flat pattern, flange length, reliefs, hole spacing |
| `mechanisms` | Snap fits, living hinges, print-in-place joints, gears, pins and slides |
| `assemblies` | Multi-part scripts, interference and motion checks, BOM with bought parts, mass, design for assembly |
| `technical-drawings` | What a shop needs on a drawing, views and sections, datums, hole and thread callouts, GD&T as notes |
| `tolerance-stackup` | Dimension chains, worst case vs RSS vs Monte Carlo, which tolerance to tighten, ISO fits |
| `everyday-parts` | Defaults for one-line requests: enclosures, Raspberry Pi and fan and NEMA mounts, brackets and their loads |

They are original summaries written from engineering references, published papers and
manufacturer design guides, listed in [skills/REFERENCES.md](skills/REFERENCES.md). The tables were
checked against those sources. A skill of the same name in `.coco/skills/` replaces the built-in one,
so you can put your own shop's rules there (your printer's hole allowance, your fabricator's
K-factor).

### The live view

`/view` (or `--view`) serves a page at `http://127.0.0.1:<port>/?t=<token>` and opens it. It shows
the last build in 3D (drag to orbit, shift-drag to pan, scroll to zoom), its size and volume, the
checks of the last spec used with CadCheck, a slider for each top-level number in the script, and
download links for the files. A range can be given in a comment, as OpenSCAD's Customizer reads
them: `width = 80  # [40:160]` or `hole = 5.5  # [3:0.5:12]`.

The sliders rebuild only the script content that you approved the agent to run: if the file changes
afterwards, they stop until the agent builds it again. The page answers only on 127.0.0.1, and only
with the random token in its address.

### The design board

The live view's **Board** tab is the design's record. It is kept in `.coco/cad/board.json`, with a
readable `decisions.md` beside it. The agent writes to it with the `CadBoard` tool:

- **Must do.** Requirements as sticky notes, each naming the check that proves it.
- **Parts.** One card per part, with a picture from the last build and a status (planned, modelled,
  checked, failed), and the links between them labelled with the fit or the fastener.
- **Decisions.** What was chosen, what it was chosen over (struck through, one click to "use this
  instead"), why, and the proof.
- **Questions.** Questions with option buttons, and the evidence timeline: every CadRun, CadCheck,
  CadSimulate, CadAssembly and CadStackup result, numbered.

Proof comes from tools, not from the model. The `prove` op takes the newest result of the named check,
reads the number the requirement states (`SF ≥ 2`, `under 1.2 kg`, `deflection < 0.5 mm`, `25-33% MAC`)
and marks it met or failed itself. If the agent claims pass and the tool says otherwise, the board
writes the correction in red.

When you are watching, the agent stops after drawing the plan and waits for **Approve plan**.
Stickers and answers reach it as messages starting with `[board]`, the same as typing.

### opencad bench

`opencad bench` scores a model at designing parts, so a change to the prompts, skills or tools can be
measured. There are 30 tasks in eight categories: simple parts, printability (walls, overhangs, bed
fit), standard-part fits (608 bearing, heat-set inserts, NEMA 17, 2020 extrusion), enclosures with
lids, load-bearing parts, mass, an RC plane's balance, and shapes. Each task is a prompt in a user's
words and a spec. The agent gets a fresh folder, designs and builds the part on its own, and then the
bench checks the final build itself, so the model's own claims do not count. Besides size, holes and
printability, a spec can require a safety factor from the FEA that CadSimulate runs, no interference
between bodies, a mass and centre of gravity, a balance point on the wing's mean aerodynamic chord, or a
surface deviation from a reference mesh (see `src/cad/spec.ts`). A requirement the kernel cannot meet,
such as STEP from OpenSCAD, counts as not met.

```sh
opencad bench --model claude-haiku-5-5 --kernel build123d
opencad bench --provider ollama --model qwen3-coder:30b --tasks plate,spacer --repeat 3
opencad bench --model claude-haiku-5-5 --compare bench/results/2026-12-01T10-00-00Z-claude-haiku-5-5.json
opencad bench --oracle
```

`--repeat N` runs each task N times and reports the pass rate and pass@N per part. Every run is saved
to `bench/results/<time>-<model>.json` (or `--out`), and `--compare` lists the regressions and
improvements against an earlier one. The table has a category column and pass rates per category, and
reports tokens and estimated cost per task (list prices in `src/agent/pricing.ts`).

`--oracle` needs no model. It builds each task's reference solution (`bench/reference/<id>.py`) with
build123d and grades it, then builds the deliberately wrong `<id>.bad.py` variants, which must fail.
This shows that every task can be solved and that every grader tells a right part from a wrong one.
Use `--python` or `cad.python` to name a Python that has build123d.

### Prompt caching and token savings

Every request starts with the same bytes, so the provider's prompt cache can reuse that part. The
system prompt is sent as two cached blocks. The first is stable and shared across sessions. The
second holds the session's environment and memory. Subagents on the session model get the main
conversation's exact tools and system prompt. Their role, task and tool limits go in their first
message, and the tool limits are enforced when a tool is called. Compaction asks for the summary as
one more turn of the conversation, so the conversation is read from cache instead of sent again.
If that would not fit, compaction falls back to a trimmed transcript. Hand-offs use a compact
structured format that keeps paths, numbers and commands exactly:

- subagent reports: `STATUS/RESULT/FINDINGS/CHANGED/OPEN`
- summaries: `GOAL/DECISIONS/FILES/ERRORS/STATE/NEXT`

To compare with the old behaviour, run the bench with sharing on and then off:

```sh
opencad bench --model claude-haiku-5-5 --out shared.json
COCO_PREFIX_SHARING=0 opencad bench --model claude-haiku-5-5 --out unshared.json
```

`COCO_COMPACT_HANDOFFS=0` brings back the prose hand-offs. Without an API key,
`node --test test/cache-sharing.test.ts` replays a scripted session against a simulation of
Anthropic prompt caching. In that simulation the cached share of prompt tokens rises from 52% to
71%, and the estimated cost falls by 16%. This is a simulation, not a measurement on the live API.

## Tools

| Tool | What it does |
| --- | --- |
| `Read` | Read files (text, notebooks, images for vision models), with paging |
| `Edit` | Replace text in a file; tolerates whitespace mismatches |
| `Write` | Create or overwrite a file |
| `NotebookEdit` | Edit Jupyter notebook cells |
| `Bash` | Run shell commands; working directory persists; background mode |
| `BashOutput`, `KillShell` | Follow or stop background commands |
| `Glob`, `Grep` | Find files and search contents, respecting `.gitignore` (uses ripgrep when installed) |
| `WebFetch`, `WebSearch` | Fetch a page as Markdown; search (DuckDuckGo, or your SearXNG) |
| `TodoWrite` | Keep a task list for multi-step work |
| `Agent` | Delegate a task to a subagent with its own context |
| `AskUserQuestion` | Ask you to choose between options |
| `EnterPlanMode`, `ExitPlanMode` | Switch to planning; present a plan for approval |
| `Skill` | Load a skill's instructions |
| `mcp__server__tool` | Tools from MCP servers |
| `ListMcpResources`, `ReadMcpResource` | Resources offered by MCP servers |
| `ToolSearch` | Load MCP tools that are not in the prompt yet (see MCP servers) |

Before a file can be edited it has to be read, with `Read` or by showing it in the shell (`cat`, `head`, `tail`, `sed -n`). If the file changed after that, the edit is applied only when the text to replace still matches exactly once; otherwise the model is told to read it again. Change is judged by content, not by timestamp. Files that are not UTF-8 are refused, not rewritten. A shell command that outlives its timeout is not killed: it carries on in the background and the model gets the id to follow it.

## Permissions

By default coco asks before it changes anything.

- **Reads** inside the project are allowed. Outside it, coco asks.
- **Edits** ask, showing the diff first.
- **Shell commands** ask, except ones that only read (`ls`, `git status`, `grep` and similar) and stay inside the project. Anything coco cannot analyze in advance, such as command substitution or a variable in a path, asks.
- **Web and MCP tools** ask the first time.
- **Files that decide what runs on your machine** always ask, in every mode short of `bypassPermissions`: `.git/`, coco and Claude settings files, `.mcp.json`, shell startup files and `~/.ssh`. A general `Edit` rule does not cover them; a rule has to name the file.

Each prompt offers "yes", "yes, and don't ask again" (which saves a rule), or "no" with room to say what to do instead.

Modes, cycled with shift+tab or set with `--permission-mode`:

| Mode | Behaviour |
| --- | --- |
| `default` | Ask as described above |
| `acceptEdits` | File edits in the project are applied without asking |
| `plan` | Read-only. The model researches, then presents a plan for approval |
| `dontAsk` | Anything not already allowed is refused |
| `bypassPermissions` | Never ask. Only for sandboxes and containers |

Rules live in settings files and take the form `Tool` or `Tool(specifier)`:

```json
{
  "permissions": {
    "allow": ["Bash(npm test:*)", "Bash(git diff *)", "Edit(src/**)"],
    "ask": ["Bash(git push:*)"],
    "deny": ["Read(.env)", "Read(secrets/**)", "WebFetch"]
  }
}
```

Deny beats ask beats allow. Path rules follow gitignore conventions (`//abs`, `~/home`, `/from-project-root`, `relative`). A compound command such as `a && b` is allowed only if every part is, and an ask or deny rule on any part applies to the whole line. `Edit` rules cover every tool that changes files and `Read` rules cover `Glob` and `Grep`; a bare `Write`, `NotebookEdit`, `Glob` or `Grep` rule means just that tool. `Read` and `Edit` deny rules also block shell commands that name those paths, on a best-effort basis: they are a guard against accidents, not a sandbox.

## Memory

coco loads instruction files into every session:

- `~/.coco/COCO.md` for all your projects
- `COCO.md` (or `AGENTS.md`) in the project, and in each directory down to where you started
- `COCO.local.md` for notes you keep out of git

Files can pull in others with `@path/to/file` (up to five levels deep). Run `/init` to have the model write a first `COCO.md`, `/memory` to edit, or start a line with `#` to add a note.

**Rules.** Every Markdown file under `.coco/rules/` (and `~/.coco/rules/`) is loaded too. A rule with `paths` in its front matter is held back until the model works on a matching file:

```markdown
---
paths: src/api/**/*.ts
---
Handlers validate their input with zod before touching the database.
```

**Nested instructions.** A `COCO.md` in a subdirectory is not loaded at start. It is delivered the first time the model reads or edits a file below that directory, so a large repository does not pay for instructions it never needs. `claudeMdExcludes` (a list of globs) skips files; `node_modules` is skipped by default.

**Auto memory.** The model keeps its own notes for each repository in `~/.coco/projects/<project>/memory/`. The first 200 lines (or 25 KB) of `MEMORY.md` there are loaded at the start of every session, and the model can read and write that directory without asking. Turn it off with `"autoMemoryEnabled": false`.

After the conversation is summarized, the project's memory files, the approved plan, the task list, up to five recently read files and the skills in use are put back, so a long session does not forget its instructions.

## Extending it

**Custom commands.** A Markdown file at `.coco/commands/fix-issue.md` becomes `/fix-issue`. Subdirectories become namespaces (`/git:sync`).

```markdown
---
description: Fix a GitHub issue
argument-hint: <issue number>
allowed-tools: Bash(gh issue view:*)
---
Fix issue #$1. Current branch: !`git branch --show-current`
```

`$ARGUMENTS` and `$1`…`$9` are filled in; `` !`cmd` `` (or a fenced block opened with three backticks and `!`) is replaced by the command's output when `allowed-tools` permits it.

**Subagents.** `.coco/agents/reviewer.md` defines an agent the model can delegate to. Built in: `general-purpose`, `explore` (read-only search) and `plan`.

```markdown
---
name: reviewer
description: Reviews a change for bugs. Use after writing code.
tools: Read, Grep, Glob, Bash
disallowedTools: Write
maxTurns: 30
skills: house-style
---
You are a meticulous code reviewer...
```

`tools` and `disallowedTools` limit what the agent can use, `model` picks another model for it, `maxTurns` bounds it, `skills` loads those skills into it from the start, and `omitClaudeMd: true` leaves the project memory out. Names are matched without regard to case. `--agents '<json>'` defines agents for one run, and `--agent <name>` (or the `agent` setting) runs the main conversation as that agent, with its prompt, tools and model. A subagent cannot start further subagents.

**Skills.** `.coco/skills/<name>/SKILL.md` holds instructions the model loads when a task matches the skill's description. Skills are also available as `/name`.

```markdown
---
description: Cut a release. Use when asked to publish a new version.
argument-hint: <version>
allowed-tools: Bash(git tag *), Bash(npm version *)
disable-model-invocation: true
---
Release $0. Notes template: ${COCO_SKILL_DIR}/notes.md
Current tags: !`git tag --list`
```

| Field | Meaning |
| --- | --- |
| `description`, `when_to_use` | What the model reads when deciding whether to load the skill |
| `argument-hint`, `arguments` | Shown in completion; `arguments: [issue, branch]` names them for `$issue`, `$branch` |
| `allowed-tools` | Rules approved for the rest of the session once the skill is used; also what its inline `!` commands may run |
| `disable-model-invocation: true` | Only you can run it, as `/name` |
| `user-invocable: false` | Only the model can load it; hidden from `/` completion |
| `context: fork`, `agent` | Run the skill in a subagent (of the named type) and return its report |

In a skill, `$ARGUMENTS` is everything typed after the name, `$0`, `$1`… and `$ARGUMENTS[0]`… are single arguments counted from zero, and `${COCO_SKILL_DIR}`, `${COCO_SESSION_ID}` and `${COCO_PROJECT_DIR}` are filled in (the `CLAUDE_` spellings work as well). Write `\$1` for a literal `$1`.

**Output styles.** `.coco/output-styles/<name>.md` adds to the system prompt; select with `/output-style`.

**Hooks.** Commands that run at points in the agent's work, configured in settings:

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "npx prettier --write \"$(jq -r .tool_input.file_path)\"" }] }
    ]
  }
}
```

Events: `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PostToolUseFailure`, `UserPromptSubmit`, `Stop`, `SubagentStart`, `SubagentStop`, `PreCompact`, `PostCompact`, `SessionStart`, `SessionEnd`, `Notification`. A hook receives JSON on stdin. Exit code 2 blocks the action and feeds stderr back to the model; JSON on stdout can allow, deny or rewrite a tool call (`hookSpecificOutput.permissionDecision`, `updatedInput`), answer a permission prompt, add context, or stop the turn (`"continue": false`).

| Handler | What it does |
| --- | --- |
| `{ "type": "command", "command": "..." }` | Runs a shell command |
| `{ "type": "http", "url": "...", "headers": {...}, "allowedEnvVars": [...] }` | POSTs the event; a 2xx reply's body is read like a command's output. Headers may use `$NAME` for the listed variables only |
| `{ "type": "prompt", "prompt": "...", "model": "..." }` | Asks the model to judge the event; it answers `{"ok": true}` or `{"ok": false, "reason": "..."}` |

Any handler can carry `"if": "Bash(git push *)"` to run only for matching tool calls, and `"timeout"` in seconds. Defaults follow Claude Code: 600 seconds for a hook, 30 for `UserPromptSubmit` and prompt hooks, and a shared 1.5 seconds at `SessionEnd`. A matcher made of names (`Edit|Write`) matches exactly; anything else is a regular expression. Hook output added to the conversation is capped at 10,000 characters. A `Stop` hook that keeps blocking is overridden after eight rounds, so it cannot hold a turn open forever. `"disableAllHooks": true` switches hooks off.

**MCP servers.** Connect tools over the Model Context Protocol (stdio, streamable HTTP or SSE):

```bash
coco mcp add files -- npx -y @modelcontextprotocol/server-filesystem ~/Documents
```

```bash
coco mcp add --transport http docs https://example.com/mcp
```

```bash
coco mcp add-json docs '{"type":"http","url":"https://example.com/mcp","headers":{"Authorization":"Bearer ${DOCS_TOKEN}"}}'
```

Project servers go in `.mcp.json`. `/mcp` lists servers and their tools; `/mcp disable <name>` and `/mcp enable <name>` switch one off and on, and `/mcp reconnect <name>` restarts it. A server that drops is reconnected the next time it is used.

Every tool definition costs context on every request, and a few MCP servers can bring dozens. When the definitions would take more than a tenth of the context window, coco leaves them out and lists only their names; the model loads the ones it needs with `ToolSearch`. Set `toolSearch` to `true` (always), `false` (never) or `"auto:25"` (another percentage); `ENABLE_TOOL_SEARCH` works too. A server entry can set `"timeout"` in milliseconds for its tool calls; `MCP_TIMEOUT` and `MCP_TOOL_TIMEOUT` set the defaults for connecting and for calls.

**Status line.** Set `statusLine` to a command; it receives session JSON on stdin and its first line of output is shown under the prompt.

All of these are also read from `.claude/` and `CLAUDE.md` when present, so an existing Claude Code setup (commands, agents, skills, hooks, permission rules, `.mcp.json`) carries over. Turn that off with `"claudeCompat": false`.

The first time a project defines hooks, MCP servers or a status line, coco asks whether you trust it before running any of them.

## Sessions

Conversations are saved under `~/.coco/projects/`.

```bash
coco --continue
```

```bash
coco --resume
```

`--continue` picks up the most recent conversation in the directory; `--resume` shows a list (or takes an id). `/rewind` returns to an earlier message and can undo the file edits made since. It restores edits made with the file tools, not side effects of shell commands.

When the context window fills up, coco first clears old tool output, then summarizes the conversation and carries on. `/compact` does it on demand; `/context` shows where the space is going.

## Headless use

```bash
coco -p "run the tests and fix what fails" --permission-mode acceptEdits --allowedTools "Bash(npm test:*)"
```

`-p` cannot prompt, so anything that would need approval is refused unless a rule or mode allows it. It also cannot show the trust question, so a project's hooks and MCP servers are loaded as configured: run it only in projects you trust.

| Flag | Purpose |
| --- | --- |
| `--output-format text\|json\|stream-json` | Final text, one JSON result, or a JSON event per line |
| `--input-format stream-json` | Read one JSON user message per line from stdin and run a turn for each, in one session |
| `--json-schema <schema\|file>` | The final answer must be JSON matching the schema; a reply of the wrong shape is sent back up to two times. The value is in `structured_output` |
| `--include-partial-messages` | With `stream-json`: also emit text as it streams |
| `--max-turns <n>` | Stop after n model turns |
| `--fallback-model <names>` | Models to try, in order, when the main one fails |
| `--agents <json>`, `--agent <name>` | Define subagents for the run; run as one |
| `--name <name>`, `--session-id <uuid>`, `--fork-session` | Name the session, fix its id, or continue in a copy |
| `--bare` | Ignore memory files, hooks, MCP servers, skills, commands and custom agents |
| `--setting-sources user,project,local` | Which settings files to read |
| `--debug [api,tools]`, `--debug-file <path>` | Log requests, responses and tool calls |
| `--allowedTools`, `--disallowedTools` | Permission rules for this run |
| `--tools <names>` | Limit the tool set |
| `--system-prompt`, `--append-system-prompt` | Replace or extend the system prompt |
| `--image <files>` | Attach images, for models that accept them |
| `--no-session-persistence` | Do not save a transcript |

Run `coco --help` for the full list. The JSON result carries `is_error`, `num_turns`, `usage`, `permission_denials` and `session_id`; `stream-json` also reports retries (`api_retry`) and compaction. A run ended by SIGTERM exits with 143.

## Configuration

Settings are JSON, merged in this order (later wins):

1. `~/.coco/settings.json`
2. `.coco/settings.json` (shared with the team)
3. `.coco/settings.local.json` (yours; keep it out of git)
4. `--settings <file or JSON>`
5. Environment variables, then command-line flags

```bash
coco config set model qwen3-coder:30b
```

```bash
coco config set permissions.defaultMode acceptEdits --scope project
```

| Key | Default | Meaning |
| --- | --- | --- |
| `provider`, `model`, `baseUrl`, `apiKey` | detected | Which server and model |
| `providers` | | Named endpoints: `{ "name": { "type": "ollama"\|"openai", "baseUrl": "..." } }` |
| `contextWindow` | 32768 or detected | Tokens to plan for (and to request from Ollama) |
| `maxOutputTokens` | a quarter of the window, up to 8192 | Output limit per response |
| `toolMode` | `auto` | `native`, `prompt` (text protocol) or `auto` |
| `thinking` | model default | `true`, `false`, or a level such as `"low"` |
| `temperature` | server default | |
| `keepAlive` | `30m` | How long Ollama keeps the model loaded |
| `permissions` | | `allow`, `ask`, `deny`, `defaultMode`, `additionalDirectories` |
| `hooks`, `env`, `statusLine`, `outputStyle` | | See above |
| `autoCompact`, `compactThreshold` | `true`, `0.8` | When to summarize |
| `maxToolOutputChars` | 30000, less on small context windows | Largest tool result kept in the conversation; longer output is saved to a file the model can read |
| `maxRetries` | 10 | Retries for a failed model request |
| `requestTimeoutMs` | 600000 | How long a request may go without any output |
| `fallbackModel` | | Models to try, in order, when the main one fails |
| `agent` | | Run the main conversation as this agent |
| `toolSearch` | `auto` | When MCP tool definitions are deferred (see MCP servers) |
| `disabledMcpServers` | | Servers that start switched off |
| `nudgeAnnouncedActions` | `true` | Tell the model once when it announces a step without calling a tool |
| `autoMemoryEnabled`, `claudeMdExcludes` | `true`, | See Memory |
| `disableAllHooks` | `false` | |
| `webSearch` | DuckDuckGo | `{ "provider": "searxng", "url": "http://localhost:8888" }` |
| `claudeCompat` | `true` | Read `.claude/` and `CLAUDE.md` |
| `bell` | `false` | Ring when a turn ends or approval is needed |

Environment: `COCO_MODEL`, `COCO_PROVIDER`, `COCO_BASE_URL`, `COCO_API_KEY`, `COCO_CONTEXT_WINDOW`, `COCO_MAX_RETRIES`, `COCO_REQUEST_TIMEOUT_MS`, `COCO_CONFIG_DIR`, `CLAUDE_CONFIG_DIR`, `OLLAMA_HOST`, `OPENAI_BASE_URL`, `OPENAI_API_KEY`. To use the web tools behind a proxy, set `NODE_USE_ENV_PROXY=1`.

## Built for local models

Local models fail in ways hosted ones mostly do not. coco is built around them:

- **Silent context truncation.** The context window is pinned on Ollama, token estimates are calibrated against what the server reports, and old tool output is cleared before the window fills.
- **Tool calls written as text.** `<tool_call>` blocks, Qwen-style XML, `<function=…>`, `[TOOL_CALLS]` and bare JSON are recognized in the reply and executed, instead of being mistaken for a finished answer.
- **Nearly-right arguments.** Numbers sent as strings, JSON with trailing commas and misnamed tools (`read_file` for `Read`) are repaired; anything else gets an error that names the parameter to fix.
- **Edits that miss by whitespace.** `Edit` falls back to matching while ignoring indentation or trailing spaces when that identifies exactly one place, and re-indents the replacement.
- **Loops.** The third identical tool call in a row is refused with a message telling the model to change approach.
- **Reasoning that eats the output budget.** An empty reply cut off at the token limit is retried with a larger budget.
- **Announcing instead of acting.** A reply that ends with "Let me read the file." and no tool call would end the turn with nothing done. The model is told so, once, and can carry on.
- **Claiming work that was not done.** Tool results state what changed (the edited lines, the exit code), so the model can check itself and so can you.

### Check your model first

```bash
coco doctor --probe
```

This sends three small requests and reports whether the model calls a tool when told to, uses the result, and fills in typed arguments, along with its speed and the context window in effect. When native tool calling fails but the text protocol works, it says so and gives the setting to change. A model that fails here will not do well on real tasks, whatever the agent around it does.

### Recovering instead of stopping

A turn should survive the ordinary failures of a long session. These follow what Claude Code documents, with the numbers it uses:

| Failure | What coco does |
| --- | --- |
| Connection refused or reset, timeout, HTTP 408/425/429/5xx, "model is loading" | Retries up to 10 times, waiting 0.5 s and doubling up to 32 s (`maxRetries`) |
| A request produces no output for 10 minutes | Aborts it and tries once more (`requestTimeoutMs`) |
| A stream ends having produced nothing | Asks again without streaming |
| The connection drops mid-reply | Keeps the text received, runs tool calls that arrived complete, and tells the model to continue from where it stopped |
| A reply is cut off by the output limit | Continues it automatically, up to twice. A tool call cut off mid-arguments is never run: the model is told to write in smaller pieces |
| The model keeps failing for another reason | Switches to the next `fallbackModel` for the rest of the turn |
| A tool result is too large | Saves it to a file and shows the model the start, with the path |
| The context fills up | Clears old tool output, then summarizes and re-attaches memory, plan, tasks, recent files and skills. If summarizing stops helping three times in a row, it stops trying and says so |
| The same tool call three times in a row | Refuses it and tells the model to change approach |
| A `Stop` hook that never lets go | Overridden after eight rounds |

## What is not here

coco aims to match the day-to-day experience of Claude Code, not every feature. [docs/PARITY.md](docs/PARITY.md) compares the two area by area: what matches, what is partial, and what is missing.

The larger gaps: no OS-level sandboxing of shell commands, no `auto` permission mode, no nested or background subagents, no OAuth for remote MCP servers, no worktree sessions, no vim key bindings, custom key bindings or themes, no pasting images from the clipboard, and nothing that depends on Anthropic's cloud (web and remote sessions, IDE and browser extensions, plugins, scheduled tasks). Windows works through a POSIX shell (WSL or Git Bash) and is less tested than Linux and macOS.

coco has been tested against a scripted model server, not against real models. Run `coco doctor --probe` to check yours.

## Development

```bash
npm test
```

```bash
npm run typecheck
```

The sources are TypeScript that Node runs directly, so there is no build step while developing. `npm run build` compiles to `dist/` for publishing.

| Path | Contents |
| --- | --- |
| `src/providers/` | Ollama and OpenAI-compatible clients, text tool-call parsing, server detection |
| `src/agent/` | The agent loop, system prompt, token accounting, compaction |
| `src/tools/` | The built-in tools |
| `src/permissions/` | Rules, shell command analysis, permission modes |
| `src/core/controller.ts` | Wires a session together; shared by the UI and headless mode |
| `src/ui/` | Terminal UI: screen, editor, key decoding, Markdown, dialogs |
| `src/mcp/`, `src/hooks/`, `src/memory/`, `src/session/`, `src/config/` | What the names say |
| `test/` | Unit tests, a scripted mock model server, end-to-end and terminal UI tests |

The terminal UI tests drive the real program in a pseudo-terminal and need `python3` with `pyte` (`pip install pyte`); they are skipped without it.
