"""Read fixed systemd unit properties through the non-root system D-Bus."""

from typing import TYPE_CHECKING

from jeepney import (
    AuthenticationError,
    DBusAddress,
    DBusErrorResponse,
    MessageType,
    SizeLimitError,
    new_method_call,
)
from jeepney.io.common import RouterClosed
from jeepney.io.threading import open_dbus_router

from .transport import ObserverError

if TYPE_CHECKING:
    from jeepney import Message
    from jeepney.io.threading import DBusRouter

UNITS = {
    "k3s": "k3s.service",
    "cloudflared": "cloudflared.service",
    "ssh": "ssh.service",
    "cloudflared_platform": "cloudflared-platform.service",
}
UNIT_CANDIDATES: dict[str, tuple[str, ...]] = {
    "k3s": ("k3s.service",),
    "cloudflared": ("cloudflared.service",),
    "ssh": ("ssh.service",),
    "cloudflared_platform": (
        "cloudflared-platform@a.service",
        "cloudflared-platform@b.service",
        "cloudflared-platform.service",
    ),
}
BUS_ADDRESS = "unix:path=/host-system-bus/socket"
BUS_NAME = "org.freedesktop.systemd1"
UNIT_INTERFACE = "org.freedesktop.systemd1.Unit"
ACTIVE_STATES = {"active", "inactive", "failed", "activating", "deactivating"}
MANAGEMENT_ACTIONS = (
    "manage-units",
    "manage-unit-files",
    "set-environment",
    "reload-daemon",
)
DIAGNOSTIC_STAGES = {"BUS", "POLKIT", "GET_UNIT", "LOAD_STATE", "ACTIVE_STATE"}
DIAGNOSTIC_CODES = {
    "OK",
    "UNREADABLE",
    "TIMEOUT",
    "AUTH_FAILED",
    "DBUS_DENIED",
    "APPARMOR_DENIED",
    "SERVICE_UNAVAILABLE",
    "POLKIT_FAILED",
    "NO_SUCH_UNIT",
    "INVALID_REPLY",
    "UNSUPPORTED_STATE",
    "UNSAFE_AUTHORIZATION",
    "CONNECTION_CLOSED",
    "ERROR",
}
ERROR_NAMES = {
    "org.freedesktop.DBus.Error.AccessDenied": "DBUS_DENIED",
    "org.freedesktop.DBus.Error.AuthFailed": "AUTH_FAILED",
    "org.freedesktop.DBus.Error.ServiceUnknown": "SERVICE_UNAVAILABLE",
    "org.freedesktop.DBus.Error.NameHasNoOwner": "SERVICE_UNAVAILABLE",
    "org.freedesktop.DBus.Error.NoReply": "TIMEOUT",
    "org.freedesktop.DBus.Error.Timeout": "TIMEOUT",
    "org.freedesktop.PolicyKit1.Error.Failed": "POLKIT_FAILED",
    "org.freedesktop.PolicyKit1.Error.NotAuthorized": "DBUS_DENIED",
    BUS_NAME + ".NoSuchUnit": "NO_SUCH_UNIT",
}
# dbus upstream bus/apparmor.c: only classify this fixed prefix in memory.
# https://gitlab.freedesktop.org/dbus/dbus/-/blob/dbus-1.14.10/bus/apparmor.c
APPARMOR_PREFIX = "An AppArmor policy prevents this sender from sending this message to this recipient;"


def error_code(error: DBusErrorResponse) -> str:
    if (
        error.name == "org.freedesktop.DBus.Error.AccessDenied"
        and isinstance(error.data, tuple)
        and len(error.data) == 1
        and isinstance(error.data[0], str)
        and error.data[0].startswith(APPARMOR_PREFIX)
    ):
        return "APPARMOR_DENIED"
    return ERROR_NAMES.get(error.name, "ERROR")


def check_error(reply: "Message") -> None:
    if reply.header.message_type == MessageType.error:
        raise DBusErrorResponse(reply)


def readonly_authority(connection: "DBusRouter") -> bool:
    """Query authorization with interaction disabled; never attempt a mutation."""
    authority = DBusAddress(
        "/org/freedesktop/PolicyKit1/Authority",
        bus_name="org.freedesktop.PolicyKit1",
        interface="org.freedesktop.PolicyKit1.Authority",
    )
    for action in MANAGEMENT_ACTIONS:
        subject = ("system-bus-name", {"name": ("s", connection.conn.unique_name)})
        reply = connection.send_and_get_reply(
            new_method_call(
                authority,
                "CheckAuthorization",
                "(sa{sv})sa{ss}us",
                (subject, BUS_NAME + "." + action, {}, 0, ""),
            ),
            timeout=2,
        )
        check_error(reply)
        if reply.header.message_type != MessageType.method_return or len(reply.body) != 1:
            return False
        result = reply.body[0]
        if (
            not isinstance(result, tuple)
            or len(result) != 3
            or type(result[0]) is not bool
            or type(result[1]) is not bool
            or not isinstance(result[2], dict)
        ):
            return False
        if result[0]:
            raise ObserverError("unsafe_system_bus_authorization")
    return True


def property_value(connection: "DBusRouter", path: str, name: str) -> str | None:
    address = DBusAddress(
        path,
        bus_name=BUS_NAME,
        interface="org.freedesktop.DBus.Properties",
    )
    reply = connection.send_and_get_reply(new_method_call(address, "Get", "ss", (UNIT_INTERFACE, name)), timeout=2)
    check_error(reply)
    if reply.header.message_type != MessageType.method_return or len(reply.body) != 1:
        return None
    variant = reply.body[0]
    if not isinstance(variant, tuple) or len(variant) != 2 or variant[0] != "s":
        return None
    return variant[1] if isinstance(variant[1], str) and len(variant[1]) <= 64 else None


def _probe_unit(connection: "DBusRouter", manager: DBusAddress, unit_name: str) -> tuple[str, str, str]:
    """Read one unit's (state, stage, code) via GetUnit and Properties.Get; propagates non-NoSuchUnit D-Bus errors."""
    try:
        reply = connection.send_and_get_reply(new_method_call(manager, "GetUnit", "s", (unit_name,)), timeout=2)
        check_error(reply)
    except DBusErrorResponse as error:
        code = error_code(error)
        if code == "NO_SUCH_UNIT":
            return "unknown", "GET_UNIT", "NO_SUCH_UNIT"
        raise
    if reply.header.message_type != MessageType.method_return or len(reply.body) != 1:
        return "unknown", "GET_UNIT", "INVALID_REPLY"
    path = reply.body[0]
    if not isinstance(path, str) or len(path) > 512 or not path.startswith("/org/freedesktop/systemd1/unit/"):
        return "unknown", "GET_UNIT", "INVALID_REPLY"
    try:
        load_state = property_value(connection, path, "LoadState")
    except DBusErrorResponse as error:
        return "unknown", "LOAD_STATE", error_code(error)
    if load_state == "not-found":
        return "missing", "LOAD_STATE", "OK"
    if load_state is None:
        return "unknown", "LOAD_STATE", "INVALID_REPLY"
    try:
        state = property_value(connection, path, "ActiveState")
    except DBusErrorResponse as error:
        return "unknown", "ACTIVE_STATE", error_code(error)
    if state is None:
        return "unknown", "ACTIVE_STATE", "INVALID_REPLY"
    return (state, "ACTIVE_STATE", "OK") if state in ACTIVE_STATES else ("unknown", "ACTIVE_STATE", "UNSUPPORTED_STATE")


def daemon(name: str, *, diagnostic: dict[str, str] | None = None) -> dict[str, str]:
    """Only GetUnit and Properties.Get. Management is denied by host polkit."""
    stage = "BUS"

    def result(state: str, code: str, *, at_stage: str | None = None) -> dict[str, str]:
        if diagnostic is not None:
            diagnostic.update(unit=name, state=state, stage=at_stage or stage, code=code)
        return {"state": state}

    if name not in UNIT_CANDIDATES:
        return {"state": "unknown"}
    try:
        with open_dbus_router(BUS_ADDRESS, enable_fds=False) as connection:
            stage = "POLKIT"
            if not readonly_authority(connection):
                return result("unknown", "INVALID_REPLY")
            manager = DBusAddress(
                "/org/freedesktop/systemd1",
                bus_name=BUS_NAME,
                interface=BUS_NAME + ".Manager",
            )
            stage = "GET_UNIT"
            best: tuple[str, str, str] | None = None
            for unit_name in UNIT_CANDIDATES[name]:
                state, probe_stage, code = _probe_unit(connection, manager, unit_name)
                if state == "active":
                    return result(state, code, at_stage=probe_stage)
                if (
                    best is None
                    or (best[0] in {"unknown", "missing"} and state not in {"unknown", "missing"})
                    or (best[0] == "unknown" and state == "missing")
                ):
                    best = (state, probe_stage, code)
            assert best is not None
            return result(best[0], best[2], at_stage=best[1])
    except ObserverError:
        result("unknown", "UNSAFE_AUTHORIZATION")
        raise
    except DBusErrorResponse as error:
        return result("unknown", error_code(error))
    except TimeoutError:
        return result("unknown", "TIMEOUT")
    except AuthenticationError:
        return result("unknown", "AUTH_FAILED")
    except (EOFError, RouterClosed):
        return result("unknown", "CONNECTION_CLOSED")
    except OSError:
        return result("unknown", "UNREADABLE")
    except (
        ValueError,
        TypeError,
        AttributeError,
        SizeLimitError,
    ):
        return result("unknown", "ERROR")
