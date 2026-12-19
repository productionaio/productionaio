"""Independent wire vectors from Qu MIDI Protocol V1.9+ ISS.2, pp.3,5,6,8.

https://www.allen-heath.com/content/uploads/2023/06/Qu_MIDI_Protocol_V1.9.pdf
Do not derive expected bytes through the adapter's own builders or tables.
"""
import unittest
from .test_qu_adapter import QuAdapterCase
from modules.audio.base import Target, WriteRejected
from modules.audio.frames import qu_midi as qu


class TestQuProtocolReference(QuAdapterCase):
    async def test_input_channels_use_20_through_3f(self):
        console = await self.connected()
        await console.set_fader(Target('ch', 1), 0.0)
        await console.set_fader(Target('ch', 32), 0.0)
        await self.drain()
        self.assertIn(bytes.fromhex('b5 63 20 b5 62 17 b5 06 62 b5 26 07'), self.transport.sent)
        self.assertIn(bytes.fromhex('b5 63 3f b5 62 17 b5 06 62 b5 26 07'), self.transport.sent)

    async def test_unmute_uses_nonzero_velocity(self):
        console = await self.connected()
        await console.set_mute(Target('ch', 1), False)
        await self.drain()
        self.assertIn(bytes.fromhex('95 20 3f'), self.transport.sent)

    async def test_note_release_does_not_clear_a_confirmed_mute(self):
        console = await self.connected()
        self.transport.deliver(bytes.fromhex('95 20 7f 95 20 00 85 20 00'))
        self.assertIs(console.get_mute(Target('ch', 1)).value, True)
        self.transport.deliver(bytes.fromhex('95 20 3f'))
        self.assertIs(console.get_mute(Target('ch', 1)).value, False)

    def test_pre_is_one_and_post_is_zero(self):
        self.assertEqual(qu.send_tap_frame(5, 0x20, 'bus', 1, True),
                         bytes.fromhex('b5 63 20 b5 62 50 b5 06 01 b5 26 00'))
        self.assertEqual(qu.send_tap_frame(5, 0x20, 'bus', 1, False),
                         bytes.fromhex('b5 63 20 b5 62 50 b5 06 00 b5 26 00'))

    async def test_raw_shutdown_and_fragmented_or_wrapped_forms_are_refused(self):
        console = await self.connected(allow_raw=True)
        shutdown = bytes.fromhex('b0 63 00 b0 62 5f b0 06 00 b0 26 00')
        for payload in (shutdown, b'\xfe' + shutdown,
                        bytes.fromhex('b5 63 00 b5 62 5f b5 06 00 b5 26 00'),
                        bytes.fromhex('b5 63 20 b5 62 19 b5 06 62 b5 26 07'),
                        bytes.fromhex('b5 63 20 b5 62 17 b5 06 62 b5 26 00'),
                        bytes.fromhex('b0 63 00 62 5f 06 00 26 00'),
                        bytes.fromhex('b0 63 00'), bytes.fromhex('b0 62 5f'),
                        bytes.fromhex('b0 06 00'), bytes.fromhex('b0 26 00'),
                        bytes.fromhex('b5 63 20 b5 62 17 b5 06 62 b5 26 07') + shutdown):
            with self.subTest(payload=payload.hex()):
                with self.assertRaises(WriteRejected):
                    await console.send_raw(payload)

    async def test_complete_safe_raw_write_is_still_supported(self):
        console = await self.connected(allow_raw=True)
        frame = bytes.fromhex('b5 63 20 b5 62 17 b5 06 62 b5 26 07')
        self.assertTrue((await console.send_raw(frame)).accepted)
        await self.drain()
        self.assertIn(frame, self.transport.sent)
