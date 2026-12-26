from samsung_tv_root.discovery import parse_ssdp_datagram, search_targets


def test_ssdp_date_is_not_used_as_a_boot_generation() -> None:
    message = parse_ssdp_datagram(
        b"HTTP/1.1 200 OK\r\n"
        b"USN: uuid:television::upnp:rootdevice\r\n"
        b"DATE: Mon, 17 Aug 2026 12:00:00 GMT\r\n\r\n",
        "192.0.2.50",
    )
    assert message is not None
    assert message.boot_id == ""


def test_ssdp_boot_id_is_preserved() -> None:
    message = parse_ssdp_datagram(
        b"NOTIFY * HTTP/1.1\r\n"
        b"USN: uuid:television::upnp:rootdevice\r\n"
        b"NTS: ssdp:alive\r\n"
        b"BOOTID.UPNP.ORG: 42\r\n\r\n",
        "192.0.2.50",
    )
    assert message is not None
    assert message.boot_id == "42"


def test_ssdp_search_includes_host_and_device_identity_paths() -> None:
    assert search_targets(
        frozenset({"192.0.2.50"}),
        frozenset({"uuid:living-room"}),
    ) == ("ssdp:all", "uuid:living-room")


def test_ssdp_search_uses_only_device_identity_when_no_hosts_are_configured() -> None:
    assert search_targets(
        frozenset(),
        frozenset({"uuid:living-room"}),
    ) == ("uuid:living-room",)


def test_send_search_sends_multicast_and_unicast_and_joins_interfaces(monkeypatch) -> None:
    from samsung_tv_root import discovery as discovery_module
    from samsung_tv_root.discovery import (
        SSDP_MULTICAST_ADDRESS,
        SSDP_PORT,
        SsdpPresenceDiscovery,
    )

    sent: list[tuple[bytes, tuple[str, int]]] = []
    sockopts: list[tuple[int, int, bytes]] = []

    class FakeSocket:
        def setsockopt(self, level: int, option: int, value: bytes) -> None:
            sockopts.append((level, option, value))

    class FakeTransport:
        def is_closing(self) -> bool:
            return False

        def sendto(self, data: bytes, address: tuple[str, int]) -> None:
            sent.append((data, address))

    monkeypatch.setattr(discovery_module, "route_callback_host", lambda host: "198.51.100.10")
    discovery = SsdpPresenceDiscovery(("192.0.2.50",))
    discovery._notification_socket = FakeSocket()
    discovery._search_socket = FakeSocket()
    discovery._search_transport = FakeTransport()

    count = discovery.send_search()

    assert count == 2
    assert "198.51.100.10" in discovery._joined_interfaces
    destinations = [address for _, address in sent]
    assert (SSDP_MULTICAST_ADDRESS, SSDP_PORT) in destinations
    assert ("192.0.2.50", SSDP_PORT) in destinations


def test_discovery_ignores_transient_datagram_errors() -> None:
    from samsung_tv_root.discovery import SsdpPresenceDiscovery

    discovery = SsdpPresenceDiscovery(("192.0.2.50",))
    discovery.error_received(OSError("connection reset by peer"))
    assert discovery._messages.empty()
