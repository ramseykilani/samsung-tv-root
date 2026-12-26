"""Local bridge server: LAN HTTP face for the root daemon.

Two jobs on the always-on host machine:

- ``/art`` serves a folder of artwork images plus a generated ``index.json``
  manifest, so a TV web app (``framed``) can pull the owner's image library
  over plain HTTP. SMB shares are not readable from the Tizen web runtime.
- ``/intent`` is a bearer-authenticated passthrough to the daemon's control
  API. Its action allowlist includes ``execute``, which permits shell commands
  through the TV root session. Use on a trusted LAN: bearer authentication
  does not encrypt the plain HTTP connection. Cloud voice integration requires
  separate implementation and is not provided here.

Only stdlib is used so the bridge runs wherever the package is installed.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import re
import secrets
import stat
import time
import urllib.parse
from pathlib import Path
from typing import Any

from .controller import ControllerError, default_control_file, send_control_request
from .ambient import AmbientSensorError, SENSOR_COMMAND, parse_ambient_result


IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}
MANIFEST_NAME = "index.json"
INTENT_ACTION_ALLOWLIST = frozenset(
    {
        "app.list",
        "app.launch",
        "execute",
        "display.picture_off",
        "display.wake",
        "volume.set",
        "volume.status",
        "source.list",
        "source.current",
    }
)
MAX_BODY_BYTES = 64 * 1024
MAX_LISTEN_QUEUE = 64
# Strictly below Framed's 8s XHR timeout so cold root acquisitions return a
# clean 502 before the TV aborts the socket while the daemon keeps acquiring.
SENSOR_CONTROL_TIMEOUT = 6.5


class BridgeError(RuntimeError):
    pass


def bridge_token_path(control_file: Path | None = None) -> Path:
    base = control_file if control_file is not None else default_control_file()
    return base.parent / "bridge-token"


def load_or_create_token(control_file: Path | None = None) -> str:
    path = bridge_token_path(control_file)
    try:
        value = path.read_text(encoding="utf-8").strip()
        if value:
            return value
    except OSError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    value = secrets.token_urlsafe(32)
    temporary = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    temporary.write_text(value + "\n", encoding="utf-8")
    temporary.chmod(stat.S_IRUSR | stat.S_IWUSR)
    temporary.replace(path)
    return value


def _status_line(status: int) -> bytes:
    reason = {
        200: "OK",
        400: "Bad Request",
        401: "Unauthorized",
        403: "Forbidden",
        404: "Not Found",
        405: "Method Not Allowed",
        413: "Payload Too Large",
        500: "Internal Server Error",
        502: "Bad Gateway",
    }[status]
    return f"HTTP/1.1 {status} {reason}\r\n".encode()


def _json_response(status: int, payload: dict[str, Any]) -> tuple[int, bytes, str]:
    return (
        status,
        json.dumps(payload, separators=(",", ":")).encode(),
        "application/json",
    )


def _scan_art(directory: Path) -> dict[str, Any]:
    images = []
    if directory.is_dir():
        for entry in sorted(directory.iterdir(), key=lambda e: e.name):
            if entry.is_file() and entry.suffix.lower() in IMAGE_SUFFIXES:
                info = entry.stat()
                images.append(
                    {
                        "file": entry.name,
                        "version": f"{info.st_mtime_ns}-{info.st_size}",
                        "title": entry.stem.replace("_", " ").replace("-", " "),
                    }
                )
    return {"images": images}


SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,255}$")


class BridgeServer:
    def __init__(
        self,
        *,
        art_directory: Path,
        control_file: Path,
        token: str,
        television: str | None = None,
        timeout: float = 20.0,
        sensor_token: str | None = None,
    ) -> None:
        self.art_directory = art_directory
        self.control_file = control_file
        self.token = token
        self.television = television
        self.timeout = timeout
        self.sensor_token = sensor_token
        self._sensor_lock = asyncio.Lock()
        self._sensor_cache: tuple[float, dict[str, Any]] | None = None
        self._sensor_refresh_task: asyncio.Task[None] | None = None
        self.server: asyncio.AbstractServer | None = None

    async def start(self, host: str, port: int) -> None:
        self.server = await asyncio.start_server(
            self._handle_client,
            host,
            port,
            backlog=MAX_LISTEN_QUEUE,
        )

    async def close(self) -> None:
        task = self._sensor_refresh_task
        self._sensor_refresh_task = None
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        server = self.server
        self.server = None
        if server is not None:
            server.close()
            await server.wait_closed()

    async def serve_forever(self) -> None:
        assert self.server is not None
        try:
            async with self.server:
                await self.server.serve_forever()
        finally:
            await self.close()

    async def _handle_client(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            status, body, content_type = await self._dispatch(reader)
        except (asyncio.IncompleteReadError, ConnectionError):
            writer.close()
            return
        except Exception as error:  # noqa: BLE001 - report, never crash the server
            status, body, content_type = _json_response(
                500, {"error": f"internal: {error}"}
            )
        # Art URLs carry the file version from the manifest. Keep image responses
        # reusable across the stage, thumbnails and dimension probes.
        cache_control = (
            b"Cache-Control: private, max-age=60\r\n"
            if status == 200 and content_type.startswith("image/")
            else b"Cache-Control: no-store\r\n"
        )
        headers = (
            _status_line(status)
            + f"Content-Type: {content_type}\r\n".encode()
            + f"Content-Length: {len(body)}\r\n".encode()
            + b"Access-Control-Allow-Origin: *\r\n"
            + b"Access-Control-Allow-Headers: Authorization, Content-Type\r\n"
            + b"Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
            + cache_control
            + b"Connection: close\r\n\r\n"
        )
        try:
            writer.write(headers + body)
            await writer.drain()
        finally:
            writer.close()

    async def _read_request(
        self, reader: asyncio.StreamReader
    ) -> tuple[str, str, dict[str, str], bytes]:
        head = await reader.readuntil(b"\r\n\r\n")
        if len(head) > MAX_BODY_BYTES:
            raise BridgeError("request head too large")
        lines = head.decode("latin-1").split("\r\n")
        method, target, _version = lines[0].split(" ", 2)
        headers = {}
        for line in lines[1:]:
            if not line:
                continue
            name, _, value = line.partition(":")
            headers[name.strip().lower()] = value.strip()
        length = int(headers.get("content-length", "0") or "0")
        if length > MAX_BODY_BYTES:
            raise BridgeError("request body too large")
        body = await reader.readexactly(length) if length else b""
        return method.upper(), urllib.parse.unquote(target), headers, body

    async def _dispatch(self, reader: asyncio.StreamReader) -> tuple[int, bytes, str]:
        method, target, headers, body = await self._read_request(reader)
        path, _, _query = target.partition("?")
        if method == "OPTIONS" and path == "/sensor/ambient":
            return _json_response(200, {})
        if path == "/sensor/ambient":
            if method != "GET":
                return _json_response(405, {"error": "GET required"})
            return await self._ambient(headers)
        if path == "/" or path == "/health":
            return _json_response(
                200, {"ok": True, "service": "samsung-tv-root bridge"}
            )
        if path == "/art" or path == f"/art/{MANIFEST_NAME}":
            if method != "GET":
                return _json_response(405, {"error": "GET required"})
            return _json_response(200, _scan_art(self.art_directory))
        if path.startswith("/art/"):
            if method != "GET":
                return _json_response(405, {"error": "GET required"})
            return self._serve_image(path[len("/art/") :])
        if path == "/intent":
            if method != "POST":
                return _json_response(405, {"error": "POST required"})
            return await self._intent(headers, body)
        return _json_response(404, {"error": "not found"})

    async def _fetch_sensor_locked(self) -> dict[str, Any]:
        # Compatibility with an already-running daemon: a fixed read-only
        # command, never a command or television supplied by the web client.
        result = await send_control_request(
            self.control_file,
            {
                "action": "execute",
                "television": self.television,
                "command": SENSOR_COMMAND,
                "timeout": 5.0,
            },
            timeout=SENSOR_CONTROL_TIMEOUT,
        )
        sensor = parse_ambient_result(result)
        self._sensor_cache = (time.monotonic(), sensor)
        return sensor

    async def _background_refresh_sensor(self) -> None:
        async with self._sensor_lock:
            now = time.monotonic()
            if self._sensor_cache and now - self._sensor_cache[0] < 2.0:
                return
            try:
                await self._fetch_sensor_locked()
            except (ControllerError, AmbientSensorError, TimeoutError):
                self._sensor_cache = None

    def _schedule_sensor_refresh(self) -> None:
        if self._sensor_refresh_task is None or self._sensor_refresh_task.done():
            self._sensor_refresh_task = asyncio.create_task(
                self._background_refresh_sensor()
            )

    async def _ambient(self, headers: dict[str, str]) -> tuple[int, bytes, str]:
        # This separate credential can only read the configured TV's sensor.
        # Never put the privileged /intent token in a packaged web application.
        if not self.sensor_token or not self.television:
            return _json_response(404, {"error": "ambient sensor not configured"})
        if not hmac.compare_digest(headers.get("authorization", ""), "Bearer " + self.sensor_token):
            return _json_response(401, {"error": "unauthorized"})
        cached = self._sensor_cache
        if cached is not None:
            age = time.monotonic() - cached[0]
            if age < 2.0:
                return _json_response(200, {"sensor": cached[1]})
            if age < 6.0:
                self._schedule_sensor_refresh()
                return _json_response(200, {"sensor": cached[1]})
        async with self._sensor_lock:
            now = time.monotonic()
            if self._sensor_cache and now - self._sensor_cache[0] < 2.0:
                return _json_response(200, {"sensor": self._sensor_cache[1]})
            try:
                sensor = await self._fetch_sensor_locked()
            except (ControllerError, AmbientSensorError, TimeoutError) as error:
                self._sensor_cache = None
                return _json_response(502, {"error": str(error)})
            return _json_response(200, {"sensor": sensor})

    def _serve_image(self, name: str) -> tuple[int, bytes, str]:
        if SAFE_NAME.fullmatch(name) is None or ".." in name:
            return _json_response(403, {"error": "invalid name"})
        path = self.art_directory / name
        try:
            if path.parent.resolve() != self.art_directory.resolve():
                return _json_response(403, {"error": "invalid path"})
            if not path.is_file() or path.suffix.lower() not in IMAGE_SUFFIXES:
                return _json_response(404, {"error": "not found"})
            data = path.read_bytes()
        except OSError:
            return _json_response(404, {"error": "not found"})
        content_types = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
            ".gif": "image/gif",
            ".bmp": "image/bmp",
        }
        return (
            200,
            data,
            content_types.get(path.suffix.lower(), "application/octet-stream"),
        )

    async def _intent(
        self, headers: dict[str, str], body: bytes
    ) -> tuple[int, bytes, str]:
        auth = headers.get("authorization", "")
        expected = f"Bearer {self.token}"
        if not hmac.compare_digest(auth, expected):
            return _json_response(401, {"error": "unauthorized"})
        try:
            request = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return _json_response(400, {"error": "invalid JSON"})
        if not isinstance(request, dict):
            return _json_response(400, {"error": "object required"})
        action = request.get("action")
        if action not in INTENT_ACTION_ALLOWLIST:
            return _json_response(
                403,
                {
                    "error": "action not allowed",
                    "allowed": sorted(INTENT_ACTION_ALLOWLIST),
                },
            )
        television = request.get("television", self.television)
        if not isinstance(television, str) or not television:
            return _json_response(400, {"error": "television required"})
        forward = {key: value for key, value in request.items() if key != "television"}
        forward["television"] = television
        try:
            response = await send_control_request(
                self.control_file, forward, timeout=self.timeout
            )
        except ControllerError as error:
            return _json_response(502, {"error": str(error)})
        return _json_response(200, response)


async def run_bridge(
    *,
    host: str,
    port: int,
    art_directory: Path,
    control_file: Path,
    television: str | None,
    timeout: float,
    sensor_token: str | None = None,
) -> tuple[BridgeServer, str]:
    token = load_or_create_token(control_file)
    server = BridgeServer(
        art_directory=art_directory,
        control_file=control_file,
        token=token,
        television=television,
        timeout=timeout,
        sensor_token=sensor_token,
    )
    await server.start(host, port)
    return server, token
