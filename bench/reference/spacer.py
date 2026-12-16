from build123d import *

outside = 12   # [6:30]
bore = 5.2     # [2:20]
height = 10    # [2:50]

result = Cylinder(outside / 2, height) - Cylinder(bore / 2, height)
