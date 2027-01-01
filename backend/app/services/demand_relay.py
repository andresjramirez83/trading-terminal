"""Relay trade observations from a chart worker to the single notification worker."""
import asyncio
from contextlib import suppress
import json
import os


class DemandRelay:
    def __init__(self, path):
        self.path = str(path)
        self.peers = {}
        self.server = None
        self.reader_task = None
        self.clients = 0

    async def listen(self, callback):
        async def handle(reader, writer):
            self.peers[writer] = (None, 0)
            try:
                while line := await reader.readline():
                    payload = json.loads(line)
                    symbols, _ = self.peers[writer]
                    if len(payload) == 1:
                        self.peers[writer] = (symbols, int(payload[0]))
                    elif payload[0] in (symbols or ()):
                        callback(payload[0], float(payload[1]), int(payload[2]))
            except (OSError, ValueError, TypeError, IndexError):
                pass
            finally:
                self.peers.pop(writer, None)
                writer.close()
        if hasattr(asyncio,"start_unix_server"):
            self.server = await asyncio.start_unix_server(handle, self.path, start_serving=False)
            os.chmod(self.path, 0o600)
            await self.server.start_serving()

    def publish(self, symbols):
        for writer, (old, _) in list(self.peers.items()):
            if symbols != old and not writer.is_closing():
                self.peers[writer] = (symbols, 0)
                writer.write(json.dumps(sorted(symbols)).encode()+b"\n")
        return max((n for _,n in self.peers.values()), default=0)

    async def stop(self):
        if self.server:
            self.server.close()
            await self.server.wait_closed()
            for writer in list(self.peers):
                writer.close()
            with suppress(FileNotFoundError):
                os.unlink(self.path)

    async def join(self, manager):
        self.clients += 1
        if self.clients == 1:
            self.ready = asyncio.Event()
            self.reader_task = asyncio.create_task(self._forward(manager))
        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(self.ready.wait(), 1.5)

    async def leave(self):
        self.clients -= 1
        if not self.clients and self.reader_task:
            self.reader_task.cancel()
            with suppress(asyncio.CancelledError):
                await self.reader_task

    async def _forward(self, manager):
        while True:
            writer = None
            try:
                reader, writer = await asyncio.open_unix_connection(self.path)
                def forward(symbol, price, stamp):
                    if not writer.is_closing() and writer.transport.get_write_buffer_size() < 262144:
                        writer.write(json.dumps([symbol,price,stamp]).encode()+b"\n")
                symbols = []
                while True:
                    try:
                        line = await asyncio.wait_for(reader.readline(), 1)
                        if not line:
                            break
                        symbols = json.loads(line)
                        self.ready.set()
                    except asyncio.TimeoutError:
                        pass
                    if manager._desired_symbols:
                        await manager.watch_trades(symbols, forward)
                        writer.write(json.dumps([len(manager.watch_ack.intersection(symbols))]).encode()+b"\n")
                        await writer.drain()
            except Exception:
                self.ready.set()
            finally:
                with suppress(Exception):
                    await manager.watch_trades([], None)
                if writer:
                    writer.close()
            await asyncio.sleep(2)
