# Claude Code Hooks

Hooks run commands automatically at specific Claude Code lifecycle events.
They are configured in `.claude/settings.json` under the `"hooks"` key —
not by dropping scripts into this directory.

## Hook Events

| Event | Fires |
|-------|-------|
| `PreToolUse` | Before a tool call (can block it) |
| `PostToolUse` | After a tool call completes |
| `UserPromptSubmit` | When the user submits a prompt |
| `SessionStart` | When a session starts or resumes |
| `SessionEnd` | When a session ends |
| `Stop` | When Claude finishes responding |
| `PreCompact` | Before context compaction |

## Example Configuration

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write",
        "hooks": [{ "type": "command", "command": "npm run lint" }]
      }
    ]
  }
}
```

## measurement-guard: `rc-after-pipe` and pipefail

`measurement-guard.mjs` denies a `$?` read that follows a pipeline, because
`$?` is the last element's status. It also sees a `$?` inside double quotes
(`echo "rc=$?"`, `[ "$?" -ne 0 ]`, `MSG="rc=$?"`); a pipe inside quotes (a jq
or JMESPath expression) is still ignored.

`set -o pipefail` earlier in the SAME command string stands the rule down,
since `$?` is then the rightmost non-zero status. It recognises `set -o
pipefail`, flag clusters such as `set -euo pipefail`, a second `-o`, and a
`#!... -o pipefail` shebang; `set +o pipefail` turns it off again. It cannot
see a pipefail set in an earlier Bash call (absent means off), subshell or
function scope, or `set` after `then`/`do`. Tests live in
`scripts/measure/measurement-guard.test.mjs`. A hook change takes effect in a
local session only after the repo sync.

## Getting Help

Use the `hook-configurator` skill to set up or troubleshoot hooks. Official
docs: https://code.claude.com/docs/en/hooks
