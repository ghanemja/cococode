from build123d import *

length = 200    # [100:215]
width = 150     # [80:215]
height = 25     # [10:60]
wall = 2        # [1.6:4]

tray = Box(length, width, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
cell_x = (length - 3 * wall) / 2
cell_y = (width - 3 * wall) / 2
for sx in (-1, 1):
    for sy in (-1, 1):
        tray -= Pos(sx * (cell_x + wall) / 2, sy * (cell_y + wall) / 2, wall) * Box(cell_x, cell_y, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
result = tray
