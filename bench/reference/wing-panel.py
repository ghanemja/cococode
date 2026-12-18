"""Straight wing panel with a NACA 2412 section, the outline drawn as a spline (graded against wing-panel.stl)."""
from build123d import *
import math

chord = 150     # [80:300]
span = 300      # [100:600]
camber = 0.02   # NACA 2412: 2% camber
at = 0.4        # at 40% chord
thick = 0.12    # 12% thick

def surface(upper, n=40):
    pts = []
    for i in range(n + 1):
        x = (1 - math.cos(math.pi * i / n)) / 2
        yt = 5 * thick * (0.2969 * math.sqrt(x) - 0.126 * x - 0.3516 * x**2 + 0.2843 * x**3 - 0.1036 * x**4)
        yc = camber / at**2 * (2 * at * x - x * x) if x < at else camber / (1 - at)**2 * (1 - 2 * at + 2 * at * x - x * x)
        pts.append((x * chord, (yc + yt if upper else yc - yt) * chord))
    return pts

top, bottom = surface(True), surface(False)
with BuildSketch(Plane.XZ) as s:
    with BuildLine():
        Spline(*top)
        Spline(*bottom)
        Line(top[-1], bottom[-1])   # thin trailing edge
    make_face()
result = extrude(s.sketch, amount=-span)
