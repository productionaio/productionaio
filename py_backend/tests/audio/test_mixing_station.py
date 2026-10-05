"""Read-only transport tests using operator-captured SQ values; no hardware I/O."""
import asyncio
import json
from pathlib import Path
import unittest

from modules.audio.mixing_station import MixingStationReader, decode_meter

CAPTURE = json.loads((Path(__file__).parent / 'fixtures' / 'mixing-station-sq-foh-l.json').read_text())


class FakeSocket:
    def __init__(self, *, state='connected', drop_path=None):
        self.queue = asyncio.Queue()
        self.sent = []
        self.closed = False
        self.state, self.drop_path = state, drop_path

    def __aiter__(self):
        return self

    async def __anext__(self):
        message = await self.queue.get()
        if message is None:
            raise StopAsyncIteration
        return message

    def emit(self, message):
        self.queue.put_nowait(json.dumps(message))

    async def send(self, raw):
        message = json.loads(raw)
        self.sent.append(message)
        path = message['path']
        if path == self.drop_path:
            return
        if message['method'] == 'POST':
            if not message['body']['params']:
                return
            index = message['body']['id']
            self.emit({'path': f'/console/metering2/{index}', 'body': {'v': CAPTURE['meterFirst']}})
            return
        if path == '/app/state':
            body = {'state': self.state, 'topState': self.state}
        elif path == '/console/data/paths':
            body = {'child': {'ch': {'child': {str(i): {'child': {
                'cfg': {'val': ['name', 'color']}, 'info': {'val': ['isActive', 'isStereo']},
                'mix': {'val': ['lvl', 'on']},
            }} for i in range(48)}}}}
        elif path.startswith('/console/data/definitions2/'):
            key = path.removeprefix('/console/data/definitions2/')
            key = 'ch.10.' + '.'.join(key.split('.')[2:])
            body = CAPTURE['values'][key]['definition']
        else:
            key = path.removeprefix('/console/data/get/').removesuffix('/val')
            key = 'ch.10.' + '.'.join(key.split('.')[2:])
            body = CAPTURE['values'][key]['current']
        self.emit({**message, 'body': body, 'error': None})

    async def close(self):
        if not self.closed:
            self.closed = True
            self.queue.put_nowait(None)


class MixingStationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.now = 100.0
        self.socket = FakeSocket()
        self.urls = []

        async def connector(url, **kwargs):
            self.urls.append(url)
            return self.socket

        self.reader = MixingStationReader(indexes=(10,), connector=connector, clock=lambda: self.now,
                                          timeout=0.05, poll_interval=100)

    async def asyncTearDown(self):
        await self.reader.disconnect()

    async def start(self):
        await self.reader.connect()
        await asyncio.sleep(0)

    async def test_captured_channel_and_meter_with_no_control_writes(self):
        await self.start()
        snapshot = self.reader.snapshot()
        channel = snapshot['channels'][0]
        self.assertEqual(self.urls, ['ws://127.0.0.1:8081'])
        self.assertTrue(snapshot['connected'])
        self.assertTrue(snapshot['readOnly'])
        self.assertEqual(channel['parameters']['cfg.name']['value'], 'FOH L')
        self.assertEqual(channel['parameters']['mix.lvl']['value'], -1.5195322)
        self.assertTrue(channel['parameters']['mix.on']['value'])
        self.assertEqual(channel['meter']['valuesDb'], [-14.003906])
        for request in self.socket.sent:
            if request['method'] != 'GET':
                self.assertEqual(request, {'method': 'POST', 'path': '/console/metering2/subscribe',
                    'body': {'id': 10, 'interval': 100, 'binary': False, 'params': [{'type': 0, 'index': 10}]}})

    async def test_meter_updates_preserve_values_and_snapshots_do_not_send_requests(self):
        await self.start()
        self.socket.emit({'path': '/console/metering2/10', 'body': {'v': CAPTURE['meterLast']}})
        await asyncio.sleep(0)
        before = len(self.socket.sent)
        self.assertEqual(self.reader.snapshot()['channels'][0]['meter']['valuesDb'], [-13.1640625])
        self.reader.snapshot()['channels'][0]['meter']['valuesDb'][0] = 999
        self.assertEqual(self.reader.snapshot()['channels'][0]['meter']['valuesDb'], [-13.1640625])
        self.assertEqual(len(self.socket.sent), before)

    async def test_missing_updates_become_unknown_not_silence(self):
        await self.start()
        self.now += 1.01
        meter = self.reader.snapshot()['channels'][0]['meter']
        self.assertFalse(meter['fresh'])
        self.assertIsNone(meter['valuesDb'])

    async def test_unknown_meter_payload_invalidates_last_good_reading(self):
        await self.start()
        self.socket.emit({'path': '/console/metering2/10', 'body': {'v': []}})
        await asyncio.sleep(0)
        self.assertIsNone(self.reader.snapshot()['channels'][0]['meter']['valuesDb'])

    async def test_unrequested_subscription_cannot_overwrite_selected_channel(self):
        await self.start()
        self.socket.emit({'path': '/console/metering2/0', 'body': {'v': 12}})
        await asyncio.sleep(0)
        self.assertEqual(self.reader.snapshot()['channels'][0]['meter']['valuesDb'], [-14.003906])

    async def test_console_disconnect_invalidates_all_readings(self):
        await self.start()
        self.socket.emit({'path': '/app/state', 'body': {'topState': 'reconnecting'}})
        await asyncio.sleep(0)
        snapshot = self.reader.snapshot()
        self.assertFalse(snapshot['connected'])
        self.assertIsNone(snapshot['channels'][0]['parameters']['mix.lvl']['value'])
        self.assertIsNone(snapshot['channels'][0]['meter']['valuesDb'])
        self.assertTrue(self.socket.closed)

    async def test_disconnect_closes_socket_and_cancels_tasks(self):
        await self.start()
        reader, poller = self.reader._reader, self.reader._poller
        await self.reader.disconnect()
        self.assertTrue(reader.done())
        self.assertTrue(poller.done())
        self.assertTrue(self.socket.closed)
        self.assertFalse(self.reader.snapshot()['connected'])

    async def test_idle_console_prevents_parameter_reads_and_subscriptions(self):
        self.socket.state = 'idle'
        with self.assertRaisesRegex(RuntimeError, 'not connected'):
            await self.reader.connect()
        self.assertEqual([request['path'] for request in self.socket.sent], ['/app/state'])
        self.assertTrue(self.socket.closed)

    async def test_timeout_fails_without_replaying_or_subscribing(self):
        self.socket.drop_path = '/console/data/paths'
        with self.assertRaises(TimeoutError):
            await self.reader.connect()
        self.assertTrue(self.socket.closed)
        self.assertTrue(all(request['method'] == 'GET' for request in self.socket.sent))

    async def test_reconnect_discards_previous_meter_and_parameters(self):
        await self.start()
        await self.reader.disconnect()
        self.socket = FakeSocket(state='idle')
        with self.assertRaises(RuntimeError):
            await self.reader.connect()
        self.assertEqual(self.reader.snapshot()['channels'], [])

    async def test_normal_poll_detects_loss_of_console_state(self):
        self.reader.poll_interval = 0.1
        await self.start()
        self.socket.state = 'reconnecting'
        await asyncio.sleep(0.15)
        self.assertFalse(self.reader.snapshot()['connected'])
        self.assertTrue(self.socket.closed)

    async def test_bank_keeps_pin_subscription_and_live_frames_without_reconnect(self):
        await self.start()
        self.socket.drop_path = '/console/data/definitions2/ch.16.mix.lvl'
        transition = asyncio.create_task(self.reader.change_indexes((16, 10)))
        await asyncio.sleep(.005)
        self.socket.emit({'path': '/console/metering2/10', 'body': {'v': -12.5}})
        await asyncio.sleep(0)
        snapshot = self.reader.snapshot()
        self.assertTrue(snapshot['connected'])
        self.assertEqual(next(c for c in snapshot['channels'] if c['index'] == 10)['meter']['valuesDb'], [-12.5])
        self.assertFalse(self.socket.closed)
        self.socket.drop_path = None
        self.socket.emit({'path': '/console/data/definitions2/ch.16.mix.lvl', 'method': 'GET',
                          'body': CAPTURE['values']['ch.10.mix.lvl']['definition']})
        await transition
        self.assertEqual([c['index'] for c in self.reader.snapshot()['channels']], [16, 10])
        subscriptions = [r['body'] for r in self.socket.sent if r['method'] == 'POST']
        self.assertEqual(len(subscriptions), 2)
        self.assertEqual(subscriptions[1]['params'], [{'type': 0, 'index': 16}])
        self.assertEqual(len(self.urls), 1)

    async def test_removed_subscription_is_cleared_and_late_frame_cannot_revive_it(self):
        await self.start()
        await self.reader.change_indexes((16,))
        await self.reader.change_indexes((10,))
        await asyncio.sleep(0)
        self.socket.emit({'path': '/console/metering2/10', 'body': {'v': 9}})
        await asyncio.sleep(0)
        self.assertEqual(self.reader.snapshot()['channels'][0]['meter']['valuesDb'], [CAPTURE['meterFirst']])
        subscriptions = [r['body'] for r in self.socket.sent if r['method'] == 'POST']
        self.assertEqual(subscriptions[1]['params'], [])
        self.assertEqual(subscriptions[1]['id'], 10)
        self.assertEqual(subscriptions[3]['params'], [])
        self.assertEqual(subscriptions[3]['id'], subscriptions[2]['id'])
        self.assertNotEqual(subscriptions[4]['id'], 10)
        self.assertEqual(len(self.urls), 1)

    async def test_same_indexes_are_noop_and_bad_indexes_preserve_connection(self):
        await self.start()
        before = len(self.socket.sent)
        await self.reader.change_indexes((10,))
        for indexes in [[], [10, 10], [True], [99], list(range(17)), '10']:
            with self.assertRaises(ValueError):
                await self.reader.change_indexes(indexes)
        self.assertEqual(len(self.socket.sent), before)
        self.assertFalse(self.socket.closed)

    async def test_failed_bank_invalidates_retained_meters_without_retry(self):
        await self.start()
        self.socket.drop_path = '/console/data/definitions2/ch.16.mix.lvl'
        with self.assertRaises(TimeoutError):
            await self.reader.change_indexes((16, 10))
        snapshot = self.reader.snapshot()
        self.assertFalse(snapshot['connected'])
        self.assertTrue(all(c['meter']['valuesDb'] is None for c in snapshot['channels']))
        self.assertTrue(self.socket.closed)
        self.assertEqual(len(self.urls), 1)

    async def test_poll_and_bank_updates_are_serialized(self):
        self.reader.poll_interval = .1
        await self.start()
        for bank in [(10, 16), (10, 17), (10, 18)]:
            await asyncio.sleep(.04)
            await self.reader.change_indexes(bank)
        self.assertTrue(self.reader.snapshot()['connected'])
        self.assertFalse(self.reader._poller.done())
        self.assertFalse(self.socket.closed)

    def test_parser_keeps_floor_and_rejects_coercion(self):
        self.assertEqual(decode_meter({'v': -109.99609}), [-109.99609])
        self.assertEqual(decode_meter({'v': [[-10, -12]]}), [-10, -12])
        for value in [None, False, True, '-10', [], [-10], [[None]], float('nan'), float('inf')]:
            self.assertIsNone(decode_meter({'v': value}))

    def test_configuration_limits(self):
        for indexes in [(), (0, 0), (-1,), (256,), (True,), tuple(range(17))]:
            with self.assertRaises(ValueError):
                MixingStationReader(indexes=indexes)
        with self.assertRaises(ValueError):
            MixingStationReader(port=0)
