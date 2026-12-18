# Wrong on purpose: a thin L with no strut; it bends and breaks under the shelf load.
from build123d import *

with BuildPart() as p:
    with BuildSketch(Plane.XZ):
        Polygon((0, 0), (150, 0), (150, -3), (3, -3), (3, -100), (0, -100), align=None)
    extrude(amount=-25)
result = p.part
