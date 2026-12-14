"""Desktop sign-in control flow, without browser or network access."""
import unittest
from unittest.mock import Mock, patch

import start

URL = "http://127.0.0.1:4174/"
IDLE = {"playerOpen": False, "phase": "idle"}
READY = {"authenticated": True, "playerOpen": True}


class LauncherTests(unittest.TestCase):
    def launch(self, *states, manual=False):
        actions = []
        results = iter(states)

        def request(url, action="status"):
            self.assertEqual(url, URL)
            actions.append(action)
            return next(results)

        opened = Mock()
        with patch.object(start, "login_status", request), patch.object(start.webbrowser, "open", opened), \
                patch.object(start.time, "sleep"), patch("builtins.print"):
            start.launch_player(URL, manual)
        if opened.called:
            opened.assert_called_once_with(URL)
        return actions, opened.called

    def test_first_run_returns_in_same_window(self):
        self.assertEqual(self.launch(IDLE, {"busy": True}, {"openingPlayer": True}, READY),
                         (["status", "remember", "status", "status"], False))

    def test_silent_success_skips_prompt(self):
        self.assertEqual(self.launch(dict(IDLE, remembered=True), {"restoring": True}, {"authenticated": True}),
                         (["status", "resume", "status"], True))

    def test_expired_session_gets_one_prompt(self):
        self.assertEqual(self.launch(dict(IDLE, remembered=True), {"phase": "expired"}, READY),
                         (["status", "resume", "remember"], False))

    def test_cancel_or_network_error_does_not_restart(self):
        self.assertEqual(self.launch(IDLE, {"phase": "idle"}), (["status", "remember"], False))
        for phase in ("closed", "failed", "timeout"):
            self.assertEqual(self.launch(IDLE, {"phase": phase}), (["status", "remember"], True))
        self.assertEqual(self.launch(dict(IDLE, remembered=True), {"phase": "resumeFailed"}),
                         (["status", "resume"], True))

    def test_existing_window_is_focused(self):
        for state in (READY, {"busy": True}, {"openingPlayer": True}):
            self.assertEqual(self.launch(state, state), (["status", "focus"], False))

    def test_manual_launch_keeps_login_options(self):
        self.assertEqual(self.launch(manual=True), ([], True))

    def test_active_session_and_older_service(self):
        self.assertEqual(self.launch(dict(IDLE, authenticated=True)), (["status"], True))
        self.assertEqual(self.launch({}), (["status"], True))
