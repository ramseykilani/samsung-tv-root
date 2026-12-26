from __future__ import annotations

import asyncio
import errno
import ipaddress
import logging
import socket
from dataclasses import dataclass
from urllib.parse import urlparse

from .sdb import route_callback_host


SSDP_MULTICAST_ADDRESS = "239.255.255.250"
SSDP_PORT = 1900
MAXIMUM_DATAGRAM_BYTES = 65535
_LOGGER = logging.getLogger("samsung_tv_root.discovery")


class DiscoveryError(RuntimeError):
    pass


@dataclass(frozen=True)
class PresenceEvent:
    host: str
    device_id: str
    boot_id: str
    available: bool

    @property
    def generation(self) -> tuple[str, str]:
        return self.host, self.boot_id


@dataclass(frozen=True)
class SsdpMessage:
    sender_host: str
    start_line: str
    headers: dict[str, str]

    @property
    def device_id(self) -> str:
        return self.headers.get("usn", "").split("::", 1)[0].lower()

    @property
    def boot_id(self) -> str:
        return self.headers.get("bootid.upnp.org", "")

    @property
    def location_host(self) -> str:
        value = self.headers.get("location", "")
        return urlparse(value).hostname or ""

    @property
    def available(self) -> bool | None:
        if self.start_line == "HTTP/1.1 200 OK":
            return True
        notification = self.headers.get("nts", "").lower()
        if notification == "ssdp:alive":
            return True
        if notification == "ssdp:byebye":
            return False
        return None


def parse_ssdp_datagram(payload: bytes, sender_host: str) -> SsdpMessage | None:
    if not payload or len(payload) > MAXIMUM_DATAGRAM_BYTES:
        return None
    text = payload.decode("iso-8859-1", errors="replace").replace("\r\n", "\n")
    lines = text.split("\n")
    start_line = lines[0].strip()
    if start_line not in {"HTTP/1.1 200 OK", "NOTIFY * HTTP/1.1"}:
        return None
    headers: dict[str, str] = {}
    for line in lines[1:]:
        if not line.strip():
            continue
        if ":" not in line:
            return None
        name, value = line.split(":", 1)
        normalized_name = name.strip().lower()
        if not normalized_name or normalized_name in headers:
            return None
        headers[normalized_name] = value.strip()
    if "usn" not in headers:
        return None
    return SsdpMessage(sender_host=sender_host, start_line=start_line, headers=headers)


def build_search(target: str = "ssdp:all") -> bytes:
    normalized = target.strip().lower()
    if not normalized or any(character.isspace() for character in normalized):
        raise ValueError("SSDP target must not contain whitespace")
    return "\r\n".join(
        (
            "M-SEARCH * HTTP/1.1",
            f"HOST: {SSDP_MULTICAST_ADDRESS}:{SSDP_PORT}",
            'MAN: "ssdp:discover"',
            "MX: 1",
            f"ST: {normalized}",
            "",
            "",
        )
    ).encode("ascii")


def search_targets(
    hosts: frozenset[str],
    device_ids: frozenset[str],
) -> tuple[str, ...]:
    targets = set(device_ids)
    if hosts or not targets:
        targets.add("ssdp:all")
    return tuple(sorted(targets))


def _ipv4_hosts(hosts: frozenset[str]) -> tuple[str, ...]:
    valid: list[str] = []
    for host in sorted(hosts):
        try:
            valid.append(str(ipaddress.IPv4Address(host)))
        except ValueError:
            continue
    return tuple(valid)


def multicast_interfaces(hosts: frozenset[str]) -> tuple[str, ...]:
    interfaces: set[str] = set()
    for host in _ipv4_hosts(hosts):
        try:
            local_address = route_callback_host(host)
            ipaddress.IPv4Address(local_address)
        except (OSError, ValueError):
            continue
        interfaces.add(local_address)
    return tuple(sorted(interfaces))


class _Receiver(asyncio.DatagramProtocol):
    def __init__(self, discovery: "SsdpPresenceDiscovery") -> None:
        self.discovery = discovery

    def datagram_received(self, data: bytes, address: tuple[str, int]) -> None:
        self.discovery.datagram_received(data, address)

    def error_received(self, error: Exception) -> None:
        self.discovery.error_received(error)

    def connection_lost(self, error: Exception | None) -> None:
        self.discovery.connection_lost(error)


class SsdpPresenceDiscovery:
    def __init__(
        self,
        hosts: tuple[str, ...],
        device_ids: tuple[str, ...] = (),
    ) -> None:
        self.hosts = frozenset(host.strip().lower() for host in hosts if host.strip())
        self.device_ids = frozenset(
            device_id.strip().lower() for device_id in device_ids if device_id.strip()
        )
        if not self.hosts and not self.device_ids:
            raise ValueError("SSDP discovery requires a host or device id")
        self._messages: asyncio.Queue[PresenceEvent | BaseException] = asyncio.Queue()
        self._transports: list[asyncio.DatagramTransport] = []
        self._notification_socket: socket.socket | None = None
        self._search_socket: socket.socket | None = None
        self._search_transport: asyncio.DatagramTransport | None = None
        self._joined_interfaces: set[str] = set()
        self._closing_transport_count = 0
        self._closed = asyncio.Event()

    async def start(self) -> None:
        if self._transports:
            raise RuntimeError("SSDP discovery is already started")
        notification_socket = socket.socket(
            socket.AF_INET,
            socket.SOCK_DGRAM,
            socket.IPPROTO_UDP,
        )
        search_socket = socket.socket(
            socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP
        )
        try:
            notification_socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            notification_socket.bind(("", SSDP_PORT))
            notification_socket.setblocking(False)
            search_socket.bind(("", 0))
            search_socket.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
            search_socket.setblocking(False)
            loop = asyncio.get_running_loop()
            notification_transport, _ = await loop.create_datagram_endpoint(
                lambda: _Receiver(self),
                sock=notification_socket,
            )
            self._transports.append(notification_transport)
            search_transport, _ = await loop.create_datagram_endpoint(
                lambda: _Receiver(self),
                sock=search_socket,
            )
            self._transports.append(search_transport)
            self._notification_socket = notification_socket
            self._search_socket = search_socket
            self._search_transport = search_transport
        except BaseException:
            notification_socket.close()
            search_socket.close()
            await self.close()
            raise
        self.send_search()

    def _join_multicast_interfaces(self) -> tuple[str, ...]:
        interfaces = multicast_interfaces(self.hosts)
        candidates = interfaces or ("0.0.0.0",)
        notification_socket = self._notification_socket
        if notification_socket is None:
            return interfaces
        for interface in candidates:
            if interface in self._joined_interfaces:
                continue
            membership = socket.inet_aton(SSDP_MULTICAST_ADDRESS) + socket.inet_aton(
                interface
            )
            try:
                notification_socket.setsockopt(
                    socket.IPPROTO_IP,
                    socket.IP_ADD_MEMBERSHIP,
                    membership,
                )
            except OSError as error:
                if error.errno == errno.EADDRINUSE:
                    self._joined_interfaces.add(interface)
                else:
                    _LOGGER.debug(
                        "deferred SSDP multicast join on %s: %s",
                        interface,
                        error,
                    )
            else:
                self._joined_interfaces.add(interface)
        return interfaces

    def send_search(self) -> int:
        transport = self._search_transport
        search_socket = self._search_socket
        if transport is None or search_socket is None or transport.is_closing():
            return 0
        interfaces = self._join_multicast_interfaces()
        multicast_targets = interfaces or ("0.0.0.0",)
        unicast_hosts = _ipv4_hosts(self.hosts)
        sent = 0
        for target in search_targets(self.hosts, self.device_ids):
            datagram = build_search(target)
            for interface in multicast_targets:
                try:
                    search_socket.setsockopt(
                        socket.IPPROTO_IP,
                        socket.IP_MULTICAST_IF,
                        socket.inet_aton(interface),
                    )
                    transport.sendto(datagram, (SSDP_MULTICAST_ADDRESS, SSDP_PORT))
                    sent += 1
                except OSError as error:
                    _LOGGER.debug(
                        "SSDP multicast search failed on %s: %s",
                        interface,
                        error,
                    )
            for host in unicast_hosts:
                try:
                    transport.sendto(datagram, (host, SSDP_PORT))
                    sent += 1
                except OSError as error:
                    _LOGGER.debug(
                        "SSDP unicast search failed to %s: %s",
                        host,
                        error,
                    )
        return sent

    async def receive(self) -> PresenceEvent:
        message = await self._messages.get()
        if isinstance(message, BaseException):
            raise DiscoveryError(str(message)) from message
        return message

    async def close(self) -> None:
        transports = tuple(self._transports)
        self._transports.clear()
        self._notification_socket = None
        self._search_socket = None
        self._search_transport = None
        self._joined_interfaces.clear()
        if not transports:
            return
        self._closed.clear()
        self._closing_transport_count = len(transports)
        for transport in transports:
            transport.close()
        await self._closed.wait()

    def datagram_received(self, data: bytes, address: tuple[str, int]) -> None:
        message = parse_ssdp_datagram(data, str(address[0]))
        if message is None or message.available is None:
            return
        hosts = {message.sender_host.lower(), message.location_host.lower()}
        if message.device_id not in self.device_ids and not (hosts & self.hosts):
            return
        self._messages.put_nowait(
            PresenceEvent(
                host=message.sender_host,
                device_id=message.device_id,
                boot_id=message.boot_id,
                available=message.available,
            )
        )

    def error_received(self, error: Exception) -> None:
        # Ignore transient UDP ICMP errors (e.g. port unreachable while a TV is
        # off or the network is still coming up after a host restart).
        _LOGGER.debug("SSDP datagram error ignored: %s", error)

    def connection_lost(self, error: Exception | None) -> None:
        if error is not None:
            self._messages.put_nowait(error)
        if self._closing_transport_count > 0:
            self._closing_transport_count -= 1
            if self._closing_transport_count == 0:
                self._closed.set()
