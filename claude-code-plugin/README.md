# Grimalkin guard for Claude Code

Grimalkin can tell a session your rules. It cannot make the session ask. This plugin does, in
Claude Code, with two hooks-based checks:

1. **Rules before acting.** The first time a session is about to send a Slack message, draft or
   send an email, or open a pull request or an issue, the call is refused once with an instruction
   to call `rules_for` for that kind of action. After the rules are loaded the retry goes through.
   It costs one extra tool call per kind of action per session, and nothing at session start.
2. **Blocks.** Rows you write that refuse a tool call by its shape, every time. They are local
   data: they work with the memory server down.

## Install

```
/plugin marketplace add webfeathers/grimalkin
/plugin install grimalkin-guard@grimalkin
```

Needs `python3` on the PATH (3.9 or newer, standard library only).

## Your own rules

Create `~/.config/grimalkin-guard/rules.json` (or under `$XDG_CONFIG_HOME`). It is added to the
defaults in [`hooks/default-rules.json`](hooks/default-rules.json).

```json
{
  "kinds": [
    { "kind": "calendar-invite", "tool": "__create_event$" }
  ],
  "blocks": [
    {
      "id": "slack-dm-thread",
      "tool": "slack_(send_message|schedule_message|send_message_draft)$",
      "when": { "thread_ts": { "present": true }, "channel_id": { "matches": "^[DUW]" } },
      "message": "A reply to a direct message goes in the main conversation. Remove thread_ts and send again."
    }
  ]
}
```

A **kind** maps tool calls to a kind of action. `tool` is a regular expression searched in the
tool's name; matching on the end of the name covers a connector whatever it is registered as.
`input_any` narrows it to calls that carry one of the listed input fields, and `when` to calls
whose inputs meet conditions (the same ones a block takes). A call can be several kinds at once:
a Slack message to a person is both `slack-message` and `slack-dm`, and each list is loaded. Keep
a kind narrow when its rules are easy to miss. In a live test a session read 81 general Slack
rules and still broke the one about direct messages. `bash` matches a shell
command by its first words, for example `["gh", "pr", "create"]`. Use the same kind names you tag
preferences with (`note_preference` and `tag_preference` take `applies_to`).

A **block** refuses a call when the tool name matches and every condition in `when` holds. A
condition is on one input field: `present`, `absent`, `equals`, or `matches` (a regular
expression). For a shell command the field is `command`. `message` is what the session is told, so
say what to do instead.

## What it does not cover

- Only Claude Code runs hooks. Other clients get the server's instruction to call `rules_for`, and
  nothing enforces it.
- A call is recognised by its tool name and inputs. A message sent some other way (a script, a
  browser, `gh api`) is not seen.
- Slack group conversations have ordinary channel ids, so a rule keyed on the id cannot tell them
  from a channel.
- The gate proves the rules were delivered before the action ran. It cannot prove they were heeded.
- If `rules_for` fails, or is never called after two refusals (no memory server connected), the
  action goes ahead and the session is told to say so. Blocks do not give way.
- If `rules.json` is not valid JSON, outward calls are refused until it is fixed.

## Tests

```
python3 -m unittest discover -s claude-code-plugin/tests
```
