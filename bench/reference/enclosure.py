from build123d import *

width = 60     # [30:150]
depth = 40     # [20:120]
height = 25    # [10:80]
wall = 2       # [1.2:5]
floor = 2      # [1.2:5]

outer = Box(width, depth, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
inner = Pos(0, 0, floor) * Box(width - 2 * wall, depth - 2 * wall, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
result = outer - inner
