"""Official WeCom Finance SDK ABI bridge. Secrets enter through stdin, never argv.

Only GetChatData is implemented. No private key, plaintext or media processing.
SDK v4 has a fourth Init argument; v3 has three. Never infer ABI from a filename.
Source: https://developer.work.weixin.qq.com/document/path/91774
"""
import ctypes
import json
import os
import sys


def run(config):
    path = config['sdk_path']
    version = config['sdk_version']
    seq, limit = int(config['seq']), int(config['limit'])
    if not os.path.isabs(path) or version not in (3, 4) or not 0 <= seq < 2**64 or not 1 <= limit <= 1000:
        return {'errcode': -2}
    lib = ctypes.CDLL(path)
    ptr, text = ctypes.c_void_p, ctypes.c_char_p
    lib.NewSdk.argtypes, lib.NewSdk.restype = [], ptr
    lib.DestroySdk.argtypes, lib.DestroySdk.restype = [ptr], None
    lib.NewSlice.argtypes, lib.NewSlice.restype = [], ptr
    lib.FreeSlice.argtypes, lib.FreeSlice.restype = [ptr], None
    lib.GetContentFromSlice.argtypes, lib.GetContentFromSlice.restype = [ptr], text
    lib.Init.argtypes = [ptr, text, text] + ([text] if version == 4 else [])
    lib.Init.restype = ctypes.c_int
    lib.GetChatData.argtypes = [ptr, ctypes.c_uint64, ctypes.c_uint32, text, text, ctypes.c_int, ptr]
    lib.GetChatData.restype = ctypes.c_int
    sdk, result = lib.NewSdk(), None
    if not sdk:
        return {'errcode': -3}
    try:
        args = [sdk, config['corpid'].encode(), config['secret'].encode()]
        if version == 4:
            args.append(config.get('cert_path', '').encode())
        code = lib.Init(*args)
        if code:
            return {'errcode': code}
        result = lib.NewSlice()
        if not result:
            return {'errcode': -3}
        code = lib.GetChatData(sdk, seq, limit, b'', b'', 15, result)
        if code:
            return {'errcode': code}
        response = json.loads(lib.GetContentFromSlice(result).decode('utf-8'))
        if response.get('errcode') != 0:
            return {'errcode': response.get('errcode', -4)}
        records = response.get('chatdata')
        if not isinstance(records, list) or len(records) > limit:
            return {'errcode': -4}
        allowed = ('seq', 'msgid', 'publickey_ver', 'encrypt_random_key', 'encrypt_chat_msg')
        output = []
        for item in records:
            row = {key: item[key] for key in allowed}
            row['seq'] = str(row['seq'])  # Keep Uint64 precision across JavaScript JSON parsing.
            output.append(row)
        return {'errcode': 0, 'chatdata': output}
    finally:
        if result:
            lib.FreeSlice(result)
        lib.DestroySdk(sdk)


if __name__ == '__main__':
    try:
        data = sys.stdin.buffer.read(16385)
        if len(data) > 16384:
            raise ValueError('input too large')
        output = run(json.loads(data))
    except Exception:
        output = {'errcode': -1}
    print(json.dumps(output, ensure_ascii=True, separators=(',', ':')))
    sys.exit(0 if output.get('errcode') == 0 else 1)
