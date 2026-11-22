# `claude plugin eval` cases, as qa-to-eval writes them

`claude plugin eval <plugin>` runs every case under the plugin's eval folder (`evals/`, or the manifest's `experimental.evals`). By default each case runs twice, with the plugin and without it (`--ablation with-without`). The headline number is the difference (Δ), so a case measures what the plugin adds, not only whether the output is good.

qa-to-eval writes one folder per case with a `case.yaml`, plus `fixtures/` and `scaffold.sh` when the case needs input files. You write the cases as JSON (`cases.json`); `qe write` checks them against the rules below and writes the YAML.

## A case in `cases.json`

```json
{
  "name": "01-summarise-notes",
  "from": "M1",
  "kind": "main",
  "prompt": "Turn the notes in notes/ into a one-page summary for my manager.",
  "fixtures": ["notes"],
  "allowed_tools": ["Skill", "Read", "Glob", "Grep", "Write"],
  "max_turns": 25,
  "timeout_seconds": 600,
  "runs": 3,
  "expected_outcome": "A summary.md under a page, naming the three decisions in the notes.",
  "graders": [
    {"type": "file_exists", "name": "writes-summary", "path": "summary.md"},
    {"type": "regex", "name": "names-the-budget", "target": {"source": "file", "path": "summary.md"}, "pattern": "budget", "flags": "i"},
    {"type": "llm", "name": "fit-for-manager", "focus": {"source": "file", "path": "summary.md"}, "criteria": "1. States the three decisions from the notes (budget freeze, hiring pause, Q3 launch date). 2. Fits on one page (under ~400 words). 3. Has no invented facts that are not in the notes."},
    {"type": "tool_used", "name": "skill-fired", "tool": "Skill", "input_match": "summarise"}
  ]
}
```

| Field | Meaning |
|---|---|
| `name` | Folder name: lower-case letters, digits and hyphens. A name that already exists is refused; existing cases are never overwritten. |
| `from`, `kind` | Where the case came from (a skill-qa case id such as `M1`, `E4`, or `trigger`) and what it is (`main`, `edge`, `regression`, `trigger`, `near-miss`). Written as tags. |
| `prompt` | The request, as the user sends it. No absolute paths and no `~/`: cases run in a sandbox folder. Name fixture files by their path relative to that folder. The run has no user to answer questions, so if the skill asks something, add the persona's answers to the prompt ("If you need to know X, it is Y"). |
| `fixtures` | Paths inside the skill-qa run's `fixtures/` folder. Each is copied into the case's `fixtures/`, and `scaffold.sh` copies them into the run's folder before it starts. The suite must then run with `--scaffold`. |
| `allowed_tools` | What the case may use. Must include `Skill`. Only Read, Glob, Grep and Skill are available without the operator's `--allow-tools` at run time; `qe write` prints the flag. A skill's own `allowed-tools` frontmatter does not count inside an eval. |
| `max_turns`, `timeout_seconds` | Size them to the task: a one-shot answer about 5 turns and 60–120 s; work that reads a project, runs a script and writes a report 25–40 turns and 600–900 s. A run cut off by a short budget is still graded and looks like a low score. |
| `runs` | 3 or more. |
| `expected_outcome` | One line for the report: what a good result is. |

## Graders

| type | fields | checks |
|---|---|---|
| `regex` | `pattern`, `flags`, `match` (`contains`, `not_contains`, `count:N`), `target` (`last_message`, `trace`, `files`, `{source: file, path}`) | Exact strings or patterns. `files` is the list of paths the run created, not their contents; use `{source: file, path}` to read a file. |
| `file_exists` | `path` (glob), `exists` | A file the run created (a file that was there before counts as absent). |
| `llm` | `criteria`, `focus` (same choices as `target`) | A judge model scores the rubric. Write the rubric as numbered, checkable claims about this case, not "is it good". An image file as focus is shown to the judge as an image. |
| `tool_used` | `tool`, `input_match` (a regular expression over the tool's input), `min`, `max`, `arm` | Whether a tool was called. With `tool: Skill` it is only shown, never scored, unless `arm: both`. |
| `tool_order` | `before`, `after` (a tool name, or `{tool, input_match}`) | Call order. |

Every grader takes `name` (a slug, unique in the case) and an optional `weight` (default 1).

## Rules `qe write` enforces

These come from the eval tool's own guidance; a suite that breaks them gives a number that means little.

1. **Every case has an outcome grader** (`regex`, `llm` or `file_exists`). Which tools were called is not a result.
2. **The suite has at least one should-not-fire case**: a request the skill must stay out of, with `{type: tool_used, tool: Skill, input_match: <skill name>, min: 0, max: 0, arm: both}` and an outcome grader for the answer the user should get instead.
3. **Tools follow graders.** A grader that needs a created file needs Write, Edit or Bash in `allowed_tools`; a `tool_used` grader with `min` ≥ 1 needs that tool allowed.
4. **3 runs or more** per case.
5. Prefer exact checks (`file_exists`, `regex`) over `llm`; use `llm` only for what they cannot capture, and pair a check copied from the SKILL.md's own wording with an outcome check.

## Running the suite

`qe write` prints two commands. Show them to the user; running them starts real sessions on the user's account and costs money.

- **Pilot:** `claude plugin eval <plugin> --runs 1 --no-publish [--scaffold] [--allow-tools …]` runs each case once in each arm. Read `<eval dir>/results/<time>/aggregate-result.json`: `suite.plugins` must list the plugin without a `manifest_invalid`, `disabled_by_default` or `will_not_load` problem, and no case may print "cannot pass with the granted tools". Then read each case's output and grades and ask whether you would have graded it the same way; if not, fix the rubric.
- **Full:** `claude plugin eval <plugin> --ablation with-without --judge-model sonnet [--scaffold] [--allow-tools …]`. Use a judge model at least as strong as sonnet and different from the model under test. The pilot's `costUsd` times `runs` is roughly what the full suite costs.

The eval tool loads the plugin and runs its cases on the user's machine, as the user. Only run it on a plugin you trust; `--scaffold` runs the case's `scaffold.sh`, which qa-to-eval wrote and you can read.
