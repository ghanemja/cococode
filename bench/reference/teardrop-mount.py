from build123d import *
import math

length = 40    # [20:80] along the rod
depth = 20     # [12:40]
height = 30    # [16:60]
rod = 8        # [4:16] rod hole diameter
rod_z = 15     # [8:40] rod centre height

# A teardrop hole prints without support: the top of the circle becomes a 45° point.
r = rod / 2
with BuildSketch(Plane.YZ) as drop:
    Circle(r)
    with BuildLine():
        a = math.radians(45)
        Polyline((-r * math.cos(a), r * math.sin(a)), (0, r * math.sqrt(2)), (r * math.cos(a), r * math.sin(a)))
        Line((r * math.cos(a), r * math.sin(a)), (-r * math.cos(a), r * math.sin(a)))
    make_face()
hole = extrude(drop.sketch, amount=length / 2 + 1, both=True)
block = Box(length, depth, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
result = block - Pos(0, 0, rod_z) * hole
