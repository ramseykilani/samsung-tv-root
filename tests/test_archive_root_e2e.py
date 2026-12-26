"""Opt-in end-to-end checks for the SDK archive root route.

Failure cases to preserve: missing SDB foothold or capabilities; no supported
.NET runtime; failed namespace isolation or bind mounts; rejected archive
signature; launcher retaining SDK UID; missing or unauthenticated callback; and
incomplete staging cleanup. These checks must not be inferred from a successful
firmware/static inspection alone.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest


def test_archive_route_accepts_an_unlisted_tv_without_a_model_name() -> None:
    from samsung_tv_root.cli import build_parser

    parser = build_parser()
    arguments = parser.parse_args(
        ["archive-root", "root", "192.0.2.77", "--command", "id"]
    )
    assert arguments.host == "192.0.2.77"
    assert arguments.model is None


@pytest.mark.parametrize(
    ("runtimes", "expected"),
    (
        (
            "Microsoft.NETCore.App 3.1.3 [/usr/share/dotnet/shared/Microsoft.NETCore.App]",
            "3.1",
        ),
        (
            "Microsoft.NETCore.App 6.0.0 [/usr/share/dotnet/shared/Microsoft.NETCore.App]",
            "6.0",
        ),
        (
            "Microsoft.NETCore.App 8.0.1 [/usr/share/dotnet/shared/Microsoft.NETCore.App]",
            "6.0",
        ),
        (
            "Microsoft.AspNetCore.App 8.0.1 [/usr/share/dotnet/shared/Microsoft.AspNetCore.App]",
            None,
        ),
    ),
)
def test_archive_route_selects_payload_from_target_runtime(runtimes, expected) -> None:
    from samsung_tv_root.archive_root import ArchiveRootError, _check_target
    from samsung_tv_root.sdb import CaptureResult

    class Client:
        def connect(self):
            pass

        def require_device(self):
            pass

        def require_shell_injection(self):
            pass

        def capture(self, command, timeout=15):
            if command.startswith("getcap"):
                output = (
                    "/usr/bin/dotnet cap_setgid,cap_sys_admin=ei\n"
                    "/usr/sbin/sdbd-tarlauncher cap_setgid,cap_setuid=eip"
                )
            elif "--list-runtimes" in command:
                output = runtimes
            elif "tar --help" in command:
                output = "--to-command"
            else:
                output = "hash-passwd /etc/passwd\nhash-key /usr/share/sdbd/public.pem"
            return CaptureResult(output + "\n[exit:0]\n", 0.0)

    if expected is None:
        with pytest.raises(ArchiveRootError, match="runtime"):
            _check_target(Client())
    else:
        assessment = _check_target(Client())
        assert assessment.runtime == expected


@pytest.mark.parametrize(
    "capabilities",
    (
        "/usr/bin/dotnet cap_setgid=eip\n/usr/sbin/sdbd-tarlauncher cap_setgid,cap_setuid=eip",
        "/usr/bin/dotnet cap_setgid,cap_sys_admin=p\n/usr/sbin/sdbd-tarlauncher cap_setgid,cap_setuid=eip",
        "/usr/bin/dotnet cap_setgid,cap_sys_admin=ei\n/usr/sbin/sdbd-tarlauncher cap_setgid=p",
    ),
)
def test_archive_route_rejects_missing_effective_capabilities(capabilities) -> None:
    from samsung_tv_root.archive_root import ArchiveRootError, _check_target
    from samsung_tv_root.sdb import CaptureResult

    class Client:
        def connect(self):
            pass

        def require_device(self):
            pass

        def require_shell_injection(self):
            pass

        def capture(self, command, timeout=15):
            return CaptureResult(capabilities + "\n[exit:0]\n", 0.0)

    with pytest.raises(ArchiveRootError, match="capabilit"):
        _check_target(Client())


def test_archive_capture_without_exit_marker_is_transient() -> None:
    from samsung_tv_root.archive_root import (
        ArchiveRootError,
        ArchiveRootTransientError,
        _capture,
    )
    from samsung_tv_root.sdb import CaptureResult

    class IncompleteClient:
        def capture(self, command, timeout=15):
            return CaptureResult("", 0)

    class NonZeroClient:
        def capture(self, command, timeout=15):
            return CaptureResult("denied\n[exit:1]\n", 0)

    with pytest.raises(ArchiveRootTransientError):
        _capture(IncompleteClient(), "id")
    with pytest.raises(ArchiveRootError) as info:
        _capture(NonZeroClient(), "id")
    assert not isinstance(info.value, ArchiveRootTransientError)


def test_check_target_reconnects_once_when_sdb_device_is_offline() -> None:
    from samsung_tv_root.archive_root import _check_target
    from samsung_tv_root.sdb import CaptureResult, SdbError

    class FlakySdbClient:
        def __init__(self) -> None:
            self.connects = 0
            self.disconnects = 0
            self.checks = 0

        def connect(self) -> None:
            self.connects += 1

        def disconnect(self) -> None:
            self.disconnects += 1

        def require_device(self) -> None:
            self.checks += 1
            if self.checks == 1:
                raise SdbError("SDB device 192.0.2.5:26101 is offline, not ready")

        def require_shell_injection(self) -> None:
            pass

        def capture(self, command, timeout=15):
            if command.startswith("getcap"):
                output = (
                    "/usr/bin/dotnet cap_setgid,cap_sys_admin=ei\n"
                    "/usr/sbin/sdbd-tarlauncher cap_setgid,cap_setuid=eip"
                )
            elif "--list-runtimes" in command:
                output = "Microsoft.NETCore.App 6.0.0 [/usr/share/dotnet]"
            elif "tar --help" in command:
                output = "--to-command"
            else:
                output = "hash-passwd /etc/passwd\nhash-key /usr/share/sdbd/public.pem"
            return CaptureResult(output + "\n[exit:0]\n", 0)

    client = FlakySdbClient()
    assessment = _check_target(client)
    assert assessment.runtime == "6.0"
    assert client.disconnects == 1
    assert client.connects == 2


def test_archive_acquire_wraps_transport_errors_as_transient(
    monkeypatch, tmp_path: Path
) -> None:
    import asyncio

    from samsung_tv_root import archive_root
    from samsung_tv_root.archive_root import (
        AGENT_PAYLOAD_FILES,
        ArchiveRootTransientError,
        TargetAssessment,
    )
    from samsung_tv_root.sdb import SdbError

    for name in AGENT_PAYLOAD_FILES:
        (tmp_path / name).write_bytes(b"payload")

    class FakeServer:
        listening_port = 40000
        secret = b"s" * 32

        async def start(self) -> None:
            pass

        async def accept(self, timeout: float):
            raise TimeoutError("callback timed out")

        async def close(self) -> None:
            pass

    monkeypatch.setattr(archive_root, "find_sdb", lambda: Path("sdb"))
    monkeypatch.setattr(
        archive_root,
        "_check_target",
        lambda client, runtime=None: TargetAssessment("caps", "hashes", "6.0", "detected"),
    )
    monkeypatch.setattr(archive_root, "_prepare_artifacts", lambda *args, **kwargs: None)
    monkeypatch.setattr(
        archive_root,
        "_stage",
        lambda *args, **kwargs: (_ for _ in ()).throw(SdbError("push interrupted")),
    )
    monkeypatch.setattr(archive_root, "RootAgentServer", lambda *args, **kwargs: FakeServer())

    with pytest.raises(ArchiveRootTransientError, match="push interrupted"):
        asyncio.run(
            archive_root.acquire(
                "192.0.2.50",
                callback_host="192.0.2.10",
                bind_host="192.0.2.10",
                payloads=tmp_path,
            )
        )


def test_archive_acquire_detaches_agent_and_disconnects_sdb(
    monkeypatch, tmp_path: Path
) -> None:
    import asyncio
    from types import SimpleNamespace

    from samsung_tv_root import archive_root
    from samsung_tv_root.archive_root import AGENT_PAYLOAD_FILES, TargetAssessment
    from samsung_tv_root.sdb import CaptureResult

    for name in AGENT_PAYLOAD_FILES:
        (tmp_path / name).write_bytes(b"payload")

    executed: list[str] = []
    disconnects = 0
    detach_flags: list[bool] = []

    class FakeClient:
        def __init__(self, *args, **kwargs) -> None:
            pass

        def capture(self, command, **kwargs) -> CaptureResult:
            return CaptureResult("[exit:0]\n", 0)

        def disconnect(self) -> None:
            nonlocal disconnects
            disconnects += 1

    class FakeConnection:
        def __init__(self) -> None:
            self.closed = False
            self.identity = SimpleNamespace(pid=4242)

        async def ping(self):
            return self.identity

        async def execute(self, command: str, timeout: float = 10.0):
            executed.append(command)
            return SimpleNamespace(exit_code=0, timed_out=False, stdout="", stderr="")

        async def shutdown(self) -> None:
            self.closed = True

        async def close(self) -> None:
            self.closed = True

    class FakeServer:
        listening_port = 40000
        secret = b"s" * 32

        async def start(self) -> None:
            pass

        async def accept(self, timeout: float):
            return FakeConnection()

        async def close(self) -> None:
            pass

    monkeypatch.setattr(archive_root, "find_sdb", lambda: Path("sdb"))
    monkeypatch.setattr(archive_root, "SdbClient", FakeClient)
    monkeypatch.setattr(
        archive_root,
        "_check_target",
        lambda client, runtime=None: TargetAssessment("caps", "hashes", "6.0", "detected"),
    )
    monkeypatch.setattr(
        archive_root,
        "_prepare_artifacts",
        lambda *args, **kwargs: detach_flags.append(bool(kwargs.get("detach"))),
    )
    monkeypatch.setattr(archive_root, "_stage", lambda *args, **kwargs: None)
    monkeypatch.setattr(archive_root, "RootAgentServer", lambda *args, **kwargs: FakeServer())

    async def exercise() -> None:
        lease = await archive_root.acquire(
            "192.0.2.50",
            callback_host="192.0.2.10",
            bind_host="192.0.2.10",
            payloads=tmp_path,
        )
        assert detach_flags == [True]
        assert disconnects == 1
        assert any("SamsungTvRootAgent.dll" in cmd and "4242" in cmd for cmd in executed)
        await lease.close()
        assert disconnects == 1
        assert any("/bin/rm -rf" in cmd for cmd in executed)

    asyncio.run(exercise())


def test_prepare_artifacts_detach_backgrounds_agent(monkeypatch, tmp_path: Path) -> None:
    import tarfile
    from pathlib import PurePosixPath

    from samsung_tv_root import archive_root

    def fake_openssl(*arguments: str) -> None:
        if arguments[0] == "genpkey":
            Path(arguments[-1]).write_text("PRIV", encoding="ascii")
        elif arguments[0] == "pkey":
            Path(arguments[-1]).write_text("PUB", encoding="ascii")
        elif arguments[0] == "dgst" and "-sign" in arguments:
            out_index = arguments.index("-out") + 1
            Path(arguments[out_index]).write_bytes(b"SIG")

    monkeypatch.setattr(archive_root, "_openssl", fake_openssl)
    archive_root._prepare_artifacts(
        tmp_path,
        "6.0",
        "archive-root-0123456789abcdef",
        "192.0.2.10",
        40000,
        b"s" * 32,
        PurePosixPath("/home/owner/share/tmp/sdk_tools/samsung-tv-root"),
        detach=True,
    )
    with tarfile.open(tmp_path / "archive-root-0123456789abcdef.tar.gz", "r:gz") as archive:
        script = archive.extractfile("launch.sh").read().decode("ascii")
    assert "/usr/bin/setsid /usr/bin/dotnet " in script
    assert "</dev/null >/dev/null 2>&1 3>&- &" in script
    assert "exec /usr/bin/dotnet" not in script


@pytest.mark.parametrize("model", ("qn90b", "qn90f"))
def test_archive_root_on_owner_tv(model: str) -> None:
    host = os.environ.get(f"SAMSUNG_TV_ARCHIVE_ROOT_{model.upper()}")
    evidence_dir = os.environ.get("SAMSUNG_TV_ARCHIVE_ROOT_EVIDENCE_DIR")
    if not host or not evidence_dir:
        pytest.skip("live TV host and evidence directory not configured")

    result = subprocess.run(
        (
            sys.executable,
            "-m",
            "samsung_tv_root",
            "--output",
            "json",
            "archive-root",
            "probe",
            host,
        ),
        capture_output=True,
        text=True,
        timeout=90,
        check=False,
    )
    artifact = Path(evidence_dir) / f"{model}-archive-root.json"
    artifact.parent.mkdir(parents=True, exist_ok=True)
    artifact.write_text(
        json.dumps(
            {
                "model": model,
                "host": host,
                "returncode": result.returncode,
                "stdout": result.stdout,
                "stderr": result.stderr,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    assert result.returncode == 0, artifact
    evidence = json.loads(result.stdout)
    assert evidence["authenticated"] is True
    assert evidence["uid"] == 0
    assert evidence["euid"] == 0
    assert evidence["gid"] == 0
    assert evidence["egid"] == 0
    assert int(evidence["cap_eff"], 16) != 0
    assert evidence["system_files_unchanged"] is True
    assert evidence["staging_cleaned"] is True


@pytest.mark.parametrize("model", ("qn90b", "qn90f"))
def test_archive_root_command_on_owner_tv(model: str) -> None:
    host = os.environ.get(f"SAMSUNG_TV_ARCHIVE_ROOT_{model.upper()}")
    evidence_dir = os.environ.get("SAMSUNG_TV_ARCHIVE_ROOT_EVIDENCE_DIR")
    if not host or not evidence_dir:
        pytest.skip("live TV host and evidence directory not configured")

    result = subprocess.run(
        (
            sys.executable,
            "-m",
            "samsung_tv_root",
            "--output",
            "json",
            "archive-root",
            "root",
            host,
            "--command",
            "id",
        ),
        capture_output=True,
        text=True,
        timeout=90,
        check=False,
    )
    artifact = Path(evidence_dir) / f"{model}-archive-root-command.json"
    artifact.parent.mkdir(parents=True, exist_ok=True)
    artifact.write_text(
        json.dumps(
            {
                "returncode": result.returncode,
                "stdout": result.stdout,
                "stderr": result.stderr,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    assert result.returncode == 0, artifact
    evidence = json.loads(result.stdout)
    assert evidence["authenticated"] is True
    assert evidence["uid"] == 0
    assert len(evidence["commands"]) == 1
    command = evidence["commands"][0]
    assert command["command"] == "id"
    assert command["exit_code"] == 0
    assert command["timed_out"] is False
    assert "uid=0" in command["stdout"]
    assert command["stderr"] == ""
    assert evidence["system_files_unchanged"] is True
    assert evidence["staging_cleaned"] is True
