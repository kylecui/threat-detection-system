"""Live MQTT TLS/ACL checks using a provisioned synthetic test account."""

from __future__ import annotations

from contextlib import closing
import os
import re
import socket
import ssl
import struct
import time
import unittest
from uuid import uuid4


def mqtt_field(value: str) -> bytes:
    encoded = value.encode("utf-8")
    return struct.pack("!H", len(encoded)) + encoded


def packet(opcode: int, payload: bytes) -> bytes:
    length = len(payload)
    header = bytearray((opcode,))
    while length >= 128:
        header.append((length & 127) | 128)
        length >>= 7
    header.append(length)
    return bytes(header) + payload


def read_exact(connection: socket.socket, length: int) -> bytes:
    result = bytearray()
    while len(result) < length:
        part = connection.recv(length - len(result))
        if not part:
            raise ConnectionResetError("MQTT connection closed before acknowledgement")
        result.extend(part)
    return bytes(result)


def response(connection: socket.socket) -> tuple[int, bytes]:
    opcode = read_exact(connection, 1)[0]
    length = 0
    for shift in (0, 7, 14, 21):
        digit = read_exact(connection, 1)[0]
        length |= (digit & 127) << shift
        if not digit & 128:
            if length > 16 * 1024 * 1024:
                raise ValueError("Unexpected MQTT test message size")
            return opcode, read_exact(connection, length)
    raise ValueError("Invalid MQTT remaining length")


def mqtt_connect(connection: socket.socket, client_id: str, *, username=None, password=None):
    flags = 2
    body = mqtt_field(client_id)
    if username is not None:
        flags |= 0xC0
        body += mqtt_field(username) + mqtt_field(password)
    connection.sendall(packet(0x10, mqtt_field("MQTT") + bytes((4, flags, 0, 10)) + body))
    return response(connection)


def publish(connection: socket.socket, topic: str):
    connection.sendall(packet(0x32, mqtt_field(topic) + b"\x00\x01acl-test"))
    return response(connection)


def subscribe(connection: socket.socket, topic: str):
    connection.sendall(packet(0x82, b"\x00\x02" + mqtt_field(topic) + b"\x01"))
    return response(connection)


@unittest.skipUnless(
    os.environ.get("TDS_RUN_EMQX_SECURITY_TEST") == "1",
    "set TDS_RUN_EMQX_SECURITY_TEST=1 with an explicitly provisioned test identity",
)
class EmqxIngestionSecurityTest(unittest.TestCase):
    def test_public_password_isolation_and_private_shared_subscription(self):
        host = os.environ["TDS_MQTT_TEST_TLS_HOST"]
        public_port = int(os.environ.get("TDS_MQTT_TEST_TLS_PORT", "8883"))
        private_host = os.environ.get("TDS_MQTT_TEST_PRIVATE_HOST", "emqx")
        private_port = int(os.environ.get("TDS_MQTT_TEST_PRIVATE_PORT", "1884"))
        serial = os.environ["TDS_MQTT_TEST_SERIAL"]
        password = os.environ["TDS_MQTT_TEST_PASSWORD"]
        self.assertRegex(serial, r"\A[A-Za-z0-9][A-Za-z0-9._-]{0,49}\Z")
        self.assertNotRegex(serial, re.compile(r"\Atds-ingestion\Z", re.IGNORECASE))

        ca = os.environ["TDS_MQTT_TEST_SERVER_CA"]
        public = ssl.create_default_context(cafile=ca)
        marker = uuid4().hex[:8]
        own_topic = f"jz/{serial}/logs/__acl_probe"
        other_topic = f"jz/tds-other-{marker}/logs/__acl_probe"

        def open_tls(ctx: ssl.SSLContext) -> ssl.SSLSocket:
            sock = socket.create_connection((host, public_port), timeout=4)
            try:
                return ctx.wrap_socket(sock, server_hostname=host)
            except BaseException:
                sock.close()
                raise

        # The positive handshake proves the same hostname, CA and public endpoint below.
        with open_tls(public) as device, closing(socket.create_connection((private_host, private_port), timeout=4)) as consumer:
            self.assertEqual(mqtt_connect(device, serial, username=serial, password=password), (0x20, b"\x00\x00"))
            self.assertEqual(
                mqtt_connect(consumer, f"data-ingestion-probe-{marker}",
                             username="tds-ingestion", password=os.environ["MQTT_INGESTION_PASSWORD"]),
                (0x20, b"\x00\x00"),
            )
            self.assertEqual(subscribe(consumer, "$share/ingestion-group/jz/+/logs/#"), (0x90, b"\x00\x02\x01"))
            # The regular subscription isolates this receipt from shared consumer selection.
            self.assertEqual(subscribe(consumer, "jz/+/logs/#"), (0x90, b"\x00\x02\x01"))
            self.assertEqual(publish(device, own_topic), (0x40, b"\x00\x01"))
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                opcode, payload = response(consumer)
                if opcode & 0xF0 == 0x30 and payload.startswith(mqtt_field(own_topic)):
                    break
            else:
                self.fail("The collector did not receive the test account's allowed topic")

        with open_tls(public) as unauthenticated:
            opcode, result = mqtt_connect(unauthenticated, f"anonymous-{marker}")
            self.assertEqual(opcode, 0x20)
            self.assertIn(result, (b"\x00\x04", b"\x00\x05"))

        with closing(socket.create_connection((private_host, private_port), timeout=4)) as unauthenticated:
            opcode, result = mqtt_connect(unauthenticated, f"anonymous-{marker}")
            self.assertEqual(opcode, 0x20)
            self.assertIn(result, (b"\x00\x04", b"\x00\x05"))

        with closing(socket.create_connection((private_host, private_port), timeout=4)) as device:
            opcode, result = mqtt_connect(device, serial, username=serial, password=password)
            self.assertEqual(opcode, 0x20)
            self.assertIn(result, (b"\x00\x04", b"\x00\x05"))

        with open_tls(public) as device:
            self.assertEqual(mqtt_connect(device, serial, username=serial, password=password), (0x20, b"\x00\x00"))
            with self.assertRaises((ConnectionResetError, BrokenPipeError)):
                publish(device, other_topic)

        with open_tls(public) as device:
            self.assertEqual(mqtt_connect(device, serial, username=serial, password=password), (0x20, b"\x00\x00"))
            with self.assertRaises((ConnectionResetError, BrokenPipeError)):
                subscribe(device, f"jz/{serial}/logs/#")


