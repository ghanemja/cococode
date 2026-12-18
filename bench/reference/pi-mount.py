from build123d import *

plate_x = 95       # [85:120]
plate_y = 66       # [56:90]
plate_t = 3        # [2:5]
pitch_x = 58       # Raspberry Pi 4 mounting holes
pitch_y = 49
boss_d = 7.5       # [6:10]
boss_h = 6         # [4:10] standoff height above the plate
insert = 4.1       # M3 heat-set insert hole
insert_depth = 5.5 # [4:8]

plate = Box(plate_x, plate_y, plate_t, align=(Align.CENTER, Align.CENTER, Align.MIN))
for x in (-pitch_x / 2, pitch_x / 2):
    for y in (-pitch_y / 2, pitch_y / 2):
        plate += Pos(x, y, plate_t) * Cylinder(boss_d / 2, boss_h, align=(Align.CENTER, Align.CENTER, Align.MIN))
        plate -= Pos(x, y, plate_t + boss_h - insert_depth) * Cylinder(insert / 2, insert_depth + 1, align=(Align.CENTER, Align.CENTER, Align.MIN))
result = plate
