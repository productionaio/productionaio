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


if __name__ == '__main__':
    unittest.main()
