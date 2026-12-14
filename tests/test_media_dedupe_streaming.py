"""Transport regressions, including a real Uvicorn client that stops reading."""
from __future__ import annotations

import asyncio
import socket
from contextlib import contextmanager
from hashlib import sha256
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient
from uvicorn.protocols.http.h11_impl import RequestResponseCycle

from app.media import thumbnails
from app.media_dedupe import preview, video_response


@pytest.fixture
def movie(tmp_path):
    # Isolate the HTTP transport from codec availability and scan config.
    path = tmp_path / "sample.mov"
    raw = bytes(range(251)) * 10_000
    path.write_bytes(raw)
    identity = thumbnails._identity(path.stat())
    digest = sha256(raw).hexdigest()
    app = FastAPI()

    @app.get("/")
    @app.head("/")
    def route(request: Request):
        return preview._stream(request, path, identity, digest)

    return app, path, identity, raw


def test_seekable_ranges_cover_every_byte_and_bound_large_fetches(movie):
    app, _, _, raw = movie
    window = preview._RANGE_WINDOW
    size = len(raw)
    with TestClient(app) as client:
        head = client.head("/")
        assert head.status_code == 200 and head.content == b""
        assert int(head.headers["content-length"]) == size
        etag = head.headers["etag"]
        probe = client.get("/", headers={"Range": "bytes=0-1"})
        assert probe.content == raw[:2] and probe.headers["content-range"] == f"bytes 0-1/{size}"
        for value, left, right in [
            ("bytes=0-", 0, window - 1),
            (f"bytes=301-{size}", 301, 300 + window),
            ("bytes=-16", size - 16, size - 1),
            (f"bytes=-{size}", size - window, size - 1),
            (f"bytes={size-10}-", size - 10, size - 1),
        ]:
            headers = {"Range": value, "If-Range": etag}
            partial = client.get("/", headers=headers)
            assert partial.status_code == 206
            assert partial.headers["content-range"] == f"bytes {left}-{right}/{size}"
            assert int(partial.headers["content-length"]) == len(partial.content) <= window
            assert partial.content == raw[left:right + 1]
            assert client.head("/", headers=headers).headers == partial.headers
        chunks = [client.get("/", headers={"Range": f"bytes={start}-"}).content
                  for start in range(0, size, window)]
        assert b"".join(chunks) == raw
        for headers in ({}, {"Range": "bytes=3-", "If-Range": '"previous"'}):
            full = client.get("/", headers=headers)
            assert full.status_code == 200 and "content-range" not in full.headers
            assert full.content == raw


def test_stale_or_replaced_source_never_leaks_bytes_across_reads(movie):
    _, path, identity, raw = movie
    blocks = preview._chunks(path, identity, 0, len(raw) - 1)
    assert next(blocks) == raw[:preview._CHUNK]
    path.rename(path.with_suffix(".original"))
    path.write_bytes(raw[::-1])
    with pytest.raises(HTTPException) as exc:
        next(blocks)
    assert exc.value.status_code == 409


@pytest.mark.parametrize("disconnect", [True, False])
def test_waiting_send_holds_no_file_and_never_reports_success(movie, monkeypatch, disconnect):
    _, path, identity, raw = movie
    opened = []
    bound = preview._bound

    @contextmanager
    def observed(*args):
        with bound(*args) as fd:
            opened.append(fd)
            try:
                yield fd
            finally:
                opened.remove(fd)

    async def exercise():
        waiting = asyncio.Event()
        messages = []

        async def send(msg):
            messages.append(msg)
            if msg["type"] == "http.response.body":
                assert not opened
                waiting.set()
                await asyncio.Event().wait()

        async def receive():
            await waiting.wait()
            if not disconnect:
                await asyncio.Event().wait()
            return {"type": "http.disconnect"}

        response = video_response.VideoResponse(preview._chunks(path, identity, 0, len(raw) - 1))
        call = response({"type": "http", "asgi": {"spec_version": "2.3"}}, receive, send)
        if disconnect:
            await asyncio.wait_for(call, 2)
        else:
            with pytest.raises(RuntimeError, match="write timed out"):
                await asyncio.wait_for(call, 2)
        assert len(messages) == 2 and messages[-1]["more_body"]
        assert not opened

    monkeypatch.setattr(preview, "_bound", observed)
    monkeypatch.setattr(video_response, "_SEND_TIMEOUT", 0.15)
    asyncio.run(exercise())


@pytest.mark.parametrize("http", ["h11", "httptools"])
@pytest.mark.parametrize("below_high_water", [False, True])
def test_uvicorn_stalled_peer_is_released_without_affecting_other_requests(
    movie, monkeypatch, http, below_high_water,
):
    """Enforce both request cleanup and transport cleanup despite TCP backpressure."""
    if http == "httptools":
        pytest.importorskip("httptools")
    app, _, _, _ = movie
    monkeypatch.setattr(video_response, "_SEND_TIMEOUT", 0.4)

    async def serve(scope, receive, send):
        if below_high_water:
            # Simulate a response with buffered bytes too few to trigger
            # pause_writing(). Keep-alive must not inherit a hung connection.
            receive.__self__.transport.set_write_buffer_limits(high=2 * preview._RANGE_WINDOW)
        await app(scope, receive, send)

    async def exercise():
        server = uvicorn.Server(uvicorn.Config(
            serve, http=http, log_config=None, lifespan="off", access_log=False,
            timeout_keep_alive=10, timeout_graceful_shutdown=1,
        ))
        with socket.socket() as listener, socket.socket() as stalled:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 8192)
            listener.bind(("127.0.0.1", 0))
            address = listener.getsockname()
            task = asyncio.create_task(server.serve(sockets=[listener]))
            try:
                while not server.started and not task.done():
                    await asyncio.sleep(0.01)
                assert server.started
                reader, writer = await asyncio.open_connection(*address)
                try:
                    stalled.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1024)
                    stalled.setblocking(False)
                    loop = asyncio.get_running_loop()
                    await loop.sock_connect(stalled, address)
                    request = b"GET / HTTP/1.1\r\nHost: localhost\r\nRange: bytes="
                    await loop.sock_sendall(stalled, request + b"0-\r\n\r\n")
                    assert (await loop.sock_recv(stalled, 128)).startswith(b"HTTP/1.1 206")
                    for attempt in range(2):
                        writer.write(request + b"0-1\r\n\r\n")
                        await writer.drain()
                        assert (await reader.readuntil(b"\r\n\r\n")).startswith(b"HTTP/1.1 206")
                        assert await reader.readexactly(2) == b"\x00\x01"
                        if not attempt:
                            while len(server.server_state.connections) > 1 or server.server_state.tasks:
                                await asyncio.sleep(0.02)
                    assert len(server.server_state.connections) == 1
                finally:
                    writer.close()
                    await writer.wait_closed()
            finally:
                stalled.close()
                server.should_exit = True
                await task

    asyncio.run(asyncio.wait_for(exercise(), timeout=6))


def test_a_slow_but_draining_tail_can_outlast_the_idle_timeout(monkeypatch):
    transport = Mock()
    transport.is_closing.return_value = False
    transport.get_write_buffer_size.side_effect = [100, 80, 60, 40, 20, 0]
    cycle = SimpleNamespace(transport=transport, flow=SimpleNamespace(write_paused=False))
    monkeypatch.setattr(video_response, "_SEND_TIMEOUT", 0.05)
    asyncio.run(video_response._drain(cycle, final=True))
    transport.abort.assert_not_called()


def test_abort_never_targets_a_reused_complete_or_unblocked_connection():
    transport = Mock()
    transport.is_closing.return_value = False
    cycle = object.__new__(RequestResponseCycle)
    cycle.scope = {"type": "http"}
    cycle.transport = transport
    cycle.flow = SimpleNamespace(write_paused=True, drain=Mock())
    cycle.response_complete = cycle.disconnected = False
    protocol = SimpleNamespace(transport=transport, cycle=cycle)
    cycle.on_response = SimpleNamespace(__self__=protocol)

    abort = video_response._abort_stalled_write
    assert not abort(cycle.scope.copy(), cycle.receive)
    protocol.cycle = object()
    assert not abort(cycle.scope, cycle.receive)
    protocol.cycle = cycle
    cycle.response_complete = True
    assert not abort(cycle.scope, cycle.receive)
    cycle.response_complete = False
    cycle.flow.write_paused = False
    transport.get_write_buffer_size.return_value = 0
    assert not abort(cycle.scope, cycle.receive)
    transport.abort.assert_not_called()
    transport.get_extra_info.assert_not_called()
