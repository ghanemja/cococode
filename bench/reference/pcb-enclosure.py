from build123d import *

pcb_x, pcb_y = 80, 50   # board size
hole_x, hole_y = 74, 44 # board mounting holes
inner_gap = 3           # [2:6] board to wall
wall = 2.4              # [1.6:4]
floor = 2.4             # [1.6:4]
height = 30             # [20:60] box, without the lid
lid_t = 3               # [2:5]
boss_d = 8              # [7:10]
insert = 4.1            # M3 heat-set insert hole
insert_depth = 6        # [4:8]
screw = 3.4             # M3 clearance in the lid
gap = 0.2               # lid lip clearance per side

L = pcb_x + 2 * (inner_gap + wall)
W = pcb_y + 2 * (inner_gap + wall)
box = Box(L, W, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
box -= Pos(0, 0, floor) * Box(L - 2 * wall, W - 2 * wall, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
holes = [(sx * hole_x / 2, sy * hole_y / 2) for sx in (-1, 1) for sy in (-1, 1)]
for x, y in holes:
    # bosses run up to the rim, so the lid screws straight onto them
    box += Pos(x, y, floor) * Cylinder(boss_d / 2, height - floor, align=(Align.CENTER, Align.CENTER, Align.MIN))
    box -= Pos(x, y, height - insert_depth) * Cylinder(insert / 2, insert_depth + 1, align=(Align.CENTER, Align.CENTER, Align.MIN))

lid = Pos(0, 0, height) * Box(L, W, lid_t, align=(Align.CENTER, Align.CENTER, Align.MIN))
rl, rw = L - 2 * (wall + gap), W - 2 * (wall + gap)
ring = Box(rl, rw, 3, align=(Align.CENTER, Align.CENTER, Align.MAX)) - Box(rl - 3.2, rw - 3.2, 3, align=(Align.CENTER, Align.CENTER, Align.MAX))
lid += Pos(0, 0, height) * ring
for x, y in holes:
    lid -= Pos(x, y, height) * Cylinder(screw / 2, 3 * lid_t)
result = {"box": box, "lid": lid}
