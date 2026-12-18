"""
The shape the pawn task is graded against: bench/reference/pawn.stl is this script built with
build123d and exported as STL. Axis along z, base on z = 0.
"""
from build123d import *

profile = [(0, 0), (15, 0), (15, 4), (12, 8), (8, 8), (4.5, 32), (9, 32), (9, 35), (0, 35)]
with BuildSketch(Plane.XZ) as s:
    Polygon(*profile, align=None)
body = revolve(s.sketch, Axis.Z)
result = body + Pos(0, 0, 41) * Sphere(8)
