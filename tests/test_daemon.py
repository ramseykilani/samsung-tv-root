import asyncio
from pathlib import Path

from samsung_tv_root.config import parse_configuration
from samsung_tv_root.daemon import SamsungTvRootDaemon


def daemon(tmp_path: Path) -> SamsungTvRootDaemon:
    configuration = parse_configuration(
        {
            "version": 1,
            "televisions": {
                "living-room": {
                    "model": "qn90f",
                    "host": "192.0.2.50",
                }
            },
        }
    )
    return SamsungTvRootDaemon(configuration, tmp_path / "controller.json")


def test_daemon_status_reports_default_off_native_events(tmp_path) -> None:
    response = asyncio.run(daemon(tmp_path).handle_request({"action": "status"}))

    assert response["native_events"]["living-room"] == {
        "enabled": False,
        "hdmi_receiver": False,
        "active": False,
        "error": None,
        "identity": None,
    }


def test_events_status_does_not_acquire_root(tmp_path) -> None:
    response = asyncio.run(
        daemon(tmp_path).handle_request(
            {"action": "events.status", "television": "living-room"}
        )
    )

    assert response["television"] == "living-room"
    assert response["native_events"]["enabled"] is False


def test_daemon_retries_host_resolution_until_ready(monkeypatch, tmp_path: Path) -> None:
    from samsung_tv_root import daemon as daemon_module

    monkeypatch.setattr(daemon_module, "NETWORK_RETRY_DELAYS", (0.01,))
    instance = daemon(tmp_path)
    attempts = 0

    async def flaky_resolve() -> dict[str, frozenset[str]]:
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            raise daemon_module.DaemonError("network unavailable")
        return {"living-room": frozenset({"192.0.2.50"})}

    monkeypatch.setattr(instance, "_resolve_hosts", flaky_resolve)
    resolved = asyncio.run(instance._resolve_hosts_until_ready())
    assert attempts == 3
    assert resolved == {"living-room": frozenset({"192.0.2.50"})}


def test_daemon_reprobes_discovery_until_presence_observed(
    monkeypatch, tmp_path: Path
) -> None:
    from samsung_tv_root import daemon as daemon_module

    monkeypatch.setattr(daemon_module, "DISCOVERY_RETRY_DELAYS", (0.01,))
    instance = daemon(tmp_path)
    searches = 0

    class FakeDiscovery:
        def send_search(self) -> int:
            nonlocal searches
            searches += 1
            if searches >= 2:
                instance.lifecycles["living-room"].presence = "online"
            return 1

    instance.discovery = FakeDiscovery()
    asyncio.run(asyncio.wait_for(instance._maintain_discovery(), 1.0))
    assert searches == 2


def test_daemon_runs_embedded_bridge_and_shuts_down_cleanly(
    monkeypatch, tmp_path: Path
) -> None:
    import json
    import socket

    from samsung_tv_root import daemon as daemon_module

    art_dir = tmp_path / "art"
    art_dir.mkdir()
    (art_dir / "lake.png").write_bytes(b"PNG")
    sensor_token_file = tmp_path / "sensor-token"
    sensor_token_file.write_text("t" * 40, encoding="utf-8")

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        free_port = probe.getsockname()[1]

    configuration = parse_configuration(
        {
            "version": 1,
            "televisions": {
                "frame": {
                    "model": "ls03d",
                    "host": "192.0.2.50",
                }
            },
            "bridge": {
                "enabled": True,
                "host": "127.0.0.1",
                "port": free_port,
                "art_dir": "art",
                "television": "frame",
                "sensor_token_file": "sensor-token",
            },
        }
    )

    class FakeDiscovery:
        def __init__(self, hosts, device_ids=()) -> None:
            self.hosts = hosts
            self.device_ids = device_ids
            self.closed = False

        async def start(self) -> None:
            pass

        def send_search(self) -> int:
            return 0

        async def receive(self):
            await asyncio.Event().wait()

        async def close(self) -> None:
            self.closed = True

    monkeypatch.setattr(daemon_module, "SsdpPresenceDiscovery", FakeDiscovery)
    monkeypatch.setattr(daemon_module, "DISCOVERY_RETRY_DELAYS", (10.0,))
    instance = SamsungTvRootDaemon(
        configuration,
        tmp_path / "controller.json",
        config_directory=tmp_path,
    )

    async def exercise() -> None:
        task = asyncio.create_task(instance.run())
        try:
            for _ in range(50):
                if instance.bridge is not None and instance.bridge.server is not None:
                    break
                await asyncio.sleep(0.02)
            assert instance.bridge is not None
            assert instance.bridge.server is not None
            port = instance.bridge.server.sockets[0].getsockname()[1]
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(b"GET /art/index.json HTTP/1.1\r\nHost: x\r\n\r\n")
            await writer.drain()
            writer.write_eof()
            raw = await reader.read()
            writer.close()
            assert raw.startswith(b"HTTP/1.1 200")
            payload = json.loads(raw.split(b"\r\n\r\n", 1)[1])
            assert payload["images"][0]["file"] == "lake.png"
        finally:
            instance._stop.set()
            await asyncio.wait_for(task, 2.0)
        assert instance.bridge is None

    asyncio.run(exercise())
