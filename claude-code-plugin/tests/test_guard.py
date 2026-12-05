"""The guard, run the way Claude Code runs it: JSON on stdin, decision on stdout.

Every case drives hooks/guard.py as a subprocess with its own state and config
directories, so nothing here reads or writes the real ones.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

GUARD = os.path.join(os.path.dirname(__file__), "..", "hooks", "guard.py")
SLACK = "mcp__claude_ai_Slack__slack_send_message"
UUID_SLACK = "mcp__5f0c2a1e-9d3b-4c7a-8e21-0b6f4d2a9c11__slack_send_message"
RULES_FOR = "mcp__grimalkin__rules_for"

DM_THREAD_BLOCK = {
    "id": "slack-dm-thread",
    "tool": "slack_(send_message|schedule_message|send_message_draft)$",
    "when": {"thread_ts": {"present": True}, "channel_id": {"matches": "^[DUW]"}},
    "message": "A reply to a direct message goes in the main conversation. Remove thread_ts and send again.",
}


class GuardCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.env = dict(os.environ, XDG_STATE_HOME=os.path.join(self.tmp.name, "state"),
                        XDG_CONFIG_HOME=os.path.join(self.tmp.name, "config"))

    def user_rules(self, rules):
        d = os.path.join(self.tmp.name, "config", "grimalkin-guard")
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "rules.json"), "w") as f:
            f.write(rules if isinstance(rules, str) else json.dumps(rules))

    def run_hook(self, event, tool=None, tool_input=None, session="s1", agent=None, response=None, raw=None):
        payload = {"hook_event_name": event, "session_id": session}
        if tool:
            payload.update(tool_name=tool, tool_input=tool_input or {})
        if agent:
            payload["agent_id"] = agent
        if response is not None:
            payload["tool_response"] = response
        p = subprocess.run([sys.executable, GUARD], input=raw if raw is not None else json.dumps(payload),
                           capture_output=True, text=True, env=self.env)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout) if p.stdout.strip() else {}

    def pre(self, tool, tool_input, **kw):
        out = self.run_hook("PreToolUse", tool, tool_input, **kw).get("hookSpecificOutput", {})
        return out.get("permissionDecision"), out.get("permissionDecisionReason", "")

    def load(self, kind, text="# Rules for x\n\n- a rule", **kw):
        self.run_hook("PostToolUse", RULES_FOR, {"action": kind}, response=[{"type": "text", "text": text}], **kw)


class HardBlocks(GuardCase):
    def setUp(self):
        super().setUp()
        self.user_rules({"blocks": [DM_THREAD_BLOCK]})
        self.load("slack-message")  # the gate is already satisfied: only the block can refuse
        self.load("slack-dm")

    def test_threaded_reply_to_a_dm_is_refused_for_every_dm_id_form(self):
        for channel in ("D0000000001", "U0000000001", "W012A3CDE"):
            decision, reason = self.pre(SLACK, {"channel_id": channel, "message": "hi", "thread_ts": "1700000000.000100"})
            self.assertEqual(decision, "deny", channel)
            self.assertIn("main conversation", reason)
            self.assertIn("slack-dm-thread", reason)

    def test_it_covers_a_connector_registered_under_a_uuid_and_the_schedule_and_draft_tools(self):
        args = {"channel_id": "D0000000001", "message": "hi", "thread_ts": "1.2"}
        for tool in (UUID_SLACK, "mcp__claude_ai_Slack__slack_schedule_message", "mcp__claude_ai_Slack__slack_send_message_draft"):
            self.assertEqual(self.pre(tool, args)[0], "deny", tool)

    def test_a_threaded_reply_in_a_channel_is_allowed(self):
        self.assertIsNone(self.pre(SLACK, {"channel_id": "C0000000001", "message": "hi", "thread_ts": "1.2"})[0])

    def test_an_unthreaded_dm_is_allowed(self):
        self.assertIsNone(self.pre(SLACK, {"channel_id": "D0000000001", "message": "hi"})[0])
        self.assertIsNone(self.pre(SLACK, {"channel_id": "D0000000001", "message": "hi", "thread_ts": ""})[0])

    def test_a_block_applies_even_when_the_rules_were_never_loaded(self):
        decision, reason = self.pre(SLACK, {"channel_id": "D1", "message": "hi", "thread_ts": "1.2"}, session="fresh")
        self.assertEqual(decision, "deny")
        self.assertIn("main conversation", reason)

    def test_a_rules_file_that_cannot_be_read_refuses_outward_calls_and_nothing_else(self):
        self.user_rules("{ not json")
        decision, reason = self.pre(SLACK, {"channel_id": "C1", "message": "hi"})
        self.assertEqual(decision, "deny")
        self.assertIn("rules.json", reason)
        self.assertIsNone(self.pre("Bash", {"command": "ls"})[0])
        self.assertIsNone(self.pre("mcp__grimalkin__search", {"query": "x"})[0])
        # The built-in kinds still load, so what they cover is refused rather than waved through.
        decision, reason = self.pre("Bash", {"command": "gh pr create --fill"})
        self.assertEqual(decision, "deny")
        self.assertIn("rules.json", reason)

    def test_input_that_is_not_json_does_not_crash(self):
        self.assertEqual(self.run_hook("PreToolUse", raw="not json"), {})


class Gate(GuardCase):
    SEND = {"channel_id": "C0000000001", "message": "hi"}

    def test_the_first_send_is_refused_and_names_the_lookup(self):
        decision, reason = self.pre(SLACK, self.SEND)
        self.assertEqual(decision, "deny")
        self.assertIn("rules_for", reason)
        self.assertIn('"slack-message"', reason)

    def test_after_the_rules_are_loaded_the_send_goes_through(self):
        self.pre(SLACK, self.SEND)
        self.load("Slack Message")  # the server normalises the kind; so must the receipt
        self.assertIsNone(self.pre(SLACK, self.SEND)[0])

    def test_rules_for_another_kind_do_not_clear_this_one(self):
        self.load("email")
        self.assertEqual(self.pre(SLACK, self.SEND)[0], "deny")

    def test_another_session_or_a_subagent_must_load_them_itself(self):
        self.load("slack-message")
        self.assertEqual(self.pre(SLACK, self.SEND, session="s2")[0], "deny")
        self.assertEqual(self.pre(SLACK, self.SEND, agent="sub-1")[0], "deny")
        self.load("slack-message", agent="sub-1")
        self.assertIsNone(self.pre(SLACK, self.SEND, agent="sub-1")[0])

    def test_a_compaction_makes_the_rules_due_again(self):
        self.load("slack-message")
        self.run_hook("PreCompact")
        self.assertEqual(self.pre(SLACK, self.SEND)[0], "deny")

    def test_a_failed_lookup_lets_the_send_through_with_a_note(self):
        self.pre(SLACK, self.SEND)
        self.run_hook("PostToolUseFailure", RULES_FOR, {"action": "slack-message"})
        out = self.run_hook("PreToolUse", SLACK, self.SEND)["hookSpecificOutput"]
        self.assertNotEqual(out.get("permissionDecision"), "deny")
        self.assertIn("could not be loaded", out["additionalContext"])

    def test_with_no_lookup_at_all_the_third_attempt_goes_through_with_a_note(self):
        self.assertEqual(self.pre(SLACK, self.SEND)[0], "deny")
        self.assertEqual(self.pre(SLACK, self.SEND)[0], "deny")
        out = self.run_hook("PreToolUse", SLACK, self.SEND)["hookSpecificOutput"]
        self.assertNotEqual(out.get("permissionDecision"), "deny")
        self.assertIn("without", out["additionalContext"])

    def test_email_tools_are_gated_by_shape_whatever_the_connector_is_called(self):
        for tool in ("mcp__claude_ai_Gmail__create_draft", "mcp__0a1b2c3d__send_message", "mcp__claude_ai_Gmail__reply"):
            decision, reason = self.pre(tool, {"to": ["a@example.com"], "subject": "s", "body": "b"}, session=tool)
            self.assertEqual(decision, "deny", tool)
            self.assertIn('"email"', reason)
        self.assertIsNone(self.pre("mcp__other__reply", {"comment_id": "1", "text": "x"})[0])

    def test_gh_pr_create_and_gh_issue_create_are_gated_wherever_they_sit_in_the_command(self):
        for cmd, kind in (("gh pr create --title x --body y", "pull-request"),
                          ("cd repo && GH_TOKEN=abc gh pr create --fill", "pull-request"),
                          ("git push origin b; gh issue create --title t", "issue")):
            decision, reason = self.pre("Bash", {"command": cmd}, session=cmd)
            self.assertEqual(decision, "deny", cmd)
            self.assertIn(f'"{kind}"', reason)

    def test_commands_that_only_mention_the_words_are_left_alone(self):
        for cmd in ('echo "gh pr create"', "gh pr list", "grep -r 'gh issue create' docs", "ls"):
            self.assertIsNone(self.pre("Bash", {"command": cmd})[0], cmd)

    def test_a_command_on_a_later_line_is_seen(self):
        self.assertEqual(self.pre("Bash", {"command": "echo ready\ngh pr create --fill"})[0], "deny")

    def test_a_quoted_separator_does_not_start_a_command(self):
        self.assertIsNone(self.pre("Bash", {"command": "echo ';' gh pr create --fill"})[0])
        self.assertIsNone(self.pre("Bash", {"command": 'echo "a && gh issue create"'})[0])

    def test_help_is_exempt_only_as_the_whole_command(self):
        self.assertIsNone(self.pre("Bash", {"command": "gh pr create --help"})[0])
        self.assertEqual(self.pre("Bash", {"command": "gh pr create --title --help --body x"})[0], "deny")

    def test_a_quoted_program_name_is_still_the_program(self):
        self.assertEqual(self.pre("Bash", {"command": '"gh" pr create --fill'})[0], "deny")

    def test_every_kind_in_one_command_must_be_loaded(self):
        cmd = {"command": "gh pr create --fill; gh issue create --title t"}
        self.load("pull-request")
        decision, reason = self.pre("Bash", cmd)
        self.assertEqual(decision, "deny")
        self.assertIn('"issue"', reason)
        self.load("issue")
        self.assertIsNone(self.pre("Bash", cmd)[0])

    def test_other_connectors_ways_of_sending_are_gated_too(self):
        for tool, args, kind in (
            ("mcp__github__create_pull_request", {"title": "t"}, "pull-request"),
            ("mcp__github__create_issue", {"title": "t"}, "issue"),
            ("mcp__gmail__send_email", {"to": "a@example.com"}, "email"),
            ("mcp__gmail__send_draft", {"draftId": "r1"}, "email"),
        ):
            decision, reason = self.pre(tool, args, session=tool)
            self.assertEqual(decision, "deny", tool)
            self.assertIn(f'"{kind}"', reason)

    def test_unrelated_tools_are_left_alone(self):
        self.assertIsNone(self.pre("mcp__claude_ai_Slack__slack_read_channel", {"channel_id": "C1"})[0])
        self.assertIsNone(self.pre("Read", {"file_path": "/x"})[0])

    def test_a_kind_can_depend_on_the_inputs_so_a_dm_has_its_own_short_list(self):
        dm = {"channel_id": "D0000000001", "message": "hi"}
        self.load("slack-message")
        decision, reason = self.pre(SLACK, dm)
        self.assertEqual(decision, "deny")
        self.assertIn('"slack-dm"', reason)
        self.load("slack-dm")
        self.assertIsNone(self.pre(SLACK, dm)[0])
        # A channel message is not a DM: the general list is enough.
        self.assertIsNone(self.pre(SLACK, self.SEND)[0])

    def test_a_user_file_can_add_a_kind(self):
        self.user_rules({"kinds": [{"kind": "calendar-invite", "tool": "__create_event$"}]})
        decision, reason = self.pre("mcp__claude_ai_Google_Calendar__create_event", {"summary": "x"})
        self.assertEqual(decision, "deny")
        self.assertIn('"calendar-invite"', reason)


if __name__ == "__main__":
    unittest.main()
