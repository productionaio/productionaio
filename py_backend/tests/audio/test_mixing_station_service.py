import asyncio
import unittest
from modules.audio.mixing_station_service import MixingStationSession


class FakeReader:
    instances = []
    fail = False

    def __init__(self, port, indexes):
        self.port, self.indexes = port, indexes
        self.closed = False
        self.instances.append(self)

    async def connect(self):
        if self.fail:
            raise RuntimeError('simulated failure')

    async def disconnect(self):
        self.closed = True

    async def change_indexes(self, indexes):
        self.indexes = tuple(indexes)

    def snapshot(self):
        return {'connected': not self.closed, 'readOnly': True, 'availableIndexes': list(range(48)),
                'channels': [{'index': index} for index in self.indexes]}


class SessionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        FakeReader.instances, FakeReader.fail = [], False
        self.now = 0
        self.service = MixingStationSession(factory=FakeReader, clock=lambda: self.now)

    async def asyncTearDown(self):
        await self.service.close()

    async def start(self):
        result = await self.service.dispatch('MS_AUDIO_CONNECT', {'port': 8081})
        await asyncio.sleep(0)
        return result['session']

    async def test_start_returns_token_and_snapshot_uses_same_bank(self):
        token = await self.start()
        self.assertGreater(len(token), 20)
        result = await self.service.dispatch('MS_AUDIO_SNAPSHOT', {'session': token})
        self.assertTrue(result['audio']['connected'])
        self.assertEqual(len(result['audio']['channels']), 8)

    async def test_second_view_cannot_take_over_or_close_session(self):
        token = await self.start()
        denied = await self.service.dispatch('MS_AUDIO_CONNECT', {})
        self.assertEqual(denied['status'], 'error')
        denied = await self.service.dispatch('MS_AUDIO_DISCONNECT', {'session': 'wrong'})
        self.assertEqual(denied['status'], 'error')
        self.assertEqual(self.service.token, token)
        self.assertEqual(len(FakeReader.instances), 1)

    async def test_bank_change_keeps_socket_and_returns_no_removed_channels(self):
        token = await self.start()
        old = FakeReader.instances[0]
        result = await self.service.dispatch('MS_AUDIO_BANK', {'session': token, 'indexes': list(range(8,16))})
        self.assertEqual(result['audio']['channels'], [])
        await asyncio.sleep(0)
        self.assertFalse(old.closed)
        self.assertIs(self.service.reader, old)
        result = await self.service.dispatch('MS_AUDIO_SNAPSHOT', {'session': token})
        self.assertEqual(result['audio']['channels'][2]['index'], 10)

    async def test_invalid_bank_does_not_close_existing_reader(self):
        token = await self.start()
        for indexes in [[99], [0,0], [-1], list(range(9))]:
            with self.assertRaises(ValueError):
                await self.service.dispatch('MS_AUDIO_BANK', {'session': token, 'indexes': indexes})
        self.assertFalse(FakeReader.instances[0].closed)

    async def test_pinned_channels_follow_bank_and_overlap_is_subscribed_once(self):
        token = await self.start()
        await self.service.dispatch('MS_AUDIO_BANK', {'session': token,
            'indexes': list(range(8, 16)), 'pinnedIndexes': [10, 13]})
        await self.service.connect_task
        self.assertEqual(self.service.reader.indexes, tuple(range(8, 16)))
        await self.service.dispatch('MS_AUDIO_BANK', {'session': token,
            'indexes': list(range(16, 24))})
        await self.service.connect_task
        result = await self.service.dispatch('MS_AUDIO_SNAPSHOT', {'session': token})
        self.assertEqual(result['audio']['bankIndexes'], list(range(16, 24)))
        self.assertEqual(result['audio']['pinnedIndexes'], [10, 13])
        self.assertEqual(self.service.reader.indexes, tuple(range(16, 24)) + (10, 13))
        result['audio']['pinnedIndexes'].clear()
        self.assertEqual(self.service.pinned_indexes, [10, 13])

    async def test_invalid_pins_preserve_existing_connection_and_selection(self):
        token = await self.start()
        old = self.service.reader
        for pins in [[0, 1, 2], [True], [-1], [256], [47, 99], [0, 0], None, '1']:
            with self.assertRaises(ValueError):
                await self.service.dispatch('MS_AUDIO_BANK', {'session': token,
                    'indexes': [10], 'pinnedIndexes': pins})
        self.assertIs(self.service.reader, old)
        self.assertFalse(old.closed)
        self.assertEqual(self.service.bank_indexes, list(range(8)))
        self.assertEqual(self.service.pinned_indexes, [])

    async def test_unpin_removes_extra_subscription_and_reconnect_clears_pins(self):
        token = await self.start()
        await self.service.dispatch('MS_AUDIO_BANK', {'session': token,
            'indexes': [0], 'pinnedIndexes': [10, 13]})
        await self.service.connect_task
        await self.service.dispatch('MS_AUDIO_BANK', {'session': token,
            'indexes': [0], 'pinnedIndexes': [13]})
        await self.service.connect_task
        self.assertEqual(self.service.reader.indexes, (0, 13))
        await self.service.close()
        await self.start()
        self.assertEqual(self.service.pinned_indexes, [])
        self.assertEqual(self.service.reader.indexes, tuple(range(8)))

    async def test_wrong_session_cannot_change_pins(self):
        await self.start()
        old = self.service.reader
        result = await self.service.dispatch('MS_AUDIO_BANK', {'session': 'wrong',
            'indexes': [0], 'pinnedIndexes': [10]})
        self.assertEqual(result['status'], 'error')
        self.assertIs(self.service.reader, old)
        self.assertEqual(self.service.pinned_indexes, [])

    async def test_lost_console_cannot_reconfigure(self):
        token = await self.start()
        self.service.reader.closed = True
        with self.assertRaisesRegex(ValueError, 'Reconnect audio'):
            await self.service.dispatch('MS_AUDIO_BANK', {'session': token,
                'indexes': [0], 'pinnedIndexes': [10]})
        self.assertEqual(len(FakeReader.instances), 1)

    async def test_no_write_command_can_be_dispatched(self):
        token = await self.start()
        with self.assertRaisesRegex(ValueError, 'read-only'):
            await self.service.dispatch('MS_AUDIO_SET_FADER', {'session': token, 'value': 0})

    async def test_close_and_stale_cleanup_token_cannot_close_new_session(self):
        old = await self.start()
        await self.service.close()
        self.assertTrue(FakeReader.instances[0].closed)
        new = await self.start()
        self.assertNotEqual(old, new)
        denied = await self.service.dispatch('MS_AUDIO_DISCONNECT', {'session': old})
        self.assertEqual(denied['status'], 'error')
        self.assertFalse(FakeReader.instances[-1].closed)

    async def test_failed_connection_surfaces_error_without_claiming_online(self):
        FakeReader.fail = True
        token = await self.start()
        result = await self.service.dispatch('MS_AUDIO_SNAPSHOT', {'session': token})
        self.assertFalse(result['audio']['connected'])
        self.assertTrue(FakeReader.instances[0].closed)
        self.assertEqual(result['audio']['phase'], 'error')
        self.assertIn('HTTP REST', result['audio']['error'])

    async def test_abandoned_session_expires(self):
        await self.start()
        self.now = 11
        await asyncio.sleep(1.05)
        self.assertIsNone(self.service.token)
        self.assertTrue(FakeReader.instances[0].closed)

    async def test_slow_bank_change_keeps_pins_and_does_not_block_snapshots(self):
        token = await self.start()
        old = self.service.reader
        release = asyncio.Event()
        original_change = old.change_indexes

        async def slow_change(indexes):
            await release.wait()
            await original_change(indexes)

        old.change_indexes = slow_change
        result = await asyncio.wait_for(self.service.dispatch('MS_AUDIO_BANK',
            {'session': token, 'indexes': [10], 'pinnedIndexes': [0]}), .1)
        self.assertEqual(result['audio']['channels'], [{'index': 0}])
        result = await asyncio.wait_for(self.service.dispatch('MS_AUDIO_SNAPSHOT',
            {'session': token}), .1)
        self.assertEqual(result['audio']['phase'], 'switching')
        self.assertTrue(result['audio']['connected'])
        with self.assertRaises(ValueError):
            await self.service.dispatch('MS_AUDIO_BANK', {'session': token, 'indexes': [11]})
        release.set()
        await self.service.connect_task
        self.assertFalse(old.closed)
        self.assertEqual(self.service.reader.indexes, (10, 0))

    async def test_bank_failure_invalidates_reader_and_requires_explicit_reconnect(self):
        token = await self.start()
        old = self.service.reader

        async def fail(indexes):
            raise RuntimeError('simulated API failure')

        old.change_indexes = fail
        await self.service.dispatch('MS_AUDIO_BANK', {'session': token, 'indexes': [10]})
        await self.service.connect_task
        result = await self.service.dispatch('MS_AUDIO_SNAPSHOT', {'session': token})
        self.assertFalse(result['audio']['connected'])
        self.assertEqual(result['audio']['phase'], 'error')
        self.assertTrue(old.closed)
        self.assertEqual(len(FakeReader.instances), 1)
        with self.assertRaises(ValueError):
            await self.service.dispatch('MS_AUDIO_BANK', {'session': token, 'indexes': [11]})

    async def test_disconnect_cancels_pending_bank_change(self):
        token = await self.start()
        old = self.service.reader
        started = asyncio.Event()

        async def pending(indexes):
            started.set()
            await asyncio.Event().wait()

        old.change_indexes = pending
        await self.service.dispatch('MS_AUDIO_BANK', {'session': token, 'indexes': [10]})
        await started.wait()
        await asyncio.wait_for(self.service.close(), .1)
        self.assertTrue(old.closed)
        self.assertIsNone(self.service.token)
        self.assertIsNone(self.service.connect_task)

    async def test_close_cancels_pending_connection(self):
        started = asyncio.Event()

        class SlowReader(FakeReader):
            async def connect(self):
                started.set()
                await asyncio.Event().wait()

        self.service.factory = SlowReader
        await self.start()
        await started.wait()
        await asyncio.wait_for(self.service.close(), .1)
        self.assertTrue(FakeReader.instances[-1].closed)
        self.assertIsNone(self.service.token)
        self.assertIsNone(self.service.connect_task)


class RuntimeTests(unittest.TestCase):
    def test_facade_shutdown_restart_and_old_token_isolation(self):
        from modules.audio.mixing_station_service import MixingStationService
        service = MixingStationService()
        try:
            service.session.factory = FakeReader
            token = service.handle('MS_AUDIO_CONNECT', {})['session']
            self.assertEqual(service.handle('MS_AUDIO_SNAPSHOT', {'session': token})['status'], 'ok')
            service.close()
            self.assertFalse(service.runtime.is_running())
            service.session.factory = FakeReader
            newer = service.handle('MS_AUDIO_CONNECT', {})['session']
            self.assertNotEqual(token, newer)
            self.assertEqual(service.handle('MS_AUDIO_DISCONNECT', {'session': token})['status'], 'error')
            self.assertEqual(service.handle('MS_AUDIO_SNAPSHOT', {'session': newer})['status'], 'ok')
            self.assertEqual(service.handle('MS_AUDIO_SNAPSHOT', None)['status'], 'error')
        finally:
            service.close()
