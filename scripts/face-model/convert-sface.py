"""Build public/models/sface-w8-1.bin from OpenCV's SFace, so anyone can check the file we ship.

    pip install onnx numpy
    python scripts/face-model/convert-sface.py face_recognition_sface_2021dec.onnx public/models/sface-w8-1.bin

Input: https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface (Apache-2.0).
The network is a plain chain: (conv, batch norm, PReLU) x 27, batch norm, dense, batch norm. Weights are
stored in 8 bits with one scale per output channel (the first axis of the ONNX weight), except layers of at most
EXACT weights: rounding those too moved vectors by 0.04-0.46 for 0.1 MB saved. Everything else stays 32-bit, and batch norms are folded to `x * mul + add`. Layout: src/core/face/sface.ts, `parseSface`.
Accuracy against the original: docs/research/2026-12-24/face-models-2.md, sections 4 and 8.1.
"""
import hashlib, json, struct, sys
import numpy as np
import onnx
from onnx import numpy_helper as nh

SOURCE_SHA256 = '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79'

src, dst = sys.argv[1:3]
raw = open(src, 'rb').read()
assert hashlib.sha256(raw).hexdigest() == SOURCE_SHA256, 'not the file this was measured on'
g = onnx.load_from_string(raw).graph
T = {i.name: nh.to_array(i) for i in g.initializer}
EXACT = 2000
layers, blobs = [], []


def attr(n, name, default=None):
    return next((onnx.helper.get_attribute_value(a) for a in n.attribute if a.name == name), default)


def f32(a):
    blobs.append(np.ascontiguousarray(a, '<f4').tobytes())


def weight(a):
    """a: output channel first. Returns int8 values and one scale per output channel."""
    s = np.abs(a).reshape(len(a), -1).max(1)
    s[s == 0] = 1
    s = (s / 127).astype(np.float32)
    return np.clip(np.round(a / s.reshape([-1] + [1] * (a.ndim - 1))), -127, 127).astype(np.int8), s


def norm(n):
    gamma, beta, mean, var = (T[x].astype(np.float64) for x in n.input[1:5])
    mul = gamma / np.sqrt(var + attr(n, 'epsilon'))
    return mul, beta - mean * mul


ops = [n for n in g.node if n.op_type not in ('Constant', 'Dropout', 'Flatten')]
assert [n.op_type for n in ops[:2]] == ['Sub', 'Mul'] and T[ops[0].input[1]].item() == 127.5 and T[ops[1].input[1]].item() == 1 / 128
i = 2
while ops[i].op_type == 'Conv':
    conv, bn, act = ops[i:i + 3]
    assert (bn.op_type, act.op_type) == ('BatchNormalization', 'PRelu') and len(conv.input) == 2
    w = T[conv.input[1]]
    out, group, k = w.shape[0], attr(conv, 'group', 1), w.shape[2]
    depthwise = group > 1
    assert not depthwise or (group == out and w.shape[1] == 1)
    exact = w.size <= EXACT
    q, s = (w.astype('<f4'), np.ones(out, np.float32)) if exact else weight(w)
    layers.append({'exact': exact, 'depthwise': depthwise, 'in': group if depthwise else w.shape[1], 'out': out, 'k': k,
                   'stride': attr(conv, 'strides')[0], 'pad': attr(conv, 'pads')[0]})
    blobs.append(q.transpose(2, 3, 0, 1).tobytes() if depthwise else q.transpose(2, 3, 1, 0).tobytes())  # HWCM / HWIO
    f32(s); mul, add = norm(bn); f32(mul); f32(add); f32(T[act.input[1]].reshape(-1))
    i += 3
bn1, fc, bn2 = ops[i:]
assert (bn1.op_type, fc.op_type, bn2.op_type) == ('BatchNormalization', 'Gemm', 'BatchNormalization')
mul, add = norm(bn1); f32(mul); f32(add)
q, s = weight(T[fc.input[1]])
q = q.reshape(q.shape[0], -1, 7, 7).transpose(2, 3, 1, 0)  # our tensors are NHWC, so the flattened order is too
blobs.append(q.tobytes()); f32(s); f32(T[fc.input[2]]); mul, add = norm(bn2); f32(mul); f32(add)

head = json.dumps({'layers': layers, 'dense': {'in': int(np.prod(q.shape[:3])), 'out': q.shape[3], 'channels': q.shape[2]}}, separators=(',', ':')).encode()
data = b'SFW1' + struct.pack('<I', len(head)) + head + b''.join(blobs)
open(dst, 'wb').write(data)
print(len(data), 'bytes', hashlib.sha256(data).hexdigest())
