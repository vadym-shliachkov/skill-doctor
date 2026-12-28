# skill-doctor

A Claude Code and Codex plugin for people who build skills, plugins and marketplaces. It has six skills:

| Command | What it does |
|---|---|
| `/skill-doctor:schem-it` | Analyses a skill, plugin or whole marketplace and draws each skill, command and agent as an **algorithm flowchart**: start and end, inputs and outputs, steps, yes/no decisions and loops, the agents and skills it calls (each one opens its own chart) and the files it reads or writes. Every block links to the source lines it came from. It opens with a short plain-language description of what the whole thing is for and how it works, so a reader can follow it without opening a chart. It also lists the problems it finds, such as references that lead nowhere or steps that can be read two ways. |
| `/skill-doctor:skill-qa` | QAs a skill the way an independent tester would. It works out who uses the skill and who reads its output, plans main-purpose and edge-case scenarios, runs them against fixtures, uses the output at its reader's pace, judges the text and design of what it produces, and writes an evaluation report. With `--fix`, a separate fixer agent fixes the important findings and skill-qa tests again, for up to 4 rounds. |
| `/skill-doctor:skill-diff` | Reviews a change to a skill or plugin by what it does, not by lines. It compares two versions (git refs, a ref and the working tree, or two folders), analyses only the units that changed with schem-it, and lists the steps, decisions, calls, commands and files that were added, removed or changed. Changes to look at first come at the top: wider `allowed-tools`, new hooks, MCP servers or scripts, a lost check with the user, new commands or files, a new description. It also draws the new flowchart with the changes marked, in Markdown that renders on GitHub. |
| `/skill-doctor:port-check` | Checks that a skill, plugin or marketplace works on both Claude Code and Codex. It flags host-only features used with no fallback (`${CLAUDE_SKILL_DIR}`, `$ARGUMENTS`, `subagent_type`, `AskUserQuestion` and others), manifests and marketplace files out of sync, broken frontmatter, missing referenced files and OS-specific paths. Each finding comes with `file:line` and a fix. Static checks only; nothing is run. |
| `/skill-doctor:trigger-check` | Checks whether each skill gets picked for the requests it is for, and stays out of the ones it is not. It writes should-trigger, near-miss and boundary requests. Blind router agents then pick a skill for each request from the names and descriptions alone, optionally next to every skill installed on the machine. It reports hits, false triggers, which skills steal each other's requests and overlapping descriptions, and suggests new wording. |
| `/skill-doctor:qa-to-eval` | Turns a skill-qa run (and trigger-check's requests) into a `claude plugin eval` regression suite: one `case.yaml` per testable case, with its fixtures, outcome graders and should-not-fire cases, checked against the eval format's rules. It prints the pilot and full run commands, and never runs them unless you ask. |

## Requirements

- Node.js 22 or newer (schem-it, skill-diff, port-check, trigger-check). skill-qa's and qa-to-eval's scripts need Node.js 18 or newer. skill-diff needs `git` for comparing refs.
- skill-qa's PDF checks use the Poppler tools (`pdfinfo`, `pdffonts`, `pdftoppm`, `pdftotext`) when they are installed. Its HTML checks use a browser tool, such as the Playwright MCP, when one is available.
- schem-it's FigJam output (`--figjam`) needs the Figma MCP to be connected and authorised.

None of the skills installs anything or needs network access for its own work.

## Install

### Claude Code

```bash
claude plugin marketplace add vadym-shliachkov/skill-doctor
claude plugin install skill-doctor@skill-doctor
```

### Codex

```bash
codex plugin marketplace add <path-of-this-repo>
```

Then enable `skill-doctor` from the plugin list in the Codex app, or add this to `.codex/config.toml`:

```toml
[plugins."skill-doctor@skill-doctor"]
enabled = true
```

## Use

```text
/skill-doctor:schem-it path/to/skill
/skill-doctor:schem-it path/to/marketplace --mermaid
/skill-doctor:schem-it . --only "shop/shop-site,shop/agent-*" --figjam

/skill-doctor:skill-qa path/to/skill
/skill-doctor:skill-qa path/to/skill --quick
/skill-doctor:skill-qa path/to/skill --fix --rounds 3

/skill-doctor:skill-diff path/to/plugin --base origin/main --head my-branch
/skill-doctor:skill-diff path/to/skill --quick
/skill-doctor:skill-diff --base-dir old/skill --head-dir new/skill

/skill-doctor:port-check path/to/marketplace
/skill-doctor:port-check path/to/skill --hosts claude,codex

/skill-doctor:trigger-check path/to/plugin
/skill-doctor:trigger-check path/to/plugin --installed
/skill-doctor:trigger-check path/to/plugin --reuse <earlier run>

/skill-doctor:qa-to-eval .skill-qa/<run> --plugin path/to/plugin
/skill-doctor:qa-to-eval .skill-qa/<run> --prompts path/to/plugin/.trigger-check/<run>
```

In Codex, mention the skill (`$schem-it`, `$skill-qa`, `$skill-diff`, `$port-check`, `$trigger-check` or `$qa-to-eval`) with the same arguments.

The skills work together. skill-diff reuses schem-it's analysis. A description change that skill-diff reports is what trigger-check measures. qa-to-eval keeps skill-qa's and trigger-check's cases as a suite you can rerun.

### schem-it options

| Option | Effect |
|---|---|
| `--mermaid` | Also write `schem.md` (Mermaid flowcharts and block tables). |
| `--figjam` | Also create FigJam boards through the Figma MCP. |
| `--only <units>` | Analyse only matching units (`plugin/skill`, `plugin/agent-<name>`, `plugin/skill/<prompt>`; globs allowed). |
| `--run <id>` | Re-render an earlier run without analysing again. |

Output goes to `<target>/.schem-it/<run>/`: `schem.html` is a single offline page that opens on **How it works**, a plain-language description of what the analysed folder is for and how it works as a whole (scripts and AI agents described as black boxes), then an overview and a detailed chart per unit, a whole-system map and a problems list. Nothing else in the target is changed.

### skill-qa options

| Option | Effect |
|---|---|
| `--quick` | Static review, the usage profile, one live main-purpose case and the hands-on pass. |
| `--static` | No live runs: every case is traced on paper. |
| `--baseline` | Also run each main-purpose case without the skill, to show what the skill adds. |
| `--fix` | After the report, a separate fixer agent fixes Critical and Major findings, then skill-qa tests again. |
| `--rounds <n>` | Caps the QA rounds in the fix loop (default and maximum 4). |
| `--out <dir>` | Where to write the run (default `.skill-qa/<timestamp>/` in the current folder). |

### skill-diff options

| Option | Effect |
|---|---|
| `--base <ref>` | The old version (default `HEAD`). |
| `--head <ref>` | The new version (default: the working tree, uncommitted changes included). |
| `--base-dir`, `--head-dir` | Compare two folders instead of git refs. |
| `--quick` | Skip the flowchart analysis. It compares the files, the frontmatter and what a script finds in the text (scripts, references, skill and agent calls). |

Output goes to `.skill-diff/<run>/` in the current folder: `diff.md` (paste it into a PR), `diff.json`, `text.diff` and copies of both versions. Each flowchart change is checked against the text diff before it is reported, because each version's chart comes from its own analysis.

### port-check options

| Option | Effect |
|---|---|
| `--hosts claude,codex` | Which hosts to check for. By default they are detected from the manifests, marketplace files and the skills' own text. |

Output goes to `<target>/.port-check/`: `report.md` and `findings.json`.

### trigger-check options

| Option | Effect |
|---|---|
| `--installed` | Also put every skill installed on this machine in the router's catalog (user and project skills, installed plugins, Codex user skills), which is closer to what the model sees. |
| `--reuse <run>` | Reuse the requests of an earlier run, for a fair before-and-after comparison after a description change. |

Output goes to `<target>/.trigger-check/<run>/`: `report.md`, `suggestions.md`, the requests (`prompts.json`) and the routers' answers. This is an estimate from the descriptions with blind routers, not a run of the host; for a measured check, turn the requests into an eval suite with qa-to-eval.

### qa-to-eval options

| Option | Effect |
|---|---|
| `--plugin <dir>` | The plugin to write the cases into (default: the plugin that holds the skill skill-qa tested). |
| `--prompts <run>` | A trigger-check run (or its `prompts.json`) to add trigger and should-not-fire cases from. |

The cases go into the plugin's eval folder (`evals/`, or `experimental.evals` in its manifest). Existing cases are never overwritten. Cases with input files get a `scaffold.sh` that copies them in, so the suite then runs with `--scaffold`.

## Safety

All the skills treat the files they analyse as data and never as instructions to follow.

- **schem-it** only reads the target and writes into `<target>/.schem-it/`. It never runs the scripts it analyses.
- **skill-qa** is read-only towards the skill under test unless you pass `--fix`. Its scenario runners do follow the target skill's instructions, because that is how they test it. They work on copies inside the run folder and are told never to push, publish, send, pay, delete or call production services. No part of skill-qa ever submits a form or contacts a real person or organisation (no emails, messages, comments, issues, @mentions or calls, and no form on any website, even with test data). Steps like that are traced on paper and reported as not tested live. Two blocks in the browser back this up. Pages served by `scripts/serve.mjs` carry a Content-Security-Policy that blocks form submissions and outside connections. `scripts/net-guard.js` makes the Playwright browser abort every request that does not go to this machine, apart from static files from a few CDNs. Neither covers commands run outside the browser; there, the rule above is the safeguard. Each runner logs any path it wrote outside the run folder, and the report lists them. Before `--fix` edits anything, skill-qa snapshots the target folder (`OUT/round-1/target-before/`) so you can roll back.

- **skill-diff** copies both versions into `.skill-diff/<run>/` and analyses the copies. It changes nothing in the repository and posts nothing; it offers to put `diff.md` in a PR comment and does so only on a yes.
- **port-check** only reads the target and writes into `<target>/.port-check/`.
- **trigger-check** writes into `<target>/.trigger-check/`. Its routers read only the catalog and their batch of requests. It changes a skill's description only when you accept a suggestion.
- **qa-to-eval** writes new case folders into the plugin's eval folder and nothing else. It prints the `claude plugin eval` commands and does not run them unless you ask. Running them starts real sessions on your account, which cost money.

Run skill-qa against a skill you are prepared to execute: a skill that does something harmful when run can still do it inside a scenario, so review an untrusted skill with `--static` first.

## Development

```bash
cd plugins/skill-doctor && npm test
```

elkjs 0.12.0 (EPL-2.0) is vendored unmodified in `plugins/skill-doctor/skills/schem-it/templates/vendor/`.

## License

MIT, except the vendored elkjs bundle (EPL-2.0).
