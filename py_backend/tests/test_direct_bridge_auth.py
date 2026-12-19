"""Direct bridge authentication (open-source remote access, option A).

With the hosted relay going away, remote operators reach a booth directly,
usually over a Tailscale/Headscale tailnet, by connecting to the bridge on
:8765. The bridge dispatches every backend command and binds 0.0.0.0, so it
has to hold two lines:

  * it never starts without a token, because an open bridge hands the booth to
    anyone on the same LAN or tailnet
  * token comparison is constant-time and refuses anything that isn't a
    string, so a malformed auth frame can't slip through or crash the check
  * only tailnet peers and this machine reach the handshake at all

Run: cd py_backend && python3 -m unittest discover -s tests
"""

import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from modules import ws_bridge  # noqa: E402


class StartBridgeRequiresTokenTest(unittest.TestCase):
    def setUp(self):
        self._saved = (ws_bridge._auth_token, ws_bridge._running, ws_bridge._dispatch_fn)

    def tearDown(self):
        ws_bridge._auth_token, ws_bridge._running, ws_bridge._dispatch_fn = self._saved

    def test_refuses_to_start_without_a_token(self):
        with mock.patch.object(ws_bridge.threading, 'Thread') as thread:
            for missing in (None, ''):
                self.assertFalse(ws_bridge.start_bridge(lambda *_: {}, port=0, auth_token=missing))
            thread.assert_not_called()
        self.assertFalse(ws_bridge._running, 'a refused start must not mark the bridge running')

    def test_starts_with_a_token(self):
        with mock.patch.object(ws_bridge.threading, 'Thread') as thread:
            self.assertTrue(ws_bridge.start_bridge(lambda *_: {}, port=0, auth_token='s3cret'))
            thread.return_value.start.assert_called_once()


class TokenMatchesTest(unittest.TestCase):
    def setUp(self):
        self._saved = ws_bridge._auth_token
        ws_bridge._auth_token = 's3cret'

    def tearDown(self):
        ws_bridge._auth_token = self._saved

    def test_accepts_the_right_token(self):
        self.assertTrue(ws_bridge._token_matches({'token': 's3cret'}))

    def test_rejects_wrong_missing_or_malformed_tokens(self):
        for frame in ({'token': 'nope'}, {'token': ''}, {}, {'token': None},
                      {'token': 123}, {'token': ['s3cret']}, ['s3cret'], 's3cret', None):
            self.assertFalse(ws_bridge._token_matches(frame), frame)

    def test_rejects_everything_when_no_token_is_configured(self):
        ws_bridge._auth_token = None
        self.assertFalse(ws_bridge._token_matches({'token': ''}))
        self.assertFalse(ws_bridge._token_matches({'token': None}))


class PeerAllowedTest(unittest.TestCase):
    def test_allows_tailnet_peers_and_loopback(self):
        for addr in (('100.64.0.1', 51000), ('100.101.102.103', 1), ('100.127.255.254', 1),
                     ('127.0.0.1', 1), ('::1', 1, 0, 0), ('fd7a:115c:a1e0::5', 1, 0, 0),
                     ('::ffff:100.70.1.2', 1, 0, 0), '100.90.0.9'):
            self.assertTrue(ws_bridge._peer_allowed(addr), addr)

    def test_refuses_lan_public_and_garbage(self):
        for addr in (('192.168.1.20', 1), ('10.0.0.5', 1), ('172.16.4.4', 1),
                     ('100.63.255.255', 1), ('100.128.0.1', 1), ('8.8.8.8', 1),
                     ('fe80::1%en0', 1, 0, 0), ('fd7a:115c:a1e1::5', 1, 0, 0),
                     ('::ffff:192.168.1.20', 1, 0, 0), ('not-an-ip', 1), (), None, 42):
            self.assertFalse(ws_bridge._peer_allowed(addr), addr)


class WelcomeTest(unittest.TestCase):
    """A direct client learns the booth's project state on connect, like a relay join."""

    def setUp(self):
        self._saved = (dict(ws_bridge._project_state), ws_bridge._relay_ws)
        ws_bridge._relay_ws = None  # tailnet-only booth: no hosted relay running

    def tearDown(self):
        ws_bridge._project_state.clear()
        ws_bridge._project_state.update(self._saved[0])
        ws_bridge._relay_ws = self._saved[1]

    def test_reports_project_and_devices_without_a_relay(self):
        ws_bridge.update_relay_project_state(True, 'Sunday AM')
        ws_bridge.update_relay_metadata({'atem_ip': '10.0.0.9', 'cameras': [{'id': 'cam1'}]})
        ws_bridge.update_relay_metadata({'gostream_ip': None})
        w = ws_bridge._welcome(1)
        self.assertEqual(w['type'], 'connected')
        self.assertTrue(w['hasProject'])
        self.assertEqual(w['projectName'], 'Sunday AM')
        self.assertEqual(w['metadata'], {'atem_ip': '10.0.0.9', 'cameras': [{'id': 'cam1'}], 'gostream_ip': None})
        self.assertTrue(w['bridgeName'])

    def test_closing_the_project_clears_its_devices(self):
        ws_bridge.update_relay_project_state(True, 'Sunday AM')
        ws_bridge.update_relay_metadata({'atem_ip': '10.0.0.9'})
        ws_bridge.update_relay_project_state(False, '')
        w = ws_bridge._welcome(1)
        self.assertFalse(w['hasProject'])
        self.assertEqual(w['projectName'], '')
        self.assertEqual(w['metadata'], {})

    def test_welcome_never_carries_the_token(self):
        saved = ws_bridge._auth_token
        ws_bridge._auth_token = 's3cret'
        try:
            self.assertNotIn('s3cret', repr(ws_bridge._welcome(1)))
        finally:
            ws_bridge._auth_token = saved


if __name__ == '__main__':
    unittest.main()
