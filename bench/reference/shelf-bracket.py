from build123d import *

arm = 150        # [100:250] how far the shelf reaches out from the wall
drop = 100       # [60:200] how far the back plate reaches down the wall
width = 25       # [20:60]
thick = 6        # [4:12] arm and back plate
web = 5          # [4:12] diagonal strut
screw = 4.5      # wall screws

# The wall is the plane x = 0; the shelf sits on the arm's top face at z = 0.
with BuildPart() as p:
    with BuildSketch(Plane.XZ) as side:
        Polygon((0, 0), (arm, 0), (arm, -thick), (thick, -thick), (thick, -drop), (0, -drop), align=None)
        # diagonal strut from the arm, two thirds out, down to the foot of the back plate
        Polygon((thick, -drop), (thick, -drop + 2 * web), (arm * 0.7 - 2 * web, -thick), (arm * 0.7, -thick), align=None)
    extrude(amount=-width)
part = p.part
for z in (-30, -drop + 15):
    part -= Pos(0, width / 2, z) * Rot(0, 90, 0) * Cylinder(screw / 2, 4 * thick)
result = part
