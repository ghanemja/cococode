from build123d import *

diameter = 70   # [40:120]
height = 100    # [50:160]
wall = 1.6      # [1.2:4]
floor = 2       # [1:5]

cup = Cylinder(diameter / 2, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
cup -= Pos(0, 0, floor) * Cylinder(diameter / 2 - wall, height, align=(Align.CENTER, Align.CENTER, Align.MIN))
result = cup
