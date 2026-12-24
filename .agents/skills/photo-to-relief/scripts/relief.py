"""Photo to bas-relief: prepare, depth, shape, export. See SKILL.md."""
import argparse, json, os, sys
import cv2
import numpy as np

C = os.path.expanduser('~/.cache/photo-to-relief')
MEAN, STD = [.485, .456, .406], [.229, .224, .225]


def blur(a, s): return cv2.GaussianBlur(a.astype(np.float32), (0, 0), s)
def load(o, n): return np.load(os.path.join(o, n))
def polys(shape, items):
    m = np.zeros(shape, np.uint8)
    for t in items or []:
        cv2.fillPoly(m, [np.array([[float(v) for v in p.split(',')] for p in t.split()]).round().astype(np.int32)], 1)
    return m > 0


def prepare(a):
    import onnxruntime as ort
    os.makedirs(a.out, exist_ok=True)
    im = cv2.imread(a.photo)  # applies EXIF rotation
    if im is None: sys.exit('cannot read ' + a.photo + ' (convert HEIC to JPG with: sips -s format jpeg)')
    k = 2400 / max(im.shape[:2])
    if k < 1: im = cv2.resize(im, None, fx=k, fy=k, interpolation=cv2.INTER_AREA)
    cv2.imwrite(a.out + '/input.png', im)
    x = (cv2.resize(im, (1024, 1024))[..., ::-1].astype(np.float32) / 255 - MEAN) / STD
    s = ort.InferenceSession(C + '/birefnet.onnx', providers=['CPUExecutionProvider'])
    m = s.run(None, {s.get_inputs()[0].name: x.transpose(2, 0, 1)[None].astype(np.float32)})[-1].squeeze()
    if m.min() < 0 or m.max() > 1: m = 1 / (1 + np.exp(-m))
    m = cv2.resize(m, im.shape[1::-1]); np.save(a.out + '/matte.npy', m)
    v = im.copy(); v[m < .5] = v[m < .5] // 2
    cs, _ = cv2.findContours((m > .5).astype(np.uint8), cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)
    cv2.drawContours(v, cs, -1, (0, 255, 255), 3)
    for ax in (0, 1):
        for t in range(0, im.shape[1 - ax], 100):
            p, q = ((t, 0), (t, im.shape[0])) if ax == 0 else ((0, t), (im.shape[1], t))
            cv2.line(v, p, q, (255, 255, 255), 2 if t % 500 == 0 else 1)
            if t % 200 == 0:
                at = (t + 4, 24) if ax == 0 else (4, t - 4)
                cv2.putText(v, str(t), at, 0, .8, (0, 0, 0), 5); cv2.putText(v, str(t), at, 0, .8, (0, 255, 0), 2)
    cv2.imwrite(a.out + '/overlay.png', v)
    print('photo', im.shape[1], 'x', im.shape[0], '- coordinates refer to', a.out + '/input.png')


def depth(a):
    sys.path.insert(0, C + '/da3/src')
    import torch
    if not hasattr(torch.jit, 'script'): torch.jit.script = lambda f=None, **k: f if f else (lambda g: g)
    from omegaconf import OmegaConf
    from safetensors.torch import load_file
    from depth_anything_3.cfg import create_object
    obj = lambda p, n: {'path': 'depth_anything_3.model.' + p, 'name': n, 'args': 'as_params'}
    net = create_object(OmegaConf.create({
        '__object__': obj('da3', 'DepthAnything3Net'),
        'net': {'__object__': obj('dinov2.dinov2', 'DinoV2'), 'name': 'vitl', 'out_layers': [4, 11, 17, 23],
                'alt_start': -1, 'qknorm_start': -1, 'rope_start': -1, 'cat_token': False},
        'head': {'__object__': obj('dpt', 'DPT'), 'dim_in': 1024, 'output_dim': 1, 'features': 256,
                 'out_channels': [256, 512, 1024, 1024]}}))
    net.load_state_dict({k.removeprefix('model.'): v for k, v in load_file(C + '/da3.safetensors').items()})
    dev = 'mps' if torch.backends.mps.is_available() else 'cuda' if torch.cuda.is_available() else 'cpu'
    net = net.eval().to(dev).float()
    im = cv2.imread(a.out + '/input.png')[..., ::-1]

    sky = [None]

    def run(rgb, long):
        h, w = rgb.shape[:2]; s = long / max(h, w); H, W = [max(14, round(v * s / 14) * 14) for v in (h, w)]
        x = (cv2.resize(rgb, (W, H), interpolation=cv2.INTER_AREA).astype(np.float32) / 255 - MEAN) / STD
        with torch.inference_mode():
            d = net(torch.tensor(x.transpose(2, 0, 1)[None, None], dtype=torch.float32, device=dev))
        if sky[0] is None and 'sky' in d: sky[0] = cv2.resize(d['sky'].squeeze().float().cpu().numpy(), (w, h))
        d = d['depth']
        d = cv2.resize(d.squeeze().float().cpu().numpy(), (w, h), interpolation=cv2.INTER_CUBIC)
        return -np.log(np.clip(d, 1e-3, None))

    z = run(im, 1008); m = load(a.out, 'matte.npy') > .5
    if m.mean() < .02: m[:] = True  # a scene, no cutout
    np.save(a.out + '/sky.npy', sky[0] if sky[0] is not None else np.zeros(z.shape, np.float32))
    for t in a.focus or []:
        x0, y0, x1, y1 = [int(float(v)) for v in t.split(',')]
        px, py = (x1 - x0) // 8, (y1 - y0) // 8  # context margin, faded out
        X0, Y0, X1, Y1 = max(0, x0 - px), max(0, y0 - py), min(im.shape[1], x1 + px), min(im.shape[0], y1 + py)
        sl = np.s_[Y0:Y1, X0:X1]; f = run(im[sl], 756); k = m[sl]
        if k.sum() < 500: print('focus', t, 'has no subject in it, skipped'); continue
        c = np.linalg.lstsq(np.c_[f[k], np.ones(k.sum())], z[sl][k], rcond=None)[0]
        w = np.zeros(z.shape, np.float32); w[y0:y1, x0:x1] = 1; w = blur(w, max(4, min(px, py) / 2.5))[sl]
        # only the fine shape: blending the whole pass left a band where the two disagreed
        d = (f * c[0] + c[1] - z[sl]) * k; sg = max(x1 - x0, y1 - y0) / 14
        z[sl] += (d - blur(d, sg) / np.maximum(blur(k, sg), 1e-3)) * w * k
        print('focus', t, 'scale', round(float(c[0]), 2))
    np.save(a.out + '/z.npy', z)
    lo, hi = np.percentile(z[m], [1, 99]); cv2.imwrite(a.out + '/depth.png', (np.clip((z - lo) / (hi - lo), 0, 1) * 255).astype(np.uint8))


def shade(r, mm):
    gy, gx = np.gradient(blur(r, .6), mm); n = np.dstack([-gx, -gy, np.ones_like(r)]); n /= np.linalg.norm(n, axis=2, keepdims=True)
    li = np.array([-.55, -.6, .6]); li /= np.linalg.norm(li); return np.clip(35 + 200 * np.clip(n @ li, 0, 1), 0, 255)


def heal(z, hole, line, m):
    """Bend the surrounding surface across the hole; surfaces either side of `line` do not touch."""
    import scipy.sparse as sp
    import scipy.sparse.linalg as sl
    z = z.copy(); grow = lambda v, n: cv2.dilate(v.astype(np.uint8), np.ones((n, n))) > 0
    _, lab = cv2.connectedComponents(grow(hole, 3).astype(np.uint8))
    for c in range(1, lab.max() + 1):
        h = hole & (lab == c); u = (grow(h, 19) & m & ~line) | (h & ~line)
        ys, xs = np.where(u); b = np.s_[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
        u, hb, zb = u[b], h[b], z[b]; known = u & ~grow(hb, 5) & ~grow(line[b], 7)
        n = int(u.sum()); idx = -np.ones(u.shape, int); idx[u] = np.arange(n); rows = []
        def op(sls, wt, co):
            k = np.logical_and.reduce([u[t] for t in sls]); e = int(k.sum())
            rows.append(sp.csr_matrix((np.repeat(np.array(co, float) * wt, e), (np.tile(np.arange(e), len(co)), np.concatenate([idx[t][k] for t in sls]))), (e, n)))
        q = np.s_
        op([q[:, :-2], q[:, 1:-1], q[:, 2:]], 1, [1, -2, 1]); op([q[:-2], q[1:-1], q[2:]], 1, [1, -2, 1])
        op([q[:-1, :-1], q[:-1, 1:], q[1:, :-1], q[1:, 1:]], 1.4, [1, -1, -1, 1])
        op([q[:, :-1], q[:, 1:]], .03, [-1, 1]); op([q[:-1], q[1:]], .03, [-1, 1])
        A = sp.vstack(rows); w = known[u].astype(float)
        full = zb.copy(); full[u] = sl.spsolve((A.T @ A + sp.diags(w) + 1e-9 * sp.eye(n)).tocsc(), w * zb[u])
        soft = u & grow(hb, 5); zb[soft] = full[soft]
        gap = (line[b] & grow(hb, 5))
        if gap.any():  # the line itself takes the value beside it
            from scipy.ndimage import distance_transform_edt
            iy, ix = distance_transform_edt(~u, return_distances=False, return_indices=True); zb[gap] = zb[iy[gap], ix[gap]]
    return z


def shape(a):
    import scipy.sparse as sp
    import scipy.sparse.linalg as sl
    im = cv2.imread(a.out + '/input.png'); z = load(a.out, 'z.npy'); sh = z.shape
    fill = polys(sh, a.fill); line = np.zeros(sh, np.uint8)
    for t in a.split or []: cv2.polylines(line, [np.array([[float(v) for v in p.split(',')] for p in t.split()]).round().astype(np.int32)], False, 1, max(3, round(max(sh) / 600)))
    plain = polys(sh, a.plain); q = max(sh) / 2000
    m = ((load(a.out, 'matte.npy') > .5) | polys(sh, a.keep) | fill) & ~polys(sh, a.drop)
    if a.scene: m[:] = True
    else:
        ell = lambda n: cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (max(3, int(n * q)) | 1,) * 2)
        m = cv2.morphologyEx(m.astype(np.uint8), cv2.MORPH_OPEN, ell(25))
        _, l, s, _ = cv2.connectedComponentsWithStats(m); m = (l == 1 + np.argmax(s[1:, 4])).astype(np.uint8)
        m = blur(cv2.erode(m, ell(7)), 5 * q) > .5  # drops mixed edge pixels
    ys, xs = np.where(m); box = np.s_[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
    W = a.res; H = round(W * (ys.max() - ys.min() + 1) / (xs.max() - xs.min() + 1)); M = 0. if a.scene else max(8., a.relief / np.tan(np.radians(a.maxslope)) + 3); mm = (a.width - 2 * M) / W
    rs = lambda v: cv2.resize(v[box].astype(np.float32), (W, H), interpolation=cv2.INTER_AREA)
    z, m, fill, plain = cv2.bilateralFilter(rs(z), 5, .02, 2), rs(m) > .99, rs(fill) > .01, rs(plain) > .01
    sky = rs(load(a.out, 'sky.npy')) > .5 if a.scene else np.zeros(m.shape, bool)
    if a.scene:  # squeeze extremes, sky goes just behind the farthest thing
        # features thinner than --minfeature cannot be cut at full height: twigs go to a faint relief on the sky,
        # and gaps in foliage close up
        el = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (max(3, round(a.minfeature / mm)) | 1,) * 2)
        solid = cv2.morphologyEx(cv2.morphologyEx((~sky).astype(np.uint8), cv2.MORPH_OPEN, el), cv2.MORPH_CLOSE, el) > 0
        solid &= ~(rs(polys(sh, a.faint)) > .5)
        cnt, l, st, _ = cv2.connectedComponentsWithStats(solid.astype(np.uint8), connectivity=8)
        solid = np.isin(l, [i for i in range(1, cnt) if st[i, 4] > (12 * a.minfeature / mm) ** 2 / 4]); twig = ~sky & ~solid
        zs = blur(np.where(sky, 0, z), 2) / np.maximum(blur(~sky, 2), 1e-3); z = np.where(solid & sky, zs, z); sky = ~solid
        z = cv2.morphologyEx(cv2.morphologyEx(z.astype(np.float32), cv2.MORPH_OPEN, el), cv2.MORPH_CLOSE, el)
        lo, hi = np.percentile(z[~sky], [2, 99.5]); z = np.where(sky, lo - .1, np.clip(z, lo, hi)).astype(np.float32)
    if fill.any(): z = heal(z, fill, rs(line) > .3, m)
    im = cv2.resize(im[box], (W, H), interpolation=cv2.INTER_AREA)

    # compress depth steps, then rebuild the surface from the compressed slopes
    N = int(m.sum()); idx = -np.ones(m.shape, int); idx[m] = np.arange(N); I0, I1, G0 = [], [], []
    for p, n in ((np.s_[:, :-1], np.s_[:, 1:]), (np.s_[:-1], np.s_[1:])):
        k = m[p] & m[n]; g = (z[n] - z[p])[k]
        ref = np.median(np.abs(g)) + 1e-6; t = np.abs(g) / ref
        G0.append(np.sign(g) * ref * np.where(t > 1, np.maximum(t, 1) ** a.comp, t)); I0.append(idx[p][k]); I1.append(idx[n][k])
    g, i0, i1 = map(np.concatenate, (G0, I0, I1)); E = len(g)
    D = sp.csr_matrix((np.r_[-np.ones(E), np.ones(E)], (np.r_[np.arange(E), np.arange(E)], np.r_[i0, i1])), (E, N))
    h = sl.spsolve((D.T @ D + 1e-7 * sp.eye(N)).tocsc(), D.T @ g)
    lo, hi = np.percentile(h, .5), h.max(); b = np.zeros(m.shape, np.float32); b[m] = np.clip((h - lo) / (hi - lo), 0, 1)
    base = b * (a.relief - a.step) + a.step * m
    if a.scene and sky.any():
        base = np.where(sky, a.step, np.maximum(base, a.step + .3)).astype(np.float32)

    # photo detail, faded at strong colour edges (stripes, prints), the outline, and plain or filled areas
    lab = cv2.cvtColor(im, cv2.COLOR_BGR2LAB).astype(np.float32); L = np.log(lab[..., 0] + (60 if a.scene else 12)); r = m.astype(np.float32)
    n = lambda s: blur(L * r, s) / np.maximum(blur(r, s), 1e-3)
    det = (n(2.5) - n(12)) if a.scene else .35 * (n(1) - n(3)) + (n(3) - n(9))
    ce = sum(np.hypot(cv2.Sobel(blur(lab[..., c], 1), 5, 1, 0), cv2.Sobel(blur(lab[..., c], 1), 5, 0, 1)) for c in (1, 2)) / 8
    fade = 1 - np.clip(blur(cv2.dilate(((ce > 6) & m).astype(np.uint8), np.ones((5, 5))), 1.5), 0, 1)
    calm = 1 - np.clip(blur(cv2.dilate((plain | fill).astype(np.uint8), np.ones((5, 5))), 2), 0, 1)
    rim = 1 if a.scene else np.clip(cv2.distanceTransform(m.astype(np.uint8), cv2.DIST_L2, 5) / 6, 0, 1)
    out = np.where(m, np.maximum(base + np.tanh(det / .25) * a.detail * fade * calm * rim, .3), 0).astype(np.float32)

    if a.scene and a.tone:  # clouds, moon: broad brightness as height in the sky
        g = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255; k = sky.astype(np.float32); g = blur(g * k, 2) / np.maximum(blur(k, 2), 1e-3)
        lo, hi = np.percentile(g[sky], [5, 99.9]); out += np.clip((g - lo) / (hi - lo), 0, 1) * a.tone * blur(sky, 1.5) * sky
    if a.scene:
        out += blur(twig, .8) * a.twigs * sky
        yy, xx = np.mgrid[:H, :W]
        for t in a.disc or []:  # x,y,radius in photo pixels, height in mm
            x, y, rad, ht = [float(v) for v in t.split(',')]; f = W / (box[1].stop - box[1].start)
            out += np.sqrt(np.clip(1 - ((xx - (x - xs.min()) * f) ** 2 + (yy - (y - ys.min()) * f) ** 2) / (rad * f) ** 2, 0, 1)).astype(np.float32) * ht * sky
    p = round(M / mm)
    pad = lambda v: cv2.copyMakeBorder(v.astype(np.float32), p, p, p, p, cv2.BORDER_CONSTANT)
    r = pad(out); st = np.tan(np.radians(a.maxslope)) * mm
    for _ in range(400):  # slope limit, filled outward
        q0 = r
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if dx or dy:
                    q0 = np.maximum(q0, cv2.warpAffine(r, np.float32([[1, 0, dx], [0, 1, dy]]), r.shape[::-1], borderMode=cv2.BORDER_REPLICATE) - st * np.hypot(dx, dy))
        done = np.abs(q0 - r).max() < 1e-4; r = q0
        if done: break
    np.save(f'{a.out}/{a.tag}_h.npy', r); s = shade(r, mm)
    json.dump({'mm': mm, 'box': [int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())], 'args': {k: v for k, v in vars(a).items() if k != 'fn'}}, open(f'{a.out}/{a.tag}.json', 'w'), indent=1)
    cv2.imwrite(f'{a.out}/{a.tag}_cmp.png', np.hstack([shade(pad(base), mm), s]).astype(np.uint8))
    cv2.imwrite(f'{a.out}/{a.tag}_shade.png', cv2.resize(s.astype(np.uint8), None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC))
    print(a.tag, 'size mm', round(r.shape[1] * mm, 1), 'x', round(r.shape[0] * mm, 1), 'height', round(float(r.max()), 2))


def export(a):
    r = load(a.out, a.tag + '_h.npy'); J = json.load(open(f'{a.out}/{a.tag}.json')); mm, c = J['mm'], a.grid
    d16 = np.round(r / r.max() * 65535).astype(np.uint16); cv2.imwrite(a.out + '/relief_depth16.png', d16)
    w, h = int(r.shape[1] * mm / c), int(r.shape[0] * mm / c); g = cv2.resize(r, (w, h), interpolation=cv2.INTER_AREA)
    X, Y = np.meshgrid(np.arange(w) * c, (h - 1 - np.arange(h)) * c); n = w * h
    V = np.r_[np.dstack([X, Y, g + a.base]).reshape(-1, 3), np.dstack([X, Y, g * 0]).reshape(-1, 3), [[X.max() / 2, Y.max() / 2, 0]]].astype(np.float32)
    i = np.arange(n).reshape(h, w); p, q, s, t = i[:-1, :-1].ravel(), i[:-1, 1:].ravel(), i[1:, :-1].ravel(), i[1:, 1:].ravel()
    lp = np.r_[i[0, :-1], i[:-1, -1], i[-1, :0:-1], i[:0:-1, 0]]; nx = np.roll(lp, -1)
    F = np.r_[np.c_[p, s, t], np.c_[p, t, q], np.c_[lp, nx, nx + n], np.c_[lp, nx + n, lp + n], np.c_[lp + n, nx + n, np.full(len(lp), 2 * n)]]
    e = np.r_[F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]].astype(np.int64); u = np.sort(e, axis=1)
    tight = bool((np.unique(u[:, 0] * len(V) + u[:, 1], return_counts=True)[1] == 2).all())
    P = V[F].astype(np.float64); N = np.cross(P[:, 1] - P[:, 0], P[:, 2] - P[:, 0]); vol = np.einsum('ij,ij->i', P[:, 0], N).sum() / 6
    wind = len(np.unique(e[:, 0] * len(V) + e[:, 1])) == len(e) and vol > 0
    rec = np.zeros(len(F), dtype=[('n', '<f4', 3), ('v', '<f4', (3, 3)), ('a', '<u2')])
    rec['n'] = N / np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-12); rec['v'] = V[F]
    with open(a.out + '/relief.stl', 'wb') as f: f.write(b'\0' * 80 + np.uint32(len(F)).tobytes()); f.write(rec.tobytes())
    sh = cv2.imread(f'{a.out}/{a.tag}_shade.png'); H = sh.shape[0]; x0, y0, x1, y1 = J['box']
    ph = cv2.imread(a.out + '/input.png')[y0:y1, x0:x1]; ph = cv2.resize(ph, (round(ph.shape[1] * H / ph.shape[0]), H), interpolation=cv2.INTER_AREA)
    dm = cv2.resize(cv2.cvtColor((d16 >> 8).astype(np.uint8), cv2.COLOR_GRAY2BGR), sh.shape[1::-1])
    cv2.imwrite(a.out + '/relief_preview.png', cv2.resize(np.hstack([ph, dm, sh]), None, fx=.6, fy=.6, interpolation=cv2.INTER_AREA))
    print('watertight', tight, 'winding', bool(wind), 'triangles', len(F), 'size mm', V.max(0).round(1).tolist())


A = argparse.ArgumentParser(); S = A.add_subparsers(required=True)
p = S.add_parser('prepare'); p.add_argument('photo'); p.add_argument('out'); p.set_defaults(fn=prepare)
p = S.add_parser('depth'); p.add_argument('out'); p.add_argument('--focus', action='append'); p.set_defaults(fn=depth)
p = S.add_parser('shape'); p.add_argument('out'); p.add_argument('tag'); p.set_defaults(fn=shape)
for k in ('drop', 'keep', 'fill', 'plain', 'split', 'disc', 'faint'): p.add_argument('--' + k, action='append')
for k, v in dict(detail=.1, comp=.35, width=165., relief=12., step=1.5, maxslope=70., tone=0., minfeature=1.2, twigs=.5).items(): p.add_argument('--' + k, type=float, default=v)
p.add_argument('--scene', action='store_true'); p.add_argument('--res', type=int, default=625)
p = S.add_parser('export'); p.add_argument('out'); p.add_argument('tag'); p.set_defaults(fn=export)
p.add_argument('--base', type=float, default=4.); p.add_argument('--grid', type=float, default=.3)
a = A.parse_args(); a.fn(a)
