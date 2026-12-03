"""ABI contract checks with a fake library; this is not a real SDK connection test."""
import importlib.util
import pathlib
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('wecom_bridge', pathlib.Path(__file__).resolve().parents[1] / 'scripts/wecom_archive_bridge.py')
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class Function:
    def __init__(self, result):
        self.result, self.calls = result, []

    def __call__(self, *args):
        self.calls.append(args)
        return self.result


class Library:
    def __init__(self):
        self.NewSdk, self.NewSlice = Function(1), Function(2)
        self.Init, self.GetChatData = Function(0), Function(0)
        self.FreeSlice, self.DestroySdk = Function(None), Function(None)
        self.GetContentFromSlice = Function(b'{"errcode":0,"chatdata":[{"seq":18446744073709551614,"msgid":"synthetic","publickey_ver":1,"encrypt_random_key":"cipher-key","encrypt_chat_msg":"cipher-body"}]}')


class BridgeTests(unittest.TestCase):
    def config(self, version=4):
        return dict(sdk_path=str(pathlib.Path(__file__).resolve()), sdk_version=version, seq='0', limit=1,
                    cert_path='/synthetic/ca.pem', corpid='synthetic-enterprise', secret='test-only')

    def test_v4_uses_four_init_arguments_and_preserves_uint64(self):
        lib = Library()
        with patch.object(bridge.ctypes, 'CDLL', return_value=lib):
            result = bridge.run(self.config())
        self.assertEqual(len(lib.Init.calls[0]), 4)
        self.assertEqual(lib.Init.calls[0][-1], b'/synthetic/ca.pem')
        self.assertEqual(result['chatdata'][0]['seq'], '18446744073709551614')
        self.assertEqual(lib.FreeSlice.calls, [(2,)])
        self.assertEqual(lib.DestroySdk.calls, [(1,)])

    def test_v3_has_three_init_arguments(self):
        lib = Library()
        with patch.object(bridge.ctypes, 'CDLL', return_value=lib):
            bridge.run(self.config(3))
        self.assertEqual(len(lib.Init.calls[0]), 3)

    def test_failed_sdk_does_not_return_payload_and_frees_resources(self):
        lib = Library(); lib.GetChatData.result = 10009
        with patch.object(bridge.ctypes, 'CDLL', return_value=lib):
            result = bridge.run(self.config())
        self.assertEqual(result, {'errcode': 10009})
        self.assertEqual(lib.GetContentFromSlice.calls, [])
        self.assertEqual(lib.FreeSlice.calls, [(2,)])
        self.assertEqual(lib.DestroySdk.calls, [(1,)])

    def test_unsupported_abi_and_excessive_batch_are_rejected_before_loading(self):
        with patch.object(bridge.ctypes, 'CDLL') as load:
            self.assertEqual(bridge.run(self.config(2))['errcode'], -2)
            self.assertEqual(bridge.run({**self.config(), 'limit': 1001})['errcode'], -2)
            load.assert_not_called()


if __name__ == '__main__':
    unittest.main()
