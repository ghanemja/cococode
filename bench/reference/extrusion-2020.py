from build123d import *

leg = 40        # [30:60] from the outside corner
width = 20      # 2020 profile face
thick = 4       # [3:6]
bolt = 5.5      # M5 clearance
gusset_t = 3    # [2:5]

base = Box(leg, width, thick, align=(Align.MIN, Align.MIN, Align.MIN))
upright = Box(thick, width, leg, align=(Align.MIN, Align.MIN, Align.MIN))
part = base + upright
# a triangular gusset along each side, clear of the bolt heads in the middle
with BuildSketch(Plane.XZ) as tri:
    Polygon((0, 0), (leg, 0), (0, leg), align=None)
g = extrude(tri.sketch, amount=-gusset_t)
part += g + Pos(0, width - gusset_t, 0) * g
for d in (12, 32):
    part -= Pos(d, width / 2, 0) * Cylinder(bolt / 2, 3 * thick)
    part -= Pos(0, width / 2, d) * Rot(0, 90, 0) * Cylinder(bolt / 2, 3 * thick)
result = part
