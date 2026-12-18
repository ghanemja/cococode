"""
The shape the wing-panel task is graded against: bench/reference/wing-panel.stl is this script
built with build123d and exported as STL. NACA 2412, 150 mm chord, 300 mm span along y.
"""
from build123d import *
import math

chord, span = 150, 300

def naca2412(c, n=60):
    m, p, t = 0.02, 0.4, 0.12
    up, lo = [], []
    for i in range(n + 1):
        x = (1 - math.cos(math.pi * i / n)) / 2
        yt = 5 * t * (0.2969 * math.sqrt(x) - 0.126 * x - 0.3516 * x**2 + 0.2843 * x**3 - 0.1036 * x**4)
        yc = m / p**2 * (2 * p * x - x * x) if x < p else m / (1 - p)**2 * (1 - 2 * p + 2 * p * x - x * x)
        up.append((x * c, (yc + yt) * c)); lo.append((x * c, (yc - yt) * c))
    pts = up[::-1] + lo[1:]
    pts[0] = pts[-1] = (c, 0)
    return pts[:-1]

with BuildSketch(Plane.XZ) as s:
    Polygon(*naca2412(chord), align=None)
result = extrude(s.sketch, amount=-span)
