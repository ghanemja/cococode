from build123d import *

size = 42.3       # NEMA 17 face
thickness = 5     # [3:10]
boss = 22.5       # motor centre boss clearance
screw = 3.4       # M3 clearance
pattern = 31      # screw spacing

with BuildPart() as p:
    Box(size, size, thickness)
    Hole(radius=boss / 2)
    with Locations((0, 0, thickness / 2)):
        with GridLocations(pattern, pattern, 2, 2):
            Hole(radius=screw / 2)
result = p.part
