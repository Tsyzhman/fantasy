"""@spec spec://modules/franchises/FEAT-005-franchise-analytics#data"""
import gzip
import io
import os
import urllib.request
from unittest import TestCase
from unittest.mock import patch, Mock

from public_reader import PublicReader, HOST


class Reply(io.BytesIO):
    def __init__(self, body=b"ok", *, status=200, headers=None, remaining=0, closing=False):
        super().__init__(body)
        self.length = remaining
        self.status = status
        self.will_close = closing
        self.getheader = (headers or {}).get


class Transport(TestCase):
    def setUp(self):
        env = patch.dict(os.environ, FRANCHISE_HTTP_KEEPALIVE="1")
        env.start()
        self.addCleanup(env.stop)
        self.reader = PublicReader()
        self.reader.direct = True
        self.addCleanup(self.reader.close)
        self.request = urllib.request.Request("https://" + HOST + "/team?ajax=1", headers={"X-Requested-With": "XMLHttpRequest"})

    @patch("public_reader.HTTPSConnection")
    def test_connections_do_not_share_request_state(self, create):
        packed = gzip.compress(b"compressed")
        connection = create.return_value
        connection.getresponse.side_effect = [
            Reply(packed, headers={"Content-Encoding": "gzip"}), Reply(closing=True)
        ]
        self.assertEqual(self.reader.read(self.request), b"compressed")
        self.assertEqual(self.reader.read(urllib.request.Request("https://" + HOST + "/other")), b"ok")
        self.assertEqual(create.call_count, 1)
        self.assertEqual(self.reader.counters, dict(requests=2, reused=1, wire_bytes=len(packed)+2, body_bytes=12))
        first, second = connection.request.call_args_list
        self.assertEqual(first.args[1], "/team?ajax=1")
        self.assertIn("XMLHttpRequest", first.kwargs["headers"].values())
        self.assertEqual(second.kwargs["headers"], {"Accept-Encoding": "gzip"})
        self.assertTrue(self.reader.idle.empty())

    @patch("public_reader.HTTPSConnection")
    def test_corrupt_or_overlimit_responses_are_discarded(self, create):
        with patch("public_reader.LIMIT", 80):
            for response in [
                Reply(status=503), Reply(remaining=3), Reply(b"x"*81),
                Reply(b"corrupt", headers={"Content-Encoding": "gzip"}),
                Reply(gzip.compress(b"x"*81), headers={"Content-Encoding": "gzip"}),
                Reply(status=302, headers={"Location": "https://example.invalid/unrelated"})
            ]:
                create.return_value.getresponse.return_value = response
                with self.assertRaises((ValueError, OSError)):
                    self.reader.read(self.request)
                self.assertTrue(self.reader.idle.empty())
        self.assertEqual(self.reader.counters["requests"], 0)

    @patch("public_reader.HTTPSConnection")
    def test_expired_socket_and_redirect_are_closed_before_retry(self, create):
        old = Mock()
        self.reader.idle.put((0, old))
        redirect = Mock()
        redirect.getresponse.return_value = Reply(status=301, headers={"Location": "/new"})
        final = Mock()
        final.getresponse.return_value = Reply()
        create.side_effect = [redirect, final]
        self.assertEqual(self.reader.read(self.request), b"ok")
        old.close.assert_called_once()
        self.assertTrue(redirect.close.called)
        self.assertEqual(final.request.call_args.args[1], "/new")
        self.reader.close()
        final.close.assert_called_once()

    @patch.dict(os.environ, FRANCHISE_HTTP_KEEPALIVE="0")
    @patch("urllib.request.urlopen")
    def test_original_transport_can_be_selected(self, read):
        read.return_value = Reply()
        self.assertEqual(self.reader.read(self.request), b"ok")
        read.assert_called_once_with(self.request, timeout=40)
