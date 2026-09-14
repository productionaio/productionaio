"""In-band relay credential refresh (relay redesign, Phase 1).

The relay is moving off a single shared secret and onto 15-minute,
tenant-scoped JWTs. A 15-minute credential on a socket that has to survive a
two-hour service cannot be renewed by reconnecting: the socket carries this
bridge's registration and its join code, and a church watching the join code
change mid-service would reasonably conclude something broke.

So the desktop main process pushes a fresh token down at T-2min and the bridge
sends it in-band. These tests cover the three things that must hold for that to
be safe:

  * the stored token is updated even when the frame cannot be sent, so the next
    reconnect uses the new credential rather than one about to expire
  * a rejected refresh does NOT disconnect — the current token is still good
    until its own expiry, and dropping a church mid-service over one bad
    refresh is a self-inflicted outage
  * an empty token is refused rather than blanking the credential

Run: cd py_backend && python3 -m unittest discover -s tests
Questions: admin@productionaio.com
"""

import asyncio
import json
import os
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from modules import ws_bridge  # noqa: E402


class _FakeWs:
    def __init__(self):
        self.sent = []

    async def send(self, message):
        self.sent.append(json.loads(message))


class RefreshRelayTokenTest(unittest.TestCase):
    def setUp(self):
        self._saved = (ws_bridge._relay_token, ws_bridge._relay_ws, ws_bridge._relay_loop)
        ws_bridge._relay_token = 'old-token'
        ws_bridge._relay_ws = None
        ws_bridge._relay_loop = None

    def tearDown(self):
        ws_bridge._relay_token, ws_bridge._relay_ws, ws_bridge._relay_loop = self._saved

    def test_empty_token_is_refused_and_does_not_blank_the_credential(self):
        self.assertFalse(ws_bridge.refresh_relay_token(''))
        self.assertFalse(ws_bridge.refresh_relay_token(None))
        self.assertEqual(ws_bridge._relay_token, 'old-token',
                         'a refused refresh must never clear the working credential')

    def test_token_is_stored_even_with_no_live_socket(self):
        # False here means "not pushed", not "failed": the bridge is between
        # connections and the next register will carry the new token.
        self.assertFalse(ws_bridge.refresh_relay_token('new-token'))
        self.assertEqual(ws_bridge._relay_token, 'new-token')

    def test_refresh_frame_is_sent_in_band_over_the_live_socket(self):
        # A real loop on a real background thread, because that is the shape of
        # the production call: refresh_relay_token() runs on the main thread and
        # hands the send to the relay thread's loop via run_coroutine_threadsafe.
        loop = asyncio.new_event_loop()
        thread = threading.Thread(target=loop.run_forever, daemon=True)
        thread.start()

        ws = _FakeWs()
        ws_bridge._relay_ws = ws
        ws_bridge._relay_loop = loop
        try:
            self.assertTrue(ws_bridge.refresh_relay_token('jwt-token'))
            deadline = time.time() + 5
            while not ws.sent and time.time() < deadline:
                time.sleep(0.01)
        finally:
            loop.call_soon_threadsafe(loop.stop)
            thread.join(timeout=5)
            loop.close()

        self.assertEqual(ws_bridge._relay_token, 'jwt-token')
        self.assertEqual(len(ws.sent), 1)
        self.assertEqual(ws.sent[0], {'type': 'refresh', 'token': 'jwt-token'})


class HandleRelayRefreshRepliesTest(unittest.IsolatedAsyncioTestCase):
    """The relay's replies to a refresh must be handled, and must not disconnect."""

    async def test_refresh_ok_is_handled_without_touching_the_connection(self):
        ws = _FakeWs()
        await ws_bridge._handle_relay_message(ws, {'type': 'refresh_ok', 'exp': 1756742400})
        self.assertEqual(ws.sent, [], 'an accepted refresh sends nothing back')

    async def test_refresh_rejected_is_survivable(self):
        # The important assertion is the absence of a teardown: the handler must
        # return normally, leaving the socket and the current token in place.
        ws = _FakeWs()
        await ws_bridge._handle_relay_message(ws, {'type': 'refresh_rejected', 'message': 'Invalid token'})
        self.assertEqual(ws.sent, [])

    async def test_an_unknown_frame_type_is_ignored_rather_than_raising(self):
        ws = _FakeWs()
        await ws_bridge._handle_relay_message(ws, {'type': 'something_from_a_newer_relay'})
        self.assertEqual(ws.sent, [])


if __name__ == '__main__':
    unittest.main()
