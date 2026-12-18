from build123d import *

bearing_od = 22.05   # 608: 22 mm outside, a light press fit when printed
bearing_w = 7        # 608 width
lip = 3              # [2:5] shoulder behind the bearing
shaft_hole = 16      # [10:20] opening in the shoulder, clear of the inner race
axis_z = 20          # [15:40] shaft height above the base
base_l = 70          # [50:100]
base_w = bearing_w + lip
base_t = 6           # [4:10]
bolt = 5.5           # M5 clearance
bolt_pitch = 50      # [40:90]

block = Box(base_l, base_w, base_t, align=(Align.CENTER, Align.MIN, Align.MIN))
block += Pos(0, 0, axis_z) * Rot(-90, 0, 0) * Cylinder(bearing_od / 2 + 5, base_w, align=(Align.CENTER, Align.CENTER, Align.MIN))
block += Box(bearing_od + 10, base_w, axis_z, align=(Align.CENTER, Align.MIN, Align.MIN))
block -= Pos(0, 0, axis_z) * Rot(-90, 0, 0) * Cylinder(bearing_od / 2, bearing_w, align=(Align.CENTER, Align.CENTER, Align.MIN))
block -= Pos(0, 0, axis_z) * Rot(-90, 0, 0) * Cylinder(shaft_hole / 2, 3 * base_w)
for x in (-bolt_pitch / 2, bolt_pitch / 2):
    block -= Pos(x, base_w / 2, 0) * Cylinder(bolt / 2, 3 * base_t)
result = block
