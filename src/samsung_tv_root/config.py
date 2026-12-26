from __future__ import annotations

import os
import re
import sys
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import Any


CONFIGURATION_VERSION = 1
# "archive" is the generic model: it roots any Tizen TV through the
# model-independent SDK archive-launcher route instead of a kernel exploit.
# "ls03d"/"ls03f" are named aliases for the Samsung Frame (Tizen 8.0/9.0).
GENERIC_MODEL_NAMES = frozenset({"archive", "ls03d", "ls03f"})
MODEL_NAMES = frozenset({"qn90b", "qn90f"}) | GENERIC_MODEL_NAMES
REMOTE_ACTION_NAMES = frozenset(
    {
        "suppress",
        "source.select",
        "source.recover",
        "hdmi_policy.enforce",
        "local_dimming.toggle",
        "local_dimming.enable",
        "local_dimming.disable",
        "display.picture_off",
        "display.wake",
        "app.launch",
    }
)
NAME_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


class ConfigurationError(RuntimeError):
    pass


@dataclass(frozen=True)
class RetryConfiguration:
    delays: tuple[float, ...] = (1.0, 2.0, 5.0, 10.0, 20.0)


@dataclass(frozen=True)
class RemoteDeviceConfiguration:
    name: str
    transport: str
    model: str


@dataclass(frozen=True)
class RemoteRuleConfiguration:
    action: str
    key: str | None = None
    code: int | None = None
    device: str | None = None
    source: str | None = None
    app: str | None = None
    event: str = "down"


@dataclass(frozen=True)
class RemoteConfiguration:
    enabled: bool = False
    devices: tuple[RemoteDeviceConfiguration, ...] = ()
    rules: tuple[RemoteRuleConfiguration, ...] = ()


@dataclass(frozen=True)
class NativeEventsConfiguration:
    enabled: bool = False
    hdmi_receiver: bool = False


@dataclass(frozen=True)
class TelevisionConfiguration:
    name: str
    model: str
    host: str
    device_id: str | None
    root_on_presence: bool
    disable_native_execution_policy: bool
    remote: RemoteConfiguration
    events: NativeEventsConfiguration = NativeEventsConfiguration()


@dataclass(frozen=True)
class BridgeConfiguration:
    enabled: bool = False
    host: str = "0.0.0.0"
    port: int = 8765
    art_dir: str | None = None
    television: str | None = None
    timeout: float = 20.0
    sensor_token_file: str | None = None


@dataclass(frozen=True)
class ApplicationConfiguration:
    televisions: tuple[TelevisionConfiguration, ...]
    retry: RetryConfiguration
    sdb: str | None
    bridge: BridgeConfiguration = BridgeConfiguration()

    def television(self, name: str) -> TelevisionConfiguration:
        for television in self.televisions:
            if television.name == name:
                return television
        raise ConfigurationError(f"unknown television: {name}")


def default_configuration_path() -> Path:
    configured = os.environ.get("SAMSUNG_TV_ROOT_CONFIG")
    if configured:
        return Path(configured).expanduser()
    if os.name == "nt":
        root = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    elif sys.platform == "darwin":
        root = Path.home() / "Library" / "Application Support"
    else:
        root = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    return root / "samsung-tv-root" / "config.toml"


def load_configuration(path: Path) -> ApplicationConfiguration:
    try:
        with path.open("rb") as stream:
            value = tomllib.load(stream)
    except (OSError, tomllib.TOMLDecodeError) as error:
        raise ConfigurationError(f"cannot read {path}: {error}") from error
    return parse_configuration(value)


def parse_configuration(value: object) -> ApplicationConfiguration:
    root = _table(value, "configuration")
    _reject_unknown(
        root,
        {"version", "sdb", "televisions", "retry", "bridge"},
        "configuration",
    )
    version = root.get("version")
    if version != CONFIGURATION_VERSION:
        raise ConfigurationError(
            f"configuration version must be {CONFIGURATION_VERSION}"
        )
    television_table = _table(root.get("televisions"), "televisions")
    if not television_table:
        raise ConfigurationError("configuration must define at least one television")
    televisions = tuple(
        _parse_television(name, item) for name, item in sorted(television_table.items())
    )
    retry_table = _optional_table(root.get("retry"), "retry")
    _reject_unknown(retry_table, {"delays"}, "retry")
    raw_delays = retry_table.get("delays", [1.0, 2.0, 5.0, 10.0, 20.0])
    if not isinstance(raw_delays, list) or not raw_delays:
        raise ConfigurationError("retry.delays must be a nonempty array")
    delays = tuple(_positive_number(item, "retry delay") for item in raw_delays)
    if tuple(sorted(delays)) != delays:
        raise ConfigurationError("retry.delays must be ordered")
    return ApplicationConfiguration(
        televisions=televisions,
        retry=RetryConfiguration(delays=delays),
        sdb=_optional_string(root.get("sdb"), "sdb"),
        bridge=_parse_bridge(root.get("bridge"), televisions),
    )


def configuration_template() -> str:
    return """version = 1

# Uncomment when sdb is outside the standard Tizen Studio locations.
# sdb = "C:/tizen-studio/tools/sdb.exe"

[televisions.my-tv]
model = "qn90f"
host = "192.0.2.50"
root_on_presence = true
disable_native_execution_policy = false

[televisions.my-tv.remote]
enabled = false
devices = []
rules = []

[televisions.my-tv.events]
enabled = false
hdmi_receiver = false
"""


def _parse_television(name: object, value: object) -> TelevisionConfiguration:
    if not isinstance(name, str) or NAME_PATTERN.fullmatch(name) is None:
        raise ConfigurationError(f"invalid television name: {name!r}")
    table = _table(value, f"televisions.{name}")
    _reject_unknown(
        table,
        {
            "model",
            "host",
            "device_id",
            "root_on_presence",
            "disable_native_execution_policy",
            "remote",
            "events",
        },
        f"televisions.{name}",
    )
    model = _string(table.get("model"), f"televisions.{name}.model").lower()
    if model not in MODEL_NAMES:
        raise ConfigurationError(f"unsupported television model profile: {model}")
    host = _string(table.get("host"), f"televisions.{name}.host")
    if any(character.isspace() for character in host):
        raise ConfigurationError(f"televisions.{name}.host contains whitespace")
    raw_device_id = table.get("device_id")
    device_id = (
        None
        if raw_device_id is None
        else _string(
            raw_device_id,
            f"televisions.{name}.device_id",
        ).lower()
    )
    if device_id is not None and not device_id.startswith("uuid:"):
        raise ConfigurationError(f"televisions.{name}.device_id must start with uuid:")
    return TelevisionConfiguration(
        name=name,
        model=model,
        host=host,
        device_id=device_id,
        root_on_presence=_boolean(
            table.get("root_on_presence", True),
            f"televisions.{name}.root_on_presence",
        ),
        disable_native_execution_policy=_boolean(
            table.get("disable_native_execution_policy", False),
            f"televisions.{name}.disable_native_execution_policy",
        ),
        remote=_parse_remote(name, table.get("remote")),
        events=_parse_native_events(name, table.get("events")),
    )


def _parse_native_events(
    television_name: str,
    value: object,
) -> NativeEventsConfiguration:
    table = _optional_table(value, f"televisions.{television_name}.events")
    _reject_unknown(
        table,
        {"enabled", "hdmi_receiver"},
        f"televisions.{television_name}.events",
    )
    enabled = _boolean(
        table.get("enabled", False),
        f"televisions.{television_name}.events.enabled",
    )
    hdmi_receiver = _boolean(
        table.get("hdmi_receiver", False),
        f"televisions.{television_name}.events.hdmi_receiver",
    )
    if hdmi_receiver and not enabled:
        raise ConfigurationError(
            f"televisions.{television_name}.events.hdmi_receiver requires events.enabled"
        )
    return NativeEventsConfiguration(enabled=enabled, hdmi_receiver=hdmi_receiver)


def _parse_remote(television_name: str, value: object) -> RemoteConfiguration:
    table = _optional_table(value, f"televisions.{television_name}.remote")
    _reject_unknown(
        table,
        {"enabled", "devices", "rules"},
        f"televisions.{television_name}.remote",
    )
    enabled = _boolean(
        table.get("enabled", False),
        f"televisions.{television_name}.remote.enabled",
    )
    raw_devices = table.get("devices", [])
    if not isinstance(raw_devices, list):
        raise ConfigurationError(
            f"televisions.{television_name}.remote.devices must be an array"
        )
    devices = tuple(
        _parse_remote_device(television_name, index, item)
        for index, item in enumerate(raw_devices)
    )
    if len({device.name for device in devices}) != len(devices):
        raise ConfigurationError(
            f"televisions.{television_name}.remote.devices contains duplicate names"
        )
    if enabled and not devices:
        raise ConfigurationError(
            f"televisions.{television_name}.remote.enabled requires at least one device"
        )
    raw_rules = table.get("rules", [])
    if not isinstance(raw_rules, list):
        raise ConfigurationError(
            f"televisions.{television_name}.remote.rules must be an array"
        )
    rules = tuple(
        _parse_remote_rule(television_name, index, item)
        for index, item in enumerate(raw_rules)
    )
    device_names = {device.name for device in devices}
    unknown_devices = sorted(
        {
            rule.device
            for rule in rules
            if rule.device is not None and rule.device not in device_names
        }
    )
    if unknown_devices:
        raise ConfigurationError(
            f"televisions.{television_name}.remote rules reference unknown devices: "
            + ", ".join(unknown_devices)
        )
    if rules and not enabled:
        raise ConfigurationError(
            f"televisions.{television_name}.remote has rules but is disabled"
        )
    return RemoteConfiguration(enabled=enabled, devices=devices, rules=rules)


def _parse_remote_device(
    television_name: str,
    index: int,
    value: object,
) -> RemoteDeviceConfiguration:
    path = f"televisions.{television_name}.remote.devices[{index}]"
    table = _table(value, path)
    _reject_unknown(table, {"name", "transport", "model"}, path)
    return RemoteDeviceConfiguration(
        name=_string(table.get("name"), f"{path}.name"),
        transport=_string(table.get("transport"), f"{path}.transport").lower(),
        model=_string(table.get("model"), f"{path}.model"),
    )


def _parse_remote_rule(
    television_name: str,
    index: int,
    value: object,
) -> RemoteRuleConfiguration:
    path = f"televisions.{television_name}.remote.rules[{index}]"
    table = _table(value, path)
    _reject_unknown(
        table,
        {"action", "key", "code", "device", "source", "app", "event"},
        path,
    )
    action = _string(table.get("action"), f"{path}.action")
    if action not in REMOTE_ACTION_NAMES:
        raise ConfigurationError(f"unsupported remote action: {action}")
    key = table.get("key")
    code = table.get("code")
    if (key is None) == (code is None):
        raise ConfigurationError(f"{path} must define exactly one of key or code")
    if key is not None:
        key = _string(key, f"{path}.key")
    if code is not None and (
        isinstance(code, bool) or not isinstance(code, int) or not 0 <= code <= 0x2FF
    ):
        raise ConfigurationError(f"{path}.code must be between 0 and 767")
    event = _string(table.get("event", "down"), f"{path}.event").lower()
    if event not in {"down", "up", "repeat"}:
        raise ConfigurationError(f"{path}.event must be down, up, or repeat")
    source = _optional_string(table.get("source"), f"{path}.source")
    if source is not None:
        source = source.upper()
        if source not in {"HDMI1", "HDMI2", "HDMI3", "HDMI4"}:
            raise ConfigurationError(f"{path}.source must be HDMI1 through HDMI4")
    if action == "source.select" and source is None:
        raise ConfigurationError(f"{path}.source is required for source.select")
    if source is not None and action not in {
        "source.select",
        "hdmi_policy.enforce",
    }:
        raise ConfigurationError(f"{path}.source is not valid for {action}")
    app = _optional_string(table.get("app"), f"{path}.app")
    if action == "app.launch" and app is None:
        raise ConfigurationError(f"{path}.app is required for app.launch")
    if app is not None and action != "app.launch":
        raise ConfigurationError(f"{path}.app is not valid for {action}")
    device = _optional_string(table.get("device"), f"{path}.device")
    return RemoteRuleConfiguration(
        action=action,
        key=key,
        code=code,
        device=device,
        source=source,
        app=app,
        event=event,
    )


def _table(value: object, name: str) -> dict[str, Any]:
    if not isinstance(value, dict) or not all(isinstance(key, str) for key in value):
        raise ConfigurationError(f"{name} must be a table")
    return value


def _optional_table(value: object, name: str) -> dict[str, Any]:
    return {} if value is None else _table(value, name)


def _reject_unknown(
    table: dict[str, Any],
    allowed: set[str],
    name: str,
) -> None:
    unknown = sorted(set(table) - allowed)
    if unknown:
        raise ConfigurationError(
            f"{name} contains unknown fields: " + ", ".join(unknown)
        )


def _string(value: object, name: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ConfigurationError(f"{name} must be a nonempty string")
    return value.strip()


def _optional_string(value: object, name: str) -> str | None:
    return None if value is None else _string(value, name)


def _boolean(value: object, name: str) -> bool:
    if not isinstance(value, bool):
        raise ConfigurationError(f"{name} must be boolean")
    return value


def _parse_bridge(
    value: object,
    televisions: tuple[TelevisionConfiguration, ...],
) -> BridgeConfiguration:
    table = _optional_table(value, "bridge")
    if not table:
        return BridgeConfiguration()
    _reject_unknown(
        table,
        {
            "enabled",
            "host",
            "port",
            "art_dir",
            "television",
            "timeout",
            "sensor_token_file",
        },
        "bridge",
    )
    enabled = _boolean(table.get("enabled", False), "bridge.enabled")
    host = _string(table.get("host", "0.0.0.0"), "bridge.host")
    if any(character.isspace() for character in host):
        raise ConfigurationError("bridge.host contains whitespace")
    raw_port = table.get("port", 8765)
    if isinstance(raw_port, bool) or not isinstance(raw_port, int) or not 1 <= raw_port <= 65535:
        raise ConfigurationError("bridge.port must be between 1 and 65535")
    art_dir = _optional_string(table.get("art_dir"), "bridge.art_dir")
    television = _optional_string(table.get("television"), "bridge.television")
    timeout = _positive_number(table.get("timeout", 20.0), "bridge.timeout")
    if timeout > 300.0:
        raise ConfigurationError("bridge.timeout must be at most 300 seconds")
    sensor_token_file = _optional_string(
        table.get("sensor_token_file"),
        "bridge.sensor_token_file",
    )
    by_name = {item.name: item for item in televisions}
    if television is not None and television not in by_name:
        raise ConfigurationError(f"bridge.television references unknown television: {television}")
    if enabled and art_dir is None:
        raise ConfigurationError("bridge.enabled requires bridge.art_dir")
    if sensor_token_file is not None:
        if television is None:
            raise ConfigurationError(
                "bridge.sensor_token_file requires bridge.television"
            )
        if by_name[television].model != "ls03d":
            raise ConfigurationError(
                "bridge.sensor_token_file is validated only on ls03d televisions"
            )
    return BridgeConfiguration(
        enabled=enabled,
        host=host,
        port=raw_port,
        art_dir=art_dir,
        television=television,
        timeout=timeout,
        sensor_token_file=sensor_token_file,
    )


def _positive_number(value: object, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        raise ConfigurationError(f"{name} must be positive")
    return float(value)
