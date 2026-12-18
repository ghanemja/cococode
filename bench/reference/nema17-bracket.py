from build123d import *

face = 42.3      # NEMA 17 face
thick = 5        # [4:8]
base_l = 45      # [35:70] base length in front of the motor face
boss = 22.5      # centre boss clearance
screw = 3.4      # M3 clearance
pattern = 31     # NEMA 17 screw spacing
bolt = 5.5       # M5 clearance for the base
axis_z = thick + face / 2

upright = Box(thick, face, thick + face, align=(Align.MIN, Align.CENTER, Align.MIN))
base = Box(base_l, face, thick, align=(Align.MIN, Align.CENTER, Align.MIN))
part = upright + base
part -= Pos(0, 0, axis_z) * Rot(0, 90, 0) * Cylinder(boss / 2, 3 * thick)
for y in (-pattern / 2, pattern / 2):
    for z in (-pattern / 2, pattern / 2):
        part -= Pos(0, y, axis_z + z) * Rot(0, 90, 0) * Cylinder(screw / 2, 3 * thick)
for y in (-12, 12):
    part -= Pos(thick + (base_l - thick) / 2 + 3, y, 0) * Cylinder(bolt / 2, 3 * thick)
result = part
