"""Chess pawn from the task's description, stacked from primitives (graded against pawn.stl)."""
from build123d import *

base_d = 30     # [20:40]
base_h = 4      # [2:8]
bevel_top = 24  # [16:30] diameter where the bevel meets the stem's foot
bevel_h = 4
stem_foot = 16  # [10:20]
stem_neck = 9   # [6:12]
stem_top = 32   # [24:40] height of the collar's underside
collar_d = 18   # [12:24]
collar_h = 3
head_d = 16     # [10:24]
head_z = 41     # [32:50] centre of the head

part = Cylinder(base_d / 2, base_h, align=(Align.CENTER, Align.CENTER, Align.MIN))
part += Pos(0, 0, base_h) * Cone(base_d / 2, bevel_top / 2, bevel_h, align=(Align.CENTER, Align.CENTER, Align.MIN))
part += Pos(0, 0, base_h + bevel_h) * Cone(stem_foot / 2, stem_neck / 2, stem_top - base_h - bevel_h, align=(Align.CENTER, Align.CENTER, Align.MIN))
part += Pos(0, 0, stem_top) * Cylinder(collar_d / 2, collar_h, align=(Align.CENTER, Align.CENTER, Align.MIN))
part += Pos(0, 0, head_z) * Sphere(head_d / 2)
result = part
