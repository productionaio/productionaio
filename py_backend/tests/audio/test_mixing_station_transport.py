"""Real loopback WebSocket protocol test; never connects to a console."""
import asyncio
import json
import unittest
from websockets import serve
from websockets.exceptions import ConnectionClosedOK
from modules.audio.mixing_station import MixingStationReader
from .test_mixing_station import FakeSocket


class WireTests(unittest.IsolatedAsyncioTestCase):
    async def test_wire_reading_disconnect_and_new_connection(self):
        requests, clients = [], []

        async def server(socket):
            clients.append(socket)
            fixture = FakeSocket()
            try:
                async for raw in socket:
                    requests.append(json.loads(raw))
                    await fixture.send(raw)
                    while not fixture.queue.empty():
                        await socket.send(await fixture.queue.get())
            except ConnectionClosedOK:
                pass

        async with serve(server, '127.0.0.1', 0) as listener:
            port = listener.sockets[0].getsockname()[1]
            reader = MixingStationReader(port=port, indexes=(10,), timeout=1)
            try:
                await reader.connect()
                for _ in range(100):
                    if reader.snapshot()['channels'][0]['meter']['fresh']:
                        break
                    await asyncio.sleep(.01)
                snapshot = reader.snapshot()
                self.assertTrue(snapshot['connected'])
                self.assertEqual(snapshot['channels'][0]['parameters']['cfg.name']['value'], 'FOH L')
                self.assertEqual(snapshot['channels'][0]['meter']['valuesDb'], [-14.003906])
                await reader.change_indexes((16, 10))
                await reader.change_indexes((17, 10))
                self.assertEqual(len(clients), 1)
                self.assertTrue(reader.snapshot()['connected'])
                retained = next(c for c in reader.snapshot()['channels'] if c['index'] == 10)
                self.assertEqual(retained['meter']['valuesDb'], [-14.003906])
                subscriptions = [r['body'] for r in requests if r['method'] == 'POST']
                self.assertEqual(sum(r['id'] == 10 for r in subscriptions), 1)
                self.assertTrue(any(r['params'] == [] for r in subscriptions))
                await clients[0].close()
                for _ in range(100):
                    if not reader.snapshot()['connected']:
                        break
                    await asyncio.sleep(.01)
                snapshot = reader.snapshot()
                self.assertFalse(snapshot['connected'])
                self.assertFalse(snapshot['channels'][0]['meter']['fresh'])
                self.assertIsNone(snapshot['channels'][0]['parameters']['mix.on']['value'])
                await reader.disconnect()
                await reader.connect()
                self.assertTrue(reader.snapshot()['connected'])
                self.assertEqual(len(clients), 2)
                self.assertTrue(all(item['method'] == 'GET' or
                    (item['method'] == 'POST' and item['path'] == '/console/metering2/subscribe')
                    for item in requests))
            finally:
                await reader.disconnect()
