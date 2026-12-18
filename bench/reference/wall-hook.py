from build123d import *

plate_h = 70     # [50:120] back plate height
width = 20       # [12:40]
thick = 6        # [4:10] back plate
reach = 45       # [30:70] hook depth from the wall
arm = 10         # [6:16] arm thickness
tip = 22         # [12:40] height of the tip above the bottom
screw = 4.5

# The wall is the plane x = 0 and the bottom of the hook is z = 0.
with BuildPart() as p:
    with BuildSketch(Plane.XZ):
        Polygon((0, 0), (reach, 0), (reach, tip), (reach - arm * 0.8, tip), (reach - arm * 0.8, arm),
                (thick + arm, arm), (thick, arm * 2), (thick, plate_h), (0, plate_h), align=None)
    extrude(amount=-width)
    # round the inside of the hook so the strap does not sit on a sharp corner
part = p.part
for z in (plate_h - 12, 30):
    part -= Pos(0, width / 2, z) * Rot(0, 90, 0) * Cylinder(screw / 2, 4 * thick)
result = part
