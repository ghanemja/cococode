from build123d import *

plate_x = 44     # [38:60]
plate_y = 22     # [16:30]
thick = 3        # [2:5]
body_x = 22.8    # SG90 body, with a little clearance
body_y = 12.4
screw = 2.0      # pilot holes for the self-tapping screws
pitch = 28       # between the servo's mounting tabs

plate = Box(plate_x, plate_y, thick, align=(Align.CENTER, Align.CENTER, Align.MIN))
plate -= Box(body_x, body_y, 3 * thick)
for x in (-pitch / 2, pitch / 2):
    plate -= Pos(x, 0, 0) * Cylinder(screw / 2, 3 * thick)
result = plate
