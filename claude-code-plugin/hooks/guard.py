#!/usr/bin/env python3
"""Grimalkin guard: read the owner's rules before acting, and refuse what must never happen.

One script, wired to four Claude Code hook events (see hooks.json):

  PreToolUse          1. BLOCKS. Rows in rules.json that refuse a tool call by its
                         shape, whatever else is true. Local data, no network, so a
                         memory-server outage cannot switch one off.
                      2. THE GATE. The first call of each outward KIND in a session
                         (a Slack message, an email, a pull request...) is refused
                         once. A kind can depend on the call's inputs, so a narrow
                         case (a direct message) gets its own short list of rules
                         instead of being buried in a long general one. Refused
                         once, with an instruction to call `rules_for` with that
                         kind. The retry goes through once the rules were loaded.
                         A refusal, not injected context: context added to a call
                         that is allowed arrives after the call has run.
  PostToolUse         records that `rules_for` returned for a kind.
  PostToolUseFailure  records that `rules_for` failed for a kind, so an outage
                      costs one round trip instead of blocking every send.
  PreCompact          forgets what was loaded: after a compaction the rules may no
                      longer be in front of the model.

Rules come from default-rules.json beside this file plus the owner's own
`$XDG_CONFIG_HOME/grimalkin-guard/rules.json` (default ~/.config/...). State is
one small file per session under `$XDG_STATE_HOME/grimalkin-guard/`.

Failure policy. If the rules file cannot be read, calls that look outward are
refused and everything else is allowed: a broken config must not silently drop
a block, and must not brick the session either. Stdlib only.
"""
import json
import os
import re
import shlex
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULTS = os.path.join(HERE, "default-rules.json")
LOOKUP = re.compile(r"(^|__)rules_for$")
# Refusals of one kind before the gate gives way when no lookup ever came back.
# Covers a session with no memory server connected, where rules_for cannot be called.
GIVE_WAY_AFTER = 2
STALE_SECONDS = 7 * 86400
# Used only when the rules cannot be read: what to refuse rather than guess about.
OUTWARD_FALLBACK = re.compile(
    r"slack_(send|schedule)|__(create_draft|update_draft|send_message|send_email|send_draft|reply|forward)$", re.I
)


def user_rules_path():
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    return os.path.join(base, "grimalkin-guard", "rules.json")


def state_dir():
    base = os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state")
    return os.path.join(base, "grimalkin-guard")


def read_rules_file(path):
    with open(path) as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError(f"{path}: expected an object with 'kinds' and 'blocks'")
    kinds, blocks = [], []
    for row in data.get("kinds", []):
        if not row.get("kind") or not (row.get("tool") or row.get("bash")):
            raise ValueError(f"{path}: a kind needs 'kind' and either 'tool' or 'bash'")
        re.compile(row.get("tool", ""))
        for cond in (row.get("when") or {}).values():
            if "matches" in cond:
                re.compile(cond["matches"])
        kinds.append(row)
    for row in data.get("blocks", []):
        if not row.get("id") or not row.get("tool") or not row.get("message"):
            raise ValueError(f"{path}: a block needs 'id', 'tool' and 'message'")
        re.compile(row["tool"])
        for cond in (row.get("when") or {}).values():
            if "matches" in cond:
                re.compile(cond["matches"])
        blocks.append(row)
    return kinds, blocks


def load_rules():
    """(kinds, blocks, error). The built-in rules, plus the owner's file when it reads.

    `error` is set when the owner's file exists but cannot be used. The built-in
    kinds are still returned then, so the caller can refuse what they cover.
    """
    try:
        kinds, blocks = read_rules_file(DEFAULTS)
    except Exception as e:
        return [], [], e
    path = user_rules_path()
    if not os.path.exists(path):
        return kinds, blocks, None
    try:
        more_kinds, more_blocks = read_rules_file(path)
    except Exception as e:
        return kinds, blocks, e
    return kinds + more_kinds, blocks + more_blocks, None


# ── Matching ─────────────────────────────────────────────────────────────────

def normalize_kind(raw):
    """The same normalisation the server applies, so a receipt matches its kind."""
    k = re.sub(r"[\s_]+", "-", str(raw or "").strip().lower())
    return re.sub(r"-+", "-", k).strip("-")


def condition_holds(cond, value):
    present = value not in (None, "", [], {})
    if cond.get("present") and not present:
        return False
    if cond.get("absent") and present:
        return False
    if "equals" in cond and value != cond["equals"]:
        return False
    if "matches" in cond and not (isinstance(value, str) and re.search(cond["matches"], value)):
        return False
    return True


def block_for(blocks, tool, tool_input):
    for row in blocks:
        if not re.search(row["tool"], tool):
            continue
        if all(condition_holds(c, tool_input.get(field)) for field, c in (row.get("when") or {}).items()):
            return row
    return None


OPERATOR = re.compile(r"^[;&|()]+$")


def unquote(word):
    if len(word) >= 2 and word[0] == word[-1] and word[0] in "'\"":
        return word[1:-1]
    return word


def lex(text):
    """Simple commands in one stretch of shell, each a list of words.

    Not POSIX mode: quotes stay on the tokens, so a quoted ';' is a word and
    not a separator. They come off afterwards, so "gh" is still gh.
    """
    try:
        lexer = shlex.shlex(text, posix=False, punctuation_chars=True)
        lexer.whitespace_split = True
        words = list(lexer)
    except ValueError:
        return []
    commands, current = [], []
    for w in words:
        if OPERATOR.match(w):
            commands.append(current)
            current = []
        else:
            current.append(unquote(w))
    commands.append(current)
    return commands


def bash_commands(command):
    """Every simple command in a command line.

    The whole text is read once, and each line again on its own, because the
    lexer treats a newline as a space and would join two lines into one
    command. Reading both can only find more commands, never fewer: a line of a
    multi-line string may be taken for a command, which costs one rules lookup.
    """
    found = lex(command)
    lines = command.splitlines()
    if len(lines) > 1:
        for line in lines:
            found.extend(lex(line))
    cleaned = []
    for c in found:
        while c and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", c[0]):  # leading VAR=value
            c = c[1:]
        if c:
            cleaned.append(c)
    return cleaned


def runs(commands, want):
    """Whether any command starts with `want`, other than a bare request for help."""
    for c in commands:
        if c[: len(want)] != want:
            continue
        if c[len(want):] in (["--help"], ["-h"]):
            continue
        return True
    return False


def kinds_for(kinds, tool, tool_input):
    """Every kind of action this call is, in rule order. One command line can be several."""
    commands, found = None, []
    for row in kinds:
        kind = normalize_kind(row["kind"])
        if kind in found:
            continue
        if row.get("bash"):
            if tool != "Bash":
                continue
            if commands is None:
                commands = bash_commands(str(tool_input.get("command", "")))
            if runs(commands, row["bash"]):
                found.append(kind)
            continue
        if not re.search(row["tool"], tool):
            continue
        need = row.get("input_any")
        if need and not any(k in tool_input for k in need):
            continue
        if not all(condition_holds(c, tool_input.get(field)) for field, c in (row.get("when") or {}).items()):
            continue
        found.append(kind)
    return found


# ── Per-session state ────────────────────────────────────────────────────────

def state_path(session):
    return os.path.join(state_dir(), re.sub(r"[^A-Za-z0-9_.-]", "_", session or "unknown") + ".json")


def read_state(session):
    try:
        with open(state_path(session)) as f:
            s = json.load(f)
    except (OSError, ValueError):
        s = {}
    for key in ("loaded", "failed", "refused"):
        s.setdefault(key, {})
    return s


def write_state(session, s):
    d = state_dir()
    os.makedirs(d, exist_ok=True)
    tmp = state_path(session) + f".{os.getpid()}.tmp"
    with open(tmp, "w") as f:
        json.dump(s, f)
    os.replace(tmp, state_path(session))
    now = time.time()
    for name in os.listdir(d):  # sessions end without telling us; sweep old files
        p = os.path.join(d, name)
        try:
            if now - os.path.getmtime(p) > STALE_SECONDS:
                os.remove(p)
        except OSError:
            pass


def slot(data, kind):
    """Receipts are per agent: a subagent has not read what its parent read."""
    return f"{data.get('agent_id') or 'main'}|{kind}"


# ── Output ───────────────────────────────────────────────────────────────────

def deny(reason):
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason,
    }}))


def note(text):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": text}}))


# ── Events ───────────────────────────────────────────────────────────────────

def pre_tool_use(data):
    tool = str(data.get("tool_name") or "")
    tool_input = data.get("tool_input") if isinstance(data.get("tool_input"), dict) else {}
    kinds, blocks, error = load_rules()
    if error is not None:
        # The owner's blocks cannot be read, so nothing here can be called safe.
        # Refuse whatever is outward by the built-in kinds; let the rest through.
        if OUTWARD_FALLBACK.search(tool) or kinds_for(kinds, tool, tool_input):
            deny(f"Grimalkin guard cannot read its rules ({error}), so it cannot tell whether this is allowed. "
                 f"Fix {user_rules_path()} (it must be valid JSON), then retry.")
        return

    hit = block_for(blocks, tool, tool_input)
    if hit:
        deny(f"Blocked by rule {hit['id']}: {hit['message']}")
        return

    found = kinds_for(kinds, tool, tool_input)
    if not found:
        return
    session = data.get("session_id")
    s = read_state(session)
    notes = []
    for kind in found:
        key = slot(data, kind)
        if key in s["loaded"]:
            continue
        if key in s["failed"]:
            notes.append(f"The owner's rules for \"{kind}\" could not be loaded (the rules_for call failed), "
                         "so this went ahead without them. Say so to the user.")
            continue
        refused = s["refused"].get(key, 0)
        if refused >= GIVE_WAY_AFTER:
            notes.append(f"This \"{kind}\" action went ahead without the owner's rules: rules_for was never "
                         "called for it in this session. Say so to the user.")
            continue
        s["refused"][key] = refused + 1
        write_state(session, s)
        deny(f"Before this goes out, load the owner's rules for it: call the rules_for tool with action \"{kind}\" "
             "(it is on the Grimalkin memory server; find it with tool search if it is not loaded). "
             "Read every rule it returns, check this action against each one, then retry. "
             "This check happens once per kind of action in a session.")
        return
    if notes:
        note(" ".join(notes))


def record_lookup(data, failed):
    if not LOOKUP.search(str(data.get("tool_name") or "")):
        return
    tool_input = data.get("tool_input") if isinstance(data.get("tool_input"), dict) else {}
    kind = normalize_kind(tool_input.get("action"))
    if not kind:
        return
    resp = data.get("tool_response")
    if isinstance(resp, dict) and (resp.get("isError") or resp.get("is_error")):
        failed = True
    session = data.get("session_id")
    s = read_state(session)
    key = slot(data, kind)
    s["failed" if failed else "loaded"][key] = int(time.time())
    if not failed:
        s["failed"].pop(key, None)
    write_state(session, s)


def pre_compact(data):
    session = data.get("session_id")
    s = read_state(session)
    if s["loaded"] or s["failed"] or s["refused"]:
        write_state(session, {"loaded": {}, "failed": {}, "refused": {}})


def main():
    try:
        data = json.load(sys.stdin)
    except ValueError:
        return
    if not isinstance(data, dict):
        return
    event = data.get("hook_event_name")
    if event == "PreToolUse":
        pre_tool_use(data)
    elif event == "PostToolUse":
        record_lookup(data, failed=False)
    elif event == "PostToolUseFailure":
        record_lookup(data, failed=True)
    elif event == "PreCompact":
        pre_compact(data)


if __name__ == "__main__":
    main()
