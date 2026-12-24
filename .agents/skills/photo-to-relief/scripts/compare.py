"""Pictures and numbers from scripts/simulate-relief.ts: compare.py OUT_DIR NAME"""
import json, sys
import cv2
import numpy as np

out, name = sys.argv[1:3]
g = json.load(open(f'{out}/{name}.json'))['grid']
model, cut = (np.fromfile(f'{out}/{name}-{k}.f32', np.float32).reshape(g['rows'], g['cols']) for k in ('model', 'cut'))


def shade(z):
    gy, gx = np.gradient(z, g['cellSize'])
    light = np.array([-.55, -.55, .63]) / np.linalg.norm([-.55, -.55, .63])
    s = .18 + .82 * np.clip((-gx * light[0] - gy * light[1] + light[2]) / np.sqrt(gx * gx + gy * gy + 1), 0, 1)
    return (s[..., None] * [145, 190, 225]).astype(np.uint8)


d = cut - model
inner = d[15:-15, 15:-15]  # the outermost cells sit on the stock edge
print('within 0.1 mm: %.1f%%  left by more than 0.2 mm: %.2f%%  most left: %.2f mm  deepest below: %.3f mm' % (
    (np.abs(inner) <= .1).mean() * 100, (inner > .2).mean() * 100, inner.max(), max(0, -inner.min())))
cv2.imwrite(f'{out}/{name}-relief-vs-cut.png', np.hstack([shade(model), np.full((g['rows'], 20, 3), 255, np.uint8), shade(cut)]))
left = np.repeat((shade(model).mean(-1) * .8).astype(np.uint8)[..., None], 3, -1)
left[d > .1], left[d > .25], left[d < -.05] = (0, 190, 255), (0, 60, 255), (255, 120, 60)
cv2.imwrite(f'{out}/{name}-leftover.png', left)
